const test = require('node:test');
const assert = require('node:assert/strict');

const {
  compareCondition,
  conditionIdentity,
  isValidThreshold,
  normalizeThreshold,
  parseXray,
} = require('./alarmRules');

test('parameter and numeric thresholds reject invalid JSON values', () => {
  for (const value of [
    null,
    undefined,
    '',
    '   ',
    true,
    false,
    [],
    {},
    NaN,
    Infinity,
    -Infinity,
    'not-a-number',
    '1e999',
  ]) {
    assert.equal(isValidThreshold('solarflux', value), false);
  }
});

test('numeric normalization preserves scientific notation and exact identity', () => {
  assert.equal(normalizeThreshold('solar_flux', '1e-31'), '1e-31');
  assert.equal(normalizeThreshold('xray', 'm1.00'), 'M1.00');
  assert.equal(isValidThreshold('xray', `M1.${'0'.repeat(31)}`), false);
  assert.equal(
    conditionIdentity('kIndex', 'greater', '5.00'),
    conditionIdentity('K-INDEX', 'greater', 5)
  );
  assert.equal(
    conditionIdentity('magneticfield', 'greater', '-0.0'),
    conditionIdentity('magnetic-field', 'greater', '0')
  );
  assert.equal(
    isValidThreshold('magneticfield', '-12.5'),
    true
  );
});

test('parameter-specific ranges enforce A-index decimals and integer K-index requirements', () => {
  assert.equal(isValidThreshold('kindex', 0), true);
  assert.equal(isValidThreshold('kindex', '9.0'), true);
  assert.equal(isValidThreshold('kindex', 10), false);
  assert.equal(isValidThreshold('kindex', 2.5), false);
  assert.equal(isValidThreshold('aindex', '12e1'), true);
  for (const value of ['0', '1', '5.5', '5.50', '10', '99']) {
    assert.equal(isValidThreshold('aindex', value), true);
  }
  assert.equal(isValidThreshold('aindex', '-1'), false);
  assert.equal(isValidThreshold('aindex', Infinity), false);
  assert.equal(isValidThreshold('aindex', null), false);
  assert.equal(isValidThreshold('aindex', '1.2'), true);
  assert.equal(isValidThreshold('sunspots', -1), false);
  assert.equal(isValidThreshold('sunspots', '1.2'), false);
  assert.equal(isValidThreshold('solarwind', -0.1), false);
  assert.equal(isValidThreshold('heliumline', -0.1), true);
  assert.equal(
    conditionIdentity('aindex', 'greater', '5.5'),
    conditionIdentity('aindex', 'greater', '5.50')
  );
  assert.equal(compareCondition('aindex', 'greater', 5, '5.5'), 'NO_MATCH');
  assert.equal(compareCondition('aindex', 'greater', 6, '5.5'), 'MATCH');
  assert.equal(compareCondition('aindex', 'less', 5, '5.5'), 'MATCH');
  assert.equal(compareCondition('aindex', 'less', 6, '5.5'), 'NO_MATCH');
});

test('X-ray thresholds require positive magnitudes while historical zero remains evaluable', () => {
  assert.equal(parseXray('m1.00').normalized, 'M1');
  assert.equal(parseXray('X10').normalized, 'X10');
  assert.equal(parseXray('M'), null);
  assert.equal(parseXray('Z1'), null);
  assert.equal(parseXray('M-1'), null);
  assert.equal(parseXray('XNaN'), null);
  for (const value of ['A0.1', 'B1', 'C1.5', 'M1', 'M10', 'X1', 'X15']) {
    assert.equal(isValidThreshold('xray', value), true, value);
  }
  for (const value of ['A0', 'C0.0', 'M-1', 'X', 'XNaN']) {
    assert.equal(isValidThreshold('xray', value), false, value);
  }

  assert.equal(
    conditionIdentity('xray', 'greater', 'M10'),
    conditionIdentity('xray', 'greater', 'X1')
  );
  assert.equal(
    conditionIdentity('xray', 'greater', 'X1'),
    conditionIdentity('xray', 'greater', 'X1.0')
  );
  assert.equal(
    conditionIdentity('xray', 'less', 'C10'),
    conditionIdentity('xray', 'less', 'M1')
  );
  assert.equal(compareCondition('xray', 'greater', 'X1', 'M10'), 'MATCH');
  assert.equal(compareCondition('xray', 'less', 'C5', 'M1'), 'MATCH');
  assert.equal(compareCondition('xray', 'greater', 'X10', 'X9.9'), 'MATCH');
  assert.equal(compareCondition('xray', 'greater', 'A0.1', 'A0'), 'MATCH');
  assert.equal(compareCondition('xray', 'less', 'A0.1', 'A0'), 'NO_MATCH');
  assert.equal(compareCondition('xray', 'greater', 'invalid', 'M1'), 'UNKNOWN');
});

test('numeric comparisons are inclusive and unknown data is not a mismatch', () => {
  assert.equal(compareCondition('kindex', 'greater', '5', '5.0'), 'MATCH');
  assert.equal(compareCondition('kindex', 'less', 5, 5), 'MATCH');
  assert.equal(compareCondition('magneticfield', 'less', -3, -2), 'MATCH');
  assert.equal(compareCondition('solarflux', 'greater', null, 100), 'UNKNOWN');
  assert.equal(compareCondition('solarflux', 'greater', ' ', 100), 'UNKNOWN');
  assert.equal(compareCondition('solarflux', 'greater', Infinity, 100), 'UNKNOWN');
  assert.equal(compareCondition('kindex', 'greater', 10, 5), 'UNKNOWN');
  assert.equal(compareCondition('solarwind', 'greater', -1, 100), 'UNKNOWN');
  assert.equal(compareCondition('kindex', 'other', 5, 4), 'UNKNOWN');
});
