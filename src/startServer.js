const path = require('node:path');

const envFile = process.argv[2] || '.env';
process.env.DOTENV_CONFIG_PATH =
  path.resolve(__dirname, '..', envFile);

require('./server');
