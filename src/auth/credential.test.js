const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');

const {
  createCredential,
  createCredentialVerifier,
  parseCredential,
  safeVerifierEqual,
} = require('./credential');

const INSTALLATION_ID = '123e4567-e89b-42d3-a456-426614174000';

test('credentials use canonical UUID v4 and 32-byte unpadded base64url secrets', () => {
  const credential = createCredential(INSTALLATION_ID);
  const parsed = parseCredential(credential.bearer);

  assert.equal(credential.installationId, INSTALLATION_ID);
  assert.match(credential.secret, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(parsed.installationId, INSTALLATION_ID);
  assert.equal(parsed.secret.length, 32);
  assert.equal(parsed.secret.toString('base64url'), credential.secret);
});

test('credential parser rejects non-canonical or ambiguous representations', () => {
  const valid = createCredential(INSTALLATION_ID).bearer;
  const [, id, secret] = valid.split('.');

  for (const invalid of [
    `dxs2.${id}.${secret}`,
    `dxs1.${id.toUpperCase()}.${secret}`,
    `dxs1.${id}.${secret}=`,
    `dxs1.${id}.${secret}.extra`,
    `dxs1.${id}. ${secret}`,
    'dxs1.not-a-uuid.' + secret,
  ]) {
    assert.equal(parseCredential(invalid), null, invalid);
  }
});

test('HMAC verifier binds the installation and credential secret', () => {
  const key = randomBytes(32);
  const credential = createCredential(INSTALLATION_ID);
  const parsed = parseCredential(credential.bearer);
  const verifier = createCredentialVerifier({
    key,
    installationId: parsed.installationId,
    secret: parsed.secret,
  });
  const otherInstallation = createCredentialVerifier({
    key,
    installationId: '123e4567-e89b-42d3-a456-426614174001',
    secret: parsed.secret,
  });
  const otherSecret = createCredentialVerifier({
    key,
    installationId: parsed.installationId,
    secret: randomBytes(32),
  });

  assert.equal(verifier.length, 32);
  assert.equal(safeVerifierEqual(verifier, verifier), true);
  assert.equal(safeVerifierEqual(verifier, otherInstallation), false);
  assert.equal(safeVerifierEqual(verifier, otherSecret), false);
  assert.equal(safeVerifierEqual(verifier, Buffer.alloc(31)), false);
  assert.equal(safeVerifierEqual(verifier, null), false);
});
