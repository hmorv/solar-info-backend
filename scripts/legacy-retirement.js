require('../src/config/loadEnv');

const mysql = require('mysql2/promise');
const {
  dbConfig,
  assertDatabaseConfig,
} = require('../src/config/db');
const {
  initializePublicationWindow,
  retireLegacyEarly,
} = require('../src/auth/legacyRetirement');

async function main() {
  const action = process.argv[2];
  if (!['initialize', 'retire-early'].includes(action)) {
    throw new Error(
      'Usage: node scripts/legacy-retirement.js <initialize|retire-early>'
    );
  }
  assertDatabaseConfig();
  if (
    process.env.DXSUN_LEGACY_STATE_CONFIRM_DATABASE !== dbConfig.database
  ) {
    throw new Error(
      'Set DXSUN_LEGACY_STATE_CONFIRM_DATABASE to the exact DB_NAME'
    );
  }

  if (
    action === 'initialize' &&
    !process.env.DXSUN_PUBLICATION_AT_UTC
  ) {
    throw new Error(
      'DXSUN_PUBLICATION_AT_UTC is required for initialization'
    );
  }

  const connection = await mysql.createConnection(dbConfig);
  try {
    const [identityRows] = await connection.execute(
      'SELECT DATABASE() AS database_name'
    );
    if (identityRows[0].database_name !== dbConfig.database) {
      throw new Error('Connected database does not match DB_NAME');
    }

    if (action === 'initialize') {
      const result = await initializePublicationWindow(
        connection,
        process.env.DXSUN_PUBLICATION_AT_UTC
      );
      console.log(result.initialized
        ? 'Legacy publication window initialized'
        : 'Legacy publication window already matches');
      return;
    }

    const result = await retireLegacyEarly(connection);
    console.log(result.changed
      ? 'Legacy access retired'
      : 'Legacy access was already retired');
  } finally {
    await connection.end();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
