const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');

const { parseKeyring } = require('./keyring');

function encodedKey() {
  return randomBytes(32).toString('base64url');
}

test('keyring accepts an active and older version without exposing key material', () => {
  const active = encodedKey();
  const older = encodedKey();
  const parsed = parseKeyring({
    keysValue: `1:${older},2:${active}`,
    activeVersionValue: '2',
  });

  assert.equal(parsed.configured, true);
  assert.equal(parsed.activeVersion, 2);
  assert.equal(parsed.keys.size, 2);
  assert.equal(parsed.keys.get(2).length, 32);
});

test('keyring is unconfigured only when both variables are absent', () => {
  assert.deepEqual(
    parseKeyring({ keysValue: undefined, activeVersionValue: undefined }),
    {
      configured: false,
      activeVersion: null,
      keys: new Map(),
    }
  );
});

test('keyring rejects missing active keys, duplicate versions, and weak keys', () => {
  const key = encodedKey();
  const invalidCases = [
    { keysValue: `1:${key}`, activeVersionValue: '2' },
    { keysValue: `1:${key},1:${encodedKey()}`, activeVersionValue: '1' },
    {
      keysValue: `1:${Buffer.alloc(32, 0).toString('base64url')}`,
      activeVersionValue: '1',
    },
    { keysValue: `1:${key}=`, activeVersionValue: '1' },
  ];

  for (const value of invalidCases) {
    assert.throws(() => parseKeyring(value), /Invalid HMAC keyring/);
  }
});
