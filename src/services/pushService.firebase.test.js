const test = require('node:test');
const assert = require('node:assert/strict');
const { sendAlarmNotification } = require('./pushService');
const { createSyntheticMessaging, syntheticFcmResponse } = require('./firebaseSyntheticTransport.test-helper');

const alarm = { id: 'synthetic', parameter: 'kIndex', condition_type: 'greater', threshold_value: '5' };
const device = { exists: true, notificationsEnabled: true, pushToken: 'synthetic', language: 'en', authState: 'authenticated' };

test('real Firebase SDK classifies synthetic HTTP responses conservatively', async (t) => {
  const cases = [
    ['explicit UNREGISTERED', syntheticFcmResponse('NOT_FOUND', 'UNREGISTERED'), 'invalid-token'],
    ['generic NOT_FOUND', syntheticFcmResponse('NOT_FOUND'), 'failed'],
    ['inconclusive NOT_FOUND', syntheticFcmResponse('NOT_FOUND', null, [{ '@type': 'type.googleapis.com/google.rpc.BadRequest' }]), 'failed'],
    ['INVALID_ARGUMENT', syntheticFcmResponse('INVALID_ARGUMENT'), 'failed'],
    ['INVALID_REGISTRATION_TOKEN', syntheticFcmResponse('INVALID_ARGUMENT', 'INVALID_REGISTRATION_TOKEN'), 'failed'],
    ['legacy InvalidRegistration', syntheticFcmResponse('INVALID_ARGUMENT', 'InvalidRegistration'), 'failed'],
    ['SENDER_ID_MISMATCH', syntheticFcmResponse('PERMISSION_DENIED', 'SENDER_ID_MISMATCH'), 'failed'],
    ['PERMISSION_DENIED', syntheticFcmResponse('PERMISSION_DENIED'), 'failed'],
    ['UNAUTHENTICATED', syntheticFcmResponse('UNAUTHENTICATED'), 'failed'],
    ['QUOTA_EXCEEDED', syntheticFcmResponse('RESOURCE_EXHAUSTED', 'QUOTA_EXCEEDED'), 'failed'],
    ['UNAVAILABLE', syntheticFcmResponse('UNAVAILABLE'), 'failed'],
    ['INTERNAL', syntheticFcmResponse('INTERNAL'), 'failed'],
    ['THIRD_PARTY_AUTH_ERROR', syntheticFcmResponse('UNAUTHENTICATED', 'THIRD_PARTY_AUTH_ERROR'), 'failed'],
    ['unknown error', syntheticFcmResponse('UNKNOWN', 'SYNTHETIC_UNKNOWN'), 'failed'],
    ['network error', { networkError: 'ECONNREFUSED' }, 'failed'],
    ['timeout', { timeout: true }, 'failed'],
  ];
  for (const [name, response, expected] of cases) {
    await t.test(name, async () => {
      const fixture = createSyntheticMessaging(response);
      try {
        let captured;
        const result = await sendAlarmNotification(alarm, 6, device, () => ({
          send: async (message) => {
            try {
              return await fixture.messaging.send(message);
            } catch (error) {
              captured = error;
              throw error;
            }
          },
        }));
        assert.deepEqual(result, { status: expected });
        assert.equal(fixture.requests, 1);
        if (name === 'explicit UNREGISTERED') {
          assert.equal(captured.code, 'messaging/registration-token-not-registered');
          assert.equal(captured.httpResponse.status, 404);
          assert.equal(captured.httpResponse.data.error.details[0].errorCode, 'UNREGISTERED');
        }
        if (name === 'generic NOT_FOUND') {
          assert.equal(captured.code, 'messaging/registration-token-not-registered');
          assert.equal(captured.httpResponse.data.error.details, undefined);
        }
      } finally {
        await fixture.close();
      }
    });
  }
});
