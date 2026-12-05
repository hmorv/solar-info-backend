const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const loaderPath = path.join(__dirname, 'loadEnv.js');
const dbConfigPath = path.join(__dirname, 'db.js');

function cleanEnvironment() {
  const env = { ...process.env };
  for (const key of [
    'DB_HOST',
    'DB_USER',
    'DB_NAME',
    'DB_PASSWORD',
    'DOTENV_CONFIG_PATH',
  ]) {
    delete env[key];
  }
  return env;
}

test('environment is loaded from the configured absolute path before DB config', (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dxsun-env-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const envFile = path.join(tempDir, 'isolated.env');
  fs.writeFileSync(
    envFile,
    'DB_HOST=integration.invalid\nDB_USER=test-user\nDB_NAME=test-db\nDB_PASSWORD=synthetic-test-value\n',
    'utf8'
  );

  const script = [
    `const envPath = require(${JSON.stringify(loaderPath)});`,
    `const { dbConfig, assertDatabaseConfig } = require(${JSON.stringify(dbConfigPath)});`,
    'assertDatabaseConfig();',
    'process.stdout.write(JSON.stringify({',
    'envPath,',
    "hostIsFixture: dbConfig.host === 'integration.invalid',",
    "userIsFixture: dbConfig.user === 'test-user',",
    "databaseIsFixture: dbConfig.database === 'test-db',",
    "passwordIsFixture: dbConfig.password === 'synthetic-test-value'",
    '}));',
  ].join('');
  const env = cleanEnvironment();
  env.DOTENV_CONFIG_PATH = envFile;
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: os.tmpdir(),
    env,
    encoding: 'utf8',
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    envPath: envFile,
    hostIsFixture: true,
    userIsFixture: true,
    databaseIsFixture: true,
    passwordIsFixture: true,
  });
});

test('default and relative environment paths resolve from backend root, not cwd', () => {
  const script = `process.stdout.write(require(${JSON.stringify(loaderPath)}))`;
  const env = cleanEnvironment();
  const defaultResult = spawnSync(process.execPath, ['-e', script], {
    cwd: os.tmpdir(),
    env,
    encoding: 'utf8',
  });
  assert.equal(defaultResult.status, 0, defaultResult.stderr);
  assert.equal(
    defaultResult.stdout,
    path.resolve(__dirname, '../..', '.env')
  );

  env.DOTENV_CONFIG_PATH = '.env.relative-test';
  const relativeResult = spawnSync(process.execPath, ['-e', script], {
    cwd: os.tmpdir(),
    env,
    encoding: 'utf8',
  });
  assert.equal(relativeResult.status, 0, relativeResult.stderr);
  assert.equal(
    relativeResult.stdout,
    path.resolve(__dirname, '../..', '.env.relative-test')
  );
});

test('missing DB password reports a clear message without exposing a value', (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dxsun-env-missing-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const envFile = path.join(tempDir, 'incomplete.env');
  fs.writeFileSync(envFile, 'DB_HOST=integration.invalid\n', 'utf8');

  const script = [
    `require(${JSON.stringify(loaderPath)});`,
    `const { assertDatabaseConfig } = require(${JSON.stringify(dbConfigPath)});`,
    'try { assertDatabaseConfig(); }',
    'catch (error) { process.stdout.write(error.message); }',
  ].join('');
  const env = cleanEnvironment();
  env.DOTENV_CONFIG_PATH = envFile;
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: os.tmpdir(),
    env,
    encoding: 'utf8',
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    'DB_PASSWORD is not configured for the backend'
  );
});
