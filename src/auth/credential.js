const {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} = require('node:crypto');

const FORMAT_VERSION = 'dxs1';
const EMPTY_VERIFIER = Buffer.alloc(32);
const CREDENTIAL_DOMAIN = Buffer.from(
  'DXSun installation credential\0',
  'utf8'
);
const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function isCanonicalUuidV4(value) {
  return typeof value === 'string' && UUID_V4_PATTERN.test(value);
}

function decodeSecret(value) {
  if (typeof value !== 'string' || !SECRET_PATTERN.test(value)) {
    return null;
  }
  const decoded = Buffer.from(value, 'base64url');
  if (
    decoded.length !== 32 ||
    decoded.toString('base64url') !== value
  ) {
    return null;
  }
  return decoded;
}

function parseCredential(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const parts = value.split('.');
  if (
    parts.length !== 3 ||
    parts[0] !== FORMAT_VERSION ||
    !isCanonicalUuidV4(parts[1])
  ) {
    return null;
  }
  const secret = decodeSecret(parts[2]);
  if (!secret) {
    return null;
  }
  return {
    formatVersion: FORMAT_VERSION,
    installationId: parts[1],
    secret,
  };
}

function createCredential(installationId = randomUUID()) {
  if (!isCanonicalUuidV4(installationId)) {
    throw new TypeError('installationId must be a canonical UUID v4');
  }
  const secret = randomBytes(32);
  return {
    installationId,
    secret: secret.toString('base64url'),
    bearer: `${FORMAT_VERSION}.${installationId}.${secret.toString('base64url')}`,
  };
}

function createCredentialVerifier({
  key,
  installationId,
  secret,
}) {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new TypeError('HMAC key must contain exactly 32 bytes');
  }
  if (!isCanonicalUuidV4(installationId)) {
    throw new TypeError('installationId must be a canonical UUID v4');
  }
  if (!Buffer.isBuffer(secret) || secret.length !== 32) {
    throw new TypeError('Credential secret must contain exactly 32 bytes');
  }

  const uuidBytes = Buffer.from(
    installationId.replace(/-/g, ''),
    'hex'
  );
  return createHmac('sha256', key)
    .update(CREDENTIAL_DOMAIN)
    .update(Buffer.from([1]))
    .update(uuidBytes)
    .update(secret)
    .digest();
}

function safeVerifierEqual(left, right) {
  const validLeft = Buffer.isBuffer(left) && left.length === 32;
  const validRight = Buffer.isBuffer(right) && right.length === 32;
  const leftBytes = validLeft ? left : EMPTY_VERIFIER;
  const rightBytes = validRight ? right : EMPTY_VERIFIER;
  const equal = timingSafeEqual(leftBytes, rightBytes);
  return validLeft && validRight && equal;
}

module.exports = {
  FORMAT_VERSION,
  createCredential,
  createCredentialVerifier,
  decodeSecret,
  isCanonicalUuidV4,
  parseCredential,
  safeVerifierEqual,
};
