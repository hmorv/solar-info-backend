const path = require('node:path');
const dotenv = require('dotenv');

const backendRoot = path.resolve(__dirname, '../..');
const requestedPath = process.env.DOTENV_CONFIG_PATH;
const envPath = requestedPath
  ? path.isAbsolute(requestedPath)
    ? requestedPath
    : path.resolve(backendRoot, requestedPath)
  : path.join(backendRoot, '.env');

const result = dotenv.config({ path: envPath });
if (result.error && result.error.code !== 'ENOENT') {
  throw new Error(
    `Unable to load environment configuration (${result.error.code || 'error'})`
  );
}

module.exports = envPath;
