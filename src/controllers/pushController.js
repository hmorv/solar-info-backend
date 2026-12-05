const { getConnection } = require('../config/mysql');
const {
  inTransactionWithDeadlockRetry,
} = require('../db/transaction');
const {
  decideLegacyAvailability,
  readLegacyAvailability,
} = require('../auth/legacyRetirement');

const ALLOWED_PLATFORMS = new Set([
  'android',
  'ios',
  'web',
]);

const ALLOWED_LANGUAGES = new Set([
  'en',
  'fr',
  'es',
  'ca',
  'de',
  'eu',
  'gl',
  'it',
  'ja',
  'pl',
  'pt',
  'ru',
  'zh',
]);

function isValidInstallationId(value) {
  return (
    typeof value === 'string' &&
    value === value.trim() &&
    value.length > 0 &&
    value.length <= 36
  );
}

function isValidPushToken(value) {
  return (
    value === null ||
    (
      typeof value === 'string' &&
      value === value.trim() &&
      value.length > 0 &&
      value.length <= 512
    )
  );
}

function isValidPlatform(value) {
  return (
    value === null ||
    ALLOWED_PLATFORMS.has(value)
  );
}

function isValidLanguage(value) {
  return (
    value === undefined ||
    (
      typeof value === 'string' &&
      ALLOWED_LANGUAGES.has(
        value.toLowerCase()
      )
    )
  );
}

function isValidNotificationsEnabled(value) {
  return typeof value === 'boolean';
}

function createPushController({
  getConnection: acquireConnection = getConnection,
  legacyStateReader = readLegacyAvailability,
} = {}) {
async function registerDevice(req, res, next) {
  const body = req.body || {};
  const {
    installationId,
    pushToken = null,
    platform = null,
    language,
    notificationsEnabled,
  } = body;

  if (!isValidInstallationId(installationId)) {
    return res.status(400).json({
      error: 'Invalid installationId',
      code: 'INVALID_INSTALLATION_ID',
    });
  }

  if (!isValidPushToken(pushToken)) {
    return res.status(400).json({
      error: 'Invalid pushToken',
      code: 'INVALID_PUSH_TOKEN',
    });
  }

  if (!isValidPlatform(platform)) {
    return res.status(400).json({
      error: 'platform must be android, ios, or web',
      code: 'INVALID_PLATFORM',
    });
  }

  if (!isValidLanguage(language)) {
    return res.status(400).json({
      error: 'Unsupported language',
      code: 'INVALID_LANGUAGE',
    });
  }

  if (
    notificationsEnabled !== undefined &&
    !isValidNotificationsEnabled(
      notificationsEnabled
    )
  ) {
    return res.status(400).json({
      error:
        'notificationsEnabled must be a boolean',
      code: 'INVALID_NOTIFICATIONS_ENABLED',
    });
  }

  let connection;

  try {
    connection = await acquireConnection();
    const outcome = await inTransactionWithDeadlockRetry(
      connection,
      async () => {
      const state = decideLegacyAvailability(
        await legacyStateReader(connection)
      );
      if (!state.allowed) {
        return {
          commit: false,
          status: 410,
          body: {
            error: 'Legacy API disabled',
            code: 'LEGACY_API_DISABLED',
          },
        };
      }

      const initialLanguage =
        language?.toLowerCase() || 'en';

      await connection.execute(
        `
          INSERT INTO push_devices (
            installation_id,
            push_token,
            platform,
            language,
            notifications_enabled,
            last_seen_at
          )
          VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP(6))
          ON DUPLICATE KEY UPDATE
            installation_id = VALUES(installation_id)
        `,
        [
          installationId,
          pushToken,
          platform,
          initialLanguage,
          notificationsEnabled === true ? 1 : 0,
        ]
      );
      const [devices] = await connection.execute(
        `
          SELECT auth_state
          FROM push_devices
          WHERE installation_id = ?
          FOR UPDATE
        `,
        [installationId]
      );
      if (!devices.length || devices[0].auth_state !== 'legacy') {
        return {
          commit: false,
          status: 404,
          body: {
            error: 'Resource not found',
            code: 'RESOURCE_NOT_FOUND',
          },
        };
      }

      await connection.execute(
        `
          UPDATE push_devices
          SET
            push_token = COALESCE(?, push_token),
            platform = COALESCE(?, platform),
            language = CASE
              WHEN ? IS NULL THEN language
              ELSE ?
            END,
            notifications_enabled = CASE
              WHEN ? IS NULL THEN notifications_enabled
              ELSE ?
            END,
            last_seen_at = UTC_TIMESTAMP(6)
          WHERE installation_id = ?
            AND auth_state = 'legacy'
        `,
        [
          pushToken,
          platform,
          language === undefined ? null : initialLanguage,
          initialLanguage,
          notificationsEnabled === undefined
            ? null
            : notificationsEnabled ? 1 : 0,
          notificationsEnabled === true ? 1 : 0,
          installationId,
        ]
      );

      return {
        status: 200,
        body: {
          installationId,
          platform,
          language: language?.toLowerCase() ?? null,
          notificationsEnabled: notificationsEnabled ?? null,
          registered: true,
        },
      };
      }
    );

    return res.status(outcome.status).json(outcome.body);
  } catch (error) {
    next(error);
  } finally {
    if (connection) {
      await connection.end();
    }
  }
}

  return { registerDevice };
}

const { registerDevice } = createPushController();

module.exports = {
  createPushController,
  registerDevice,
};