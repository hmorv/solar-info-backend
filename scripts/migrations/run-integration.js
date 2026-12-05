const { spawnSync } = require('node:child_process');

const commands = [
  ['scripts/migrations/migration.integration.test.js'],
  ['src/controllers/alarmsController.integration.test.js'],
];

for (const files of commands) {
  const result = spawnSync(
    process.execPath,
    ['--test', ...files],
    { stdio: 'inherit' }
  );
  if (result.error) {
    console.error(`Unable to run integration suite: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.exit(result.status || 1);
  }
}
