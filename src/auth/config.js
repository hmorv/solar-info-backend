const net = require('node:net');
const { readKeyring } = require('./keyring');

function parseBoolean(value, fallback, name) {
  if (value === undefined || value === '') {
    return fallback;
  }
  if (value === 'true') {
    return true;
  }
  if (value === 'false') {
    return false;
  }
  throw new Error(`Invalid ${name} configuration`);
}

function parsePositiveInteger(value, fallback, name, maximum = 1000000) {
  if (value === undefined || value === '') {
    return fallback;
  }
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error(`Invalid ${name} configuration`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) {
    throw new Error(`Invalid ${name} configuration`);
  }
  return parsed;
}

function isValidProxyAddress(value) {
  const [address, prefixText, ...extra] = value.split('/');
  if (extra.length > 0) {
    return false;
  }
  const version = net.isIP(address);
  if (!version) {
    return false;
  }
  if (prefixText === undefined) {
    return true;
  }
  if (!/^(0|[1-9]\d{0,2})$/.test(prefixText)) {
    return false;
  }
  const prefix = Number(prefixText);
  return prefix <= (version === 4 ? 32 : 128);
}

function parseTrustedProxies(value = '') {
  if (value === '') {
    return false;
  }
  const addresses = value.split(',').map((item) => item.trim());
  if (
    addresses.some((item) => !item || !isValidProxyAddress(item)) ||
    new Set(addresses).size !== addresses.length
  ) {
    throw new Error('Invalid DXSUN_TRUSTED_PROXIES configuration');
  }
  return addresses;
}

function readAuthConfiguration(environment = process.env) {
  const keyring = readKeyring(environment);
  const registrationEnabled = parseBoolean(
    environment.DXSUN_AUTH_REGISTRATION_ENABLED,
    false,
    'DXSUN_AUTH_REGISTRATION_ENABLED'
  );
  if (registrationEnabled && !keyring.configured) {
    throw new Error('Invalid HMAC keyring configuration');
  }
  const rateLimits = {
    registration: {
      max: parsePositiveInteger(
        environment.DXSUN_RATE_LIMIT_REGISTRATION_MAX,
        20,
        'DXSUN_RATE_LIMIT_REGISTRATION_MAX'
      ),
      windowMs: parsePositiveInteger(
        environment.DXSUN_RATE_LIMIT_REGISTRATION_WINDOW_MS,
        15 * 60 * 1000,
        'DXSUN_RATE_LIMIT_REGISTRATION_WINDOW_MS'
      ),
    },
    authentication: {
      max: parsePositiveInteger(
        environment.DXSUN_RATE_LIMIT_AUTH_MAX,
        100,
        'DXSUN_RATE_LIMIT_AUTH_MAX'
      ),
      windowMs: parsePositiveInteger(
        environment.DXSUN_RATE_LIMIT_AUTH_WINDOW_MS,
        15 * 60 * 1000,
        'DXSUN_RATE_LIMIT_AUTH_WINDOW_MS'
      ),
    },
    rotation: {
      max: parsePositiveInteger(
        environment.DXSUN_RATE_LIMIT_ROTATION_MAX,
        5,
        'DXSUN_RATE_LIMIT_ROTATION_MAX'
      ),
      windowMs: parsePositiveInteger(
        environment.DXSUN_RATE_LIMIT_ROTATION_WINDOW_MS,
        60 * 60 * 1000,
        'DXSUN_RATE_LIMIT_ROTATION_WINDOW_MS'
      ),
    },
    writes: {
      max: parsePositiveInteger(
        environment.DXSUN_RATE_LIMIT_WRITES_MAX,
        60,
        'DXSUN_RATE_LIMIT_WRITES_MAX'
      ),
      windowMs: parsePositiveInteger(
        environment.DXSUN_RATE_LIMIT_WRITES_WINDOW_MS,
        60 * 1000,
        'DXSUN_RATE_LIMIT_WRITES_WINDOW_MS'
      ),
    },
  };
  return {
    keyring,
    registrationEnabled,
    rateLimits,
    trustedProxies: parseTrustedProxies(
      environment.DXSUN_TRUSTED_PROXIES
    ),
  };
}

module.exports = {
  isValidProxyAddress,
  parseBoolean,
  parsePositiveInteger,
  parseTrustedProxies,
  readAuthConfiguration,
};
