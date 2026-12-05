const test = require('node:test');
const assert = require('node:assert/strict');

const {
  decideLegacyAvailability,
  readLegacyAvailability,
} = require('./legacyRetirement');

test('legacy state allows requests until cutoff and denies after retirement', () => {
  assert.deepEqual(
    decideLegacyAvailability({
      retired: false,
      publishedAt: null,
      cutoffAt: null,
      retiredAt: null,
    }),
    { allowed: true }
  );
  assert.deepEqual(
    decideLegacyAvailability({ retired: true }),
    { allowed: false, status: 410, code: 'LEGACY_API_DISABLED' }
  );
});

test('missing or unavailable persistent state fails closed', async () => {
  await assert.rejects(
    readLegacyAvailability({
      async execute() {
        return [[], []];
      },
    }),
    (error) => error.code === 'LEGACY_STATE_UNAVAILABLE'
  );
  await assert.rejects(
    readLegacyAvailability({
      async execute() {
        const error = new Error('table absent');
        error.code = 'ER_NO_SUCH_TABLE';
        throw error;
      },
    }),
    (error) => error.code === 'LEGACY_STATE_UNAVAILABLE'
  );
});
