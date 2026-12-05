const rateLimit = require('express-rate-limit');
const { getAuthenticationContext } = require('./requestContext');

function limitedResponse(req, res) {
  return res.status(429).json({
    error: 'Too many requests',
    code: 'RATE_LIMITED',
  });
}

function createRateLimiters(configuration) {
  const common = {
    standardHeaders: true,
    legacyHeaders: false,
    handler: limitedResponse,
  };
  return {
    registration: rateLimit({
      ...common,
      windowMs: configuration.registration.windowMs,
      limit: configuration.registration.max,
    }),
    authenticationAttempts: rateLimit({
      ...common,
      windowMs: configuration.authentication.windowMs,
      limit: configuration.authentication.max,
      skipSuccessfulRequests: true,
    }),
    rotationAttempts: rateLimit({
      ...common,
      windowMs: configuration.rotation.windowMs,
      limit: configuration.rotation.max,
      skipSuccessfulRequests: true,
    }),
    rotationPerInstallation: rateLimit({
      ...common,
      windowMs: configuration.rotation.windowMs,
      limit: configuration.rotation.max,
      keyGenerator: (req) => {
        const context = getAuthenticationContext(req);
        return context ? context.installationId : req.ip;
      },
    }),
    writesPerInstallation: rateLimit({
      ...common,
      windowMs: configuration.writes.windowMs,
      limit: configuration.writes.max,
      keyGenerator: (req) => {
        const context = getAuthenticationContext(req);
        return context ? context.installationId : req.ip;
      },
    }),
  };
}

module.exports = {
  createRateLimiters,
};
