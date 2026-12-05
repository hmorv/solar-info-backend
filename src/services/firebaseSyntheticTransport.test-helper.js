const https = require('node:https');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');

function createSyntheticMessaging(response) {
  const originalRequest = https.request;
  let requests = 0;
  https.request = (options, callback) => {
    if (options.hostname !== 'fcm.googleapis.com') {
      throw new Error('Unexpected synthetic transport destination');
    }
    requests += 1;
    const request = new EventEmitter();
    request.setTimeout = (_timeout, onTimeout) => { request.timeoutCallback = onTimeout; };
    request.destroy = () => { request.destroyed = true; };
    request.end = () => process.nextTick(() => {
      if (response.networkError) {
        request.emit('error', Object.assign(new Error('synthetic network error'), {
          code: response.networkError,
        }));
      } else if (response.timeout) {
        request.timeoutCallback();
      } else {
        const incoming = Readable.from([Buffer.from(JSON.stringify(response.body))]);
        incoming.statusCode = response.status;
        incoming.headers = { 'content-type': 'application/json' };
        callback(incoming);
      }
    });
    return request;
  };
  const app = initializeApp({
    projectId: 'synthetic-project',
    credential: {
      getAccessToken: async () => ({ access_token: 'synthetic-access-token', expires_in: 3600 }),
    },
  }, `synthetic-${randomUUID()}`);
  const messaging = getMessaging(app);
  messaging.messagingRequestHandler.httpClient.retry = null;
  return {
    messaging,
    get requests() { return requests; },
    async close() {
      https.request = originalRequest;
      await deleteApp(app);
    },
  };
}

function syntheticFcmResponse(status, fcmCode, details) {
  const error = { status, message: 'synthetic response' };
  if (fcmCode) {
    error.details = [{
      '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError',
      errorCode: fcmCode,
    }];
  } else if (details) {
    error.details = details;
  }
  const httpStatus = {
    NOT_FOUND: 404,
    INVALID_ARGUMENT: 400,
    PERMISSION_DENIED: 403,
    UNAUTHENTICATED: 401,
    RESOURCE_EXHAUSTED: 429,
    UNAVAILABLE: 503,
    INTERNAL: 500,
    UNKNOWN: 500,
  }[status];
  return { status: httpStatus, body: { error } };
}

module.exports = { createSyntheticMessaging, syntheticFcmResponse };
