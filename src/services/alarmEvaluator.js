const { getConnection } = require('../config/mysql');
const logger = require('../config/logger');
const {
  compareCondition,
  conditionIdentity,
  normalizeParameter,
} = require('./alarmRules');
const { readLegacyAvailability } = require('../auth/legacyRetirement');
const { readKeyring } = require('../auth/keyring');
const {
  compareRetainedToken, readTokenKeyring, tokenKeyringReady, tokenVerifier,
} = require('../auth/tokenVerifier');
const { inTransaction } = require('../db/transaction');
const { createAuthenticatedPushGuard } = require('./authenticatedPushGuard');

function configuredTokenKeyring() {
  try {
    const credentials = readKeyring();
    return credentials.configured
      ? readTokenKeyring(process.env, credentials)
      : { configured: false, keys: new Map() };
  } catch {
    return { configured: false, keys: new Map() };
  }
}

async function invalidateAuthenticatedToken(connection, alarm, token, keyring) {
  return inTransaction(connection, async () => {
    const [rows] = await connection.execute(`
      SELECT auth_state, push_token, push_token_status,
        CAST(metadata_revision AS CHAR) AS metadata_revision
      FROM push_devices WHERE installation_id = ? FOR UPDATE
    `, [alarm.installation_id]);
    const row = rows[0];
    if (!row || row.auth_state !== 'authenticated' ||
      row.push_token_status !== 'present' ||
      typeof row.push_token !== 'string' ||
      !Buffer.from(row.push_token, 'utf8').equals(Buffer.from(token, 'utf8')) ||
      row.metadata_revision !== alarm.metadata_revision) {
      return { changed: false };
    }
    const [history] = await connection.execute(`
      SELECT slot, invalidated_token_verifier, invalidated_token_key_version
      FROM push_device_invalid_tokens WHERE installation_id = ? ORDER BY slot
    `, [alarm.installation_id]);
    const comparison = compareRetainedToken(keyring, alarm.installation_id, token, history);
    let status = 'unknown';
    if (comparison.available && (comparison.matches || history.length < 8)) {
      if (!comparison.matches) {
        const occupied = new Set(history.map((item) => Number(item.slot)));
        const slot = Array.from({ length: 8 }, (_, index) => index + 1)
          .find((value) => !occupied.has(value));
        await connection.execute(`
          INSERT INTO push_device_invalid_tokens
            (installation_id, slot, invalidated_token_verifier, invalidated_token_key_version)
          VALUES (?, ?, ?, ?)
        `, [
          alarm.installation_id, slot,
          tokenVerifier(keyring.keys.get(keyring.activeVersion), alarm.installation_id, token),
          keyring.activeVersion,
        ]);
      }
      status = 'invalidated';
    }
    await connection.execute(`
      UPDATE push_devices SET push_token = NULL, notifications_enabled = 0,
        push_token_status = ?,
        metadata_revision = CASE WHEN metadata_revision < 18446744073709551615
          THEN metadata_revision + 1 ELSE metadata_revision END
      WHERE installation_id = ? AND auth_state = 'authenticated'
    `, [status, alarm.installation_id]);
    return { changed: true };
  });
}

function getReadingValue(reading, parameter) {
  const key = normalizeParameter(parameter);
  const mapping = {
    solarflux: reading.solarFlux,
    aindex: reading.aIndex,
    kindex: reading.kIndex,
    xray: reading.xRay,
    sunspots: reading.sunspots,
    heliumline: reading.heliumLine,
    protonflux: reading.protonFlux,
    electronflux: reading.electronFlux,
    aurora: reading.aurora,
    normalization: reading.normalization,
    latdegree: reading.latDegree,
    solarwind: reading.solarWind,
    magneticfield: reading.magneticField,
  };
  return mapping[key];
}

function hasSameCondition(snapshot, current) {
  return conditionIdentity(
    snapshot.parameter,
    snapshot.condition_type,
    snapshot.threshold_value
  ) === conditionIdentity(
    current.parameter,
    current.condition_type,
    current.threshold_value
  );
}

function getExactRevision(value) {
  if (typeof value === 'bigint' && value >= 0n) {
    return value.toString();
  }
  if (
    typeof value === 'string' &&
    /^(0|[1-9]\d*)$/.test(value)
  ) {
    return value;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }
  throw new TypeError('Alarm revision was not returned exactly');
}

function hasSameGeneration(snapshot, current) {
  return (
    Buffer.isBuffer(snapshot) &&
    Buffer.isBuffer(current) &&
    snapshot.length === 16 &&
    current.length === 16 &&
    snapshot.equals(current)
  );
}

const CURRENT_INSTALLATION_ALLOWED = `
  (
    pd.auth_state = 'authenticated'
    OR (
      pd.auth_state = 'legacy'
      AND EXISTS (
        SELECT 1
        FROM dxsun_system_state legacy_state
        WHERE legacy_state.singleton_id = 1
          AND legacy_state.legacy_retired_at IS NULL
          AND (
            legacy_state.legacy_cutoff_at IS NULL
            OR legacy_state.legacy_cutoff_at > UTC_TIMESTAMP(6)
          )
      )
    )
  )
`;

function createAlarmEvaluator({
  acquireConnection = getConnection,
  sendNotification = (...args) =>
    require('./pushService').sendAlarmNotification(...args),
  log = logger,
  readLegacyState = readLegacyAvailability,
  tokenKeyring = configuredTokenKeyring(),
  pushGuard = createAuthenticatedPushGuard(process.env.DXSUN_AUTH_PUSH_GUARD_FILE),
} = {}) {
  async function evaluateSolarAlarms(reading) {
    let connection;
    try {
      connection = await acquireConnection({
        supportBigNumbers: true,
        bigNumberStrings: true,
      });
      let legacyAvailable = false;
      try {
        const legacyState = await readLegacyState(connection, {
          lock: false,
        });
        legacyAvailable = !legacyState.retired;
      } catch (error) {
        if (error.code !== 'LEGACY_STATE_UNAVAILABLE') {
          throw error;
        }
        log.warn('Legacy alarm evaluation disabled by unavailable retirement state', {
          code: 'LEGACY_STATE_UNAVAILABLE',
        });
      }
      const [alarms] = await connection.execute(`
        SELECT
          a.id,
          a.installation_id,
          a.generation_id,
          a.revision,
          a.parameter,
          a.condition_type,
          a.threshold_value,
          a.enabled,
          a.last_state,
          pd.auth_state,
          CAST(pd.metadata_revision AS CHAR) AS metadata_revision,
          pd.push_token_status,
          pd.push_token,
          pd.notifications_enabled,
          pd.language
        FROM alarms a
        JOIN push_devices pd
          ON pd.installation_id = a.installation_id
        WHERE a.enabled = 1
          AND (
            pd.auth_state = 'authenticated'
            OR (pd.auth_state = 'legacy' AND ? = 1)
          )
      `, [legacyAvailable ? 1 : 0]);

      const invalidTokens = new Set();
      for (const alarm of alarms) {
        const revision = getExactRevision(alarm.revision);
        if (
          !Buffer.isBuffer(alarm.generation_id) ||
          alarm.generation_id.length !== 16
        ) {
          throw new TypeError('Alarm generation_id is invalid');
        }

        const currentValue = getReadingValue(
          reading,
          alarm.parameter
        );
        const state = compareCondition(
          alarm.parameter,
          alarm.condition_type,
          currentValue,
          alarm.threshold_value
        );

        if (state === 'UNKNOWN') {
          continue;
        }

        const previousState = Boolean(alarm.last_state);
        if (state === 'NO_MATCH') {
          if (previousState) {
            const [result] = await connection.execute(
              `
                UPDATE alarms a
                JOIN push_devices pd
                  ON pd.installation_id = a.installation_id
                SET a.last_state = 0
                WHERE a.id = ?
                  AND a.installation_id = ?
                  AND a.generation_id = ?
                  AND a.revision = ?
                  AND a.enabled = 1
                  AND a.last_state = 1
                  AND a.parameter = ?
                  AND a.condition_type = ?
                  AND a.threshold_value = ?
                  AND ${CURRENT_INSTALLATION_ALLOWED}
              `,
              [
                alarm.id,
                alarm.installation_id,
                alarm.generation_id,
                revision,
                alarm.parameter,
                alarm.condition_type,
                alarm.threshold_value,
              ]
            );
            if (result.affectedRows > 0) {
              log.info('Alarm condition cleared; alarm rearmed');
            }
          }
          continue;
        }

        if (previousState) {
          continue;
        }

        const [freshRows] = await connection.execute(
          `
            SELECT
              a.id,
              a.installation_id,
              a.generation_id,
              a.revision,
              a.parameter,
              a.condition_type,
              a.threshold_value,
              a.enabled,
              a.last_state,
              pd.auth_state,
              CAST(pd.metadata_revision AS CHAR) AS metadata_revision,
              pd.push_token_status,
              pd.push_token,
              pd.notifications_enabled,
              pd.language
            FROM alarms a
            JOIN push_devices pd
              ON pd.installation_id = a.installation_id
            WHERE a.id = ?
              AND a.installation_id = ?
              AND a.generation_id = ?
              AND a.revision = ?
              AND a.enabled = 1
              AND a.last_state = 0
              AND pd.notifications_enabled = 1
              AND pd.push_token IS NOT NULL
              AND (pd.auth_state = 'legacy' OR pd.push_token_status = 'present')
              AND ${CURRENT_INSTALLATION_ALLOWED}
            LIMIT 1
          `,
          [
            alarm.id,
            alarm.installation_id,
            alarm.generation_id,
            revision,
          ]
        );
        const freshAlarm = freshRows[0];
        if (
          !freshAlarm ||
          !hasSameGeneration(alarm.generation_id, freshAlarm.generation_id) ||
          getExactRevision(freshAlarm.revision) !== revision ||
          !hasSameCondition(alarm, freshAlarm)
        ) {
          continue;
        }

        const freshValue = getReadingValue(
          reading,
          freshAlarm.parameter
        );
        if (
          compareCondition(
            freshAlarm.parameter,
            freshAlarm.condition_type,
            freshValue,
            freshAlarm.threshold_value
          ) !== 'MATCH'
        ) {
          continue;
        }

        const token = freshAlarm.push_token;
        if (token && invalidTokens.has(token)) {
          continue;
        }

        let releaseGuard;
        if (freshAlarm.auth_state === 'authenticated') {
          if (!await tokenKeyringReady(connection, tokenKeyring)) {
            log.warn('Authenticated push token verification unavailable', {
              code: 'TOKEN_VERIFIER_UNAVAILABLE',
            });
            continue;
          }
          const [history] = await connection.execute(`
            SELECT invalidated_token_verifier, invalidated_token_key_version
            FROM push_device_invalid_tokens WHERE installation_id = ?
          `, [freshAlarm.installation_id]);
          const comparison = compareRetainedToken(
            tokenKeyring, freshAlarm.installation_id, token, history
          );
          if (!comparison.available || comparison.matches) {
            log.warn('Authenticated push token is not eligible', {
              code: comparison.matches ? 'PUSH_TOKEN_INVALIDATED' : 'TOKEN_VERIFIER_UNAVAILABLE',
            });
            continue;
          }
          try {
            releaseGuard = await pushGuard.acquire({
              installationId: freshAlarm.installation_id,
              metadataRevision: freshAlarm.metadata_revision,
            });
          } catch {
            log.error('Authenticated push guard unavailable', {
              code: 'AUTH_PUSH_GUARD_UNAVAILABLE',
            });
            continue;
          }
        }
        const pushResult = await sendNotification(
          freshAlarm,
          freshValue,
          {
            exists: Boolean(freshAlarm.installation_id),
            pushToken: token,
            notificationsEnabled: Boolean(
              freshAlarm.notifications_enabled
            ),
            language: freshAlarm.language,
            authState: freshAlarm.auth_state,
          }
        );

        if (pushResult.status === 'invalid-token') {
          if (token) {
            invalidTokens.add(token);
            if (freshAlarm.auth_state === 'authenticated') {
              await invalidateAuthenticatedToken(connection, freshAlarm, token, tokenKeyring);
            } else {
              await connection.execute(
                `
                  UPDATE push_devices pd
                  SET pd.push_token = NULL
                  WHERE pd.installation_id = ?
                    AND pd.push_token = ?
                    AND pd.auth_state = ?
                    AND ${CURRENT_INSTALLATION_ALLOWED}
                `,
                [
                  freshAlarm.installation_id,
                  token,
                  freshAlarm.auth_state,
                ]
              );
            }
          }
          if (releaseGuard) await releaseGuard();
          log.warn('An invalid push token was cleared if unchanged');
          continue;
        }
        if (releaseGuard) await releaseGuard();

        if (pushResult.status !== 'sent') {
          if (pushResult.status === 'failed') {
            log.warn(
              'Alarm notification was not accepted; it remains pending'
            );
          }
          continue;
        }

        const [result] = await connection.execute(
          `
            UPDATE alarms a
            JOIN push_devices pd
              ON pd.installation_id = a.installation_id
            SET
              a.last_state = 1,
              a.last_triggered_at = UTC_TIMESTAMP(6)
            WHERE a.id = ?
              AND a.installation_id = ?
              AND a.generation_id = ?
              AND a.revision = ?
              AND a.enabled = 1
              AND a.last_state = 0
              AND a.parameter = ?
              AND a.condition_type = ?
              AND a.threshold_value = ?
              AND pd.auth_state = ?
              AND pd.notifications_enabled = 1
              AND pd.push_token = ?
              AND ${CURRENT_INSTALLATION_ALLOWED}
          `,
          [
            freshAlarm.id,
            freshAlarm.installation_id,
            freshAlarm.generation_id,
            revision,
            freshAlarm.parameter,
            freshAlarm.condition_type,
            freshAlarm.threshold_value,
            freshAlarm.auth_state,
            token,
          ]
        );
        if (result.affectedRows > 0) {
          log.info('Alarm notification accepted and state recorded');
        }
      }
    } catch {
      log.error('Alarm evaluation failed', {
        code: 'ALARM_EVALUATION_FAILED',
      });
      const error = new Error('Alarm evaluation failed');
      error.code = 'ALARM_EVALUATION_FAILED';
      throw error;
    } finally {
      if (connection) {
        try {
          await connection.end();
        } catch {
          log.error('Alarm evaluation connection cleanup failed', {
            code: 'ALARM_EVALUATION_FAILED',
          });
          const error = new Error('Alarm evaluation failed');
          error.code = 'ALARM_EVALUATION_FAILED';
          throw error;
        }
      }
    }
  }

  return { evaluateSolarAlarms };
}

const evaluator = createAlarmEvaluator();

module.exports = {
  createAlarmEvaluator,
  evaluateSolarAlarms: evaluator.evaluateSolarAlarms,
  getReadingValue,
};
