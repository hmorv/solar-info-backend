const express = require('express');
const { createAuthenticationMiddleware } = require('../auth/middleware');
const { createRateLimiters } = require('../auth/rateLimits');
const {
  createInstallationsV2Controller,
} = require('../controllers/installationsV2Controller');
const { createAlarmsController } = require('../controllers/alarmsController');

const INSTALLATION_CREATE_FIELDS = new Set([
  'platform',
  'language',
  'notificationsEnabled',
  'pushToken',
]);
const INSTALLATION_PATCH_FIELDS = new Set([
  'expectedRevision',
  'intentSequence',
  'language',
  'notificationsEnabled',
  'pushToken',
]);
const ALARM_CREATE_FIELDS = new Set([
  'id',
  'parameter',
  'condition',
  'value',
  'enabled',
]);
const ALARM_PATCH_FIELDS = new Set([
  'parameter',
  'condition',
  'value',
  'enabled',
]);

function invalidRequest(res) {
  return res.status(400).json({
    error: 'Invalid request',
    code: 'INVALID_REQUEST',
  });
}

function allowBodyFields(allowedFields) {
  return function validateBodyFields(req, res, next) {
    const body = req.body;
    if (
      body === null ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      !Object.keys(body).every((field) => allowedFields.has(field))
    ) {
      return invalidRequest(res);
    }
    return next();
  };
}

function rejectQueryFields(req, res, next) {
  if (Object.keys(req.query).length > 0) {
    return invalidRequest(res);
  }
  return next();
}

function rejectBody(req, res, next) {
  if (req.body !== undefined) {
    return invalidRequest(res);
  }
  return next();
}

function createV2Router({
  keyring,
  tokenKeyring,
  registrationEnabled,
  rateLimits,
  acquireConnection,
} = {}) {
  const router = express.Router();
  const limiters = createRateLimiters(rateLimits);
  const authenticate = createAuthenticationMiddleware({
    keyring,
    acquireConnection,
  });
  const authenticateRotation = createAuthenticationMiddleware({
    keyring,
    acquireConnection,
    allowPending: true,
  });
  const installations = createInstallationsV2Controller({
    keyring,
    tokenKeyring,
    registrationEnabled,
    acquireConnection,
  });
  const alarms = createAlarmsController({ getConnection: acquireConnection });

  router.post(
    '/installations',
    limiters.registration,
    rejectQueryFields,
    allowBodyFields(INSTALLATION_CREATE_FIELDS),
    installations.register
  );
  router.get(
    '/installations/me',
    limiters.authenticationAttempts,
    authenticate,
    rejectQueryFields,
    installations.getMe
  );
  router.patch(
    '/installations/me',
    limiters.authenticationAttempts,
    rejectQueryFields,
    allowBodyFields(INSTALLATION_PATCH_FIELDS),
    installations.validatePatch,
    authenticate,
    limiters.writesPerInstallation,
    installations.patchMe
  );
  router.post(
    '/installations/me/rotate',
    limiters.rotationAttempts,
    limiters.authenticationAttempts,
    authenticateRotation,
    limiters.rotationPerInstallation,
    rejectQueryFields,
    allowBodyFields(new Set(['rotationId', 'newCredential'])),
    installations.rotate
  );
  router.post(
    '/installations/me/revoke',
    limiters.authenticationAttempts,
    authenticate,
    limiters.writesPerInstallation,
    rejectQueryFields,
    rejectBody,
    installations.revoke
  );

  router.get(
    '/alarms',
    limiters.authenticationAttempts,
    authenticate,
    rejectQueryFields,
    alarms.getAlarmsByInstallation
  );
  router.post(
    '/alarms',
    limiters.authenticationAttempts,
    authenticate,
    limiters.writesPerInstallation,
    rejectQueryFields,
    allowBodyFields(ALARM_CREATE_FIELDS),
    alarms.createAlarm
  );
  router.patch(
    '/alarms/:id',
    limiters.authenticationAttempts,
    authenticate,
    limiters.writesPerInstallation,
    rejectQueryFields,
    allowBodyFields(ALARM_PATCH_FIELDS),
    alarms.updateAlarm
  );
  router.delete(
    '/alarms/:id',
    limiters.authenticationAttempts,
    authenticate,
    limiters.writesPerInstallation,
    rejectQueryFields,
    (req, res, next) => {
      if (req.body && Object.keys(req.body).length) {
        return invalidRequest(res);
      }
      return next();
    },
    alarms.deleteAlarm
  );

  return router;
}

module.exports = {
  allowBodyFields,
  createV2Router,
  rejectBody,
  rejectQueryFields,
};
