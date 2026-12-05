const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');

const {
  parseBoolean,
  parsePositiveInteger,
  parseTrustedProxies,
  readAuthConfiguration,
} = require('./config');

function envWithKeyring() {
  return {
    DXSUN_HMAC_ACTIVE_VERSION: '1',
    DXSUN_HMAC_KEYS: `1:${randomBytes(32).toString('base64url')}`,
    DXSUN_AUTH_REGISTRATION_ENABLED: 'true',
  };
}

test('configuration defaults to no trusted proxies and disabled registration', () => {
  const config = readAuthConfiguration({});
  assert.equal(config.registrationEnabled, false);
  assert.equal(config.keyring.configured, false);
  assert.equal(config.trustedProxies, false);
  assert.equal(config.rateLimits.registration.max, 20);
});

test('trusted proxies accept only explicit IPs and CIDRs', () => {
  assert.deepEqual(
    parseTrustedProxies('127.0.0.1,10.0.0.0/8,2001:db8::1/64'),
    ['127.0.0.1', '10.0.0.0/8', '2001:db8::1/64']
  );
  assert.throws(() => parseTrustedProxies('true'), /TRUSTED_PROXIES/);
  assert.throws(
    () => parseTrustedProxies('127.0.0.1,127.0.0.1'),
    /TRUSTED_PROXIES/
  );
});

test('config rejects invalid booleans, limits, and incomplete keyrings', () => {
  assert.throws(() => parseBoolean('yes', false, 'TEST'), /TEST/);
  assert.throws(() => parsePositiveInteger('0', 5, 'TEST'), /TEST/);
  assert.throws(() => parsePositiveInteger('1.5', 5, 'TEST'), /TEST/);

  const env = envWithKeyring();
  env.DXSUN_RATE_LIMIT_WRITES_MAX = 'many';
  assert.throws(() => readAuthConfiguration(env), /WRITES_MAX/);
});
