const ENV_KEYS = 'DXSUN_HMAC_KEYS';
const ENV_ACTIVE_VERSION = 'DXSUN_HMAC_ACTIVE_VERSION';

function keyEntropyIsPlausible(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    return false;
  }
  const counts = new Map();
  for (const byte of key) {
    counts.set(byte, (counts.get(byte) || 0) + 1);
  }
  if (counts.size < 16) {
    return false;
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const probability = count / key.length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy >= 3.5;
}

function parseKeyring({ keysValue, activeVersionValue }) {
  if (
    (keysValue === undefined || keysValue === '') &&
    (activeVersionValue === undefined || activeVersionValue === '')
  ) {
    return {
      configured: false,
      activeVersion: null,
      keys: new Map(),
    };
  }
  if (
    typeof keysValue !== 'string' ||
    typeof activeVersionValue !== 'string' ||
    !/^[1-9]\d{0,4}$/.test(activeVersionValue)
  ) {
    throw new Error('Invalid HMAC keyring configuration');
  }

  const activeVersion = Number(activeVersionValue);
  if (activeVersion > 65535) {
    throw new Error('Invalid HMAC keyring configuration');
  }
  const keys = new Map();
  const entries = keysValue.split(',');
  if (!entries.length || entries.some((entry) => !entry.trim())) {
    throw new Error('Invalid HMAC keyring configuration');
  }

  for (const rawEntry of entries) {
    const entry = rawEntry.trim();
    const separator = entry.indexOf(':');
    if (separator <= 0 || separator !== entry.lastIndexOf(':')) {
      throw new Error('Invalid HMAC keyring configuration');
    }
    const versionText = entry.slice(0, separator);
    const encodedKey = entry.slice(separator + 1);
    if (!/^[1-9]\d{0,4}$/.test(versionText)) {
      throw new Error('Invalid HMAC keyring configuration');
    }
    const version = Number(versionText);
    if (version > 65535 || keys.has(version)) {
      throw new Error('Invalid HMAC keyring configuration');
    }
    if (!/^[A-Za-z0-9_-]{43}$/.test(encodedKey)) {
      throw new Error('Invalid HMAC keyring configuration');
    }
    const key = Buffer.from(encodedKey, 'base64url');
    if (
      key.toString('base64url') !== encodedKey ||
      !keyEntropyIsPlausible(key)
    ) {
      throw new Error('Invalid HMAC keyring configuration');
    }
    keys.set(version, key);
  }

  if (!keys.has(activeVersion)) {
    throw new Error('Invalid HMAC keyring configuration');
  }
  return {
    configured: true,
    activeVersion,
    keys,
  };
}

function readKeyring(environment = process.env) {
  return parseKeyring({
    keysValue: environment[ENV_KEYS],
    activeVersionValue: environment[ENV_ACTIVE_VERSION],
  });
}

module.exports = {
  ENV_ACTIVE_VERSION,
  ENV_KEYS,
  keyEntropyIsPlausible,
  parseKeyring,
  readKeyring,
};
