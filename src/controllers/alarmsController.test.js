const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');

const {
  createAlarmsController: createAlarmsControllerImpl,
} = require('./alarmsController');

function createAlarmsController(options = {}) {
  return createAlarmsControllerImpl({
    legacyStateReader: async () => ({ retired: false }),
    ...options,
  });
}

function createFakeDatabase({
  devices = ['device-1', 'device-2'],
  alarms = [],
} = {}) {
  const rows = alarms.map((alarm) => ({
    generation_id: randomBytes(16),
    revision: '0',
    ...alarm,
  }));

  function makeConnection() {
    return {
      async beginTransaction() {},
      async commit() {},
      async rollback() {},
      async end() {},
      async execute(sql, values = []) {
        const query = sql.replace(/\s+/g, ' ').trim();

        if (
          query.startsWith(
            'SELECT installation_id, auth_state, credential_verifier'
          )
        ) {
          return [devices.includes(values[0])
            ? [{
              installation_id: values[0],
              auth_state: 'legacy',
              credential_verifier: null,
              credential_key_version: null,
            }]
            : []];
        }
        if (query.startsWith('SELECT installation_id FROM push_devices')) {
          return [devices.includes(values[0])
            ? [{ installation_id: values[0] }]
            : []];
        }
        if (
          query.startsWith('SELECT id, installation_id, parameter') &&
          query.includes('WHERE id = ?') &&
          !query.includes('AND installation_id = ?')
        ) {
          const row = rows.find((alarm) => alarm.id === values[0]);
          return [row ? [{ ...row }] : []];
        }
        if (query.startsWith('SELECT COUNT(*) AS count FROM alarms')) {
          return [[{
            count: rows.filter(
              (row) => row.installation_id === values[0]
            ).length,
          }]];
        }
        if (
          query.startsWith(
            'SELECT parameter, condition_type, threshold_value FROM alarms'
          )
        ) {
          const matching = rows.filter(
            (row) => row.installation_id === values[0]
          );
          if (query.includes('id <> ?')) {
            return [matching
              .filter((row) => row.id !== values[1])
              .map(selectCondition)];
          }
          return [matching.map(selectCondition)];
        }
        if (query.startsWith('INSERT INTO alarms')) {
          rows.push({
            id: values[0],
            installation_id: values[1],
            parameter: values[2],
            condition_type: values[3],
            threshold_value: values[4],
            enabled: values[5],
            generation_id: values[6],
            revision: '0',
            last_state: 0,
          });
          return [{ affectedRows: 1 }];
        }
        if (query.startsWith('SELECT installation_id FROM alarms')) {
          const row = rows.find((alarm) => alarm.id === values[0]);
          return [row ? [{ installation_id: row.installation_id }] : []];
        }
        if (
          query.startsWith('SELECT id, installation_id, parameter') &&
          query.includes('WHERE id = ? AND installation_id = ?')
        ) {
          const row = rows.find(
            (alarm) =>
              alarm.id === values[0] &&
              alarm.installation_id === values[1]
          );
          return [row ? [{ ...row }] : []];
        }
        if (
          query.startsWith('SELECT id FROM alarms') &&
          query.includes('WHERE id = ? AND installation_id = ?')
        ) {
          const row = rows.find(
            (alarm) =>
              alarm.id === values[0] &&
              alarm.installation_id === values[1]
          );
          return [row ? [{ id: row.id }] : []];
        }
        if (
          query.startsWith('SELECT id, installation_id, parameter') &&
          query.includes('WHERE installation_id = ?')
        ) {
          return [rows
            .filter((row) => row.installation_id === values[0])
            .map((row) => ({
              id: row.id,
              installation_id: row.installation_id,
              parameter: row.parameter,
              condition_type: row.condition_type,
              threshold_value: row.threshold_value,
              enabled: row.enabled,
              last_state: row.last_state,
            }))];
        }
        if (query.startsWith('UPDATE alarms SET')) {
          const assignmentText = query.match(
            /^UPDATE alarms SET (.+) WHERE id = \? AND installation_id = \?$/
          )[1];
          const assignments = assignmentText.split(', ');
          const id = values[values.length - 2];
          const installationId = values[values.length - 1];
          const row = rows.find(
            (alarm) =>
              alarm.id === id &&
              alarm.installation_id === installationId
          );
          if (!row) {
            return [{ affectedRows: 0 }];
          }
          let valueIndex = 0;
          for (const assignment of assignments) {
            if (assignment === 'revision = revision + 1') {
              row.revision = (BigInt(row.revision) + 1n).toString();
              continue;
            }
            const field = assignment.split(' = ')[0];
            if (field === 'last_state') {
              row[field] = 0;
              continue;
            }
            row[field] = values[valueIndex++];
          }
          return [{ affectedRows: 1 }];
        }
        if (query.startsWith('DELETE FROM alarms')) {
          const index = rows.findIndex((alarm) => alarm.id === values[0]);
          if (index < 0) {
            return [{ affectedRows: 0 }];
          }
          rows.splice(index, 1);
          return [{ affectedRows: 1 }];
        }
        throw new Error(`Unexpected SQL in test: ${query}`);
      },
    };
  }

  return {
    rows,
    acquireConnection: async () => makeConnection(),
  };
}

function selectCondition(row) {
  return {
    parameter: row.parameter,
    condition_type: row.condition_type,
    threshold_value: row.threshold_value,
  };
}

function createResponse() {
  return {
    statusCode: 200,
    body: undefined,
    status(statusCode) {
      this.statusCode = statusCode;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
    send() {
      return this;
    },
  };
}

async function invoke(handler, req) {
  const res = createResponse();
  await handler(req, res, (error) => {
    throw error;
  });
  return res;
}

function newAlarm(id, installationId, parameter = 'kIndex', value = '5') {
  return {
    id,
    installationId,
    parameter,
    condition: 'greater',
    value,
  };
}

test('limits endpoint exposes configuration without changing GET array contract', async () => {
  const database = createFakeDatabase({
    alarms: [{
      id: 'existing',
      installation_id: 'device-1',
      parameter: 'kIndex',
      condition_type: 'greater',
      threshold_value: '5',
      enabled: 1,
      last_state: 0,
    }],
  });
  const controller = createAlarmsController({
    getConnection: database.acquireConnection,
    maxAlarmsPerDevice: 7,
  });

  const limits = await invoke(controller.getAlarmLimits, {
    params: {},
  });
  assert.deepEqual(limits.body, {
    maxAlarmsPerInstallation: 7,
  });

  const result = await invoke(controller.getAlarmsByInstallation, {
    params: { installationId: 'device-1' },
  });
  assert.equal(Array.isArray(result.body), true);
  assert.equal('generation_id' in result.body[0], false);
  assert.equal('revision' in result.body[0], false);
});

test('create counts enabled and disabled alarms and rejects above the installation limit', async () => {
  const database = createFakeDatabase({
    alarms: [
      {
        id: 'old-1',
        installation_id: 'device-1',
        parameter: 'kIndex',
        condition_type: 'greater',
        threshold_value: '2',
        enabled: 1,
      },
      {
        id: 'old-2',
        installation_id: 'device-1',
        parameter: 'aIndex',
        condition_type: 'less',
        threshold_value: '20',
        enabled: 0,
      },
    ],
  });
  const controller = createAlarmsController({
    getConnection: database.acquireConnection,
    maxAlarmsPerDevice: 2,
  });

  const limited = await invoke(controller.createAlarm, {
    body: newAlarm('new-1', 'device-1', 'solarflux', 100),
  });
  assert.equal(limited.statusCode, 409);
  assert.equal(limited.body.code, 'ALARM_LIMIT_REACHED');
  assert.equal(limited.body.count, 2);
  assert.equal(database.rows.length, 2);

  const otherInstallation = await invoke(controller.createAlarm, {
    body: newAlarm('new-2', 'device-2'),
  });
  assert.equal(otherInstallation.statusCode, 201);
  assert.equal(otherInstallation.body.value, '5');
});

test('create rejects normalized duplicate conditions regardless of enabled state', async () => {
  const database = createFakeDatabase({
    alarms: [{
      id: 'old',
      installation_id: 'device-1',
      parameter: 'K_Index',
      condition_type: 'greater',
      threshold_value: '5',
      enabled: 0,
    }],
  });
  const controller = createAlarmsController({
    getConnection: database.acquireConnection,
  });

  const duplicate = await invoke(controller.createAlarm, {
    body: newAlarm('new', 'device-1', 'kindex', '5.00'),
  });
  assert.equal(duplicate.statusCode, 409);
  assert.equal(duplicate.body.code, 'DUPLICATE_ALARM');
});

test('create propagates insert errors when no conflicting alarm ID exists', async () => {
  for (const code of ['ER_DUP_ENTRY', 'ER_CHECKREAD']) {
    const database = createFakeDatabase();
    const failure = Object.assign(new Error('synthetic insert error'), { code });
    const controller = createAlarmsController({
      getConnection: async () => {
        const connection = await database.acquireConnection();
        const execute = connection.execute.bind(connection);
        connection.execute = async (sql, values) => {
          if (/^\s*INSERT INTO alarms/i.test(sql)) {
            throw failure;
          }
          if (/^\s*SELECT id FROM alarms WHERE id = \? FOR UPDATE/i.test(sql)) {
            return [[]];
          }
          return execute(sql, values);
        };
        return connection;
      },
    });
    await assert.rejects(
      invoke(controller.createAlarm, { body: newAlarm('new', 'device-1') }),
      (error) => error === failure
    );
  }
});

test('create stores server-generated generations and rejects client generations or revisions', async () => {
  const database = createFakeDatabase();
  const controller = createAlarmsController({
    getConnection: database.acquireConnection,
  });

  for (const extra of [
    { generation_id: Buffer.alloc(16) },
    { generationId: '00000000-0000-0000-0000-000000000001' },
    { revision: '7' },
  ]) {
    const invalid = await invoke(controller.createAlarm, {
      body: {
        ...newAlarm(`bad-${database.rows.length}`, 'device-1'),
        ...extra,
      },
    });
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.body.code, 'INVALID_ALARM');
  }
  assert.equal(database.rows.length, 0);

  const created = await invoke(controller.createAlarm, {
    body: newAlarm('valid', 'device-1'),
  });
  assert.equal(created.statusCode, 201);
  assert.equal(Buffer.isBuffer(database.rows[0].generation_id), true);
  assert.equal(database.rows[0].generation_id.length, 16);
  assert.equal(database.rows[0].revision, '0');
  assert.equal('generation_id' in created.body, false);
  assert.equal('revision' in created.body, false);
});

test('create validates parameter ranges and returns stable validation codes', async () => {
  const database = createFakeDatabase();
  const controller = createAlarmsController({
    getConnection: database.acquireConnection,
  });

  let invalidIndex = 0;
  for (const value of [null, true, [], {}, '', '  ', '1e999']) {
    const result = await invoke(controller.createAlarm, {
      body: newAlarm(
        `bad-${invalidIndex++}`,
        'device-1',
        'solarflux',
        value
      ),
    });
    assert.equal(result.statusCode, 400);
    assert.equal(result.body.code, 'INVALID_THRESHOLD');
  }

  const longParameter = await invoke(controller.createAlarm, {
    body: newAlarm(
      'bad-parameter',
      'device-1',
      `kindex${'-'.repeat(40)}`,
      5
    ),
  });
  assert.equal(longParameter.body.code, 'INVALID_PARAMETER');
});

test('create and duplicate validation support decimal A-index without equivalent duplicates', async () => {
  const database = createFakeDatabase();
  const controller = createAlarmsController({
    getConnection: database.acquireConnection,
  });

  const created = await invoke(controller.createAlarm, {
    body: newAlarm('a-decimal', 'device-1', 'aindex', '5.5'),
  });
  assert.equal(created.statusCode, 201);
  assert.equal(created.body.value, '5.5');

  const duplicate = await invoke(controller.createAlarm, {
    body: newAlarm('a-equivalent', 'device-1', 'aIndex', '5.50'),
  });
  assert.equal(duplicate.statusCode, 409);
  assert.equal(duplicate.body.code, 'DUPLICATE_ALARM');
});

test('new X-ray alarms require positive magnitudes without an arbitrary X-class cap', async () => {
  const validValues = ['A0.1', 'B1', 'C1.5', 'M1', 'M10', 'X1', 'X15'];
  const database = createFakeDatabase({
    devices: validValues.map((value, index) => `device-${index + 1}`),
  });
  const controller = createAlarmsController({
    getConnection: database.acquireConnection,
  });

  for (const value of ['A0', 'C0.0', 'M-1', 'X', 'XNaN']) {
    const invalid = await invoke(controller.createAlarm, {
      body: newAlarm(`bad-${database.rows.length}-${value}`, 'device-1', 'xray', value),
    });
    assert.equal(invalid.statusCode, 400, value);
    assert.equal(invalid.body.code, 'INVALID_THRESHOLD');
  }

  for (const [index, value] of validValues.entries()) {
    const valid = await invoke(controller.createAlarm, {
      body: newAlarm(
        `valid-${database.rows.length}`,
        `device-${index + 1}`,
        'xray',
        value
      ),
    });
    assert.equal(valid.statusCode, 201, value);
  }
});

test('PATCH increments revision only on effective condition or enabled changes', async () => {
  const database = createFakeDatabase({
    alarms: [{
      id: 'alarm-1',
      installation_id: 'device-1',
      parameter: 'kIndex',
      condition_type: 'greater',
      threshold_value: '5.0',
      enabled: 1,
      last_state: 1,
    }],
  });
  const controller = createAlarmsController({
    getConnection: database.acquireConnection,
  });

  const equivalent = await invoke(controller.updateAlarm, {
    params: { id: 'alarm-1' },
    body: { value: '5.00' },
  });
  assert.equal(equivalent.body.updated, true);
  assert.equal(database.rows[0].last_state, 1);
  assert.equal(database.rows[0].revision, '0');

  await invoke(controller.updateAlarm, {
    params: { id: 'alarm-1' },
    body: { value: 6 },
  });
  assert.equal(database.rows[0].last_state, 0);
  assert.equal(database.rows[0].revision, '1');

  await invoke(controller.updateAlarm, {
    params: { id: 'alarm-1' },
    body: { enabled: true },
  });
  assert.equal(database.rows[0].revision, '1');

  await invoke(controller.updateAlarm, {
    params: { id: 'alarm-1' },
    body: { enabled: false },
  });
  assert.equal(database.rows[0].revision, '2');
  await invoke(controller.updateAlarm, {
    params: { id: 'alarm-1' },
    body: { enabled: true },
  });
  assert.equal(database.rows[0].last_state, 0);
  assert.equal(database.rows[0].revision, '3');
});

test('PATCH combines condition and enabled changes into one revision increment', async () => {
  const database = createFakeDatabase({
    alarms: [{
      id: 'combined',
      installation_id: 'device-1',
      parameter: 'kIndex',
      condition_type: 'greater',
      threshold_value: '5',
      enabled: 1,
      last_state: 1,
    }],
  });
  const controller = createAlarmsController({
    getConnection: database.acquireConnection,
  });

  const result = await invoke(controller.updateAlarm, {
    params: { id: 'combined' },
    body: { value: '7', enabled: false },
  });
  assert.equal(result.statusCode, 200);
  assert.equal(database.rows[0].revision, '1');
  assert.equal(database.rows[0].threshold_value, '7');
  assert.equal(database.rows[0].enabled, 0);
  assert.equal(database.rows[0].last_state, 0);
});

test('PATCH accepts A-index decimal values without rounding', async () => {
  const database = createFakeDatabase({
    alarms: [{
      id: 'a-index',
      installation_id: 'device-1',
      parameter: 'aindex',
      condition_type: 'greater',
      threshold_value: '5',
      enabled: 1,
      last_state: 1,
    }],
  });
  const controller = createAlarmsController({
    getConnection: database.acquireConnection,
  });

  const result = await invoke(controller.updateAlarm, {
    params: { id: 'a-index' },
    body: { value: '5.5' },
  });
  assert.equal(result.statusCode, 200);
  assert.equal(database.rows[0].threshold_value, '5.5');
  assert.equal(database.rows[0].revision, '1');
  assert.equal(database.rows[0].last_state, 0);
});

test('PATCH refuses client-provided generation and revision fields', async () => {
  const database = createFakeDatabase({
    alarms: [{
      id: 'alarm-1',
      installation_id: 'device-1',
      parameter: 'kIndex',
      condition_type: 'greater',
      threshold_value: '5',
      enabled: 1,
      last_state: 1,
    }],
  });
  const controller = createAlarmsController({
    getConnection: database.acquireConnection,
  });

  for (const field of ['generation_id', 'generationId', 'revision']) {
    const result = await invoke(controller.updateAlarm, {
      params: { id: 'alarm-1' },
      body: { value: '6', [field]: 'attacker-input' },
    });
    assert.equal(result.statusCode, 400);
    assert.equal(result.body.code, 'INVALID_ALARM');
  }
  assert.equal(database.rows[0].threshold_value, '5');
  assert.equal(database.rows[0].revision, '0');
});

test('PATCH treats physically equivalent X-ray magnitudes as no condition change', async () => {
  const database = createFakeDatabase({
    alarms: [{
      id: 'xray',
      installation_id: 'device-1',
      parameter: 'xray',
      condition_type: 'greater',
      threshold_value: 'X1',
      enabled: 1,
      last_state: 1,
    }],
  });
  const controller = createAlarmsController({
    getConnection: database.acquireConnection,
  });

  const result = await invoke(controller.updateAlarm, {
    params: { id: 'xray' },
    body: { value: 'X1.0' },
  });
  assert.equal(result.statusCode, 200);
  assert.equal(database.rows[0].revision, '0');
  assert.equal(database.rows[0].last_state, 1);
});

test('PATCH allows disabling a historical threshold that fails current validation', async () => {
  const database = createFakeDatabase({
    alarms: [{
      id: 'legacy',
      installation_id: 'device-1',
      parameter: 'kIndex',
      condition_type: 'greater',
      threshold_value: '99',
      enabled: 1,
      last_state: 1,
    }],
  });
  const controller = createAlarmsController({
    getConnection: database.acquireConnection,
  });

  const result = await invoke(controller.updateAlarm, {
    params: { id: 'legacy' },
    body: { enabled: false },
  });
  assert.equal(result.statusCode, 200);
  assert.equal(database.rows[0].enabled, 0);
  assert.equal(database.rows[0].threshold_value, '99');
  assert.equal(database.rows[0].last_state, 1);
  assert.equal(database.rows[0].revision, '1');
});

test('historical zero-magnitude X-ray conditions remain unchanged when disabled or deleted', async () => {
  const database = createFakeDatabase({
    alarms: [{
      id: 'legacy-zero-xray',
      installation_id: 'device-1',
      parameter: 'xray',
      condition_type: 'greater',
      threshold_value: 'A0',
      enabled: 1,
      last_state: 1,
    }],
  });
  const controller = createAlarmsController({
    getConnection: database.acquireConnection,
  });

  const disabled = await invoke(controller.updateAlarm, {
    params: { id: 'legacy-zero-xray' },
    body: { enabled: false },
  });
  assert.equal(disabled.statusCode, 200);
  assert.equal(database.rows[0].threshold_value, 'A0');
  assert.equal(database.rows[0].enabled, 0);

  const deleted = await invoke(controller.deleteAlarm, {
    params: { id: 'legacy-zero-xray' },
  });
  assert.equal(deleted.statusCode, 204);
  assert.equal(database.rows.length, 0);
});

test('PATCH rejects an explicitly invalid value even when equivalent to a legacy threshold', async () => {
  const database = createFakeDatabase({
    alarms: [{
      id: 'legacy',
      installation_id: 'device-1',
      parameter: 'kIndex',
      condition_type: 'greater',
      threshold_value: '99',
      enabled: 1,
      last_state: 1,
    }],
  });
  const controller = createAlarmsController({
    getConnection: database.acquireConnection,
  });

  const result = await invoke(controller.updateAlarm, {
    params: { id: 'legacy' },
    body: { value: '99.0' },
  });
  assert.equal(result.statusCode, 400);
  assert.equal(result.body.code, 'INVALID_THRESHOLD');
  assert.equal(database.rows[0].threshold_value, '99');
  assert.equal(database.rows[0].last_state, 1);
});

test('PATCH rejects explicit null and rejects a changed invalid legacy condition', async () => {
  const database = createFakeDatabase({
    alarms: [{
      id: 'legacy',
      installation_id: 'device-1',
      parameter: 'kIndex',
      condition_type: 'greater',
      threshold_value: '99',
      enabled: 1,
      last_state: 1,
    }],
  });
  const controller = createAlarmsController({
    getConnection: database.acquireConnection,
  });

  const nullValue = await invoke(controller.updateAlarm, {
    params: { id: 'legacy' },
    body: { value: null },
  });
  assert.equal(nullValue.statusCode, 400);
  assert.equal(nullValue.body.code, 'INVALID_THRESHOLD');

  const changedCondition = await invoke(controller.updateAlarm, {
    params: { id: 'legacy' },
    body: { condition: 'less' },
  });
  assert.equal(changedCondition.statusCode, 400);
  assert.equal(changedCondition.body.code, 'INVALID_THRESHOLD');
  assert.equal(database.rows[0].threshold_value, '99');
  assert.equal(database.rows[0].condition_type, 'greater');
});

test('historical invalid alarms can still be deleted', async () => {
  const database = createFakeDatabase({
    alarms: [{
      id: 'legacy',
      installation_id: 'device-1',
      parameter: 'kIndex',
      condition_type: 'greater',
      threshold_value: '99',
      enabled: 0,
      last_state: 0,
    }],
  });
  const controller = createAlarmsController({
    getConnection: database.acquireConnection,
  });

  const result = await invoke(controller.deleteAlarm, {
    params: { id: 'legacy' },
  });
  assert.equal(result.statusCode, 204);
  assert.equal(database.rows.length, 0);
});

test('PATCH rejects condition changes that duplicate another alarm', async () => {
  const database = createFakeDatabase({
    alarms: [
      {
        id: 'alarm-1',
        installation_id: 'device-1',
        parameter: 'kIndex',
        condition_type: 'greater',
        threshold_value: '5',
        enabled: 1,
        last_state: 0,
      },
      {
        id: 'alarm-2',
        installation_id: 'device-1',
        parameter: 'solarflux',
        condition_type: 'less',
        threshold_value: '100',
        enabled: 0,
        last_state: 0,
      },
    ],
  });
  const controller = createAlarmsController({
    getConnection: database.acquireConnection,
  });

  const result = await invoke(controller.updateAlarm, {
    params: { id: 'alarm-2' },
    body: {
      parameter: 'KINDEX',
      condition: 'greater',
      value: '5.0',
    },
  });
  assert.equal(result.statusCode, 409);
  assert.equal(result.body.code, 'DUPLICATE_ALARM');
  assert.equal(database.rows[1].parameter, 'solarflux');
});

test('over-limit installations can edit and delete alarms, then create below the cap', async () => {
  const database = createFakeDatabase({
    alarms: ['a-1', 'a-2', 'a-3'].map((id, index) => ({
      id,
      installation_id: 'device-1',
      parameter: index === 0 ? 'kIndex' : 'aIndex',
      condition_type: 'greater',
      threshold_value: String(index + 1),
      enabled: 1,
      last_state: 0,
    })),
  });
  const controller = createAlarmsController({
    getConnection: database.acquireConnection,
    maxAlarmsPerDevice: 2,
  });

  const edit = await invoke(controller.updateAlarm, {
    params: { id: 'a-3' },
    body: { value: 4 },
  });
  assert.equal(edit.statusCode, 200);

  await invoke(controller.deleteAlarm, {
    params: { id: 'a-3' },
  });
  await invoke(controller.deleteAlarm, {
    params: { id: 'a-2' },
  });

  const create = await invoke(controller.createAlarm, {
    body: newAlarm('a-4', 'device-1', 'solarflux', 100),
  });
  assert.equal(create.statusCode, 201);
});
