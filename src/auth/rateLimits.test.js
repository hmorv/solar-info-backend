const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const { createRateLimiters } = require('./rateLimits');
const { setAuthenticationContext } = require('./requestContext');
const { createApplication } = require('../app');

async function startApi(t) {
  const app = express();
  const limits = createRateLimiters({
    registration: { max: 2, windowMs: 60000 },
    authentication: { max: 2, windowMs: 60000 },
    rotation: { max: 2, windowMs: 60000 },
    writes: { max: 2, windowMs: 60000 },
  });
  const authenticate = (req, res, next) => {
    setAuthenticationContext(req, { installationId: req.get('x-test-installation') });
    next();
  };
  const respond = (req, res) => res.status(req.query.fail ? 400 : 200).end();
  app.post('/registration', limits.registration, respond);
  app.post('/auth', limits.authenticationAttempts, respond);
  app.post('/rotation-ip', limits.rotationAttempts, respond);
  app.post('/rotation-installation', authenticate, limits.rotationPerInstallation, respond);
  app.post('/writes', authenticate, limits.writesPerInstallation, respond);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) =>
    server.close((error) => error ? reject(error) : resolve())));
  return async (path, installationId = 'installation-a') => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: 'POST',
      headers: { 'x-test-installation': installationId },
    });
    return response.status;
  };
}

test('IP attempt limiters discount successful responses; registration does not', async (t) => {
  const request = await startApi(t);
  assert.equal(await request('/registration'), 200);
  assert.equal(await request('/registration'), 200);
  assert.equal(await request('/registration'), 429);

  for (const path of ['/auth', '/rotation-ip']) {
    assert.equal(await request(path), 200);
    assert.equal(await request(path), 200);
    assert.equal(await request(`${path}?fail=1`), 400);
    assert.equal(await request(`${path}?fail=1`), 400);
    assert.equal(await request(path), 429);
  }
});

test('installation limiters count successful and failed requests separately per installation', async (t) => {
  const request = await startApi(t);
  for (const path of ['/rotation-installation', '/writes']) {
    assert.equal(await request(path), 200);
    assert.equal(await request(`${path}?fail=1`), 400);
    assert.equal(await request(path), 429);
    assert.equal(await request(path, 'installation-b'), 200);
  }
});

test('global API limit can reject registration before its route limiter', async (t) => {
  const app = createApplication({
    configuration: {
      trustedProxies: false,
      keyring: { configured: false },
      registrationEnabled: false,
      rateLimits: {
        registration: { max: 20, windowMs: 900000 },
        authentication: { max: 100, windowMs: 900000 },
        rotation: { max: 5, windowMs: 3600000 },
        writes: { max: 60, windowMs: 60000 },
      },
    },
    logger: { info() {}, warn() {}, error() {} },
    schemaReady: true,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) =>
    server.close((error) => error ? reject(error) : resolve())));
  const base = `http://127.0.0.1:${server.address().port}`;
  for (let i = 0; i < 60; i += 1) {
    assert.equal((await fetch(`${base}/api/no-such-route`)).status, 404);
  }
  const registration = await fetch(`${base}/api/v2/installations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ platform: 'android' }),
  });
  assert.equal(registration.status, 429);
  assert.equal((await registration.json()).code, 'RATE_LIMITED');
  assert.equal((await fetch(`${base}/health`)).status, 200);
});
