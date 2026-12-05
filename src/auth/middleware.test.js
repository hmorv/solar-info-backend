const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');

const {
  createCredential,
  createCredentialVerifier,
} = require('./credential');
const {
  createAuthenticationMiddleware,
  getAuthenticationContext,
  matchesCurrentCredential,
} = require('./middleware');

const INSTALLATION_ID = '123e4567-e89b-42d3-a456-426614174000';

function request(authorization) {
  return {
    headers: authorization === undefined
      ? {}
      : { authorization },
    get(name) {
      return this.headers[name];
    },
  };
}

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

function keyring() {
  return {
    configured: true,
    activeVersion: 1,
    keys: new Map([[1, randomBytes(32)]]),
  };
}

test('middleware authenticates a valid bearer without serializing its context', async () => {
  const ring = keyring();
  const credential = createCredential(INSTALLATION_ID);
  const parsed = require('./credential').parseCredential(credential.bearer);
  const verifier = createCredentialVerifier({
    key: ring.keys.get(1),
    installationId: INSTALLATION_ID,
    secret: parsed.secret,
  });
  const req = request(`Bearer ${credential.bearer}`);
  const res = response();
  let continued = false;
  const middleware = createAuthenticationMiddleware({
    keyring: ring,
    acquireConnection: async () => ({
      async execute() {
        return [[{
          installation_id: INSTALLATION_ID,
          auth_state: 'authenticated',
          credential_verifier: verifier,
          credential_key_version: 1,
        }]];
      },
      async end() {},
    }),
  });

  await middleware(req, res, () => {
    continued = true;
  });

  assert.equal(continued, true);
  assert.equal(getAuthenticationContext(req).installationId, INSTALLATION_ID);
  assert.equal(
    Object.keys(req).some((key) => /secret|verifier|credential/i.test(key)),
    false
  );
  assert.equal(JSON.stringify(req).includes('presentedVerifier'), false);
  assert.equal(
    matchesCurrentCredential({
      auth_state: 'authenticated',
      credential_key_version: 1,
      credential_verifier: verifier,
    }, getAuthenticationContext(req)),
    true
  );
});

test('missing, malformed, unknown, and revoked credentials use stable responses', async () => {
  const ring = keyring();
  const credential = createCredential(INSTALLATION_ID);
  let revoked = true;
  const middleware = createAuthenticationMiddleware({
    keyring: ring,
    acquireConnection: async () => ({
      async execute() {
        return [revoked ? [{
          auth_state: 'revoked',
          credential_verifier: null,
          credential_key_version: null,
        }] : []];
      },
      async end() {},
    }),
  });

  const missing = response();
  await middleware(request(), missing, () => assert.fail('must not continue'));
  assert.equal(missing.statusCode, 401);
  assert.equal(missing.body.code, 'AUTH_REQUIRED');

  const malformed = response();
  await middleware(
    request('Bearer dxs1.bad.bad'),
    malformed,
    () => assert.fail('must not continue')
  );
  assert.equal(malformed.statusCode, 401);
  assert.equal(malformed.body.code, 'INVALID_CREDENTIAL');

  revoked = false;
  const unknown = response();
  await middleware(
    request(`Bearer ${createCredential().bearer}`),
    unknown,
    () => assert.fail('must not continue')
  );
  assert.deepEqual(unknown.body, malformed.body);

  revoked = true;
  const revokedResponse = response();
  await middleware(
    request(`Bearer ${credential.bearer}`),
    revokedResponse,
    () => assert.fail('must not continue')
  );
  assert.deepEqual(revokedResponse.body, unknown.body);
});

test('database failures propagate instead of becoming invalid-credential responses', async () => {
  const expected = new Error('database unavailable');
  const middleware = createAuthenticationMiddleware({
    keyring: keyring(),
    acquireConnection: async () => {
      throw expected;
    },
  });
  const res = response();
  let received;

  await middleware(
    request(`Bearer ${createCredential(INSTALLATION_ID).bearer}`),
    res,
    (error) => { received = error; }
  );

  assert.equal(received, expected);
  assert.equal(res.statusCode, 200);
});

test('missing HMAC configuration disables private authentication explicitly', async () => {
  const middleware = createAuthenticationMiddleware({
    keyring: { configured: false, keys: new Map() },
  });
  const res = response();

  await middleware(
    request(`Bearer ${createCredential(INSTALLATION_ID).bearer}`),
    res,
    () => assert.fail('must not continue')
  );

  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, 'AUTH_UNAVAILABLE');
});
