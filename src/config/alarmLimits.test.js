const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const modulePath = path.join(__dirname, 'alarmLimits.js');

function loadWith(value) {
  const env = { ...process.env };
  if (value === undefined) {
    delete env.MAX_ALARMS_PER_DEVICE;
  } else {
    env.MAX_ALARMS_PER_DEVICE = value;
  }

  return spawnSync(
    process.execPath,
    ['-e', `process.stdout.write(String(require(${JSON.stringify(modulePath)}).MAX_ALARMS_PER_DEVICE))`],
    { encoding: 'utf8', env }
  );
}

test('alarm limit defaults to 20 and accepts positive integer overrides', () => {
  assert.equal(loadWith(undefined).stdout, '20');
  assert.equal(loadWith('7').stdout, '7');
});

test('invalid alarm limit configuration fails during module initialization', () => {
  for (const value of ['0', '-1', '1.5', '20x', ' 20', '9007199254740992']) {
    const result = loadWith(value);
    assert.notEqual(result.status, 0, `expected ${value} to fail`);
    assert.match(result.stderr, /MAX_ALARMS_PER_DEVICE/);
  }
});
