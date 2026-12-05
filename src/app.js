const { randomUUID } = require('node:crypto');
const express = require('express');
const morgan = require('morgan');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');

const loggerDefault = require('./config/logger');
const solarRoutes = require('./routes/solar');
const ionosphereRoutes = require('./routes/ionosphere');
const { createPushRouter } = require('./routes/push');
const { createAlarmsRouter } = require('./routes/alarms');
const { createV2Router } = require('./routes/v2');
const { createPushController } = require('./controllers/pushController');
const { createAlarmsController } = require('./controllers/alarmsController');

function getSafeRequestPath(req) {
  const path = req.originalUrl.split('?')[0];
  if (
    path === '/api/alarms/limits' ||
    path === '/health' ||
    path === '/api/v2/installations' ||
    path === '/api/v2/installations/me' ||
    path === '/api/v2/installations/me/rotate' ||
    path === '/api/v2/installations/me/revoke' ||
    path === '/api/v2/alarms'
  ) {
    return path;
  }
  if (/^\/api\/alarms\/[^/]+\/?$/.test(path)) {
    return '/api/alarms/:id';
  }
  if (/^\/api\/v2\/alarms\/[^/]+\/?$/.test(path)) {
    return '/api/v2/alarms/:id';
  }
  if (path.startsWith('/api/v2/')) {
    return '/api/v2/:route';
  }
  if (path.startsWith('/api/')) {
    return '/api/:route';
  }
  return path === '/' ? '/' : '/:route';
}

function safeErrorCode(code) {
  return typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code)
    ? code
    : 'UNCLASSIFIED';
}

function createApplication({
  configuration,
  logger = loggerDefault,
  acquireConnection,
  legacyStateReader,
  schemaReady = false,
} = {}) {
  if (!configuration) {
    throw new TypeError('Application configuration is required');
  }
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', configuration.trustedProxies);

  app.use((req, res, next) => {
    req.requestId = randomUUID();
    res.setHeader('X-Request-ID', req.requestId);
    next();
  });
  app.use(helmet());
  app.use(cors());
  app.use(express.json({ limit: '100kb' }));
  app.use(
    morgan(
      (tokens, req, res) => JSON.stringify({
        requestId: req.requestId,
        remoteAddr: tokens['remote-addr'](req, res),
        date: tokens.date(req, res, 'iso'),
        method: tokens.method(req, res),
        path: getSafeRequestPath(req),
        status: Number(tokens.status(req, res)),
        contentLength: tokens.res(req, res, 'content-length'),
      }),
      {
        stream: {
          write: (message) => logger.info('HTTP request', JSON.parse(message)),
        },
      }
    )
  );

  const globalLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => res.status(429).json({
      error: 'Too many requests',
      code: 'RATE_LIMITED',
    }),
  });
  const connectionProvider = acquireConnection;
  const alarmsController = createAlarmsController({
    getConnection: connectionProvider,
    legacyStateReader,
  });
  const pushController = createPushController({
    getConnection: connectionProvider,
    legacyStateReader,
  });

  app.get('/health', (req, res) => res.json({ ok: true }));
  app.use('/api', globalLimiter);
  app.use('/api/solar', solarRoutes);
  app.use('/api/ionosphere', ionosphereRoutes);
  app.use('/api/push', createPushRouter(pushController));
  app.use('/api/alarms', createAlarmsRouter(alarmsController));
  app.use(
    '/api/v2',
    (req, res, next) => {
      const isReady = typeof schemaReady === 'function'
        ? schemaReady()
        : schemaReady;
      if (!isReady) {
        return res.status(503).json({
          error: 'Private API schema is unavailable',
          code: 'PRIVATE_SCHEMA_UNAVAILABLE',
        });
      }
      return next();
    },
    createV2Router({
      keyring: configuration.keyring,
      tokenKeyring: configuration.tokenKeyring,
      registrationEnabled: configuration.registrationEnabled,
      rateLimits: configuration.rateLimits,
      acquireConnection: connectionProvider,
    })
  );

  app.use((req, res) => {
    res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' });
  });

  app.use((error, req, res, next) => {
    if (res.headersSent) {
      return next(error);
    }
    const requestId = req.requestId || null;
    if (error.type === 'entity.parse.failed') {
      return res.status(400).json({
        error: 'Invalid JSON request body',
        code: 'INVALID_REQUEST',
      });
    }
    if (error.type === 'entity.too.large') {
      return res.status(413).json({
        error: 'Request body is too large',
        code: 'REQUEST_TOO_LARGE',
      });
    }
    const status = error.code === 'LEGACY_STATE_UNAVAILABLE'
      ? 503
      : 500;
    const code = error.code === 'LEGACY_STATE_UNAVAILABLE'
      ? 'LEGACY_STATE_UNAVAILABLE'
      : 'INTERNAL_ERROR';
    logger.error('HTTP request failed', {
      requestId,
      code: safeErrorCode(error.code),
    });
    return res.status(status).json({
      error: status === 503
        ? 'Legacy access state is unavailable'
        : 'Internal server error',
      code,
      requestId,
    });
  });

  return app;
}

module.exports = {
  createApplication,
  getSafeRequestPath,
};
