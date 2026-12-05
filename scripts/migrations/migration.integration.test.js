const test = require('node:test');
const assert = require('node:assert/strict');
const mysql = require('mysql2/promise');
const { runMigrations } = require('./run');

function readTestConfig() {
  const required = [
    'ALARM_TEST_DB_NAME',
    'ALARM_TEST_DB_HOST',
    'ALARM_TEST_DB_USER',
    'ALARM_TEST_DB_PASSWORD',
  ];
  const missing = required.filter(
    (key) => process.env[key] === undefined
  );
  if (missing.length) {
    throw new Error(
      `Set disposable database variables: ${missing.join(', ')}`
    );
  }
  if (
    process.env.ALARM_TEST_ALLOW_DISPOSABLE_DB !==
    'YES_I_CREATED_A_DISPOSABLE_SCHEMA'
  ) {
    throw new Error('Disposable database confirmation is required');
  }
  if (!/^dxsun_test_[A-Za-z0-9_]+$/.test(process.env.ALARM_TEST_DB_NAME)) {
    throw new Error('Migration tests require a dxsun_test_ database name');
  }
  if (!['localhost', '127.0.0.1', '::1'].includes(process.env.ALARM_TEST_DB_HOST)) {
    throw new Error('Migration tests may connect only to loopback');
  }
  if (process.env.ALARM_TEST_DB_USER.toLowerCase() === 'root') {
    throw new Error('Migration tests require a non-root database user');
  }

  return {
    host: process.env.ALARM_TEST_DB_HOST,
    port: Number(process.env.ALARM_TEST_DB_PORT || 3306),
    user: process.env.ALARM_TEST_DB_USER,
    password: process.env.ALARM_TEST_DB_PASSWORD,
    database: process.env.ALARM_TEST_DB_NAME,
    connectTimeout: 5000,
  };
}

async function resetDisposableSchema(connection) {
  const [tables] = await connection.execute(`
    SELECT TABLE_NAME
    FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE()
  `);
  const unexpected = tables
    .map((row) => row.TABLE_NAME)
    .filter((name) =>
      ![
        'alarms',
        'push_devices',
        'dxsun_schema_migrations',
        'dxsun_system_state',
        'push_device_invalid_tokens',
      ].includes(name)
    );
  assert.deepEqual(
    unexpected,
    [],
    'refusing to reset a schema with unrelated tables'
  );

  await connection.query('DROP TABLE IF EXISTS alarms');
  await connection.query('DROP TABLE IF EXISTS push_device_invalid_tokens');
  await connection.query('DROP TABLE IF EXISTS push_devices');
  await connection.query('DROP TABLE IF EXISTS dxsun_schema_migrations');
  await connection.query('DROP TABLE IF EXISTS dxsun_system_state');

  await connection.query(`
    CREATE TABLE push_devices (
      installation_id CHAR(36) NOT NULL,
      push_token VARCHAR(512) DEFAULT NULL,
      platform VARCHAR(20) DEFAULT NULL,
      language VARCHAR(10) NOT NULL DEFAULT 'en',
      notifications_enabled TINYINT(1) NOT NULL DEFAULT 1,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      last_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (installation_id),
      KEY idx_push_devices_enabled (notifications_enabled),
      KEY idx_push_devices_language (language)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await connection.query(`
    CREATE TABLE alarms (
      id CHAR(36) NOT NULL,
      installation_id CHAR(36) NOT NULL,
      parameter VARCHAR(40) NOT NULL,
      condition_type VARCHAR(16) NOT NULL,
      threshold_value VARCHAR(32) NOT NULL,
      enabled TINYINT(1) NOT NULL DEFAULT 1,
      last_state TINYINT(1) NOT NULL DEFAULT 0,
      last_triggered_at DATETIME DEFAULT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_alarms_installation (installation_id),
      KEY idx_alarms_evaluation (enabled, parameter),
      CONSTRAINT fk_alarms_push_device
        FOREIGN KEY (installation_id)
        REFERENCES push_devices (installation_id)
        ON DELETE CASCADE
        ON UPDATE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}

async function readHistoricalRows(connection) {
  const [devices] = await connection.execute(`
    SELECT
      installation_id,
      push_token,
      platform,
      language,
      notifications_enabled,
      DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
      DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s') AS updated_at,
      DATE_FORMAT(last_seen_at, '%Y-%m-%d %H:%i:%s') AS last_seen_at
    FROM push_devices
    ORDER BY installation_id
  `);
  const [alarms] = await connection.execute(`
    SELECT
      id,
      installation_id,
      parameter,
      condition_type,
      threshold_value,
      enabled,
      last_state,
      DATE_FORMAT(last_triggered_at, '%Y-%m-%d %H:%i:%s') AS last_triggered_at,
      DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
      DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s') AS updated_at
    FROM alarms
    ORDER BY id
  `);
  return { devices, alarms };
}

test('MariaDB migrations preserve historical rows and recover idempotently', async () => {
  const config = readTestConfig();
  const connection = await mysql.createConnection(config);
  try {
    const [identityRows] = await connection.execute(
      'SELECT DATABASE() AS database_name, VERSION() AS server_version, @@SESSION.tx_isolation AS isolation_level'
    );
    assert.equal(identityRows[0].database_name, config.database);
    assert.match(identityRows[0].server_version, /^11\.8\.9-MariaDB/i);
    assert.match(identityRows[0].isolation_level, /REPEATABLE-READ/i);

    await resetDisposableSchema(connection);
    await connection.execute(`
      INSERT INTO push_devices (
        installation_id, push_token, platform, language,
        notifications_enabled, created_at, updated_at, last_seen_at
      ) VALUES
        (
          '00000000-0000-4000-8000-000000000001',
          'synthetic-fcm-token-a', 'android', 'es', 1,
          '2024-01-02 03:04:05', '2024-02-03 04:05:06', '2024-03-04 05:06:07'
        ),
        (
          '00000000-0000-4000-8000-000000000002',
          NULL, 'android', 'en', 0,
          '2023-02-03 04:05:06', '2023-03-04 05:06:07', '2023-04-05 06:07:08'
        ),
        (
          '00000000-0000-4000-8000-000000000003',
          'synthetic-historical-auth-token', 'android', 'en', 1,
          '2022-02-03 04:05:06', '2022-03-04 05:06:07', '2022-04-05 06:07:08'
        )
    `);
    await connection.execute(`
      INSERT INTO alarms (
        id, installation_id, parameter, condition_type, threshold_value,
        enabled, last_state, last_triggered_at, created_at, updated_at
      ) VALUES
        (
          '10000000-0000-4000-8000-000000000001',
          '00000000-0000-4000-8000-000000000001',
          'aIndex', 'greater', '5.5', 1, 1,
          '2024-01-10 11:12:13', '2024-01-01 01:02:03', '2024-01-02 02:03:04'
        ),
        (
          '10000000-0000-4000-8000-000000000002',
          '00000000-0000-4000-8000-000000000001',
          'xray', 'less', 'A0', 0, 1,
          '2023-07-08 09:10:11', '2023-06-07 08:09:10', '2023-06-08 09:10:11'
        ),
        (
          '10000000-0000-4000-8000-000000000003',
          '00000000-0000-4000-8000-000000000002',
          'solarflux', 'greater', '100', 0, 0,
          NULL, '2022-05-06 07:08:09', '2022-05-07 08:09:10'
        )
    `);

    const before = await readHistoricalRows(connection);
    const logs = [];
    const log = { info: (message) => logs.push(message) };
    const query = connection.query.bind(connection);
    let seededHistoricalAuthentication = false;
    connection.query = async (sql, ...args) => {
      if (!seededHistoricalAuthentication && /ADD COLUMN IF NOT EXISTS `metadata_revision`/i.test(sql)) {
        seededHistoricalAuthentication = true;
        await connection.execute(`
          UPDATE push_devices SET auth_state = 'authenticated', credential_verifier = ?,
            credential_key_version = 1, authenticated_at = '2024-01-01 00:00:00',
            updated_at = '2022-03-04 05:06:07'
          WHERE installation_id = '00000000-0000-4000-8000-000000000003'
        `, [Buffer.alloc(32, 7)]);
      }
      return query(sql, ...args);
    };
    await runMigrations(connection, { log });
    connection.query = query;
    assert.equal(seededHistoricalAuthentication, true);
    const [metadataRows] = await connection.execute(`
      SELECT CAST(metadata_revision AS CHAR) AS metadata_revision,
        CAST(last_intent_sequence AS CHAR) AS last_intent_sequence,
        push_token_status FROM push_devices
    `);
    assert.ok(metadataRows.every((row) =>
      row.metadata_revision === '0' && row.last_intent_sequence === '0' &&
      row.push_token_status === 'unknown'));

    const [systemStateRows] = await connection.execute(`
      SELECT
        singleton_id,
        published_at,
        legacy_cutoff_at,
        legacy_retired_at
      FROM dxsun_system_state
    `);
    assert.deepEqual(systemStateRows, [{
      singleton_id: 1,
      published_at: null,
      legacy_cutoff_at: null,
      legacy_retired_at: null,
    }]);
    await assert.rejects(
      connection.execute(
        'INSERT INTO dxsun_system_state (singleton_id) VALUES (2)'
      )
    );
    await assert.rejects(
      connection.execute(
        `UPDATE dxsun_system_state
         SET published_at = UTC_TIMESTAMP(6)
         WHERE singleton_id = 1`
      )
    );

    const after = await readHistoricalRows(connection);
    assert.deepEqual(after, before);
    const [deviceAuthRows] = await connection.execute(`
      SELECT
        auth_state,
        credential_verifier,
        credential_key_version,
        authenticated_at,
        credential_rotated_at,
        revoked_at,
        pending_verifier,
        pending_key_version,
        pending_rotation_id,
        pending_expires_at,
        last_completed_rotation_id
      FROM push_devices
    `);
    assert.equal(deviceAuthRows.length, 3);
    assert.equal(deviceAuthRows.filter((row) => row.auth_state === 'authenticated').length, 1);
    for (const row of deviceAuthRows) {
      if (row.auth_state === 'authenticated') {
        assert.equal(row.credential_verifier.length, 32);
        assert.equal(row.credential_key_version, 1);
        assert.ok(row.authenticated_at);
        continue;
      }
      assert.equal(row.auth_state, 'legacy');
      for (const [field, value] of Object.entries(row)) {
        if (field !== 'auth_state') {
          assert.equal(value, null, `${field} must stay NULL for legacy rows`);
        }
      }
    }

    const [generationRows] = await connection.execute(`
      SELECT
        id,
        HEX(generation_id) AS generation_hex,
        CAST(revision AS CHAR) AS revision,
        generation_id IS NULL AS is_null
      FROM alarms
      ORDER BY id
    `);
    assert.equal(generationRows.length, 3);
    assert.ok(generationRows.every((row) => row.is_null === 0));
    assert.ok(generationRows.every((row) => row.generation_hex.length === 32));
    assert.equal(
      new Set(generationRows.map((row) => row.generation_hex)).size,
      generationRows.length
    );
    assert.ok(generationRows.every((row) => row.revision === '0'));

    await assert.rejects(
      connection.execute(`
        UPDATE push_devices
        SET auth_state = 'authenticated'
        WHERE installation_id = '00000000-0000-4000-8000-000000000001'
      `)
    );

    const generationsBeforeRerun = generationRows.map(
      (row) => row.generation_hex
    );
    await runMigrations(connection, { log });
    const [rerunRows] = await connection.execute(`
      SELECT HEX(generation_id) AS generation_hex
      FROM alarms
      ORDER BY id
    `);
    assert.deepEqual(
      rerunRows.map((row) => row.generation_hex),
      generationsBeforeRerun
    );

    await connection.execute(
      'DELETE FROM dxsun_schema_migrations WHERE version = ?',
      ['002_alarm_revision_generation']
    );
    await runMigrations(connection, { log });
    const [partialRecoveryRows] = await connection.execute(`
      SELECT
        HEX(generation_id) AS generation_hex,
        CAST(revision AS CHAR) AS revision
      FROM alarms
      ORDER BY id
    `);
    assert.deepEqual(
      partialRecoveryRows.map((row) => row.generation_hex),
      generationsBeforeRerun
    );
    assert.ok(partialRecoveryRows.every((row) => row.revision === '0'));
    await connection.execute(
      'DELETE FROM dxsun_schema_migrations WHERE version = ?',
      ['005_installation_metadata_consistency']
    );
    await runMigrations(connection, { log });
    await assert.rejects(connection.execute(
      `INSERT INTO push_device_invalid_tokens
        (installation_id, slot, invalidated_token_verifier, invalidated_token_key_version)
       VALUES (?, 9, ?, 1)`,
      ['00000000-0000-4000-8000-000000000001', Buffer.alloc(32)]
    ));
    await assert.rejects(connection.execute(
      `INSERT INTO push_device_invalid_tokens
        (installation_id, slot, invalidated_token_verifier, invalidated_token_key_version)
       VALUES (?, 1, ?, 0)`,
      ['00000000-0000-4000-8000-000000000001', Buffer.alloc(32)]
    ));
    await connection.query('CREATE TABLE d42b_instant_probe (id INT PRIMARY KEY) ENGINE=InnoDB');
    try {
      await connection.query(
        'ALTER TABLE d42b_instant_probe ADD COLUMN probe BIGINT UNSIGNED NOT NULL DEFAULT 0, ALGORITHM=INSTANT'
      );
    } finally {
      await connection.query('DROP TABLE d42b_instant_probe');
    }

    const [migrationRows] = await connection.execute(
      'SELECT version FROM dxsun_schema_migrations ORDER BY version'
    );
    assert.deepEqual(
      migrationRows.map((row) => row.version),
      [
        '001_installation_auth_fields',
        '002_alarm_revision_generation',
        '003_push_device_auth_state_check',
        '004_legacy_retirement_state',
        '005_installation_metadata_consistency',
      ]
    );

    await connection.query('DELETE FROM push_devices');
  } finally {
    await connection.end();
  }
});
