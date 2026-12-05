const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { parseKeyring } = require('./keyring');
const {
  compareRetainedToken, readTokenKeyring, tokenVerifier,
} = require('./tokenVerifier');

const installationId = '12345678-1234-4234-8234-123456789abc';

test('versioned token verifiers reject retained candidates and missing keys', () => {
  const key1 = randomBytes(32);
  const key2 = randomBytes(32);
  const keyring = parseKeyring({
    keysValue: `1:${key1.toString('base64url')},2:${key2.toString('base64url')}`,
    activeVersionValue: '2',
  });
  const history = [
    { invalidated_token_key_version: 1, invalidated_token_verifier: tokenVerifier(key1, installationId, 'Token-A') },
    { invalidated_token_key_version: 2, invalidated_token_verifier: tokenVerifier(key2, installationId, 'Token-B') },
  ];
  assert.deepEqual(compareRetainedToken(keyring, installationId, 'Token-A', history), { available: true, matches: true });
  assert.deepEqual(compareRetainedToken(keyring, installationId, 'Token-B', history), { available: true, matches: true });
  assert.deepEqual(compareRetainedToken(keyring, installationId, 'token-a', history), { available: true, matches: false });
  assert.deepEqual(compareRetainedToken(keyring, '12345678-1234-4234-8234-123456789abd', 'Token-A', history), { available: true, matches: false });
  keyring.keys.delete(1);
  assert.deepEqual(compareRetainedToken(keyring, installationId, 'Token-B', history), { available: false, matches: false });
});

test('token keyring fails closed on invalid config or credential key reuse', () => {
  const key = randomBytes(32).toString('base64url');
  const credentials = parseKeyring({ keysValue: `1:${key}`, activeVersionValue: '1' });
  assert.equal(readTokenKeyring({
    DXSUN_FCM_TOKEN_HMAC_KEYS: `1:${key}`,
    DXSUN_FCM_TOKEN_HMAC_ACTIVE_VERSION: '1',
  }, credentials).configured, false);
  assert.equal(readTokenKeyring({
    DXSUN_FCM_TOKEN_HMAC_KEYS: 'not-a-key',
    DXSUN_FCM_TOKEN_HMAC_ACTIVE_VERSION: '1',
  }, credentials).configured, false);
});
