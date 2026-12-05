const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createAlarmEvaluator,
} = require('./alarmEvaluator');

function createFixture({
  alarm = {},
  device = {},
} = {}) {
  const row = {
    id: 'alarm-1',
    installation_id: 'device-1',
    parameter: 'kIndex',
    condition_type: 'greater',
    threshold_value: '5',
    enabled: 1,
    generation_id: Buffer.alloc(16, 1),
    revision: '0',
    last_state: 0,
    last_triggered_at: 'historical-time',
    ...alarm,
  };
  const deviceRow = {
    auth_state: 'legacy',
    push_token: 'token-old',
    notifications_enabled: 1,
    language: 'es',
    ...device,
  };
  const writes = [];

  const connection = {
    async execute(sql, values = []) {
      const query = sql.replace(/\s+/g, ' ').trim();
      if (
        query.startsWith('SELECT a.id, a.installation_id') &&
        !query.includes('WHERE a.id = ?')
      ) {
        return [[{
          ...row,
          auth_state: deviceRow.auth_state,
          push_token: deviceRow.push_token,
          notifications_enabled: deviceRow.notifications_enabled,
          language: deviceRow.language,
        }].filter((item) => item.enabled === 1)];
      }

      if (
        query.startsWith('SELECT') &&
        query.includes('WHERE a.id = ?') &&
        query.includes('last_state = 0')
      ) {
        const fresh = row.id === values[0] &&
          row.installation_id === values[1] &&
          Buffer.isBuffer(values[2]) &&
          row.generation_id.equals(values[2]) &&
          row.revision === values[3] &&
          row.enabled === 1 &&
          row.last_state === 0;
        return [fresh ? [{
          ...row,
          auth_state: deviceRow.auth_state,
          push_token: deviceRow.push_token,
          notifications_enabled: deviceRow.notifications_enabled,
          language: deviceRow.language,
        }] : []];
      }

      if (query.startsWith('UPDATE push_devices')) {
        writes.push({ kind: 'token', values });
        const unchanged = deviceRow.push_token === values[1];
        if (unchanged) {
          deviceRow.push_token = null;
        }
        return [{ affectedRows: unchanged ? 1 : 0 }];
      }

      if (query.startsWith('UPDATE alarms')) {
        writes.push({ kind: 'alarm', query, values });
        const id = values[0];
        const enabled = row.enabled === 1;
        const sameGeneration =
          row.installation_id === values[1] &&
          Buffer.isBuffer(values[2]) &&
          row.generation_id.equals(values[2]);
        const sameRevision = row.revision === values[3];
        const sameCondition =
          row.parameter === values[4] &&
          row.condition_type === values[5] &&
          row.threshold_value === values[6];
        if (
          !enabled ||
          row.id !== id ||
          !sameGeneration ||
          !sameRevision ||
          !sameCondition
        ) {
          return [{ affectedRows: 0 }];
        }
        if (query.includes('SET a.last_state = 0')) {
          if (row.last_state !== 1) {
            return [{ affectedRows: 0 }];
          }
          row.last_state = 0;
          return [{ affectedRows: 1 }];
        }
        if (row.last_state !== 0) {
          return [{ affectedRows: 0 }];
        }
        row.last_state = 1;
        row.last_triggered_at = 'new-time';
        return [{ affectedRows: 1 }];
      }

      throw new Error(`Unexpected evaluator SQL: ${query}`);
    },
    async end() {},
  };

  const logs = [];
  function makeEvaluator(sendNotification) {
    return createAlarmEvaluator({
      acquireConnection: async () => connection,
      sendNotification,
      readLegacyState: async () => ({ retired: false }),
      log: {
        info: (message) => logs.push(['info', message]),
        warn: (message) => logs.push(['warn', message]),
        error: (message) => logs.push(['error', message]),
      },
    });
  }

  return {
    row,
    device: deviceRow,
    writes,
    logs,
    makeEvaluator,
    connection,
  };
}

test('MATCH notifies once, persists accepted state, rearms, and can trigger again', async () => {
  const fixture = createFixture();
  let sends = 0;
  const { evaluateSolarAlarms } = fixture.makeEvaluator(async () => {
    sends += 1;
    return { status: 'sent' };
  });

  await evaluateSolarAlarms({ kIndex: 6 });
  assert.equal(sends, 1);
  assert.equal(fixture.row.last_state, 1);
  assert.equal(fixture.row.last_triggered_at, 'new-time');

  await evaluateSolarAlarms({ kIndex: 6 });
  assert.equal(sends, 1);

  await evaluateSolarAlarms({ kIndex: 4 });
  assert.equal(fixture.row.last_state, 0);
  assert.equal(fixture.row.last_triggered_at, 'new-time');

  await evaluateSolarAlarms({ kIndex: 5 });
  assert.equal(sends, 2);
  assert.equal(fixture.row.last_state, 1);
});

test('UNKNOWN readings do not send or modify state or trigger time', async () => {
  const fixture = createFixture({
    alarm: { last_state: 1 },
  });
  let sends = 0;
  const { evaluateSolarAlarms } = fixture.makeEvaluator(async () => {
    sends += 1;
    return { status: 'sent' };
  });

  for (const kIndex of [null, undefined, '', '  ', 'invalid', Infinity]) {
    await evaluateSolarAlarms({ kIndex });
  }
  assert.equal(sends, 0);
  assert.equal(fixture.row.last_state, 1);
  assert.equal(fixture.row.last_triggered_at, 'historical-time');
  assert.equal(fixture.writes.length, 0);
});

test('invalid X-ray readings are UNKNOWN and explicit irradiance comparisons are inclusive', async () => {
  const fixture = createFixture({
    alarm: {
      parameter: 'xray',
      threshold_value: 'M1',
    },
  });
  let sends = 0;
  const { evaluateSolarAlarms } = fixture.makeEvaluator(async () => {
    sends += 1;
    return { status: 'sent' };
  });

  await evaluateSolarAlarms({ xRay: 'M' });
  assert.equal(sends, 0);
  await evaluateSolarAlarms({ xRay: 'X1' });
  assert.equal(sends, 1);
});

test('temporary notification failure leaves the alarm pending for retry', async () => {
  const fixture = createFixture();
  let sends = 0;
  const { evaluateSolarAlarms } = fixture.makeEvaluator(async () => {
    sends += 1;
    return sends === 1
      ? { status: 'failed' }
      : { status: 'sent' };
  });

  await evaluateSolarAlarms({ kIndex: 6 });
  assert.equal(fixture.row.last_state, 0);
  assert.equal(fixture.row.last_triggered_at, 'historical-time');
  await evaluateSolarAlarms({ kIndex: 6 });
  assert.equal(sends, 2);
  assert.equal(fixture.row.last_state, 1);
});

test('a renewed push token is not cleared after the previous token fails', async () => {
  const fixture = createFixture();
  let sends = 0;
  const { evaluateSolarAlarms } = fixture.makeEvaluator(async () => {
    sends += 1;
    if (sends === 1) {
      fixture.device.push_token = 'token-new';
      return { status: 'invalid-token' };
    }
    return { status: 'sent' };
  });

  await evaluateSolarAlarms({ kIndex: 6 });
  assert.equal(fixture.device.push_token, 'token-new');
  assert.equal(fixture.row.last_state, 0);
  await evaluateSolarAlarms({ kIndex: 6 });
  assert.equal(sends, 2);
  assert.equal(fixture.row.last_state, 1);
});

test('a condition changed during Firebase send is not overwritten by stale state', async () => {
  const fixture = createFixture();
  const { evaluateSolarAlarms } = fixture.makeEvaluator(async () => {
    fixture.row.threshold_value = '7';
    fixture.row.revision = '1';
    return { status: 'sent' };
  });

  await evaluateSolarAlarms({ kIndex: 6 });
  assert.equal(fixture.row.threshold_value, '7');
  assert.equal(fixture.row.last_state, 0);
  assert.equal(fixture.row.last_triggered_at, 'historical-time');
});

test('disabling an alarm during Firebase send prevents stale state writes', async () => {
  const fixture = createFixture();
  const { evaluateSolarAlarms } = fixture.makeEvaluator(async () => {
    fixture.row.enabled = 0;
    fixture.row.revision = '1';
    return { status: 'sent' };
  });

  await evaluateSolarAlarms({ kIndex: 6 });
  assert.equal(fixture.row.enabled, 0);
  assert.equal(fixture.row.last_state, 0);
  assert.equal(fixture.row.last_triggered_at, 'historical-time');
});

test('revision guards reject condition and enabled-state ABA', async () => {
  for (const mutateDuringSend of [
    (row) => {
      row.threshold_value = '6';
      row.revision = '1';
      row.last_state = 0;
      row.threshold_value = '5';
      row.revision = '2';
    },
    (row) => {
      row.enabled = 0;
      row.revision = '1';
      row.last_state = 0;
      row.enabled = 1;
      row.revision = '2';
    },
  ]) {
    const fixture = createFixture();
    const { evaluateSolarAlarms } = fixture.makeEvaluator(async () => {
      mutateDuringSend(fixture.row);
      return { status: 'sent' };
    });

    await evaluateSolarAlarms({ kIndex: 6 });
    assert.equal(fixture.row.last_state, 0);
    assert.equal(fixture.row.last_triggered_at, 'historical-time');
  }
});

test('generation guards reject updates after delete and recreation with the same public ID', async () => {
  const fixture = createFixture();
  const { evaluateSolarAlarms } = fixture.makeEvaluator(async () => {
    fixture.row.generation_id = Buffer.alloc(16, 2);
    fixture.row.revision = '0';
    fixture.row.last_state = 0;
    fixture.row.last_triggered_at = null;
    return { status: 'sent' };
  });

  await evaluateSolarAlarms({ kIndex: 6 });
  assert.equal(fixture.row.id, 'alarm-1');
  assert.equal(fixture.row.generation_id.equals(Buffer.alloc(16, 2)), true);
  assert.equal(fixture.row.last_state, 0);
  assert.equal(fixture.row.last_triggered_at, null);
});

test('revision above Number.MAX_SAFE_INTEGER remains an exact SQL string', async () => {
  const revision = '9007199254740993';
  const fixture = createFixture({
    alarm: { revision },
  });
  const { evaluateSolarAlarms } = fixture.makeEvaluator(async () => ({
    status: 'sent',
  }));

  await evaluateSolarAlarms({ kIndex: 6 });
  const write = fixture.writes.find((item) => item.kind === 'alarm');
  assert.ok(write);
  assert.equal(write.values[3], revision);
  assert.equal(typeof write.values[3], 'string');
});

test('historical zero-magnitude X-ray thresholds keep their prior evaluation behavior', async () => {
  const fixture = createFixture({
    alarm: {
      parameter: 'xray',
      condition_type: 'greater',
      threshold_value: 'A0',
    },
  });
  let sends = 0;
  const { evaluateSolarAlarms } = fixture.makeEvaluator(async () => {
    sends += 1;
    return { status: 'sent' };
  });

  await evaluateSolarAlarms({ xRay: 'A0.1' });
  assert.equal(sends, 1);
  assert.equal(fixture.row.last_state, 1);
});

test('disabled notifications and missing tokens never mark a match as triggered', async () => {
  for (const device of [
    { notifications_enabled: 0, push_token: 'token-old' },
    { notifications_enabled: 1, push_token: null },
  ]) {
    const fixture = createFixture({ device });
    const { evaluateSolarAlarms } = fixture.makeEvaluator(
      async (alarm, value, currentDevice) => {
        if (!currentDevice.notificationsEnabled || !currentDevice.pushToken) {
          return { status: 'disabled' };
        }
        return { status: 'sent' };
      }
    );

    await evaluateSolarAlarms({ kIndex: 6 });
    assert.equal(fixture.row.last_state, 0);
    assert.equal(fixture.row.last_triggered_at, 'historical-time');
  }
});
