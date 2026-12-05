const crypto = require('node:crypto');
const { parseKeyring } = require('./keyring');

const DOMAIN = Buffer.from('DXSUN/FCM-INVALID/v1\0', 'ascii');

function readTokenKeyring(environment = process.env, credentialKeyring) {
  try {
    const keyring = parseKeyring({
      keysValue: environment.DXSUN_FCM_TOKEN_HMAC_KEYS,
      activeVersionValue: environment.DXSUN_FCM_TOKEN_HMAC_ACTIVE_VERSION,
    });
    if (credentialKeyring && credentialKeyring.keys) {
      for (const tokenKey of keyring.keys.values()) {
        for (const credentialKey of credentialKeyring.keys.values()) {
          if (crypto.timingSafeEqual(tokenKey, credentialKey)) {
            throw new Error('Invalid token verifier configuration');
          }
        }
      }
    }
    return keyring;
  } catch {
    return { configured: false, activeVersion: null, keys: new Map() };
  }
}

function tokenVerifier(key, installationId, token) {
  const tokenBytes = Buffer.from(token, 'utf8');
  if (tokenBytes.toString('utf8') !== token) {
    throw new TypeError('Invalid token encoding');
  }
  const length = Buffer.alloc(4);
  length.writeUInt32BE(tokenBytes.length);
  return crypto.createHmac('sha256', key)
    .update(DOMAIN)
    .update(Buffer.from(installationId.replace(/-/g, ''), 'hex'))
    .update(length)
    .update(tokenBytes)
    .digest();
}

function compareRetainedToken(keyring, installationId, token, rows) {
  if (!keyring || !keyring.configured ||
    !keyring.keys.has(keyring.activeVersion)) {
    return { available: false, matches: false };
  }
  let matches = false;
  for (const row of rows) {
    const key = keyring.keys.get(Number(row.invalidated_token_key_version));
    if (!key || !Buffer.isBuffer(row.invalidated_token_verifier) ||
      row.invalidated_token_verifier.length !== 32) {
      return { available: false, matches: false };
    }
    const candidate = tokenVerifier(key, installationId, token);
    matches = crypto.timingSafeEqual(candidate, row.invalidated_token_verifier) || matches;
  }
  return { available: true, matches };
}

async function tokenKeyringReady(connection, keyring) {
  if (!keyring || !keyring.configured || !keyring.keys.has(keyring.activeVersion)) {
    return false;
  }
  const [versions] = await connection.execute(`
    SELECT DISTINCT invalidated_token_key_version
    FROM push_device_invalid_tokens
  `);
  return versions.every((row) => keyring.keys.has(Number(row.invalidated_token_key_version)));
}

module.exports = {
  compareRetainedToken, readTokenKeyring, tokenKeyringReady, tokenVerifier,
};
