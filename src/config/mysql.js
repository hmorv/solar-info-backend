// Inicialización de la conexión a la base de datos MySQL
const mysql = require('mysql2/promise');
const {
  dbConfig,
  assertDatabaseConfig,
} = require('./db');

async function getConnection(options = {}) {
  assertDatabaseConfig();
  return await mysql.createConnection({
    ...dbConfig,
    ...options,
  });
}

module.exports = { getConnection };
