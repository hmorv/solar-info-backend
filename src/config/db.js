require('./loadEnv');

const dbConfig = {
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER || 'dxsun',
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME || 'dxsun',
};

function assertDatabaseConfig() {
  if (dbConfig.password === undefined) {
    throw new Error(
      'DB_PASSWORD is not configured for the backend'
    );
  }
}

module.exports = {
  dbConfig,
  assertDatabaseConfig,
};
