require('./config/loadEnv');

const logger = require('./config/logger');
const { createApplication } = require('./app');
const { verifyPrivateSchema, verifyTokenKeyring } = require('./config/privateSchema');
const { readTokenKeyring } = require('./auth/tokenVerifier');
const {
  parseTrustedProxies,
  readAuthConfiguration,
} = require('./auth/config');

const DEFAULT_RATE_LIMITS = {
  registration: { max: 20, windowMs: 15 * 60 * 1000 },
  authentication: { max: 30, windowMs: 15 * 60 * 1000 },
  rotation: { max: 5, windowMs: 60 * 60 * 1000 },
  writes: { max: 60, windowMs: 60 * 1000 },
};

const trustedProxies = parseTrustedProxies(
  process.env.DXSUN_TRUSTED_PROXIES || ''
);
let configuration;
try {
  configuration = readAuthConfiguration(process.env);
} catch (error) {
  logger.error('Private authentication disabled by invalid configuration', {
    code: 'AUTH_CONFIGURATION_INVALID',
  });
  configuration = {
    keyring: { configured: false, activeVersion: null, keys: new Map() },
    registrationEnabled: false,
    rateLimits: DEFAULT_RATE_LIMITS,
    trustedProxies,
  };
}
configuration.tokenKeyring = readTokenKeyring(process.env, configuration.keyring);
if (!configuration.tokenKeyring.configured) {
  logger.warn('Authenticated push token verification unavailable', {
    code: 'TOKEN_VERIFIER_UNAVAILABLE',
  });
}

const schemaState = { ready: false };
const app = createApplication({
  configuration,
  logger,
  schemaReady: () => schemaState.ready,
});
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';

const server = app.listen(PORT, HOST, () => {
  logger.info('Solar API server started', {
    host: HOST,
    port: PORT,
  });
});

verifyPrivateSchema().then((result) => {
  schemaState.ready = result.ready;
  if (!result.ready) {
    logger.error('Private API disabled by schema preflight', {
      code: result.code,
    });
  }
}).catch(() => {
  schemaState.ready = false;
  logger.error('Private API disabled by schema preflight', {
    code: 'PRIVATE_SCHEMA_UNAVAILABLE',
  });
});

verifyTokenKeyring(configuration.tokenKeyring).then((ready) => {
  if (!ready) {
    logger.warn('Authenticated push token keyring preflight failed', {
      code: 'TOKEN_VERIFIER_UNAVAILABLE',
    });
  }
}).catch(() => {
  logger.warn('Authenticated push token keyring preflight failed', {
    code: 'TOKEN_VERIFIER_UNAVAILABLE',
  });
});

module.exports = server;
