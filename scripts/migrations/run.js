const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const mysql = require('mysql2/promise');
const { dbConfig } = require('../../src/config/db');

const MIGRATIONS_DIRECTORY = __dirname;
const MIGRATION_LOCK_NAME = 'dxsun-schema-migrations';

function splitStatements(source) {
  return source
    .split(';')
    .map((statement) => statement
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .trim())
    .filter(Boolean);
}

function normalizeSql(source) {
  return source
    .replace(/`/g, '')
    .replace(/\s+/g, '')
    .replace(/[()]/g, '')
    .toLowerCase();
}

async function ensureMigrationLedger(connection) {
  await connection.query(`
    CREATE TABLE IF NOT EXISTS dxsun_schema_migrations (
      version VARCHAR(128) NOT NULL,
      checksum CHAR(64) NOT NULL,
      applied_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
      PRIMARY KEY (version)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}

async function assertBaseSchema(connection) {
  const [tables] = await connection.execute(`
    SELECT TABLE_NAME, ENGINE
    FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME IN ('push_devices', 'alarms')
  `);
  const engines = new Map(
    tables.map((row) => [row.TABLE_NAME, row.ENGINE])
  );
  for (const table of ['push_devices', 'alarms']) {
    if (engines.get(table) !== 'InnoDB') {
      throw new Error(
        `Migration preflight requires existing InnoDB table ${table}`
      );
    }
  }

  await verifyColumns(connection, 'push_devices', [
    'installation_id',
    'push_token',
    'platform',
    'language',
    'notifications_enabled',
    'last_seen_at',
  ]);
  await verifyColumns(connection, 'alarms', [
    'id',
    'installation_id',
    'parameter',
    'condition_type',
    'threshold_value',
    'enabled',
    'last_state',
    'last_triggered_at',
    'created_at',
    'updated_at',
  ]);
}

async function ensureCheckConstraint(connection, statement) {
  const match = statement.match(
    /ADD\s+CONSTRAINT\s+`([^`]+)`\s+CHECK\s*\(([\s\S]*)\)\s*$/i
  );
  if (!match) {
    return false;
  }

  const [, name, expectedClause] = match;
  const [constraints] = await connection.execute(
    `
      SELECT cc.CHECK_CLAUSE AS check_clause
      FROM information_schema.CHECK_CONSTRAINTS cc
      WHERE cc.CONSTRAINT_SCHEMA = DATABASE()
        AND cc.CONSTRAINT_NAME = ?
    `,
    [name]
  );
  if (constraints.length) {
    if (
      normalizeSql(constraints[0].check_clause) !==
      normalizeSql(expectedClause)
    ) {
      throw new Error(
        `Existing constraint ${name} does not match the migration`
      );
    }
    return true;
  }

  await connection.query(statement);
  return true;
}

async function verifyColumns(connection, table, columns) {
  const [rows] = await connection.execute(
    `
      SELECT COLUMN_NAME
      FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = ?
    `,
    [table]
  );
  const found = new Set(rows.map((row) => row.COLUMN_NAME));
  const missing = columns.filter((column) => !found.has(column));
  if (missing.length) {
    throw new Error(
      `Schema verification failed for ${table}; missing columns: ${missing.join(', ')}`
    );
  }
}

async function verifyColumnDefinitions(connection, table, definitions) {
  const [rows] = await connection.execute(
    `
      SELECT
        COLUMN_NAME,
        DATA_TYPE,
        COLUMN_TYPE,
        CHARACTER_MAXIMUM_LENGTH,
        DATETIME_PRECISION,
        IS_NULLABLE,
        COLUMN_DEFAULT
      FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = ?
    `,
    [table]
  );
  const columns = new Map(rows.map((row) => [row.COLUMN_NAME, row]));
  for (const [name, expected] of Object.entries(definitions)) {
    const column = columns.get(name);
    if (!column) {
      throw new Error(`Schema verification failed: ${table}.${name} is missing`);
    }

    const actualDefault = column.COLUMN_DEFAULT === null
      ? null
      : String(column.COLUMN_DEFAULT).replace(/^['"]|['"]$/g, '');
    if (
      column.DATA_TYPE !== expected.dataType ||
      column.IS_NULLABLE !== expected.nullable ||
      (
        expected.length !== undefined &&
        Number(column.CHARACTER_MAXIMUM_LENGTH) !== expected.length
      ) ||
      (
        expected.precision !== undefined &&
        Number(column.DATETIME_PRECISION) !== expected.precision
      ) ||
      (
        expected.unsigned !== undefined &&
        String(column.COLUMN_TYPE).toLowerCase().includes('unsigned') !==
          expected.unsigned
      ) ||
      (
        expected.default !== undefined &&
        actualDefault !== expected.default
      )
    ) {
      throw new Error(
        `Schema verification failed: ${table}.${name} has an unexpected definition`
      );
    }
  }
}

async function verifyAlarmGeneration(connection) {
  const [generationState] = await connection.execute(`
    SELECT
      COUNT(*) AS row_count,
      SUM(generation_id IS NULL) AS null_count,
      COUNT(DISTINCT generation_id) AS distinct_count
    FROM alarms
  `);
  const state = generationState[0];
  if (
    Number(state.null_count || 0) !== 0 ||
    Number(state.distinct_count) !== Number(state.row_count)
  ) {
    throw new Error(
      'Schema verification failed: alarm generations are null or duplicated'
    );
  }

  const [indexes] = await connection.execute(
    `
      SELECT
        NON_UNIQUE,
        GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS column_names
      FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'alarms'
        AND INDEX_NAME = 'uq_alarms_generation_id'
      GROUP BY NON_UNIQUE
    `
  );
  if (
    indexes.length !== 1 ||
    Number(indexes[0].NON_UNIQUE) !== 0 ||
    indexes[0].column_names !== 'generation_id'
  ) {
    throw new Error('Schema verification failed: generation unique index missing');
  }
}

async function verifyAuthStateCheck(connection) {
  const [checks] = await connection.execute(
    `
      SELECT CHECK_CLAUSE AS check_clause
      FROM information_schema.CHECK_CONSTRAINTS
      WHERE CONSTRAINT_SCHEMA = DATABASE()
        AND CONSTRAINT_NAME = 'chk_push_devices_auth_state'
    `
  );
  if (!checks.length) {
    throw new Error('Schema verification failed: auth-state CHECK missing');
  }
  const source = await fs.readFile(
    path.join(MIGRATIONS_DIRECTORY, '003_push_device_auth_state_check.sql'),
    'utf8'
  );
  const [, expectedClause] = splitStatements(source)[0].match(
    /CHECK\s*\(([\s\S]*)\)\s*$/i
  );
  if (
    normalizeSql(checks[0].check_clause) !==
    normalizeSql(expectedClause)
  ) {
    throw new Error(
      'Schema verification failed: auth-state CHECK does not match the migration'
    );
  }
}

async function verifyLegacyRetirementState(connection) {
  const [tables] = await connection.execute(`
    SELECT ENGINE
    FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'dxsun_system_state'
  `);
  if (tables.length !== 1 || tables[0].ENGINE !== 'InnoDB') {
    throw new Error(
      'Schema verification failed: legacy state table must use InnoDB'
    );
  }

  await verifyColumnDefinitions(connection, 'dxsun_system_state', {
    singleton_id: {
      dataType: 'tinyint',
      nullable: 'NO',
      unsigned: true,
      default: '1',
    },
    published_at: {
      dataType: 'datetime',
      nullable: 'YES',
      precision: 6,
    },
    legacy_cutoff_at: {
      dataType: 'datetime',
      nullable: 'YES',
      precision: 6,
    },
    legacy_retired_at: {
      dataType: 'datetime',
      nullable: 'YES',
      precision: 6,
    },
    updated_at: {
      dataType: 'datetime',
      nullable: 'NO',
      precision: 6,
    },
  });

  const expectedChecks = new Map([
    [
      'chk_dxsun_system_state_singleton',
      'singleton_id = 1',
    ],
    [
      'chk_dxsun_system_state_publication',
      `(
        published_at IS NULL AND legacy_cutoff_at IS NULL
      ) OR (
        published_at IS NOT NULL
        AND legacy_cutoff_at IS NOT NULL
        AND legacy_cutoff_at >= published_at
      )`,
    ],
  ]);
  const [checks] = await connection.execute(`
    SELECT CONSTRAINT_NAME, CHECK_CLAUSE AS check_clause
    FROM information_schema.CHECK_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND CONSTRAINT_NAME IN (
        'chk_dxsun_system_state_singleton',
        'chk_dxsun_system_state_publication'
      )
  `);
  if (checks.length !== expectedChecks.size) {
    throw new Error(
      'Schema verification failed: legacy state checks are missing'
    );
  }
  for (const check of checks) {
    const expected = expectedChecks.get(check.CONSTRAINT_NAME);
    if (
      !expected ||
      normalizeSql(check.check_clause) !== normalizeSql(expected)
    ) {
      throw new Error(
        `Schema verification failed: ${check.CONSTRAINT_NAME} is unexpected`
      );
    }
  }

  const [primaryKeys] = await connection.execute(`
    SELECT
      NON_UNIQUE,
      GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS column_names
    FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'dxsun_system_state'
      AND INDEX_NAME = 'PRIMARY'
    GROUP BY NON_UNIQUE
  `);
  if (
    primaryKeys.length !== 1 ||
    Number(primaryKeys[0].NON_UNIQUE) !== 0 ||
    primaryKeys[0].column_names !== 'singleton_id'
  ) {
    throw new Error(
      'Schema verification failed: legacy state singleton key is invalid'
    );
  }

  const [stateRows] = await connection.execute(`
    SELECT singleton_id
    FROM dxsun_system_state
    WHERE singleton_id = 1
  `);
  if (stateRows.length !== 1) {
    throw new Error(
      'Schema verification failed: legacy state singleton row is missing'
    );
  }
}

async function verifyMetadataSchema(connection) {
  await verifyColumnDefinitions(connection, 'push_devices', {
    metadata_revision: {
      dataType: 'bigint', nullable: 'NO', unsigned: true, default: '0',
    },
    last_intent_sequence: {
      dataType: 'bigint', nullable: 'NO', unsigned: true, default: '0',
    },
    push_token_status: {
      dataType: 'varchar', nullable: 'NO', length: 16, default: 'unknown',
    },
  });
  await verifyColumnDefinitions(connection, 'push_device_invalid_tokens', {
    installation_id: { dataType: 'char', nullable: 'NO', length: 36 },
    slot: { dataType: 'tinyint', nullable: 'NO', unsigned: true },
    invalidated_token_verifier: { dataType: 'binary', nullable: 'NO', length: 32 },
    invalidated_token_key_version: {
      dataType: 'smallint', nullable: 'NO', unsigned: true,
    },
  });
  const [tables] = await connection.execute(`
    SELECT TABLE_NAME, ENGINE FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME IN ('push_devices', 'push_device_invalid_tokens')
  `);
  if (tables.length !== 2 || tables.some((row) => row.ENGINE !== 'InnoDB')) {
    throw new Error('Schema verification failed: metadata tables must use InnoDB');
  }
  const [columns] = await connection.execute(`
    SELECT TABLE_NAME, CHARACTER_SET_NAME, COLLATION_NAME
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'installation_id'
      AND TABLE_NAME IN ('push_devices', 'push_device_invalid_tokens')
  `);
  if (columns.length !== 2 ||
    columns[0].CHARACTER_SET_NAME !== columns[1].CHARACTER_SET_NAME ||
    columns[0].COLLATION_NAME !== columns[1].COLLATION_NAME) {
    throw new Error('Schema verification failed: metadata foreign key collation');
  }
  const [indexes] = await connection.execute(`
    SELECT NON_UNIQUE, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS column_names
    FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'push_device_invalid_tokens'
      AND INDEX_NAME = 'PRIMARY'
    GROUP BY NON_UNIQUE
  `);
  if (indexes.length !== 1 || Number(indexes[0].NON_UNIQUE) !== 0 ||
    indexes[0].column_names !== 'installation_id,slot') {
    throw new Error('Schema verification failed: metadata primary key');
  }
  const [versionIndexes] = await connection.execute(`
    SELECT GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS column_names
    FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'push_device_invalid_tokens'
      AND INDEX_NAME = 'idx_invalid_tokens_key_version'
    GROUP BY INDEX_NAME
  `);
  if (versionIndexes.length !== 1 ||
    versionIndexes[0].column_names !== 'invalidated_token_key_version') {
    throw new Error('Schema verification failed: metadata key version index');
  }
  const [foreignKeys] = await connection.execute(`
    SELECT k.COLUMN_NAME, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME,
      r.UPDATE_RULE, r.DELETE_RULE
    FROM information_schema.KEY_COLUMN_USAGE k
    JOIN information_schema.REFERENTIAL_CONSTRAINTS r
      ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA
      AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
      AND r.TABLE_NAME = k.TABLE_NAME
    WHERE k.CONSTRAINT_SCHEMA = DATABASE()
      AND k.TABLE_NAME = 'push_device_invalid_tokens'
      AND k.CONSTRAINT_NAME = 'fk_invalid_tokens_installation'
  `);
  if (foreignKeys.length !== 1 || foreignKeys[0].COLUMN_NAME !== 'installation_id' ||
    foreignKeys[0].REFERENCED_TABLE_NAME !== 'push_devices' ||
    foreignKeys[0].REFERENCED_COLUMN_NAME !== 'installation_id' ||
    foreignKeys[0].UPDATE_RULE !== 'CASCADE' || foreignKeys[0].DELETE_RULE !== 'CASCADE') {
    throw new Error('Schema verification failed: metadata foreign key');
  }
  const [checks] = await connection.execute(`
    SELECT CONSTRAINT_NAME, CHECK_CLAUSE
    FROM information_schema.CHECK_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND CONSTRAINT_NAME IN ('chk_push_devices_token_status',
        'chk_invalid_tokens_slot', 'chk_invalid_tokens_key_version')
  `);
  const expected = new Map([
    ['chk_push_devices_token_status', "`push_token_status` IN ('unknown', 'none', 'present', 'invalidated')"],
    ['chk_invalid_tokens_slot', '`slot` BETWEEN 1 AND 8'],
    ['chk_invalid_tokens_key_version', '`invalidated_token_key_version` BETWEEN 1 AND 65535'],
  ]);
  if (checks.length !== expected.size || checks.some((row) =>
    !expected.has(row.CONSTRAINT_NAME) ||
    normalizeSql(row.CHECK_CLAUSE) !== normalizeSql(expected.get(row.CONSTRAINT_NAME)))) {
    throw new Error('Schema verification failed: metadata checks');
  }
}

async function verifyMigration(connection, version) {
  if (version === '001_installation_auth_fields') {
    await verifyColumnDefinitions(connection, 'push_devices', {
      auth_state: {
        dataType: 'varchar',
        nullable: 'NO',
        length: 16,
        default: 'legacy',
      },
      credential_verifier: {
        dataType: 'binary',
        nullable: 'YES',
        length: 32,
      },
      credential_key_version: {
        dataType: 'smallint',
        nullable: 'YES',
        unsigned: true,
      },
      authenticated_at: {
        dataType: 'datetime',
        nullable: 'YES',
        precision: 6,
      },
      credential_rotated_at: {
        dataType: 'datetime',
        nullable: 'YES',
        precision: 6,
      },
      revoked_at: {
        dataType: 'datetime',
        nullable: 'YES',
        precision: 6,
      },
      pending_verifier: {
        dataType: 'binary',
        nullable: 'YES',
        length: 32,
      },
      pending_key_version: {
        dataType: 'smallint',
        nullable: 'YES',
        unsigned: true,
      },
      pending_rotation_id: {
        dataType: 'binary',
        nullable: 'YES',
        length: 16,
      },
      pending_expires_at: {
        dataType: 'datetime',
        nullable: 'YES',
        precision: 6,
      },
      last_completed_rotation_id: {
        dataType: 'binary',
        nullable: 'YES',
        length: 16,
      },
    });
  } else if (version === '002_alarm_revision_generation') {
    await verifyColumnDefinitions(connection, 'alarms', {
      revision: {
        dataType: 'bigint',
        nullable: 'NO',
        unsigned: true,
        default: '0',
      },
      generation_id: {
        dataType: 'binary',
        nullable: 'NO',
        length: 16,
      },
    });
    await verifyAlarmGeneration(connection);
  } else if (version === '003_push_device_auth_state_check') {
    await verifyAuthStateCheck(connection);
  } else if (version === '004_legacy_retirement_state') {
    await verifyLegacyRetirementState(connection);
  } else if (version === '005_installation_metadata_consistency') {
    await verifyMetadataSchema(connection);
  }
}

async function verifySchema(connection) {
  await verifyMigration(connection, '001_installation_auth_fields');
  await verifyMigration(connection, '002_alarm_revision_generation');
  await verifyMigration(connection, '003_push_device_auth_state_check');
  await verifyMigration(connection, '004_legacy_retirement_state');
  await verifyMigration(connection, '005_installation_metadata_consistency');
}

async function runMigrations(connection, {
  directory = MIGRATIONS_DIRECTORY,
  log = console,
} = {}) {
  await assertBaseSchema(connection);
  await ensureMigrationLedger(connection);
  const [lockRows] = await connection.execute(
    'SELECT GET_LOCK(?, 30) AS acquired',
    [MIGRATION_LOCK_NAME]
  );
  if (Number(lockRows[0].acquired) !== 1) {
    throw new Error('Could not acquire the schema migration lock');
  }

  try {
    const filenames = (await fs.readdir(directory))
      .filter((filename) => /^\d{3}_[a-z0-9_]+\.sql$/.test(filename))
      .sort();

    for (const filename of filenames) {
      const source = await fs.readFile(
        path.join(directory, filename),
        'utf8'
      );
      const checksum = crypto
        .createHash('sha256')
        .update(source)
        .digest('hex');
      const version = filename.replace(/\.sql$/, '');
      const [appliedRows] = await connection.execute(
        'SELECT checksum FROM dxsun_schema_migrations WHERE version = ?',
        [version]
      );

      if (appliedRows.length && appliedRows[0].checksum !== checksum) {
        throw new Error(
          `Applied migration ${version} has changed; refusing to continue`
        );
      }

      if (!appliedRows.length) {
        for (const statement of splitStatements(source)) {
          const startedAt = Date.now();
          const handledCheck = await ensureCheckConstraint(
            connection,
            statement
          );
          if (!handledCheck) {
            await connection.query(statement);
          }
          log.info(
            `${version}: statement completed in ${Date.now() - startedAt} ms`
          );
        }

        await verifyMigration(connection, version);
        await connection.execute(
          `
            INSERT INTO dxsun_schema_migrations (version, checksum)
            VALUES (?, ?)
          `,
          [version, checksum]
        );
        log.info(`${version}: applied`);
      } else {
        await verifyMigration(connection, version);
        log.info(`${version}: already applied`);
      }
    }

    await verifySchema(connection);
  } finally {
    await connection.execute('SELECT RELEASE_LOCK(?)', [MIGRATION_LOCK_NAME]);
  }
}

async function main() {
  if (
    !process.env.DB_NAME ||
    process.env.DXSUN_MIGRATION_CONFIRM_DATABASE !== process.env.DB_NAME
  ) {
    throw new Error(
      'Set DXSUN_MIGRATION_CONFIRM_DATABASE to the exact DB_NAME before applying migrations'
    );
  }

  const connection = await mysql.createConnection(dbConfig);
  try {
    const [identityRows] = await connection.execute(
      'SELECT DATABASE() AS database_name, VERSION() AS server_version, @@SESSION.tx_isolation AS isolation_level'
    );
    const identity = identityRows[0];
    if (identity.database_name !== process.env.DB_NAME) {
      throw new Error('Connected database does not match DB_NAME');
    }
    console.log(
      `Applying schema migrations to ${identity.database_name} on ${identity.server_version}; isolation ${identity.isolation_level}`
    );
    await runMigrations(connection);
  } finally {
    await connection.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Migration failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  runMigrations,
  splitStatements,
  verifySchema,
  verifyMetadataSchema,
};
