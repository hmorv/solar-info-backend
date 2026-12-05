const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const mysql = require('mysql2/promise');
const path = require('node:path');
const os = require('node:os');
const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const { runMigrations } = require('../../scripts/migrations/run');
const { createAlarmEvaluator } = require('../services/alarmEvaluator');
const { createAuthenticatedPushGuard } = require('../services/authenticatedPushGuard');
const { sendAlarmNotification } = require('../services/pushService');
const { createSyntheticMessaging, syntheticFcmResponse } = require('../services/firebaseSyntheticTransport.test-helper');
const { createApplication } = require('../app');
const { createCredential } = require('../auth/credential');
const { parseKeyring } = require('../auth/keyring');
const { tokenVerifier } = require('../auth/tokenVerifier');
const {
  initializePublicationWindow,
  readLegacyAvailability,
  retireLegacyEarly,
} = require('../auth/legacyRetirement');
const { verifyPrivateSchema } = require('../config/privateSchema');

const originalEnvPath = process.env.DOTENV_CONFIG_PATH;
const originalAlarmLimit = process.env.MAX_ALARMS_PER_DEVICE;
process.env.DOTENV_CONFIG_PATH = path.join(
  os.tmpdir(),
  `dxsun-integration-no-env-${process.pid}`
);
delete process.env.MAX_ALARMS_PER_DEVICE;
const {
  createAlarmsController,
} = require('./alarmsController');
if (originalEnvPath === undefined) {
  delete process.env.DOTENV_CONFIG_PATH;
} else {
  process.env.DOTENV_CONFIG_PATH = originalEnvPath;
}
if (originalAlarmLimit === undefined) {
  delete process.env.MAX_ALARMS_PER_DEVICE;
} else {
  process.env.MAX_ALARMS_PER_DEVICE = originalAlarmLimit;
}

const {
  conditionIdentity,
} = require('../services/alarmRules');

function readTestConfig() {
  const required = [
    'ALARM_TEST_DB_NAME',
    'ALARM_TEST_DB_HOST',
    'ALARM_TEST_DB_USER',
    'ALARM_TEST_DB_PASSWORD',
  ];
  const missing = required.filter(
    (key) => process.env[key] === undefined
  );
  if (missing.length) {
    throw new Error(
      `Set dedicated disposable database variables: ${missing.join(', ')}`
    );
  }
  if (
    process.env.ALARM_TEST_ALLOW_DISPOSABLE_DB !==
    'YES_I_CREATED_A_DISPOSABLE_SCHEMA'
  ) {
    throw new Error(
      'Set ALARM_TEST_ALLOW_DISPOSABLE_DB only after creating an isolated disposable schema'
    );
  }
  if (!/^dxsun_test_[A-Za-z0-9_]+$/.test(process.env.ALARM_TEST_DB_NAME)) {
    throw new Error('ALARM_TEST_DB_NAME must begin with dxsun_test_');
  }
  if (!['localhost', '127.0.0.1', '::1'].includes(process.env.ALARM_TEST_DB_HOST)) {
    throw new Error('Integration tests may connect only to a loopback database host');
  }
  if (process.env.ALARM_TEST_DB_USER.toLowerCase() === 'root') {
    throw new Error('Use a dedicated non-root integration-test database user');
  }

  const port = Number(process.env.ALARM_TEST_DB_PORT || 3306);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('ALARM_TEST_DB_PORT must be a valid TCP port');
  }

  return {
    host: process.env.ALARM_TEST_DB_HOST,
    port,
    user: process.env.ALARM_TEST_DB_USER,
    password: process.env.ALARM_TEST_DB_PASSWORD,
    database: process.env.ALARM_TEST_DB_NAME,
    connectTimeout: 5000,
  };
}

function createConnector(config) {
  const threadIds = new Set();
  async function connect(options = {}) {
    const connection = await mysql.createConnection({
      ...config,
      ...options,
    });
    threadIds.add(connection.threadId);
    return connection;
  }
  return { connect, threadIds };
}

async function ensureTestSchema(connect) {
  const connection = await connect();
  try {
    const [selected] = await connection.execute(
      'SELECT DATABASE() AS selected_database, @@SESSION.tx_isolation AS isolation'
    );
    assert.equal(
      selected[0].selected_database,
      process.env.ALARM_TEST_DB_NAME,
      'connection selected a database other than the explicitly named test schema'
    );
    assert.match(String(selected[0].isolation), /READ-COMMITTED|REPEATABLE-READ|SERIALIZABLE/i);

    const [existingTables] = await connection.execute(
      `
        SELECT TABLE_NAME
        FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = DATABASE()
      `
    );
    const unexpected = existingTables
      .map((row) => row.TABLE_NAME)
      .filter((name) =>
        ![
          'alarms',
          'push_devices',
          'dxsun_schema_migrations',
          'dxsun_system_state',
          'push_device_invalid_tokens',
        ].includes(name)
      );
    assert.deepEqual(
      unexpected,
      [],
      'test schema contains unrelated tables; refusing to run'
    );
    for (const tableName of ['push_devices', 'alarms']) {
      if (existingTables.some((row) => row.TABLE_NAME === tableName)) {
        const [countRows] = await connection.execute(
          `SELECT COUNT(*) AS count FROM \`${tableName}\``
        );
        assert.equal(
          Number(countRows[0].count),
          0,
          `test schema table ${tableName} is not empty; refusing to run`
        );
      }
    }

    await connection.execute(`
      CREATE TABLE IF NOT EXISTS push_devices (
        installation_id CHAR(36) NOT NULL,
        push_token VARCHAR(512) DEFAULT NULL,
        platform VARCHAR(20) DEFAULT NULL,
        language VARCHAR(10) NOT NULL DEFAULT 'en',
        notifications_enabled TINYINT(1) NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        last_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (installation_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await connection.execute(`
      CREATE TABLE IF NOT EXISTS alarms (
        id CHAR(36) NOT NULL,
        installation_id CHAR(36) NOT NULL,
        parameter VARCHAR(40) NOT NULL,
        condition_type VARCHAR(16) NOT NULL,
        threshold_value VARCHAR(32) NOT NULL,
        enabled TINYINT(1) NOT NULL DEFAULT 1,
        last_state TINYINT(1) NOT NULL DEFAULT 0,
        last_triggered_at DATETIME DEFAULT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        KEY idx_alarms_installation (installation_id),
        CONSTRAINT fk_alarms_push_device_test
          FOREIGN KEY (installation_id)
          REFERENCES push_devices (installation_id)
          ON DELETE CASCADE
          ON UPDATE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await runMigrations(connection, {
      log: { info() {} },
    });
    const privateSchema = await verifyPrivateSchema({
      acquireConnection: connect,
    });
    assert.deepEqual(privateSchema, { ready: true, code: null });
    await connection.execute('DROP TABLE IF EXISTS dxsun_system_state');
    await connection.execute(`
      CREATE TABLE dxsun_system_state (
        singleton_id TINYINT UNSIGNED NOT NULL DEFAULT 1,
        published_at DATETIME(6) NULL,
        legacy_cutoff_at DATETIME(6) NULL,
        legacy_retired_at DATETIME(6) NULL,
        updated_at DATETIME(6) NOT NULL
          DEFAULT CURRENT_TIMESTAMP(6)
          ON UPDATE CURRENT_TIMESTAMP(6),
        PRIMARY KEY (singleton_id),
        CONSTRAINT chk_dxsun_system_state_singleton
          CHECK (singleton_id = 1),
        CONSTRAINT chk_dxsun_system_state_publication
          CHECK (
            (published_at IS NULL AND legacy_cutoff_at IS NULL)
            OR (
              published_at IS NOT NULL
              AND legacy_cutoff_at IS NOT NULL
              AND legacy_cutoff_at >= published_at
            )
          )
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await connection.execute(
      'INSERT INTO dxsun_system_state (singleton_id) VALUES (1)'
    );

    const [engines] = await connection.execute(
      `
        SELECT TABLE_NAME, ENGINE
        FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME IN ('push_devices', 'alarms')
      `
    );
    assert.deepEqual(
      engines.map((row) => row.TABLE_NAME).sort(),
      ['alarms', 'push_devices']
    );
    assert.ok(engines.every((row) => row.ENGINE === 'InnoDB'));
    return selected[0].isolation;
  } finally {
    await connection.end();
  }
}

async function insertDevice(
  connect,
  installationId = randomUUID(),
  device = {}
) {
  const connection = await connect();
  try {
    await connection.execute(
      `
        INSERT INTO push_devices (
          installation_id, push_token, notifications_enabled, language
        )
        VALUES (?, ?, ?, ?)
      `,
      [
        installationId,
        device.pushToken || null,
        device.notificationsEnabled === false ? 0 : 1,
        device.language || 'en',
      ]
    );
    return installationId;
  } finally {
    await connection.end();
  }
}

async function insertAlarm(connect, installationId, alarm = {}) {
  const row = {
    id: alarm.id || randomUUID(),
    parameter: alarm.parameter || 'kIndex',
    condition: alarm.condition || 'greater',
    value: alarm.value === undefined ? '5' : alarm.value,
    enabled: alarm.enabled === undefined ? 1 : alarm.enabled ? 1 : 0,
  };
  const connection = await connect();
  try {
    await connection.execute(
      `
        INSERT INTO alarms (
          id, installation_id, parameter, condition_type,
          threshold_value, enabled, last_state, last_triggered_at,
          generation_id, revision
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
      `,
      [
        row.id,
        installationId,
        row.parameter,
        row.condition,
        String(row.value),
        row.enabled,
        alarm.lastState ? 1 : 0,
        alarm.lastTriggeredAt || null,
        randomBytes(16),
      ]
    );
    return row.id;
  } finally {
    await connection.end();
  }
}

async function queryRows(connect, sql, values = []) {
  const connection = await connect();
  try {
    const [rows] = await connection.execute(sql, values);
    return rows;
  } finally {
    await connection.end();
  }
}

function createBarrier(expected) {
  let arrived = 0;
  let release;
  const released = new Promise((resolve) => {
    release = resolve;
  });
  const timeout = setTimeout(release, 10000);
  return async function waitForPeers() {
    arrived += 1;
    if (arrived >= expected) {
      clearTimeout(timeout);
      release();
    }
    await released;
  };
}

async function startTestApi(connect, {
  maxAlarmsPerDevice = 20,
  simultaneousConnections = 0,
} = {}) {
  const waitForPeers = simultaneousConnections
    ? createBarrier(simultaneousConnections)
    : null;
  const acquireConnection = async () => {
    const connection = await connect();
    if (waitForPeers) {
      await waitForPeers();
    }
    return connection;
  };
  const controller = createAlarmsController({
    getConnection: acquireConnection,
    maxAlarmsPerDevice,
  });
  const app = express();
  app.use(express.json());
  app.post('/api/alarms', controller.createAlarm);
  app.get('/api/alarms/limits', controller.getAlarmLimits);
  app.get('/api/alarms/:installationId', controller.getAlarmsByInstallation);
  app.patch('/api/alarms/:id', controller.updateAlarm);
  app.delete('/api/alarms/:id', controller.deleteAlarm);
  app.use((error, req, res, next) => {
    res.status(500).json({
      error: 'Internal server error',
      code: 'INTERNAL_ERROR',
      databaseCode: error.code,
      databaseErrno: error.errno,
      databaseMessage: error.message,
    });
  });

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}/api/alarms`,
    async close() {
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    },
  };
}

async function startV2TestApi(connect) {
  const keyring = parseKeyring({
    keysValue: `1:${randomBytes(32).toString('base64url')}`,
    activeVersionValue: '1',
  });
  const configuration = {
    keyring,
    tokenKeyring: parseKeyring({
      keysValue: `1:${randomBytes(32).toString('base64url')}`,
      activeVersionValue: '1',
    }),
    registrationEnabled: true,
    trustedProxies: false,
    rateLimits: {
      registration: { max: 1000, windowMs: 60 * 1000 },
      authentication: { max: 1000, windowMs: 60 * 1000 },
      rotation: { max: 1000, windowMs: 60 * 1000 },
      writes: { max: 1000, windowMs: 60 * 1000 },
    },
  };
  const errors = [];
  const app = createApplication({
    configuration,
    logger: {
      info() {},
      warn() {},
      error: (...args) => errors.push(args),
    },
    acquireConnection: connect,
    schemaReady: true,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    errors,
    tokenKeyring: configuration.tokenKeyring,
    async close() {
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    },
  };
}

async function request(baseUrl, method, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body === undefined
      ? undefined
      : { 'content-type': 'application/json' },
    body: body === undefined
      ? undefined
      : JSON.stringify(body),
  });
  return {
    status: response.status,
    body: response.status === 204
      ? null
      : await response.json(),
  };
}

async function requestV2(api, method, path, {
  bearer,
  body,
} = {}) {
  const headers = {};
  if (bearer) {
    headers.authorization = `Bearer ${bearer}`;
  }
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(`${api.baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    status: response.status,
    body: response.status === 204 ? null : await response.json(),
  };
}

async function cleanupInstallation(connect, installationId) {
  const connection = await connect();
  try {
    await connection.execute(
      'DELETE FROM push_devices WHERE installation_id = ?',
      [installationId]
    );
  } finally {
    await connection.end();
  }
}

async function assertNoDuplicateIdentities(connect, installationId) {
  const rows = await queryRows(
    connect,
    `
      SELECT parameter, condition_type, threshold_value
      FROM alarms
      WHERE installation_id = ?
    `,
    [installationId]
  );
  const identities = rows.map((row) =>
    conditionIdentity(
      row.parameter,
      row.condition_type,
      row.threshold_value
    )
  );
  assert.equal(new Set(identities).size, identities.length);
  return rows;
}

async function assertConnectionsClosed(connect, threadIds) {
  if (threadIds.size === 0) {
    return;
  }
  const ids = [...threadIds];
  const placeholders = ids.map(() => '?').join(', ');
  const rows = await queryRows(
    connect,
    `
      SELECT ID
      FROM information_schema.PROCESSLIST
      WHERE ID IN (${placeholders})
    `,
    ids
  );
  assert.deepEqual(rows, []);
}

test('real MariaDB alarm transaction integration', async (t) => {
  const config = readTestConfig();
  const connector = createConnector(config);
  const isolation = await ensureTestSchema(connector.connect);
  t.diagnostic(`MariaDB session isolation observed: ${isolation}`);

  await t.test('serializes the final available alarm slot', async (subtest) => {
    const installationId = await insertDevice(connector.connect);
    subtest.after(() =>
      cleanupInstallation(connector.connect, installationId)
    );
    for (let index = 0; index < 19; index += 1) {
      await insertAlarm(connector.connect, installationId, {
        parameter: 'solarflux',
        value: 100 + index,
      });
    }

    const api = await startTestApi(connector.connect, {
      maxAlarmsPerDevice: 20,
      simultaneousConnections: 2,
    });
    subtest.after(() => api.close());
    const results = await Promise.all([
      request(api.baseUrl, 'POST', '/', {
        id: randomUUID(),
        installationId,
        parameter: 'solarflux',
        condition: 'greater',
        value: 500,
      }),
      request(api.baseUrl, 'POST', '/', {
        id: randomUUID(),
        installationId,
        parameter: 'solarflux',
        condition: 'greater',
        value: 501,
      }),
    ]);

    assert.deepEqual(results.map((result) => result.status).sort(), [201, 409]);
    const rows = await queryRows(
      connector.connect,
      'SELECT COUNT(*) AS count FROM alarms WHERE installation_id = ?',
      [installationId]
    );
    assert.equal(Number(rows[0].count), 20);
  });

  await t.test('serializes equivalent concurrent creates', async (subtest) => {
    const installationId = await insertDevice(connector.connect);
    subtest.after(() =>
      cleanupInstallation(connector.connect, installationId)
    );
    const api = await startTestApi(connector.connect, {
      simultaneousConnections: 2,
    });
    subtest.after(() => api.close());
    const results = await Promise.all([
      request(api.baseUrl, 'POST', '/', {
        id: randomUUID(),
        installationId,
        parameter: 'kIndex',
        condition: 'greater',
        value: '5',
      }),
      request(api.baseUrl, 'POST', '/', {
        id: randomUUID(),
        installationId,
        parameter: 'K-INDEX',
        condition: 'greater',
        value: '5.00',
      }),
    ]);

    assert.deepEqual(results.map((result) => result.status).sort(), [201, 409]);
    assert.equal(
      (await assertNoDuplicateIdentities(
        connector.connect,
        installationId
      )).length,
      1
    );
  });

  await t.test('serializes create against a condition edit', async (subtest) => {
    const installationId = await insertDevice(connector.connect);
    const alarmId = await insertAlarm(connector.connect, installationId);
    subtest.after(() =>
      cleanupInstallation(connector.connect, installationId)
    );
    const api = await startTestApi(connector.connect, {
      simultaneousConnections: 2,
    });
    subtest.after(() => api.close());
    const results = await Promise.all([
      request(api.baseUrl, 'POST', '/', {
        id: randomUUID(),
        installationId,
        parameter: 'solarflux',
        condition: 'greater',
        value: 100,
      }),
      request(api.baseUrl, 'PATCH', `/${alarmId}`, {
        parameter: 'solarflux',
        condition: 'greater',
        value: 100,
      }),
    ]);

    const statuses = results.map((result) => result.status);
    assert.equal(statuses.filter((status) => status === 409).length, 1);
    assert.ok(
      statuses.includes(200) || statuses.includes(201),
      `expected a successful create or edit, got ${statuses.join(', ')}`
    );
    const rows = await assertNoDuplicateIdentities(
      connector.connect,
      installationId
    );
    subtest.diagnostic(JSON.stringify({
      statuses,
      conditions: rows.map((row) => ({
        parameter: row.parameter,
        condition: row.condition_type,
        value: row.threshold_value,
      })),
    }));
    const matchingRows = rows.filter((row) =>
        conditionIdentity(
          row.parameter,
          row.condition_type,
          row.threshold_value
        ) === conditionIdentity('solarflux', 'greater', '100')
    );
    assert.equal(
      matchingRows.length,
      1,
      `statuses=${JSON.stringify(statuses)} rows=${JSON.stringify(rows)}`
    );
  });

  await t.test('serializes two edits toward the same condition', async (subtest) => {
    const installationId = await insertDevice(connector.connect);
    const alarmA = await insertAlarm(connector.connect, installationId);
    const alarmB = await insertAlarm(connector.connect, installationId, {
      parameter: 'aIndex',
      value: 2,
    });
    subtest.after(() =>
      cleanupInstallation(connector.connect, installationId)
    );
    const api = await startTestApi(connector.connect, {
      simultaneousConnections: 2,
    });
    subtest.after(() => api.close());
    const results = await Promise.all([
      request(api.baseUrl, 'PATCH', `/${alarmA}`, {
        parameter: 'solarflux',
        condition: 'greater',
        value: 100,
      }),
      request(api.baseUrl, 'PATCH', `/${alarmB}`, {
        parameter: 'solarflux',
        condition: 'greater',
        value: 100,
      }),
    ]);

    assert.deepEqual(
      results.map((result) => result.status).sort(),
      [200, 409],
      `responses=${JSON.stringify(results.map((result) => ({
        status: result.status,
        code: result.body && result.body.code,
        databaseCode: result.body && result.body.databaseCode,
        databaseMessage: result.body && result.body.databaseMessage,
      })))}`
    );
    const rows = await assertNoDuplicateIdentities(
      connector.connect,
      installationId
    );
    assert.equal(rows.length, 2);
  });

  await t.test('different installations proceed independently', async (subtest) => {
    const first = await insertDevice(connector.connect);
    const second = await insertDevice(connector.connect);
    subtest.after(async () => {
      await cleanupInstallation(connector.connect, first);
      await cleanupInstallation(connector.connect, second);
    });
    const api = await startTestApi(connector.connect, {
      simultaneousConnections: 2,
    });
    subtest.after(() => api.close());
    const results = await Promise.all([
      request(api.baseUrl, 'POST', '/', {
        id: randomUUID(),
        installationId: first,
        parameter: 'solarflux',
        condition: 'greater',
        value: 100,
      }),
      request(api.baseUrl, 'POST', '/', {
        id: randomUUID(),
        installationId: second,
        parameter: 'solarflux',
        condition: 'greater',
        value: 100,
      }),
    ]);
    assert.deepEqual(results.map((result) => result.status), [201, 201]);
  });

  await t.test('delete races with create and edit without leaving duplicates', async (subtest) => {
    const installationA = await insertDevice(connector.connect);
    const alarmA = await insertAlarm(connector.connect, installationA);
    subtest.after(() =>
      cleanupInstallation(connector.connect, installationA)
    );
    const apiA = await startTestApi(connector.connect, {
      simultaneousConnections: 2,
    });
    subtest.after(() => apiA.close());
    const createDelete = await Promise.all([
      request(apiA.baseUrl, 'DELETE', `/${alarmA}`),
      request(apiA.baseUrl, 'POST', '/', {
        id: randomUUID(),
        installationId: installationA,
        parameter: 'kIndex',
        condition: 'greater',
        value: 5,
      }),
    ]);
    assert.equal(createDelete[0].status, 204);
    assert.ok([201, 409].includes(createDelete[1].status));
    const afterCreateDelete = await assertNoDuplicateIdentities(
      connector.connect,
      installationA
    );
    assert.ok(afterCreateDelete.length <= 1);

    const installationB = await insertDevice(connector.connect);
    const alarmB = await insertAlarm(connector.connect, installationB);
    subtest.after(() =>
      cleanupInstallation(connector.connect, installationB)
    );
    const apiB = await startTestApi(connector.connect, {
      simultaneousConnections: 2,
    });
    subtest.after(() => apiB.close());
    const editDelete = await Promise.all([
      request(apiB.baseUrl, 'DELETE', `/${alarmB}`),
      request(apiB.baseUrl, 'PATCH', `/${alarmB}`, { value: 6 }),
    ]);
    assert.equal(editDelete[0].status, 204);
    assert.ok([200, 404].includes(editDelete[1].status));
    const remaining = await queryRows(
      connector.connect,
      'SELECT id FROM alarms WHERE id = ?',
      [alarmB]
    );
    assert.equal(remaining.length, 0);
  });

  await t.test('rolls back SQL errors and releases connections and row locks', async (subtest) => {
    const first = await insertDevice(connector.connect);
    const second = await insertDevice(connector.connect);
    subtest.after(async () => {
      await cleanupInstallation(connector.connect, first);
      await cleanupInstallation(connector.connect, second);
    });

    const api = await startTestApi(connector.connect);
    subtest.after(() => api.close());
    const triggerConnection = await connector.connect();
    try {
      await triggerConnection.query(`
        CREATE TRIGGER dxsun_test_force_alarm_insert_failure
        BEFORE INSERT ON alarms
        FOR EACH ROW
        SIGNAL SQLSTATE '45000'
          SET MESSAGE_TEXT = 'synthetic integration-test failure'
      `);
    } finally {
      await triggerConnection.end();
    }

    try {
      const result = await request(api.baseUrl, 'POST', '/', {
        id: randomUUID(),
        installationId: second,
        parameter: 'solarflux',
        condition: 'greater',
        value: 100,
      });
      assert.equal(result.status, 500);
    } finally {
      const cleanupConnection = await connector.connect();
      try {
        await cleanupConnection.query(
          'DROP TRIGGER IF EXISTS dxsun_test_force_alarm_insert_failure'
        );
      } finally {
        await cleanupConnection.end();
      }
    }

    const rowsAfterError = await queryRows(
      connector.connect,
      'SELECT id FROM alarms WHERE installation_id = ?',
      [second]
    );
    assert.deepEqual(rowsAfterError, []);

    const lockConnection = await connector.connect();
    try {
      await lockConnection.beginTransaction();
      const [locked] = await lockConnection.execute(
        'SELECT installation_id FROM push_devices WHERE installation_id = ? FOR UPDATE',
        [second]
      );
      assert.equal(locked.length, 1);
      await lockConnection.commit();
    } finally {
      await lockConnection.end();
    }

    const retry = await request(api.baseUrl, 'POST', '/', {
      id: randomUUID(),
      installationId: second,
      parameter: 'solarflux',
      condition: 'greater',
      value: 100,
    });
    assert.equal(retry.status, 201);
  });

  await t.test('serializes revision increments from concurrent effective edits', async (subtest) => {
    const installationId = await insertDevice(connector.connect);
    const alarmId = await insertAlarm(connector.connect, installationId);
    subtest.after(() =>
      cleanupInstallation(connector.connect, installationId)
    );
    const api = await startTestApi(connector.connect, {
      simultaneousConnections: 2,
    });
    subtest.after(() => api.close());

    const results = await Promise.all([
      request(api.baseUrl, 'PATCH', `/${alarmId}`, { value: '6' }),
      request(api.baseUrl, 'PATCH', `/${alarmId}`, { value: '7' }),
    ]);
    assert.deepEqual(results.map((result) => result.status), [200, 200]);
    const rows = await queryRows(
      connector.connect,
      'SELECT threshold_value, CAST(revision AS CHAR) AS revision FROM alarms WHERE id = ?',
      [alarmId]
    );
    assert.ok(['6', '7'].includes(rows[0].threshold_value));
    assert.equal(rows[0].revision, '2');
  });

  await t.test('rolls back a revision increment when the alarm update fails', async (subtest) => {
    const installationId = await insertDevice(connector.connect);
    const alarmId = await insertAlarm(connector.connect, installationId);
    subtest.after(() =>
      cleanupInstallation(connector.connect, installationId)
    );
    const connection = await connector.connect();
    try {
      await connection.query(`
        CREATE TRIGGER dxsun_test_abort_alarm_update
        BEFORE UPDATE ON alarms
        FOR EACH ROW
        SIGNAL SQLSTATE '45000'
          SET MESSAGE_TEXT = 'synthetic revision rollback'
      `);
    } finally {
      await connection.end();
    }

    const api = await startTestApi(connector.connect);
    subtest.after(async () => {
      await api.close();
      const cleanup = await connector.connect();
      try {
        await cleanup.query(
          'DROP TRIGGER IF EXISTS dxsun_test_abort_alarm_update'
        );
      } finally {
        await cleanup.end();
      }
    });
    const result = await request(
      api.baseUrl,
      'PATCH',
      `/${alarmId}`,
      { value: '6' }
    );
    assert.equal(result.status, 500);
    const rows = await queryRows(
      connector.connect,
      'SELECT threshold_value, CAST(revision AS CHAR) AS revision FROM alarms WHERE id = ?',
      [alarmId]
    );
    assert.equal(rows[0].threshold_value, '5');
    assert.equal(rows[0].revision, '0');
  });

  await t.test('fails at unsigned BIGINT maximum instead of wrapping revision', async (subtest) => {
    const installationId = await insertDevice(connector.connect);
    const alarmId = await insertAlarm(connector.connect, installationId);
    subtest.after(() =>
      cleanupInstallation(connector.connect, installationId)
    );
    const maximum = '18446744073709551615';
    const connection = await connector.connect();
    try {
      await connection.execute(
        'UPDATE alarms SET revision = ? WHERE id = ?',
        [maximum, alarmId]
      );
    } finally {
      await connection.end();
    }

    const api = await startTestApi(connector.connect);
    subtest.after(() => api.close());
    const result = await request(
      api.baseUrl,
      'PATCH',
      `/${alarmId}`,
      { value: '6' }
    );
    assert.equal(result.status, 500);
    const rows = await queryRows(
      connector.connect,
      'SELECT threshold_value, CAST(revision AS CHAR) AS revision FROM alarms WHERE id = ?',
      [alarmId]
    );
    assert.equal(rows[0].threshold_value, '5');
    assert.equal(rows[0].revision, maximum);
  });

  await t.test('rejects evaluator writes after condition/enabled ABA and ID recreation', async (subtest) => {
    async function runPausedEvaluation(installationId, alarmId, mutate) {
      let markSending;
      let releaseSending;
      const sending = new Promise((resolve) => {
        markSending = resolve;
      });
      const resume = new Promise((resolve) => {
        releaseSending = resolve;
      });
      const evaluator = createAlarmEvaluator({
        acquireConnection: connector.connect,
        sendNotification: async () => {
          markSending();
          await resume;
          return { status: 'sent' };
        },
        log: { info() {}, warn() {}, error() {} },
      });

      const evaluation = evaluator.evaluateSolarAlarms({ kIndex: 6 });
      await sending;
      try {
        await mutate();
      } finally {
        releaseSending();
      }
      await evaluation;
      return queryRows(
        connector.connect,
        `SELECT
           id,
           installation_id,
           parameter,
           condition_type,
           threshold_value,
           enabled,
           generation_id,
           CAST(revision AS CHAR) AS revision,
           last_state,
           DATE_FORMAT(last_triggered_at, '%Y-%m-%d %H:%i:%s') AS last_triggered_at
         FROM alarms
         WHERE id = ? AND installation_id = ?`,
        [alarmId, installationId]
      );
    }

    const conditionInstallation = await insertDevice(
      connector.connect,
      randomUUID(),
      { pushToken: 'synthetic-test-token' }
    );
    const conditionAlarm = await insertAlarm(
      connector.connect,
      conditionInstallation,
      { lastTriggeredAt: '2024-01-02 03:04:05' }
    );
    subtest.after(() =>
      cleanupInstallation(connector.connect, conditionInstallation)
    );
    const conditionRows = await runPausedEvaluation(
      conditionInstallation,
      conditionAlarm,
      async () => {
        const connection = await connector.connect();
        try {
          await connection.execute(
            `UPDATE alarms
             SET threshold_value = '7', revision = revision + 1
             WHERE id = ?`,
            [conditionAlarm]
          );
          await connection.execute(
            `UPDATE alarms
             SET threshold_value = '5', revision = revision + 1
             WHERE id = ?`,
            [conditionAlarm]
          );
        } finally {
          await connection.end();
        }
      }
    );
    assert.equal(conditionRows[0].threshold_value, '5');
    assert.equal(String(conditionRows[0].revision), '2');
    assert.equal(conditionRows[0].last_state, 0);
    assert.equal(
      conditionRows[0].last_triggered_at,
      '2024-01-02 03:04:05'
    );

    const enabledInstallation = await insertDevice(
      connector.connect,
      randomUUID(),
      { pushToken: 'synthetic-test-token' }
    );
    const enabledAlarm = await insertAlarm(
      connector.connect,
      enabledInstallation
    );
    subtest.after(() =>
      cleanupInstallation(connector.connect, enabledInstallation)
    );
    const enabledRows = await runPausedEvaluation(
      enabledInstallation,
      enabledAlarm,
      async () => {
        const connection = await connector.connect();
        try {
          await connection.execute(
            'UPDATE alarms SET enabled = 0, revision = revision + 1 WHERE id = ?',
            [enabledAlarm]
          );
          await connection.execute(
            'UPDATE alarms SET enabled = 1, revision = revision + 1 WHERE id = ?',
            [enabledAlarm]
          );
        } finally {
          await connection.end();
        }
      }
    );
    assert.equal(enabledRows[0].enabled, 1);
    assert.equal(String(enabledRows[0].revision), '2');
    assert.equal(enabledRows[0].last_state, 0);

    const recreationInstallation = await insertDevice(
      connector.connect,
      randomUUID(),
      { pushToken: 'synthetic-test-token' }
    );
    const recreationAlarm = await insertAlarm(
      connector.connect,
      recreationInstallation
    );
    subtest.after(() =>
      cleanupInstallation(connector.connect, recreationInstallation)
    );
    const [oldGenerationRows] = await connector.connect().then(
      async (connection) => {
        try {
          return await connection.execute(
            'SELECT generation_id FROM alarms WHERE id = ?',
            [recreationAlarm]
          );
        } finally {
          await connection.end();
        }
      }
    );
    const recreatedRows = await runPausedEvaluation(
      recreationInstallation,
      recreationAlarm,
      async () => {
        const connection = await connector.connect();
        try {
          await connection.execute('DELETE FROM alarms WHERE id = ?', [
            recreationAlarm,
          ]);
        } finally {
          await connection.end();
        }
        await insertAlarm(
          connector.connect,
          recreationInstallation,
          { id: recreationAlarm }
        );
      }
    );
    assert.notDeepEqual(
      recreatedRows[0].generation_id,
      oldGenerationRows[0].generation_id
    );
    assert.equal(recreatedRows[0].revision, '0');
    assert.equal(recreatedRows[0].last_state, 0);
    assert.equal(recreatedRows[0].last_triggered_at, null);
  });

  await t.test('rearm SQL is revision-guarded during a real MariaDB lock wait', async (subtest) => {
    const installationId = await insertDevice(connector.connect);
    const alarmId = await insertAlarm(
      connector.connect,
      installationId,
      { lastState: 1 }
    );
    subtest.after(() =>
      cleanupInstallation(connector.connect, installationId)
    );

    let markSnapshot;
    const snapshotReady = new Promise((resolve) => {
      markSnapshot = resolve;
    });
    const acquireConnection = async (options) => {
      const connection = await connector.connect(options);
      const execute = connection.execute.bind(connection);
      let signaled = false;
      connection.execute = async (sql, values) => {
        const result = await execute(sql, values);
        const query = sql.replace(/\s+/g, ' ');
        if (
          !signaled &&
          query.includes('FROM alarms a') &&
          query.includes('WHERE a.enabled = 1')
        ) {
          signaled = true;
          markSnapshot();
        }
        return result;
      };
      return connection;
    };
    const evaluator = createAlarmEvaluator({
      acquireConnection,
      sendNotification: async () => {
        assert.fail('NO_MATCH rearm must not send a notification');
      },
      log: { info() {}, warn() {}, error() {} },
    });
    const lockConnection = await connector.connect();
    let evaluation;
    try {
      await lockConnection.beginTransaction();
      await lockConnection.execute(
        'SELECT id FROM alarms WHERE id = ? FOR UPDATE',
        [alarmId]
      );
      evaluation = evaluator.evaluateSolarAlarms({ kIndex: 4 });
      await snapshotReady;
      await lockConnection.execute(
        `UPDATE alarms
         SET threshold_value = '7', revision = revision + 1
         WHERE id = ?`,
        [alarmId]
      );
      await lockConnection.execute(
        `UPDATE alarms
         SET threshold_value = '5',
             last_state = 1,
             revision = revision + 1
         WHERE id = ?`,
        [alarmId]
      );
      await lockConnection.commit();
      await evaluation;
    } finally {
      await lockConnection.rollback().catch(() => {});
      await lockConnection.end();
    }

    const rows = await queryRows(
      connector.connect,
      'SELECT last_state, CAST(revision AS CHAR) AS revision FROM alarms WHERE id = ?',
      [alarmId]
    );
    assert.equal(rows[0].last_state, 1);
    assert.equal(rows[0].revision, '2');
  });

  await t.test('evaluates revisions above Number.MAX_SAFE_INTEGER exactly', async (subtest) => {
    const installationId = await insertDevice(
      connector.connect,
      randomUUID(),
      { pushToken: 'synthetic-test-token' }
    );
    const alarmId = await insertAlarm(connector.connect, installationId);
    subtest.after(() =>
      cleanupInstallation(connector.connect, installationId)
    );
    const exactRevision = '9007199254740993';
    const connection = await connector.connect();
    try {
      await connection.execute(
        'UPDATE alarms SET revision = ? WHERE id = ?',
        [exactRevision, alarmId]
      );
    } finally {
      await connection.end();
    }

    const evaluator = createAlarmEvaluator({
      acquireConnection: connector.connect,
      sendNotification: async () => ({ status: 'sent' }),
      log: { info() {}, warn() {}, error() {} },
    });
    await evaluator.evaluateSolarAlarms({ kIndex: 6 });
    const rows = await queryRows(
      connector.connect,
      'SELECT last_state, CAST(revision AS CHAR) AS revision FROM alarms WHERE id = ?',
      [alarmId]
    );
    assert.equal(rows[0].last_state, 1);
    assert.equal(rows[0].revision, exactRevision);
  });

  await t.test('does not clear a refreshed FCM token after the old token fails', async (subtest) => {
    const installationId = await insertDevice(
      connector.connect,
      randomUUID(),
      { pushToken: 'synthetic-old-token' }
    );
    await insertAlarm(connector.connect, installationId);
    subtest.after(() =>
      cleanupInstallation(connector.connect, installationId)
    );

    const evaluator = createAlarmEvaluator({
      acquireConnection: connector.connect,
      sendNotification: async () => {
        const connection = await connector.connect();
        try {
          await connection.execute(
            'UPDATE push_devices SET push_token = ? WHERE installation_id = ?',
            ['synthetic-new-token', installationId]
          );
        } finally {
          await connection.end();
        }
        return { status: 'invalid-token' };
      },
      log: { info() {}, warn() {}, error() {} },
    });
    await evaluator.evaluateSolarAlarms({ kIndex: 6 });
    const rows = await queryRows(
      connector.connect,
      'SELECT push_token FROM push_devices WHERE installation_id = ?',
      [installationId]
    );
    assert.equal(rows[0].push_token, 'synthetic-new-token');
  });

  await t.test('registers idempotently and rejects a legacy UUID collision generically', async (subtest) => {
    const api = await startV2TestApi(connector.connect);
    subtest.after(() => api.close());
    const credential = createCredential();
    const registration = {
      platform: 'android',
      language: 'es',
      notificationsEnabled: false,
    };

    const created = await requestV2(
      api,
      'POST',
      '/api/v2/installations',
      { bearer: credential.bearer, body: registration }
    );
    assert.equal(created.status, 201);
    assert.equal(created.body.installationId, credential.installationId);
    subtest.after(() =>
      cleanupInstallation(connector.connect, credential.installationId)
    );

    const retry = await requestV2(
      api,
      'POST',
      '/api/v2/installations',
      {
        bearer: credential.bearer,
        body: { ...registration, language: 'en' },
      }
    );
    assert.equal(retry.status, 200);

    const [registeredRows] = await connector.connect().then(
      async (connection) => {
        try {
          return await connection.execute(
            `SELECT
               auth_state,
               credential_verifier,
               credential_key_version,
               push_token
             FROM push_devices
             WHERE installation_id = ?`,
            [credential.installationId]
          );
        } finally {
          await connection.end();
        }
      }
    );
    assert.equal(registeredRows.length, 1);
    assert.equal(registeredRows[0].auth_state, 'authenticated');
    assert.equal(registeredRows[0].credential_key_version, 1);
    assert.equal(registeredRows[0].credential_verifier.length, 32);
    assert.notDeepEqual(
      registeredRows[0].credential_verifier,
      Buffer.from(credential.secret, 'base64url')
    );
    assert.equal(registeredRows[0].push_token, null);

    const legacyCredential = createCredential();
    await insertDevice(
      connector.connect,
      legacyCredential.installationId,
      { pushToken: 'synthetic-legacy-token' }
    );
    subtest.after(() =>
      cleanupInstallation(connector.connect, legacyCredential.installationId)
    );
    const conflict = await requestV2(
      api,
      'POST',
      '/api/v2/installations',
      {
        bearer: legacyCredential.bearer,
        body: registration,
      }
    );
    assert.equal(conflict.status, 409);
    assert.deepEqual(conflict.body, {
      error: 'Installation credential conflicts with existing data',
      code: 'INSTALLATION_CONFLICT',
    });
  });

  await t.test('metadata CAS, HMAC invalidation, ABA and saturation', async (subtest) => {
    let gateLocks = false;
    const barrier = createBarrier(2);
    const connect = async () => {
      const connection = await connector.connect();
      const execute = connection.execute.bind(connection);
      connection.execute = async (sql, values) => {
        if (gateLocks && /credential_key_version\s+FROM push_devices[\s\S]*FOR UPDATE/i.test(sql)) {
          await barrier();
        }
        return execute(sql, values);
      };
      return connection;
    };
    const api = await startV2TestApi(connect);
    subtest.after(() => api.close());
    const credential = createCredential();
    subtest.after(() => cleanupInstallation(connector.connect, credential.installationId));
    const request = (method, body) => requestV2(api, method, '/api/v2/installations/me', {
      bearer: credential.bearer, ...(body ? { body } : {}),
    });
    const rejectedInitial = await requestV2(api, 'POST', '/api/v2/installations', {
      bearer: credential.bearer,
      body: { platform: 'android', pushToken: 'synthetic-A' },
    });
    assert.equal(rejectedInitial.body.code, 'INITIAL_PUSH_METADATA_NOT_ALLOWED');
    const created = await requestV2(api, 'POST', '/api/v2/installations', {
      bearer: credential.bearer, body: { platform: 'android' },
    });
    assert.equal(created.status, 201);
    assert.equal((await requestV2(api, 'POST', '/api/v2/installations', {
      bearer: credential.bearer, body: { platform: 'android', notificationsEnabled: true },
    })).body.code, 'INITIAL_PUSH_METADATA_NOT_ALLOWED');
    gateLocks = true;
    const concurrent = await Promise.all([
      request('PATCH', { expectedRevision: '0', intentSequence: '3', language: 'es' }),
      request('PATCH', { expectedRevision: '0', intentSequence: '4', language: 'en' }),
    ]);
    gateLocks = false;
    assert.deepEqual(concurrent.map((r) => r.status).sort(), [200, 409]);
    assert.equal(concurrent.find((r) => r.status === 409).body.code, 'METADATA_REVISION_CONFLICT');
    const stale = await request('PATCH', { expectedRevision: '1', intentSequence: '1', language: 'fr' });
    assert.equal(stale.body.code, 'METADATA_INTENT_STALE');
    const noOp = await request('PATCH', { expectedRevision: '1', intentSequence: '5', notificationsEnabled: false });
    assert.equal(noOp.body.metadataRevision, '2');
    const enableA = await request('PATCH', {
      expectedRevision: '2', intentSequence: '6', notificationsEnabled: true, pushToken: 'synthetic-A',
    });
    assert.equal(enableA.status, 200);
    await insertAlarm(connector.connect, credential.installationId);
    const evaluator = createAlarmEvaluator({
      acquireConnection: connector.connect,
      tokenKeyring: api.tokenKeyring,
      pushGuard: { acquire: async () => async () => {} },
      sendNotification: async () => ({ status: 'invalid-token' }),
      log: { info() {}, warn() {}, error() {} },
    });
    await evaluator.evaluateSolarAlarms({ kIndex: 6 });
    let profile = await request('GET');
    assert.equal(profile.body.pushTokenStatus, 'invalidated');
    assert.equal(profile.body.notificationsEnabled, false);
    assert.equal(profile.body.metadataRevision, '4');
    assert.equal(JSON.stringify(profile.body).includes('synthetic-A'), false);
    const rejectedA = await request('PATCH', {
      expectedRevision: '4', intentSequence: '7', pushToken: 'synthetic-A',
    });
    assert.equal(rejectedA.body.code, 'PUSH_TOKEN_INVALIDATED');
    assert.equal((await request('PATCH', {
      expectedRevision: '4', intentSequence: '7', notificationsEnabled: true, pushToken: 'synthetic-B',
    })).status, 200);
    await evaluator.evaluateSolarAlarms({ kIndex: 6 });
    for (const token of ['synthetic-A', 'synthetic-B']) {
      const rejected = await request('PATCH', { expectedRevision: '6', intentSequence: '8', pushToken: token });
      assert.equal(rejected.body.code, 'PUSH_TOKEN_INVALIDATED');
    }
    assert.equal((await request('PATCH', {
      expectedRevision: '6', intentSequence: '8', notificationsEnabled: true, pushToken: 'synthetic-C',
    })).status, 200);

    let reachedSend;
    const inSend = new Promise((resolve) => { reachedSend = resolve; });
    let releaseSend;
    const waiting = new Promise((resolve) => { releaseSend = resolve; });
    const delayedEvaluator = createAlarmEvaluator({
      acquireConnection: connector.connect,
      tokenKeyring: api.tokenKeyring,
      pushGuard: { acquire: async () => async () => {} },
      sendNotification: async () => { reachedSend(); await waiting; return { status: 'invalid-token' }; },
      log: { info() {}, warn() {}, error() {} },
    });
    const evaluation = delayedEvaluator.evaluateSolarAlarms({ kIndex: 6 });
    await inSend;
    assert.equal((await request('PATCH', {
      expectedRevision: '7', intentSequence: '9', notificationsEnabled: true, pushToken: 'synthetic-D',
    })).status, 200);
    assert.equal((await request('PATCH', {
      expectedRevision: '8', intentSequence: '10', notificationsEnabled: true, pushToken: 'synthetic-C',
    })).status, 200);
    releaseSend();
    await evaluation;
    const state = await queryRows(connector.connect,
      'SELECT push_token, push_token_status FROM push_devices WHERE installation_id = ?', [credential.installationId]);
    assert.equal(state[0].push_token, 'synthetic-C');
    assert.equal(state[0].push_token_status, 'present');

    const connection = await connector.connect();
    try {
      for (let slot = 3; slot <= 8; slot += 1) {
        await connection.execute(`INSERT INTO push_device_invalid_tokens
          (installation_id, slot, invalidated_token_verifier, invalidated_token_key_version)
          VALUES (?, ?, ?, 1)`, [
          credential.installationId, slot,
          tokenVerifier(api.tokenKeyring.keys.get(1), credential.installationId, `synthetic-old-${slot}`),
        ]);
      }
    } finally { await connection.end(); }
    const full = await request('PATCH', { expectedRevision: '9', intentSequence: '11', pushToken: 'synthetic-E' });
    assert.equal(full.body.code, 'PUSH_TOKEN_HISTORY_FULL');
    assert.equal((await request('PATCH', {
      expectedRevision: '9', intentSequence: '11', notificationsEnabled: false,
    })).status, 200);
    assert.equal((await request('PATCH', {
      expectedRevision: '10', intentSequence: '12', pushToken: null,
    })).status, 200);
    profile = await request('GET');
    assert.equal(profile.body.pushTokenStatus, 'none');
    assert.equal(profile.body.notificationsEnabled, false);
    assert.equal((await queryRows(connector.connect,
      'SELECT COUNT(*) AS count FROM push_device_invalid_tokens WHERE installation_id = ?',
      [credential.installationId]))[0].count, 8);
    assert.equal((await requestV2(api, 'POST', '/api/v2/installations/me/revoke', {
      bearer: credential.bearer,
    })).status, 204);
    assert.equal((await queryRows(connector.connect,
      'SELECT COUNT(*) AS count FROM push_device_invalid_tokens WHERE installation_id = ?',
      [credential.installationId]))[0].count, 0);
  });

  await t.test('metadata unknown, missing keys, precise counters and terminal overflow', async (subtest) => {
    const api = await startV2TestApi(connector.connect);
    subtest.after(() => api.close());
    const credential = createCredential();
    subtest.after(() => cleanupInstallation(connector.connect, credential.installationId));
    const call = (method, body) => requestV2(api, method, '/api/v2/installations/me', {
      bearer: credential.bearer, ...(body ? { body } : {}),
    });
    assert.equal((await requestV2(api, 'POST', '/api/v2/installations', {
      bearer: credential.bearer, body: { platform: 'android', notificationsEnabled: true },
    })).body.code, 'INITIAL_PUSH_METADATA_NOT_ALLOWED');
    assert.equal((await requestV2(api, 'POST', '/api/v2/installations', {
      bearer: credential.bearer, body: { platform: 'android' },
    })).status, 201);
    for (const bad of [0, '01', '-1', '18446744073709551616', '1e2']) {
      assert.equal((await call('PATCH', {
        expectedRevision: bad, intentSequence: '1', language: 'es',
      })).body.code, 'INVALID_METADATA_REVISION');
    }
    const key = api.tokenKeyring.keys.get(1);
    api.tokenKeyring.keys.delete(1);
    assert.equal((await call('PATCH', {
      expectedRevision: '0', intentSequence: '1', pushToken: 'synthetic-A',
    })).body.code, 'TOKEN_VERIFIER_UNAVAILABLE');
    assert.equal((await call('PATCH', {
      expectedRevision: '0', intentSequence: '1', language: 'es',
    })).status, 200);
    api.tokenKeyring.keys.set(1, key);
    let connection = await connector.connect();
    try {
      await connection.execute(`UPDATE push_devices SET push_token_status = 'unknown'
        WHERE installation_id = ?`, [credential.installationId]);
    } finally { await connection.end(); }
    assert.equal((await call('PATCH', {
      expectedRevision: '1', intentSequence: '2', pushToken: 'synthetic-A',
    })).body.code, 'PUSH_TOKEN_RECOVERY_REQUIRED');
    assert.equal((await call('PATCH', {
      expectedRevision: '1', intentSequence: '2', pushToken: null,
    })).status, 200);
    assert.equal((await call('GET')).body.pushTokenStatus, 'unknown');
    connection = await connector.connect();
    try {
      await connection.execute(`UPDATE push_devices SET push_token_status = 'none',
        metadata_revision = 9007199254740993, last_intent_sequence = 9007199254740993
        WHERE installation_id = ?`, [credential.installationId]);
    } finally { await connection.end(); }
    const large = await call('PATCH', {
      expectedRevision: '9007199254740993', intentSequence: '9007199254740994', language: 'fr',
    });
    assert.equal(large.body.metadataRevision, '9007199254740994');
    assert.equal(large.body.lastIntentSequence, '9007199254740994');
    connection = await connector.connect();
    try {
      await connection.execute(`UPDATE push_devices SET metadata_revision = 18446744073709551615
        WHERE installation_id = ?`, [credential.installationId]);
    } finally { await connection.end(); }
    assert.equal((await call('PATCH', {
      expectedRevision: '18446744073709551615', intentSequence: '9007199254740995', language: 'en',
    })).body.code, 'METADATA_REVISION_EXHAUSTED');
    connection = await connector.connect();
    try {
      await connection.execute(`UPDATE push_devices SET metadata_revision = 7,
        last_intent_sequence = 18446744073709551615 WHERE installation_id = ?`,
      [credential.installationId]);
    } finally { await connection.end(); }
    assert.equal((await call('PATCH', {
      expectedRevision: '7', intentSequence: '18446744073709551615', language: 'en',
    })).body.code, 'METADATA_INTENT_SEQUENCE_EXHAUSTED');
    assert.equal((await requestV2(api, 'POST', '/api/v2/installations/me/revoke', {
      bearer: credential.bearer,
    })).status, 204);
  });

  await t.test('token HMAC rotation retains both versions and missing keys fail closed', async (subtest) => {
    const api = await startV2TestApi(connector.connect);
    subtest.after(() => api.close());
    const credential = createCredential();
    subtest.after(() => cleanupInstallation(connector.connect, credential.installationId));
    const call = (body) => requestV2(api, 'PATCH', '/api/v2/installations/me', {
      bearer: credential.bearer, body,
    });
    assert.equal((await requestV2(api, 'POST', '/api/v2/installations', {
      bearer: credential.bearer, body: { platform: 'android' },
    })).status, 201);
    await insertAlarm(connector.connect, credential.installationId);
    const evaluator = createAlarmEvaluator({
      acquireConnection: connector.connect,
      tokenKeyring: api.tokenKeyring,
      pushGuard: { acquire: async () => async () => {} },
      sendNotification: async () => ({ status: 'invalid-token' }),
      log: { info() {}, warn() {}, error() {} },
    });
    assert.equal((await call({
      expectedRevision: '0', intentSequence: '1', notificationsEnabled: true, pushToken: 'synthetic-A',
    })).status, 200);
    await evaluator.evaluateSolarAlarms({ kIndex: 6 });
    const firstKey = api.tokenKeyring.keys.get(1);
    api.tokenKeyring.keys.set(2, randomBytes(32));
    api.tokenKeyring.activeVersion = 2;
    assert.equal((await call({
      expectedRevision: '2', intentSequence: '2', notificationsEnabled: true, pushToken: 'synthetic-B',
    })).status, 200);
    await evaluator.evaluateSolarAlarms({ kIndex: 6 });
    api.tokenKeyring.keys.delete(1);
    assert.equal((await call({
      expectedRevision: '4', intentSequence: '3', pushToken: 'synthetic-C',
    })).body.code, 'TOKEN_VERIFIER_UNAVAILABLE');
    assert.equal((await call({
      expectedRevision: '4', intentSequence: '3', notificationsEnabled: false,
    })).status, 200);
    api.tokenKeyring.keys.set(1, firstKey);
    for (const token of ['synthetic-A', 'synthetic-B']) {
      assert.equal((await call({
        expectedRevision: '5', intentSequence: '4', pushToken: token,
      })).body.code, 'PUSH_TOKEN_INVALIDATED');
    }
    assert.equal((await call({
      expectedRevision: '5', intentSequence: '4', pushToken: 'synthetic-C',
    })).status, 200);
  });

  await t.test('evaluator does not send a present token that matches retained history', async (subtest) => {
    const api = await startV2TestApi(connector.connect);
    subtest.after(() => api.close());
    const credential = createCredential();
    subtest.after(() => cleanupInstallation(connector.connect, credential.installationId));
    assert.equal((await requestV2(api, 'POST', '/api/v2/installations', {
      bearer: credential.bearer, body: { platform: 'android' },
    })).status, 201);
    assert.equal((await requestV2(api, 'PATCH', '/api/v2/installations/me', {
      bearer: credential.bearer,
      body: { expectedRevision: '0', intentSequence: '1', notificationsEnabled: true, pushToken: 'synthetic-A' },
    })).status, 200);
    await insertAlarm(connector.connect, credential.installationId);
    const connection = await connector.connect();
    try {
      await connection.execute(`INSERT INTO push_device_invalid_tokens
        (installation_id, slot, invalidated_token_verifier, invalidated_token_key_version)
        VALUES (?, 1, ?, 1)`, [
        credential.installationId,
        tokenVerifier(api.tokenKeyring.keys.get(1), credential.installationId, 'synthetic-A'),
      ]);
    } finally { await connection.end(); }
    let sends = 0;
    const evaluator = createAlarmEvaluator({
      acquireConnection: connector.connect,
      tokenKeyring: api.tokenKeyring,
      pushGuard: { acquire: async () => async () => {} },
      sendNotification: async () => { sends += 1; return { status: 'sent' }; },
      log: { info() {}, warn() {}, error() {} },
    });
    await evaluator.evaluateSolarAlarms({ kIndex: 6 });
    assert.equal(sends, 0);
  });

  await t.test('a key lost during invalidation quarantines the installation atomically', async (subtest) => {
    const api = await startV2TestApi(connector.connect);
    subtest.after(() => api.close());
    const credential = createCredential();
    subtest.after(() => cleanupInstallation(connector.connect, credential.installationId));
    assert.equal((await requestV2(api, 'POST', '/api/v2/installations', {
      bearer: credential.bearer, body: { platform: 'android' },
    })).status, 201);
    assert.equal((await requestV2(api, 'PATCH', '/api/v2/installations/me', {
      bearer: credential.bearer,
      body: { expectedRevision: '0', intentSequence: '1', notificationsEnabled: true, pushToken: 'synthetic-A' },
    })).status, 200);
    await insertAlarm(connector.connect, credential.installationId);
    const key = api.tokenKeyring.keys.get(1);
    const evaluator = createAlarmEvaluator({
      acquireConnection: connector.connect,
      tokenKeyring: api.tokenKeyring,
      pushGuard: { acquire: async () => async () => {} },
      sendNotification: async () => {
        api.tokenKeyring.keys.delete(1);
        return { status: 'invalid-token' };
      },
      log: { info() {}, warn() {}, error() {} },
    });
    await evaluator.evaluateSolarAlarms({ kIndex: 6 });
    api.tokenKeyring.keys.set(1, key);
    const profile = await requestV2(api, 'GET', '/api/v2/installations/me', { bearer: credential.bearer });
    assert.equal(profile.body.pushTokenStatus, 'unknown');
    assert.equal(profile.body.notificationsEnabled, false);
    assert.equal(profile.body.metadataRevision, '2');
    let sends = 0;
    const afterQuarantine = createAlarmEvaluator({
      acquireConnection: connector.connect,
      tokenKeyring: api.tokenKeyring,
      pushGuard: { acquire: async () => async () => {} },
      sendNotification: async () => { sends += 1; return { status: 'sent' }; },
      log: { info() {}, warn() {}, error() {} },
    });
    await afterQuarantine.evaluateSolarAlarms({ kIndex: 6 });
    assert.equal(sends, 0);
    assert.equal((await requestV2(api, 'PATCH', '/api/v2/installations/me', {
      bearer: credential.bearer,
      body: { expectedRevision: '2', intentSequence: '2', pushToken: 'synthetic-B' },
    })).body.code, 'PUSH_TOKEN_RECOVERY_REQUIRED');
  });

  await t.test('full history during a definitive invalidation moves to unknown', async (subtest) => {
    const api = await startV2TestApi(connector.connect);
    subtest.after(() => api.close());
    const credential = createCredential();
    subtest.after(() => cleanupInstallation(connector.connect, credential.installationId));
    assert.equal((await requestV2(api, 'POST', '/api/v2/installations', {
      bearer: credential.bearer, body: { platform: 'android' },
    })).status, 201);
    assert.equal((await requestV2(api, 'PATCH', '/api/v2/installations/me', {
      bearer: credential.bearer,
      body: { expectedRevision: '0', intentSequence: '1', notificationsEnabled: true, pushToken: 'synthetic-current' },
    })).status, 200);
    await insertAlarm(connector.connect, credential.installationId);
    const connection = await connector.connect();
    try {
      for (let slot = 1; slot <= 8; slot += 1) {
        await connection.execute(`INSERT INTO push_device_invalid_tokens
          (installation_id, slot, invalidated_token_verifier, invalidated_token_key_version)
          VALUES (?, ?, ?, 1)`, [
          credential.installationId, slot,
          tokenVerifier(api.tokenKeyring.keys.get(1), credential.installationId, `synthetic-old-${slot}`),
        ]);
      }
    } finally { await connection.end(); }
    const evaluator = createAlarmEvaluator({
      acquireConnection: connector.connect,
      tokenKeyring: api.tokenKeyring,
      pushGuard: { acquire: async () => async () => {} },
      sendNotification: async () => ({ status: 'invalid-token' }),
      log: { info() {}, warn() {}, error() {} },
    });
    await evaluator.evaluateSolarAlarms({ kIndex: 6 });
    const profile = await requestV2(api, 'GET', '/api/v2/installations/me', { bearer: credential.bearer });
    assert.equal(profile.body.pushTokenStatus, 'unknown');
    assert.equal(profile.body.metadataRevision, '2');
    assert.equal(profile.body.notificationsEnabled, false);
    assert.equal((await queryRows(connector.connect,
      'SELECT COUNT(*) AS count FROM push_device_invalid_tokens WHERE installation_id = ?',
      [credential.installationId]))[0].count, 8);
  });

  await t.test('invalidation rolls back on SQL failure and works at revision maximum', async (subtest) => {
    const api = await startV2TestApi(connector.connect);
    subtest.after(() => api.close());
    const credential = createCredential();
    subtest.after(() => cleanupInstallation(connector.connect, credential.installationId));
    assert.equal((await requestV2(api, 'POST', '/api/v2/installations', {
      bearer: credential.bearer, body: { platform: 'android' },
    })).status, 201);
    assert.equal((await requestV2(api, 'PATCH', '/api/v2/installations/me', {
      bearer: credential.bearer,
      body: { expectedRevision: '0', intentSequence: '1', notificationsEnabled: true, pushToken: 'synthetic-A' },
    })).status, 200);
    await insertAlarm(connector.connect, credential.installationId);
    const connect = async (options) => {
      const connection = await connector.connect(options);
      const execute = connection.execute.bind(connection);
      connection.execute = async (sql, values) => {
        if (/INSERT INTO push_device_invalid_tokens/i.test(sql)) {
          throw new Error('synthetic SQL failure');
        }
        return execute(sql, values);
      };
      return connection;
    };
    let released = false;
    const failed = createAlarmEvaluator({
      acquireConnection: connect,
      tokenKeyring: api.tokenKeyring,
      pushGuard: { acquire: async () => async () => { released = true; } },
      sendNotification: async () => ({ status: 'invalid-token' }),
      log: { info() {}, warn() {}, error() {} },
    });
    await assert.rejects(failed.evaluateSolarAlarms({ kIndex: 6 }), { message: 'Alarm evaluation failed' });
    assert.equal(released, false);
    let rows = await queryRows(connector.connect,
      `SELECT push_token, push_token_status, CAST(metadata_revision AS CHAR) AS revision
       FROM push_devices WHERE installation_id = ?`, [credential.installationId]);
    assert.equal(rows[0].push_token, 'synthetic-A');
    assert.equal(rows[0].revision, '1');
    const connection = await connector.connect();
    try {
      await connection.execute(`UPDATE push_devices SET metadata_revision = 18446744073709551615
        WHERE installation_id = ?`, [credential.installationId]);
    } finally { await connection.end(); }
    const evaluator = createAlarmEvaluator({
      acquireConnection: connector.connect,
      tokenKeyring: api.tokenKeyring,
      pushGuard: { acquire: async () => async () => {} },
      sendNotification: async () => ({ status: 'invalid-token' }),
      log: { info() {}, warn() {}, error() {} },
    });
    await evaluator.evaluateSolarAlarms({ kIndex: 6 });
    rows = await queryRows(connector.connect,
      `SELECT push_token, push_token_status, CAST(metadata_revision AS CHAR) AS revision
       FROM push_devices WHERE installation_id = ?`, [credential.installationId]);
    assert.equal(rows[0].push_token, null);
    assert.equal(rows[0].push_token_status, 'invalidated');
    assert.equal(rows[0].revision, '18446744073709551615');
  });

  await t.test('uncertain invalidation commit preserves guard and does not report cleanup', async (subtest) => {
    const api = await startV2TestApi(connector.connect);
    subtest.after(() => api.close());
    const credential = createCredential();
    subtest.after(() => cleanupInstallation(connector.connect, credential.installationId));
    assert.equal((await requestV2(api, 'POST', '/api/v2/installations', {
      bearer: credential.bearer, body: { platform: 'android' },
    })).status, 201);
    assert.equal((await requestV2(api, 'PATCH', '/api/v2/installations/me', {
      bearer: credential.bearer,
      body: { expectedRevision: '0', intentSequence: '1', notificationsEnabled: true, pushToken: 'synthetic-A' },
    })).status, 200);
    await insertAlarm(connector.connect, credential.installationId);
    let released = false;
    let held = false;
    let directory;
    let filename;
    let guard = {
      acquire: async () => {
        if (held) throw new Error('guard held');
        held = true;
        return async () => { released = true; held = false; };
      },
    };
    if (process.platform !== 'win32') {
      directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dxsun-commit-guard-'));
      filename = path.join(directory, 'pending');
      guard = createAuthenticatedPushGuard(filename);
      subtest.after(async () => {
        await fs.rm(filename, { force: true });
        await fs.rmdir(directory);
      });
    }
    const connect = async (options) => {
      const connection = await connector.connect(options);
      const commit = connection.commit.bind(connection);
      connection.commit = async () => {
        await commit();
        throw new Error('synthetic lost commit response');
      };
      return connection;
    };
    const evaluator = createAlarmEvaluator({
      acquireConnection: connect,
      tokenKeyring: api.tokenKeyring,
      pushGuard: guard,
      sendNotification: async () => ({ status: 'invalid-token' }),
      log: { info() {}, warn() {}, error() {} },
    });
    await assert.rejects(evaluator.evaluateSolarAlarms({ kIndex: 6 }));
    assert.equal(released, false);
    const rows = await queryRows(connector.connect,
      'SELECT push_token, push_token_status FROM push_devices WHERE installation_id = ?',
      [credential.installationId]);
    assert.equal(rows[0].push_token, null);
    assert.equal(rows[0].push_token_status, 'invalidated');
    assert.equal((await requestV2(api, 'PATCH', '/api/v2/installations/me', {
      bearer: credential.bearer,
      body: { expectedRevision: '2', intentSequence: '2', notificationsEnabled: true, pushToken: 'synthetic-B' },
    })).status, 200);
    let sends = 0;
    const nextEvaluator = createAlarmEvaluator({
      acquireConnection: connector.connect,
      tokenKeyring: api.tokenKeyring,
      pushGuard: guard,
      sendNotification: async () => { sends += 1; return { status: 'sent' }; },
      log: { info() {}, warn() {}, error() {} },
    });
    await nextEvaluator.evaluateSolarAlarms({ kIndex: 6 });
    assert.equal(sends, 0);
  });

  await t.test('SDK evidence controls invalidation and releases the durable guard on known failure', async (subtest) => {
    if (process.platform === 'win32') {
      subtest.skip('directory fsync requires Linux');
      return;
    }
    const api = await startV2TestApi(connector.connect);
    subtest.after(() => api.close());
    const credential = createCredential();
    subtest.after(() => cleanupInstallation(connector.connect, credential.installationId));
    assert.equal((await requestV2(api, 'POST', '/api/v2/installations', {
      bearer: credential.bearer, body: { platform: 'android' },
    })).status, 201);
    assert.equal((await requestV2(api, 'PATCH', '/api/v2/installations/me', {
      bearer: credential.bearer,
      body: { expectedRevision: '0', intentSequence: '1', notificationsEnabled: true, pushToken: 'synthetic-current' },
    })).status, 200);
    const alarmId = await insertAlarm(connector.connect, credential.installationId);
    const retained = tokenVerifier(api.tokenKeyring.keys.get(1), credential.installationId, 'synthetic-old');
    const connection = await connector.connect();
    try {
      await connection.execute(`INSERT INTO push_device_invalid_tokens
        (installation_id, slot, invalidated_token_verifier, invalidated_token_key_version)
        VALUES (?, 1, ?, 1)`, [credential.installationId, retained]);
    } finally {
      await connection.end();
    }
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dxsun-known-failure-'));
    const filename = path.join(directory, 'pending');
    subtest.after(async () => {
      await fs.rm(filename, { force: true });
      await fs.rmdir(directory);
    });
    const pushGuard = createAuthenticatedPushGuard(filename);
    const cases = [
      syntheticFcmResponse('NOT_FOUND'),
      syntheticFcmResponse('NOT_FOUND', null, [{ '@type': 'type.googleapis.com/google.rpc.BadRequest' }]),
      syntheticFcmResponse('INVALID_ARGUMENT'),
      { networkError: 'ECONNREFUSED' },
      { timeout: true },
    ];
    for (const response of cases) {
      const fixture = createSyntheticMessaging(response);
      try {
        const evaluator = createAlarmEvaluator({
          acquireConnection: connector.connect,
          tokenKeyring: api.tokenKeyring,
          pushGuard,
          sendNotification: (alarm, value, device) =>
            sendAlarmNotification(alarm, value, device, () => fixture.messaging),
          log: { info() {}, warn() {}, error() {} },
        });
        await evaluator.evaluateSolarAlarms({ kIndex: 6 });
        assert.equal(fixture.requests, 1);
      } finally {
        await fixture.close();
      }
      await assert.rejects(fs.stat(filename), { code: 'ENOENT' });
      const rows = await queryRows(connector.connect, `
        SELECT pd.push_token, pd.push_token_status, pd.notifications_enabled,
          CAST(pd.metadata_revision AS CHAR) AS metadata_revision,
          CAST(pd.last_intent_sequence AS CHAR) AS last_intent_sequence,
          a.last_state, a.last_triggered_at
        FROM push_devices pd JOIN alarms a ON a.installation_id = pd.installation_id
        WHERE pd.installation_id = ? AND a.id = ?
      `, [credential.installationId, alarmId]);
      assert.ok(rows[0].push_token === 'synthetic-current');
      assert.equal(rows[0].push_token_status, 'present');
      assert.equal(rows[0].notifications_enabled, 1);
      assert.equal(rows[0].metadata_revision, '1');
      assert.equal(rows[0].last_intent_sequence, '1');
      assert.equal(rows[0].last_state, 0);
      assert.equal(rows[0].last_triggered_at, null);
      const history = await queryRows(connector.connect, `
        SELECT invalidated_token_verifier FROM push_device_invalid_tokens
        WHERE installation_id = ?
      `, [credential.installationId]);
      assert.equal(history.length, 1);
      assert.ok(history[0].invalidated_token_verifier.equals(retained));
    }

    const fixture = createSyntheticMessaging(syntheticFcmResponse('NOT_FOUND', 'UNREGISTERED'));
    try {
      const evaluator = createAlarmEvaluator({
        acquireConnection: connector.connect,
        tokenKeyring: api.tokenKeyring,
        pushGuard,
        sendNotification: (alarm, value, device) =>
          sendAlarmNotification(alarm, value, device, () => fixture.messaging),
        log: { info() {}, warn() {}, error() {} },
      });
      await evaluator.evaluateSolarAlarms({ kIndex: 6 });
      assert.equal(fixture.requests, 1);
    } finally {
      await fixture.close();
    }
    await assert.rejects(fs.stat(filename), { code: 'ENOENT' });
    const rows = await queryRows(connector.connect, `
      SELECT pd.push_token, pd.push_token_status, pd.notifications_enabled,
        CAST(pd.metadata_revision AS CHAR) AS metadata_revision,
        CAST(pd.last_intent_sequence AS CHAR) AS last_intent_sequence,
        a.last_state, a.last_triggered_at
      FROM push_devices pd JOIN alarms a ON a.installation_id = pd.installation_id
      WHERE pd.installation_id = ? AND a.id = ?
    `, [credential.installationId, alarmId]);
    assert.equal(rows[0].push_token, null);
    assert.equal(rows[0].push_token_status, 'invalidated');
    assert.equal(rows[0].notifications_enabled, 0);
    assert.equal(rows[0].metadata_revision, '2');
    assert.equal(rows[0].last_intent_sequence, '1');
    assert.equal(rows[0].last_state, 0);
    assert.equal(rows[0].last_triggered_at, null);
    const history = await queryRows(connector.connect,
      'SELECT slot FROM push_device_invalid_tokens WHERE installation_id = ?',
      [credential.installationId]);
    assert.equal(history.length, 2);
  });

  await t.test('legacy generic NOT_FOUND retains its existing token cleanup behavior', async (subtest) => {
    const installationId = await insertDevice(connector.connect, randomUUID(), {
      pushToken: 'synthetic-legacy',
    });
    subtest.after(() => cleanupInstallation(connector.connect, installationId));
    const alarmId = await insertAlarm(connector.connect, installationId);
    const fixture = createSyntheticMessaging(syntheticFcmResponse('NOT_FOUND'));
    try {
      const evaluator = createAlarmEvaluator({
        acquireConnection: connector.connect,
        sendNotification: (alarm, value, device) =>
          sendAlarmNotification(alarm, value, device, () => fixture.messaging),
        log: { info() {}, warn() {}, error() {} },
      });
      await evaluator.evaluateSolarAlarms({ kIndex: 6 });
      assert.equal(fixture.requests, 1);
    } finally {
      await fixture.close();
    }
    const rows = await queryRows(connector.connect, `
      SELECT pd.push_token, pd.notifications_enabled, a.last_state
      FROM push_devices pd JOIN alarms a ON a.installation_id = pd.installation_id
      WHERE pd.installation_id = ? AND a.id = ?
    `, [installationId, alarmId]);
    assert.equal(rows[0].push_token, null);
    assert.equal(rows[0].notifications_enabled, 1);
    assert.equal(rows[0].last_state, 0);
  });

  await t.test('lost PATCH response and revocation during a pending PATCH', async (subtest) => {
    let loseCommitResponse = false;
    let holdLock = false;
    let enteredLock;
    const lockReached = new Promise((resolve) => { enteredLock = resolve; });
    let resumeLock;
    const resumed = new Promise((resolve) => { resumeLock = resolve; });
    const connect = async () => {
      const connection = await connector.connect();
      const commit = connection.commit.bind(connection);
      connection.commit = async () => {
        await commit();
        if (loseCommitResponse) {
          loseCommitResponse = false;
          throw new Error('synthetic lost commit response');
        }
      };
      const execute = connection.execute.bind(connection);
      connection.execute = async (sql, values) => {
        if (holdLock && /credential_key_version\s+FROM push_devices[\s\S]*FOR UPDATE/i.test(sql)) {
          holdLock = false;
          enteredLock();
          await resumed;
        }
        return execute(sql, values);
      };
      return connection;
    };
    const api = await startV2TestApi(connect);
    subtest.after(() => api.close());
    const credential = createCredential();
    subtest.after(() => cleanupInstallation(connector.connect, credential.installationId));
    const patch = (body) => requestV2(api, 'PATCH', '/api/v2/installations/me', {
      bearer: credential.bearer, body,
    });
    assert.equal((await requestV2(api, 'POST', '/api/v2/installations', {
      bearer: credential.bearer, body: { platform: 'android' },
    })).status, 201);
    loseCommitResponse = true;
    const uncertain = await patch({ expectedRevision: '0', intentSequence: '1', language: 'es' });
    assert.equal(uncertain.status, 500);
    assert.equal((await patch({
      expectedRevision: '0', intentSequence: '1', language: 'es',
    })).body.code, 'METADATA_REVISION_CONFLICT');
    const profile = await requestV2(api, 'GET', '/api/v2/installations/me', { bearer: credential.bearer });
    assert.equal(profile.body.metadataRevision, '1');
    assert.equal((await patch({
      expectedRevision: '1', intentSequence: '2', language: 'es',
    })).body.metadataRevision, '2');
    holdLock = true;
    const pending = patch({ expectedRevision: '2', intentSequence: '3', language: 'fr' });
    await lockReached;
    assert.equal((await requestV2(api, 'POST', '/api/v2/installations/me/revoke', {
      bearer: credential.bearer,
    })).status, 204);
    resumeLock();
    assert.equal((await pending).status, 401);
  });

  await t.test('serializes legacy registration against v2 ownership acquisition', async (subtest) => {
    const api = await startV2TestApi(connector.connect);
    subtest.after(() => api.close());
    const credential = createCredential();
    subtest.after(() =>
      cleanupInstallation(
        connector.connect,
        credential.installationId
      )
    );

    const [legacy, authenticated] = await Promise.all([
      requestV2(api, 'POST', '/api/push/devices', {
        body: {
          installationId: credential.installationId,
          pushToken: 'synthetic-legacy-token',
          platform: 'android',
          notificationsEnabled: true,
        },
      }),
      requestV2(api, 'POST', '/api/v2/installations', {
        bearer: credential.bearer,
        body: {
          platform: 'android',
          notificationsEnabled: false,
        },
      }),
    ]);

    const rows = await queryRows(
      connector.connect,
      `SELECT auth_state, push_token, notifications_enabled
       FROM push_devices
       WHERE installation_id = ?`,
      [credential.installationId]
    );
    assert.equal(rows.length, 1);
    if (rows[0].auth_state === 'authenticated') {
      assert.equal(authenticated.status, 201);
      assert.equal(legacy.status, 404);
      assert.equal(rows[0].push_token, null);
      assert.equal(rows[0].notifications_enabled, 0);
    } else {
      assert.equal(rows[0].auth_state, 'legacy');
      assert.equal(legacy.status, 200);
      assert.equal(
        authenticated.status,
        409,
        JSON.stringify({ legacy, authenticated, errors: api.errors })
      );
      assert.equal(rows[0].push_token, 'synthetic-legacy-token');
      assert.equal(rows[0].notifications_enabled, 1);
    }
    assert.ok([200, 201].includes(authenticated.status) ||
      authenticated.body.code === 'INSTALLATION_CONFLICT');
    assert.ok([200, 404].includes(legacy.status));
  });

  await t.test('concurrent alarm ID creates preserve ownership and idempotency', async (subtest) => {
    const sharedId = randomUUID();
    const waitForInserts = createBarrier(2);
    let synchronizeInserts = false;
    let synchronizedInserts = 0;
    const connect = async () => {
      const connection = await connector.connect();
      const execute = connection.execute.bind(connection);
      connection.execute = async (sql, values) => {
        if (
          synchronizeInserts &&
          /^\s*INSERT INTO alarms\s*\(/i.test(sql) &&
          values[0] === sharedId
        ) {
          synchronizedInserts += 1;
          await waitForInserts();
        }
        return execute(sql, values);
      };
      return connection;
    };
    const api = await startV2TestApi(connect);
    subtest.after(() => api.close());
    const owners = [createCredential(), createCredential()];
    for (const owner of owners) {
      const registration = await requestV2(api, 'POST', '/api/v2/installations', {
        bearer: owner.bearer,
        body: { platform: 'android' },
      });
      assert.equal(registration.status, 201);
      subtest.after(() => cleanupInstallation(connector.connect, owner.installationId));
    }

    const create = (owner, id, value) => requestV2(api, 'POST', '/api/v2/alarms', {
      bearer: owner.bearer,
      body: { id, parameter: 'aIndex', condition: 'greater', value },
    });

    synchronizeInserts = true;
    const crossOwner = await Promise.all([
      create(owners[0], sharedId, '5.5'),
      create(owners[1], sharedId, '6.5'),
    ]);
    synchronizeInserts = false;
    assert.equal(synchronizedInserts, 2);
    assert.deepEqual(crossOwner.map((result) => result.status).sort(), [201, 409],
      JSON.stringify({ crossOwner, errors: api.errors }));
    const winner = crossOwner.findIndex((result) => result.status === 201);
    const loser = crossOwner[1 - winner];
    assert.deepEqual(loser.body, {
      error: 'Alarm ID conflicts with existing data',
      code: 'ALARM_ID_CONFLICT',
    });
    const sharedRows = await queryRows(connector.connect,
      'SELECT installation_id, threshold_value FROM alarms WHERE id = ?', [sharedId]);
    assert.equal(sharedRows.length, 1);
    assert.equal(sharedRows[0].installation_id, owners[winner].installationId);
    assert.equal(sharedRows[0].threshold_value, winner === 0 ? '5.5' : '6.5');

    const equivalentId = randomUUID();
    const equivalent = await Promise.all([
      create(owners[0], equivalentId, '7.5'),
      create(owners[0], equivalentId, '7.50'),
    ]);
    assert.deepEqual(equivalent.map((result) => result.status).sort(), [200, 201]);
    assert.ok(equivalent.every((result) => result.body.id === equivalentId));
    assert.ok(equivalent.every((result) => !('installationId' in result.body)));

    const differentId = randomUUID();
    const different = await Promise.all([
      create(owners[0], differentId, '8.5'),
      create(owners[0], differentId, '9.5'),
    ]);
    assert.deepEqual(different.map((result) => result.status).sort(), [201, 409]);
    assert.equal(different.find((result) => result.status === 409).body.code, 'ALARM_ID_CONFLICT');
    const rows = await queryRows(connector.connect,
      'SELECT id, installation_id FROM alarms WHERE id IN (?, ?, ?)',
      [sharedId, equivalentId, differentId]);
    assert.equal(rows.length, 3);
    assert.equal(rows.filter((row) => row.id === equivalentId && row.installation_id === owners[0].installationId).length, 1);
    assert.equal(rows.filter((row) => row.id === differentId && row.installation_id === owners[0].installationId).length, 1);
    await assertNoDuplicateIdentities(connector.connect, owners[0].installationId);
    await assertNoDuplicateIdentities(connector.connect, owners[1].installationId);
    await assertConnectionsClosed(connector.connect, connector.threadIds);
    const connection = await connector.connect();
    try {
      await connection.beginTransaction();
      await connection.execute('SELECT id FROM alarms WHERE id IN (?, ?, ?) FOR UPDATE NOWAIT',
        [sharedId, equivalentId, differentId]);
      await connection.rollback();
    } finally {
      await connection.end();
    }
  });

  await t.test('v2 alarm ownership comes only from the authenticated credential', async (subtest) => {
    const api = await startV2TestApi(connector.connect);
    subtest.after(() => api.close());
    const owner = createCredential();
    const other = createCredential();
    for (const credential of [owner, other]) {
      const registration = await requestV2(
        api,
        'POST',
        '/api/v2/installations',
        {
          bearer: credential.bearer,
          body: {
            platform: 'android',
          },
        }
      );
      assert.equal(registration.status, 201);
      subtest.after(() =>
        cleanupInstallation(
          connector.connect,
          credential.installationId
        )
      );
    }

    const rejectedOwner = await requestV2(
      api,
      'POST',
      '/api/v2/alarms',
      {
        bearer: owner.bearer,
        body: {
          id: randomUUID(),
          installationId: other.installationId,
          parameter: 'kIndex',
          condition: 'greater',
          value: 5,
        },
      }
    );
    assert.equal(rejectedOwner.status, 400);
    assert.equal(rejectedOwner.body.code, 'INVALID_REQUEST');

    const ownerAlarmId = randomUUID();
    const ownerAlarm = await requestV2(
      api,
      'POST',
      '/api/v2/alarms',
      {
        bearer: owner.bearer,
        body: {
          id: ownerAlarmId,
          parameter: 'kIndex',
          condition: 'greater',
          value: 5,
        },
      }
    );
    assert.equal(ownerAlarm.status, 201);

    const legacyCreate = await requestV2(
      api,
      'POST',
      '/api/alarms',
      {
        body: {
          id: randomUUID(),
          installationId: owner.installationId,
          parameter: 'solarflux',
          condition: 'greater',
          value: 100,
        },
      }
    );
    assert.equal(legacyCreate.status, 404);
    const legacyEdit = await requestV2(
      api,
      'PATCH',
      `/api/alarms/${ownerAlarmId}`,
      { body: { value: 6 } }
    );
    assert.equal(legacyEdit.status, 404);
    const legacyDelete = await requestV2(
      api,
      'DELETE',
      `/api/alarms/${ownerAlarmId}`
    );
    assert.equal(legacyDelete.status, 404);
    const legacyPushUpdate = await requestV2(
      api,
      'POST',
      '/api/push/devices',
      {
        body: {
          installationId: owner.installationId,
          pushToken: 'synthetic-legacy-replacement',
          platform: 'android',
        },
      }
    );
    assert.equal(legacyPushUpdate.status, 404);
    const unchanged = await queryRows(
      connector.connect,
      `SELECT a.threshold_value, pd.push_token
       FROM alarms a
       JOIN push_devices pd USING (installation_id)
       WHERE a.id = ?`,
      [ownerAlarmId]
    );
    assert.deepEqual(unchanged, [{
      threshold_value: '5',
      push_token: null,
    }]);

    const otherAlarm = await requestV2(
      api,
      'POST',
      '/api/v2/alarms',
      {
        bearer: other.bearer,
        body: {
          id: randomUUID(),
          parameter: 'solarflux',
          condition: 'greater',
          value: 100,
        },
      }
    );
    assert.equal(otherAlarm.status, 201);

    const listed = await requestV2(
      api,
      'GET',
      '/api/v2/alarms',
      { bearer: owner.bearer }
    );
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.map((alarm) => alarm.id), [ownerAlarmId]);

    const legacyRead = await requestV2(
      api,
      'GET',
      `/api/alarms/${owner.installationId}`
    );
    assert.equal(legacyRead.status, 404);
  });

  await t.test('rotation is two-phase, recoverable, and revocation is terminal', async (subtest) => {
    const api = await startV2TestApi(connector.connect);
    subtest.after(() => api.close());
    const active = createCredential();
    const created = await requestV2(
      api,
      'POST',
      '/api/v2/installations',
      {
        bearer: active.bearer,
        body: {
          platform: 'android',
          notificationsEnabled: false,
        },
      }
    );
    assert.equal(created.status, 201);
    subtest.after(() =>
      cleanupInstallation(connector.connect, active.installationId)
    );

    const alarmId = randomUUID();
    const alarm = await requestV2(
      api,
      'POST',
      '/api/v2/alarms',
      {
        bearer: active.bearer,
        body: {
          id: alarmId,
          parameter: 'aIndex',
          condition: 'greater',
          value: 5.5,
        },
      }
    );
    assert.equal(alarm.status, 201);

    const pending = createCredential(active.installationId);
    const rotationId = randomUUID();
    const prepared = await requestV2(
      api,
      'POST',
      '/api/v2/installations/me/rotate',
      {
        bearer: active.bearer,
        body: {
          rotationId,
          newCredential: pending.bearer,
        },
      }
    );
    assert.equal(prepared.status, 200);
    assert.equal(prepared.body.status, 'pending');

    const pendingPrivateRead = await requestV2(
      api,
      'GET',
      '/api/v2/installations/me',
      { bearer: pending.bearer }
    );
    assert.equal(pendingPrivateRead.status, 401);
    assert.equal(pendingPrivateRead.body.code, 'INVALID_CREDENTIAL');

    const confirmed = await requestV2(
      api,
      'POST',
      '/api/v2/installations/me/rotate',
      {
        bearer: pending.bearer,
        body: { rotationId },
      }
    );
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.status, 'completed');
    const retry = await requestV2(
      api,
      'POST',
      '/api/v2/installations/me/rotate',
      {
        bearer: pending.bearer,
        body: { rotationId },
      }
    );
    assert.equal(retry.status, 200);
    assert.equal(retry.body.status, 'completed');

    const oldCredential = await requestV2(
      api,
      'GET',
      '/api/v2/installations/me',
      { bearer: active.bearer }
    );
    assert.equal(oldCredential.status, 401);
    assert.equal(oldCredential.body.code, 'INVALID_CREDENTIAL');
    const currentProfile = await requestV2(
      api,
      'GET',
      '/api/v2/installations/me',
      { bearer: pending.bearer }
    );
    assert.equal(currentProfile.status, 200);

    const revoked = await requestV2(
      api,
      'POST',
      '/api/v2/installations/me/revoke',
      { bearer: pending.bearer }
    );
    assert.equal(revoked.status, 204);
    const rows = await queryRows(
      connector.connect,
      `SELECT
         auth_state,
         credential_verifier,
         credential_key_version,
         pending_verifier,
         pending_key_version,
         pending_rotation_id,
         pending_expires_at,
         push_token,
         notifications_enabled
       FROM push_devices
       WHERE installation_id = ?`,
      [active.installationId]
    );
    assert.equal(rows[0].auth_state, 'revoked');
    assert.equal(rows[0].credential_verifier, null);
    assert.equal(rows[0].credential_key_version, null);
    assert.equal(rows[0].pending_verifier, null);
    assert.equal(rows[0].pending_key_version, null);
    assert.equal(rows[0].pending_rotation_id, null);
    assert.equal(rows[0].pending_expires_at, null);
    assert.equal(rows[0].push_token, null);
    assert.equal(rows[0].notifications_enabled, 0);

    const retainedAlarms = await queryRows(
      connector.connect,
      'SELECT id, enabled FROM alarms WHERE installation_id = ?',
      [active.installationId]
    );
    assert.deepEqual(retainedAlarms, [{ id: alarmId, enabled: 1 }]);

    const revokedCredential = await requestV2(
      api,
      'GET',
      '/api/v2/installations/me',
      { bearer: pending.bearer }
    );
    const unknownCredential = createCredential();
    const unknown = await requestV2(
      api,
      'GET',
      '/api/v2/installations/me',
      { bearer: unknownCredential.bearer }
    );
    assert.equal(revokedCredential.status, 401);
    assert.equal(unknown.status, 401);
    assert.deepEqual(revokedCredential.body, unknown.body);

    const legacyTokenUpdate = await requestV2(
      api,
      'POST',
      '/api/push/devices',
      {
        body: {
          installationId: active.installationId,
          pushToken: 'synthetic-attempted-token',
          platform: 'android',
        },
      }
    );
    assert.equal(legacyTokenUpdate.status, 404);
    const tokenRows = await queryRows(
      connector.connect,
      'SELECT push_token, auth_state FROM push_devices WHERE installation_id = ?',
      [active.installationId]
    );
    assert.equal(tokenRows[0].auth_state, 'revoked');
    assert.equal(tokenRows[0].push_token, null);
  });

  await t.test('expired pending rotation cannot be confirmed', async (subtest) => {
    const api = await startV2TestApi(connector.connect);
    subtest.after(() => api.close());
    const active = createCredential();
    const registration = await requestV2(
      api,
      'POST',
      '/api/v2/installations',
      {
        bearer: active.bearer,
        body: { platform: 'android' },
      }
    );
    assert.equal(registration.status, 201);
    subtest.after(() =>
      cleanupInstallation(connector.connect, active.installationId)
    );
    const pending = createCredential(active.installationId);
    const rotationId = randomUUID();
    const prepared = await requestV2(
      api,
      'POST',
      '/api/v2/installations/me/rotate',
      {
        bearer: active.bearer,
        body: { rotationId, newCredential: pending.bearer },
      }
    );
    assert.equal(prepared.status, 200);

    const connection = await connector.connect();
    try {
      await connection.execute(
        `UPDATE push_devices
         SET pending_expires_at = UTC_TIMESTAMP(6) - INTERVAL 1 SECOND
         WHERE installation_id = ?`,
        [active.installationId]
      );
    } finally {
      await connection.end();
    }

    const expired = await requestV2(
      api,
      'POST',
      '/api/v2/installations/me/rotate',
      {
        bearer: pending.bearer,
        body: { rotationId },
      }
    );
    assert.equal(expired.status, 409);
    assert.equal(expired.body.code, 'ROTATION_EXPIRED');
    const rows = await queryRows(
      connector.connect,
      `SELECT pending_verifier, pending_key_version, pending_rotation_id,
              pending_expires_at
       FROM push_devices
       WHERE installation_id = ?`,
      [active.installationId]
    );
    assert.equal(rows[0].pending_verifier, null);
    assert.equal(rows[0].pending_key_version, null);
    assert.equal(rows[0].pending_rotation_id, null);
    assert.equal(rows[0].pending_expires_at, null);
  });

  await t.test('legacy cutoff is persisted once and retirement cannot be reopened', async (subtest) => {
    const connection = await connector.connect();
    try {
      const publication = '2024-01-01T00:00:00.000Z';
      assert.deepEqual(
        await initializePublicationWindow(connection, publication),
        { initialized: true }
      );
      assert.deepEqual(
        await initializePublicationWindow(connection, publication),
        { initialized: false }
      );
      await assert.rejects(
        initializePublicationWindow(
          connection,
          '2024-01-02T00:00:00.000Z'
        ),
        { code: 'LEGACY_WINDOW_ALREADY_FIXED' }
      );

      const availability = await readLegacyAvailability(connection, {
        lock: false,
      });
      assert.equal(availability.retired, true);
      const [rows] = await connection.execute(`
        SELECT
          DATE_FORMAT(published_at, '%Y-%m-%d %H:%i:%s.%f') AS published_at,
          DATE_FORMAT(legacy_cutoff_at, '%Y-%m-%d %H:%i:%s.%f') AS cutoff_at,
          legacy_retired_at
        FROM dxsun_system_state
        WHERE singleton_id = 1
      `);
      assert.equal(rows[0].published_at, '2024-01-01 00:00:00.000000');
      assert.equal(rows[0].cutoff_at, '2024-03-31 00:00:00.000000');
      assert.equal(rows[0].legacy_retired_at, null);

      const firstRetirement = await retireLegacyEarly(connection);
      assert.equal(firstRetirement.changed, true);
      const secondRetirement = await retireLegacyEarly(connection);
      assert.equal(secondRetirement.changed, false);
      const stillRetired = await readLegacyAvailability(connection, {
        lock: false,
      });
      assert.equal(stillRetired.retired, true);
    } finally {
      await connection.end();
    }

    const api = await startV2TestApi(connector.connect);
    subtest.after(() => api.close());
    const legacyAlarmRead = await requestV2(
      api,
      'GET',
      '/api/alarms/00000000-0000-4000-8000-000000000001'
    );
    assert.equal(legacyAlarmRead.status, 410);
    assert.equal(legacyAlarmRead.body.code, 'LEGACY_API_DISABLED');
    const legacyPushWrite = await requestV2(
      api,
      'POST',
      '/api/push/devices',
      {
        body: {
          installationId: '00000000-0000-4000-8000-000000000001',
          pushToken: 'synthetic-legacy-token',
        },
      }
    );
    assert.equal(legacyPushWrite.status, 410);
    const publicLimits = await requestV2(
      api,
      'GET',
      '/api/alarms/limits'
    );
    assert.equal(publicLimits.status, 200);
  });

  await assertConnectionsClosed(
    connector.connect,
    connector.threadIds
  );
});
