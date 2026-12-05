const { randomBytes } = require('node:crypto');
const { getConnection } = require('../config/mysql');
const {
  getAuthenticationContext,
} = require('../auth/middleware');
const {
  lockInstallationForRequest,
} = require('../auth/authorization');
const {
  decideLegacyAvailability,
  readLegacyAvailability,
} = require('../auth/legacyRetirement');
const {
  MAX_ALARMS_PER_DEVICE,
} = require('../config/alarmLimits');
const {
  CONDITIONS,
  PARAMETERS,
  conditionsEqual,
  conditionIdentity,
  isValidThreshold,
  normalizeParameter,
  normalizeThreshold,
} = require('../services/alarmRules');

function isValidId(value) {
  return (
    typeof value === 'string' &&
    value === value.trim() &&
    value.length > 0 &&
    value.length <= 36
  );
}

function isSupportedParameter(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 40 &&
    PARAMETERS.has(normalizeParameter(value))
  );
}

function respondError(res, status, error, code, details = {}) {
  return res.status(status).json({
    error,
    code,
    ...details,
  });
}

function invalidThresholdMessage(parameter) {
  return normalizeParameter(parameter) === 'xray'
    ? 'Invalid X-Ray value'
    : 'Alarm value is invalid for this parameter';
}

function sameCondition(left, right) {
  if (
    normalizeParameter(left.parameter) !==
      normalizeParameter(right.parameter) ||
    left.condition !== right.condition
  ) {
    return false;
  }

  if (conditionsEqual(left, right)) {
    return true;
  }

  return String(left.value) === String(right.value);
}

async function transact(connection, operation) {
  await connection.beginTransaction();

  try {
    const outcome = await operation();
    if (outcome.commit === false) {
      await connection.rollback();
    } else {
      await connection.commit();
    }
    return outcome;
  } catch (error) {
    try {
      await connection.rollback();
    } catch (rollbackError) {
      error.rollbackError = rollbackError;
    }
    throw error;
  }
}

function createAlarmsController({
  getConnection: acquireConnection = getConnection,
  maxAlarmsPerDevice = MAX_ALARMS_PER_DEVICE,
  legacyStateReader = readLegacyAvailability,
} = {}) {
  async function getLegacyDecision(connection) {
    return decideLegacyAvailability(
      await legacyStateReader(connection)
    );
  }

  function authResponse(kind, authenticatedRequest = false) {
    if (kind === 'unauthorized' || authenticatedRequest) {
      return {
        status: 401,
        body: {
          error: 'Invalid credential',
          code: 'INVALID_CREDENTIAL',
        },
      };
    }
    return {
      status: 404,
      body: {
        error: 'Resource not found',
        code: 'RESOURCE_NOT_FOUND',
      },
    };
  }

  async function createAlarm(req, res, next) {
    const authContext = getAuthenticationContext(req);
    const {
      id,
      installationId: requestedInstallationId,
      parameter,
      condition,
      value,
      enabled = true,
    } = req.body || {};
    const installationId =
      authContext?.installationId || requestedInstallationId;

    if (
      id === undefined ||
      installationId === undefined ||
      parameter === undefined ||
      condition === undefined ||
      value === undefined
    ) {
      return respondError(
        res,
        400,
        'id, installationId, parameter, condition and value are required',
        'INVALID_ALARM'
      );
    }

    if (
      ['generation_id', 'generationId', 'revision'].some((field) =>
        Object.prototype.hasOwnProperty.call(req.body || {}, field)
      )
    ) {
      return respondError(
        res,
        400,
        'Alarm generation and revision are server-managed',
        'INVALID_ALARM'
      );
    }

    if (!isValidId(id)) {
      return respondError(res, 400, 'Invalid alarm id', 'INVALID_ALARM_ID');
    }
    if (!isValidId(installationId)) {
      return respondError(
        res,
        400,
        'Invalid installationId',
        'INVALID_INSTALLATION_ID'
      );
    }

    const normalizedParameter =
      normalizeParameter(parameter);
    if (!isSupportedParameter(parameter)) {
      return respondError(
        res,
        400,
        'Unsupported alarm parameter',
        'INVALID_PARAMETER'
      );
    }
    if (!CONDITIONS.has(condition)) {
      return respondError(
        res,
        400,
        'condition must be greater or less',
        'INVALID_CONDITION'
      );
    }
    if (!isValidThreshold(normalizedParameter, value)) {
      return respondError(
        res,
        400,
        normalizedParameter === 'xray'
          ? 'Invalid X-Ray value'
          : 'Alarm value is invalid for this parameter',
        'INVALID_THRESHOLD'
      );
    }
    if (typeof enabled !== 'boolean') {
      return respondError(
        res,
        400,
        'enabled must be a boolean',
        'INVALID_ENABLED'
      );
    }

    const normalizedValue =
      normalizeThreshold(normalizedParameter, value);
    let connection;
    try {
      connection = await acquireConnection();
      const outcome = await transact(connection, async () => {
        if (!authContext) {
          const legacyDecision = await getLegacyDecision(connection);
          if (!legacyDecision.allowed) {
            return {
              commit: false,
              status: 410,
              body: {
                error: 'Legacy API disabled',
                code: 'LEGACY_API_DISABLED',
              },
            };
          }
        }
        const authorization = await lockInstallationForRequest(
          connection,
          req,
          installationId
        );
        if (
          authorization.kind !== (authContext ? 'authenticated' : 'legacy')
        ) {
          const denied = authResponse(
            authorization.kind,
            Boolean(authContext)
          );
          return {
            commit: false,
            status: denied.status,
            body: denied.body,
          };
        }

        const [existingIdRows] = await connection.execute(
          `
            SELECT
              id,
              installation_id,
              parameter,
              condition_type,
              threshold_value,
              enabled
            FROM alarms
            WHERE id = ?
          `,
          [id]
        );
        if (existingIdRows.length) {
          const existingId = existingIdRows[0];
          const sameOwner =
            existingId.installation_id === installationId;
          const samePayload =
            sameOwner &&
            sameCondition(
              {
                parameter: existingId.parameter,
                condition: existingId.condition_type,
                value: existingId.threshold_value,
              },
              {
                parameter: normalizedParameter,
                condition,
                value: normalizedValue,
              }
            ) &&
            Boolean(existingId.enabled) === enabled;
          if (!samePayload) {
            return {
              commit: false,
              status: 409,
              body: {
                error: 'Alarm ID conflicts with existing data',
                code: 'ALARM_ID_CONFLICT',
              },
            };
          }
          const body = {
            id,
            parameter: existingId.parameter,
            condition: existingId.condition_type,
            value: existingId.threshold_value,
            enabled: Boolean(existingId.enabled),
          };
          if (!authContext) {
            body.installationId = installationId;
          }
          return { status: 200, body };
        }

        const [[countRow]] = await connection.execute(
          `
            SELECT COUNT(*) AS count
            FROM alarms
            WHERE installation_id = ?
          `,
          [installationId]
        );
        const count = Number(countRow.count);
        if (count >= maxAlarmsPerDevice) {
          return {
            commit: false,
            status: 409,
            body: {
              error: 'Maximum number of alarms reached',
              code: 'ALARM_LIMIT_REACHED',
              limit: maxAlarmsPerDevice,
              count,
            },
          };
        }

        const [rows] = await connection.execute(
          `
            SELECT parameter, condition_type, threshold_value
            FROM alarms
            WHERE installation_id = ?
          `,
          [installationId]
        );
        const candidate = {
          parameter: normalizedParameter,
          condition,
          value: normalizedValue,
        };
        const duplicate = rows.some((row) =>
          conditionIdentity(
            row.parameter,
            row.condition_type,
            row.threshold_value
          ) === conditionIdentity(
            candidate.parameter,
            candidate.condition,
            candidate.value
          )
        );

        if (duplicate) {
          return {
            commit: false,
            status: 409,
            body: {
              error: 'An equivalent alarm already exists',
              code: 'DUPLICATE_ALARM',
            },
          };
        }

        try {
          await connection.execute(
            `
              INSERT INTO alarms (
                id,
                installation_id,
                parameter,
                condition_type,
                threshold_value,
                enabled,
                generation_id
              )
              VALUES (?, ?, ?, ?, ?, ?, ?)
            `,
            [
              id,
              installationId,
              parameter,
              condition,
              normalizedValue,
              enabled ? 1 : 0,
              randomBytes(16),
            ]
          );
        } catch (error) {
          if (error.code === 'ER_DUP_ENTRY' || error.code === 'ER_CHECKREAD') {
            const [existing] = await connection.execute(
              'SELECT id FROM alarms WHERE id = ? FOR UPDATE',
              [id]
            );
            if (existing.length) {
              return {
                commit: false,
                status: 409,
                body: {
                  error: 'Alarm ID conflicts with existing data',
                  code: 'ALARM_ID_CONFLICT',
                },
              };
            }
          }
          throw error;
        }

        return {
          status: 201,
          body: authContext
            ? {
              id,
              parameter,
              condition,
              value: normalizedValue,
              enabled,
            }
            : {
              id,
              installationId,
              parameter,
              condition,
              value: normalizedValue,
              enabled,
            },
        };
      });

      return res.status(outcome.status).json(outcome.body);
    } catch (error) {
      return next(error);
    } finally {
      if (connection) {
        await connection.end();
      }
    }
  }

  async function getAlarmsByInstallation(req, res, next) {
    const authContext = getAuthenticationContext(req);
    const installationId =
      authContext?.installationId || req.params.installationId;
    if (!isValidId(installationId)) {
      return respondError(
        res,
        400,
        'Invalid installationId',
        'INVALID_INSTALLATION_ID'
      );
    }

    let connection;
    try {
      connection = await acquireConnection();
      const outcome = await transact(connection, async () => {
        if (!authContext) {
          const legacyDecision = await getLegacyDecision(connection);
          if (!legacyDecision.allowed) {
            return {
              commit: false,
              status: 410,
              body: {
                error: 'Legacy API disabled',
                code: 'LEGACY_API_DISABLED',
              },
            };
          }
        }
        const authorization = await lockInstallationForRequest(
          connection,
          req,
          installationId
        );
        if (
          authorization.kind !== (authContext ? 'authenticated' : 'legacy')
        ) {
          const denied = authResponse(
            authorization.kind,
            Boolean(authContext)
          );
          return {
            commit: false,
            status: denied.status,
            body: denied.body,
          };
        }
        const [rows] = await connection.execute(
          `
            SELECT
              id,
              installation_id,
              parameter,
              condition_type,
              threshold_value,
              enabled,
              last_state,
              last_triggered_at,
              created_at,
              updated_at
            FROM alarms
            WHERE installation_id = ?
            ORDER BY created_at ASC
          `,
          [installationId]
        );
        return {
          status: 200,
          body: rows.map((row) => ({
            id: row.id,
            installationId: row.installation_id,
            parameter: row.parameter,
            condition: row.condition_type,
            value: row.threshold_value,
            enabled: Boolean(row.enabled),
            lastState: Boolean(row.last_state),
            lastTriggeredAt: row.last_triggered_at,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
          })),
        };
      });
      if (outcome.status !== 200) {
        return res.status(outcome.status).json(outcome.body);
      }
      return res.json(outcome.body);
    } catch (error) {
      return next(error);
    } finally {
      if (connection) {
        await connection.end();
      }
    }
  }

  async function updateAlarm(req, res, next) {
    const { id } = req.params;
    const authContext = getAuthenticationContext(req);
    const body = req.body || {};
    const { parameter, condition, value, enabled } = body;

    if (!isValidId(id)) {
      return respondError(res, 400, 'Invalid alarm id', 'INVALID_ALARM_ID');
    }
    if (
      condition !== undefined &&
      !CONDITIONS.has(condition)
    ) {
      return respondError(
        res,
        400,
        'condition must be greater or less',
        'INVALID_CONDITION'
      );
    }
    if (
      enabled !== undefined &&
      typeof enabled !== 'boolean'
    ) {
      return respondError(
        res,
        400,
        'enabled must be a boolean',
        'INVALID_ENABLED'
      );
    }
    if (
      parameter !== undefined &&
      !isSupportedParameter(parameter)
    ) {
      return respondError(
        res,
        400,
        'Unsupported alarm parameter',
        'INVALID_PARAMETER'
      );
    }
    if (Object.keys(body).length === 0) {
      return respondError(
        res,
        400,
        'No fields to update',
        'NO_FIELDS_TO_UPDATE'
      );
    }
    if (
      Object.keys(body).some((key) =>
        !['parameter', 'condition', 'value', 'enabled'].includes(key)
      )
    ) {
      return respondError(
        res,
        400,
        'Unsupported alarm field',
        'INVALID_ALARM'
      );
    }

    let connection;
    try {
      connection = await acquireConnection();
      let installationId = authContext?.installationId;
      if (!authContext) {
        const [initialRows] = await connection.execute(
          `
            SELECT installation_id
            FROM alarms
            WHERE id = ?
            LIMIT 1
          `,
          [id]
        );
        if (!initialRows.length) {
          return respondError(
            res,
            404,
            'Alarm not found',
            'ALARM_NOT_FOUND'
          );
        }
        installationId = initialRows[0].installation_id;
      }

      const outcome = await transact(connection, async () => {
        if (!authContext) {
          const legacyDecision = await getLegacyDecision(connection);
          if (!legacyDecision.allowed) {
            return {
              commit: false,
              status: 410,
              body: {
                error: 'Legacy API disabled',
                code: 'LEGACY_API_DISABLED',
              },
            };
          }
        }
        const authorization = await lockInstallationForRequest(
          connection,
          req,
          installationId
        );
        if (
          authorization.kind !== (authContext ? 'authenticated' : 'legacy')
        ) {
          const denied = authResponse(
            authorization.kind,
            Boolean(authContext)
          );
          return {
            commit: false,
            status: denied.status,
            body: denied.body,
          };
        }

        const [alarmRows] = await connection.execute(
          `
            SELECT
              id,
              installation_id,
              parameter,
              condition_type,
              threshold_value,
              enabled
            FROM alarms
            WHERE id = ? AND installation_id = ?
            FOR UPDATE
          `,
          [id, installationId]
        );
        if (!alarmRows.length) {
          return {
            commit: false,
            status: 404,
            body: { error: 'Alarm not found', code: 'ALARM_NOT_FOUND' },
          };
        }

        const existing = {
          parameter: alarmRows[0].parameter,
          condition: alarmRows[0].condition_type,
          value: alarmRows[0].threshold_value,
        };
        const effective = {
          parameter: parameter === undefined
            ? existing.parameter
            : parameter,
          condition: condition === undefined
            ? existing.condition
            : condition,
          value: value === undefined
            ? existing.value
            : value,
        };
        const changedCondition =
          !sameCondition(existing, effective);
        const enabledChanged =
          enabled !== undefined &&
          (Number(alarmRows[0].enabled) === 1) !== enabled;

        if (
          changedCondition &&
          !isValidThreshold(effective.parameter, effective.value)
        ) {
          return {
            commit: false,
            status: 400,
            body: {
              error: invalidThresholdMessage(effective.parameter),
              code: 'INVALID_THRESHOLD',
            },
          };
        }

        if (
          value !== undefined &&
          !isValidThreshold(effective.parameter, value)
        ) {
          return {
            commit: false,
            status: 400,
            body: {
              error: invalidThresholdMessage(effective.parameter),
              code: 'INVALID_THRESHOLD',
            },
          };
        }

        if (changedCondition) {
          const [otherAlarms] = await connection.execute(
            `
              SELECT parameter, condition_type, threshold_value
              FROM alarms
              WHERE installation_id = ? AND id <> ?
              FOR UPDATE
            `,
            [installationId, id]
          );
          const candidateIdentity = conditionIdentity(
            effective.parameter,
            effective.condition,
            effective.value
          );
          const duplicate = otherAlarms.some((row) =>
            conditionIdentity(
              row.parameter,
              row.condition_type,
              row.threshold_value
            ) === candidateIdentity
          );

          if (duplicate) {
            return {
              commit: false,
              status: 409,
              body: {
                error: 'An equivalent alarm already exists',
                code: 'DUPLICATE_ALARM',
              },
            };
          }
        }

        const assignments = [];
        const values = [];
        if (parameter !== undefined) {
          assignments.push('parameter = ?');
          values.push(parameter);
        }
        if (condition !== undefined) {
          assignments.push('condition_type = ?');
          values.push(condition);
        }
        if (value !== undefined || (
          parameter !== undefined && changedCondition
        )) {
          assignments.push('threshold_value = ?');
          values.push(
            normalizeThreshold(effective.parameter, effective.value)
          );
        }
        if (enabled !== undefined) {
          if (enabledChanged) {
            assignments.push('enabled = ?');
            values.push(enabled ? 1 : 0);
          }
        }

        const isReenabled =
          enabled === true &&
          Number(alarmRows[0].enabled) !== 1;
        if (changedCondition || isReenabled) {
          assignments.push('last_state = 0');
        }

        if (changedCondition || enabledChanged) {
          assignments.push('revision = revision + 1');
        }

        if (assignments.length > 0) {
          await connection.execute(
            `UPDATE alarms SET ${assignments.join(', ')} WHERE id = ? AND installation_id = ?`,
            [...values, id, installationId]
          );
        }
        return {
          status: 200,
          body: { id, updated: true },
        };
      });

      return res.status(outcome.status).json(outcome.body);
    } catch (error) {
      return next(error);
    } finally {
      if (connection) {
        await connection.end();
      }
    }
  }

  async function deleteAlarm(req, res, next) {
    const { id } = req.params;
    const authContext = getAuthenticationContext(req);
    if (!isValidId(id)) {
      return respondError(res, 400, 'Invalid alarm id', 'INVALID_ALARM_ID');
    }

    let connection;
    try {
      connection = await acquireConnection();
      let installationId = authContext?.installationId;
      if (!authContext) {
        const [initialRows] = await connection.execute(
          `
            SELECT installation_id
            FROM alarms
            WHERE id = ?
            LIMIT 1
          `,
          [id]
        );
        if (!initialRows.length) {
          return respondError(
            res,
            404,
            'Alarm not found',
            'ALARM_NOT_FOUND'
          );
        }
        installationId = initialRows[0].installation_id;
      }

      const outcome = await transact(connection, async () => {
        if (!authContext) {
          const legacyDecision = await getLegacyDecision(connection);
          if (!legacyDecision.allowed) {
            return {
              commit: false,
              status: 410,
              body: {
                error: 'Legacy API disabled',
                code: 'LEGACY_API_DISABLED',
              },
            };
          }
        }
        const authorization = await lockInstallationForRequest(
          connection,
          req,
          installationId
        );
        if (
          authorization.kind !== (authContext ? 'authenticated' : 'legacy')
        ) {
          const denied = authResponse(
            authorization.kind,
            Boolean(authContext)
          );
          return {
            commit: false,
            status: denied.status,
            body: denied.body,
          };
        }
        const [alarmRows] = await connection.execute(
          `
            SELECT id
            FROM alarms
            WHERE id = ? AND installation_id = ?
            FOR UPDATE
          `,
          [id, installationId]
        );
        if (!alarmRows.length) {
          return {
            commit: false,
            status: 404,
            body: {
              error: 'Alarm not found',
              code: 'ALARM_NOT_FOUND',
            },
          };
        }
        await connection.execute(
          'DELETE FROM alarms WHERE id = ? AND installation_id = ?',
          [id, installationId]
        );
        return { status: 204 };
      });
      if (outcome.status !== 204) {
        return respondError(
          res,
          outcome.status,
          outcome.body.error,
          outcome.body.code
        );
      }
      return res.status(204).send();
    } catch (error) {
      return next(error);
    } finally {
      if (connection) {
        await connection.end();
      }
    }
  }

  function getAlarmLimits(req, res) {
    return res.json({
      maxAlarmsPerInstallation: maxAlarmsPerDevice,
    });
  }

  return {
    createAlarm,
    getAlarmsByInstallation,
    getAlarmLimits,
    updateAlarm,
    deleteAlarm,
  };
}

const controller = createAlarmsController();

module.exports = {
  ...controller,
  createAlarmsController,
};
