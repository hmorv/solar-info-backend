const test = require('node:test');
const assert = require('node:assert/strict');

const { registerDevice } = require('./pushController');

async function submit(body) {
  const res = {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  await registerDevice(
    { body },
    res,
    (error) => {
      throw error;
    }
  );
  return res;
}

test('device registration rejects installation IDs that do not fit CHAR(36)', async () => {
  const result = await submit({
    installationId: 'i'.repeat(37),
  });
  assert.equal(result.statusCode, 400);
  assert.equal(result.body.error, 'Invalid installationId');
  assert.equal(result.body.code, 'INVALID_INSTALLATION_ID');
});

test('device registration rejects malformed IDs and tokens that exceed the schema', async () => {
  const paddedId = await submit({
    installationId: ' installation-id ',
  });
  assert.equal(paddedId.body.code, 'INVALID_INSTALLATION_ID');

  const longToken = await submit({
    installationId: 'installation-id',
    pushToken: 't'.repeat(513),
  });
  assert.equal(longToken.statusCode, 400);
  assert.equal(longToken.body.code, 'INVALID_PUSH_TOKEN');
});
