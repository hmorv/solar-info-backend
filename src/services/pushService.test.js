const test = require('node:test');
const assert = require('node:assert/strict');
const { sendAlarmNotification } = require('./pushService');

const alarm = { id: 'synthetic', parameter: 'kIndex', condition_type: 'greater', threshold_value: '5' };
const device = { exists: true, notificationsEnabled: true, pushToken: 'synthetic', language: 'en', authState: 'authenticated' };

test('authenticated token invalidation requires explicit FCM evidence', async () => {
  for (const [code, status] of [
    ['messaging/registration-token-not-registered', 'failed'],
    ['messaging/invalid-registration-token', 'failed'],
    ['messaging/invalid-argument', 'failed'],
    ['messaging/server-unavailable', 'failed'],
    ['messaging/message-rate-exceeded', 'failed'],
    ['messaging/authentication-error', 'failed'],
  ]) {
    const result = await sendAlarmNotification(alarm, 6, device, () => ({
      send: async () => { throw Object.assign(new Error('synthetic sensitive text'), { code }); },
    }));
    assert.deepEqual(result, { status });
  }
});

test('Firebase initialization failures are sanitized', async () => {
  const result = await sendAlarmNotification(alarm, 6, device, () => {
    throw new Error('synthetic sensitive initialization text');
  });
  assert.deepEqual(result, { status: 'failed' });
});

test('legacy keeps both historical invalid-token codes', async () => {
  for (const code of [
    'messaging/registration-token-not-registered',
    'messaging/invalid-registration-token',
  ]) {
    const result = await sendAlarmNotification(alarm, 6, { ...device, authState: 'legacy' }, () => ({
      send: async () => { throw { code }; },
    }));
    assert.deepEqual(result, { status: 'invalid-token' });
  }
});
