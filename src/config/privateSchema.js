const { getConnection } = require('./mysql');
const { verifyMetadataSchema } = require('../../scripts/migrations/run');
const { tokenKeyringReady } = require('../auth/tokenVerifier');

const REQUIRED_COLUMNS = {
  push_devices: [
    'auth_state',
    'credential_verifier',
    'credential_key_version',
    'authenticated_at',
    'credential_rotated_at',
    'revoked_at',
    'pending_verifier',
    'pending_key_version',
    'pending_rotation_id',
    'pending_expires_at',
    'last_completed_rotation_id',
  ],
  alarms: ['revision', 'generation_id'],
  dxsun_system_state: [
    'singleton_id',
    'published_at',
    'legacy_cutoff_at',
    'legacy_retired_at',
    'updated_at',
  ],
};

function normalizeCheckClause(value) {
  return value
    .replace(/`/g, '')
    .replace(/\s+/g, '')
    .replace(/[()]/g, '')
    .toLowerCase();
}

async function verifyPrivateSchema({
  acquireConnection = getConnection,
} = {}) {
  let connection;
  try {
    connection = await acquireConnection();
    const [columns] = await connection.execute(`
      SELECT TABLE_NAME, COLUMN_NAME
      FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND (
          (TABLE_NAME = 'push_devices' AND COLUMN_NAME IN (
            'auth_state',
            'credential_verifier',
            'credential_key_version',
            'authenticated_at',
            'credential_rotated_at',
            'revoked_at',
            'pending_verifier',
            'pending_key_version',
            'pending_rotation_id',
            'pending_expires_at',
            'last_completed_rotation_id'
          ))
          OR
          (TABLE_NAME = 'alarms' AND COLUMN_NAME IN (
            'revision',
            'generation_id'
          ))
          OR
          (TABLE_NAME = 'dxsun_system_state' AND COLUMN_NAME IN (
            'singleton_id',
            'published_at',
            'legacy_cutoff_at',
            'legacy_retired_at',
            'updated_at'
          ))
        )
    `);
    const found = new Map();
    for (const row of columns) {
      if (!found.has(row.TABLE_NAME)) {
        found.set(row.TABLE_NAME, new Set());
      }
      found.get(row.TABLE_NAME).add(row.COLUMN_NAME);
    }
    for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
      const available = found.get(table) || new Set();
      if (required.some((column) => !available.has(column))) {
        return { ready: false, code: 'PRIVATE_SCHEMA_MISMATCH' };
      }
    }

    const [checks] = await connection.execute(`
      SELECT CONSTRAINT_NAME, CHECK_CLAUSE
      FROM information_schema.CHECK_CONSTRAINTS
      WHERE CONSTRAINT_SCHEMA = DATABASE()
        AND CONSTRAINT_NAME IN (
          'chk_push_devices_auth_state',
          'chk_dxsun_system_state_singleton',
          'chk_dxsun_system_state_publication'
        )
    `);
    const expectedChecks = new Map([
      ['chk_push_devices_auth_state', null],
      [
        'chk_dxsun_system_state_singleton',
        normalizeCheckClause('singleton_id = 1'),
      ],
      [
        'chk_dxsun_system_state_publication',
        normalizeCheckClause(`
          (published_at IS NULL AND legacy_cutoff_at IS NULL)
          OR (
            published_at IS NOT NULL
            AND legacy_cutoff_at IS NOT NULL
            AND legacy_cutoff_at >= published_at
          )
        `),
      ],
    ]);
    if (
      checks.length !== expectedChecks.size ||
      checks.some((row) => {
        const expected = expectedChecks.get(row.CONSTRAINT_NAME);
        return expected === undefined || (
          expected !== null &&
          normalizeCheckClause(row.CHECK_CLAUSE) !== expected
        );
      })
    ) {
      return { ready: false, code: 'PRIVATE_SCHEMA_MISMATCH' };
    }
    const [stateTables] = await connection.execute(`
      SELECT ENGINE
      FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'dxsun_system_state'
    `);
    if (
      stateTables.length !== 1 ||
      stateTables[0].ENGINE !== 'InnoDB'
    ) {
      return { ready: false, code: 'PRIVATE_SCHEMA_MISMATCH' };
    }
    const [stateRows] = await connection.execute(`
      SELECT singleton_id
      FROM dxsun_system_state
      WHERE singleton_id = 1
      LIMIT 1
    `);
    if (stateRows.length !== 1) {
      return { ready: false, code: 'LEGACY_STATE_UNAVAILABLE' };
    }
    try {
      await verifyMetadataSchema(connection);
    } catch {
      return { ready: false, code: 'PRIVATE_SCHEMA_MISMATCH' };
    }
    const [invalidRows] = await connection.execute(`
      SELECT COUNT(*) AS invalid_count FROM push_devices pd
      WHERE pd.auth_state = 'authenticated' AND (
        (pd.push_token_status = 'present' AND pd.push_token IS NULL)
        OR (pd.push_token_status IN ('none', 'invalidated') AND
          (pd.push_token IS NOT NULL OR pd.notifications_enabled <> 0))
        OR (pd.push_token_status = 'invalidated' AND NOT EXISTS (
          SELECT 1 FROM push_device_invalid_tokens h
          WHERE h.installation_id = pd.installation_id
        ))
      )
    `);
    if (Number(invalidRows[0].invalid_count) !== 0) {
      return { ready: false, code: 'PRIVATE_SCHEMA_MISMATCH' };
    }
    return { ready: true, code: null };
  } catch (error) {
    return {
      ready: false,
      code: error.code === 'ER_NO_SUCH_TABLE'
        ? 'PRIVATE_SCHEMA_MISMATCH'
        : 'PRIVATE_SCHEMA_UNAVAILABLE',
    };
  } finally {
    if (connection) {
      await connection.end();
    }
  }
}

async function verifyTokenKeyring(keyring, { acquireConnection = getConnection } = {}) {
  let connection;
  try {
    connection = await acquireConnection();
    return await tokenKeyringReady(connection, keyring);
  } catch {
    return false;
  } finally {
    if (connection) await connection.end();
  }
}

module.exports = {
  REQUIRED_COLUMNS,
  normalizeCheckClause,
  verifyPrivateSchema,
  verifyTokenKeyring,
};
