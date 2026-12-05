const { getConnection } = require('../config/mysql');
const {
  inTransaction,
} = require('../db/transaction');
const {
  createCredentialVerifier,
  isCanonicalUuidV4,
  parseCredential,
  safeVerifierEqual,
} = require('../auth/credential');
const {
  getAuthenticationContext,
  matchesCurrentCredential,
  readBearer,
  sendInvalidCredential,
} = require('../auth/middleware');
const { lockInstallationForRequest } = require('../auth/authorization');
const { compareRetainedToken, tokenKeyringReady } = require('../auth/tokenVerifier');

const UINT64_MAX = 18446744073709551615n;

function isUint64(value, nonzero = false) {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value) ||
    value.length > 20) {
    return false;
  }
  const number = BigInt(value);
  return number <= UINT64_MAX && (!nonzero || number > 0n);
}

const LANGUAGES = new Set([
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
const REGISTRATION_FIELDS = new Set([
  'platform',
  'language',
  'notificationsEnabled',
  'pushToken',
]);
const PATCH_FIELDS = new Set([
  'expectedRevision',
  'intentSequence',
  'language',
  'notificationsEnabled',
  'pushToken',
]);
const GENERIC_CONFLICT = {
  error: 'Installation credential conflicts with existing data',
  code: 'INSTALLATION_CONFLICT',
};
const ROTATION_IN_PROGRESS = {
  error: 'A credential rotation is already pending',
  code: 'ROTATION_IN_PROGRESS',
};
const ROTATION_CONFLICT = {
  error: 'Credential rotation conflicts with current state',
  code: 'ROTATION_CONFLICT',
};
const ROTATION_EXPIRED = {
  error: 'Credential rotation expired',
  code: 'ROTATION_EXPIRED',
};

function respondError(res, status, error, code) {
  return res.status(status).json({ error, code });
}

function readObjectBody(body) {
  return (
    body !== null &&
    typeof body === 'object' &&
    !Array.isArray(body)
  );
}

function hasOnlyFields(body, allowed) {
  return Object.keys(body).every((field) => allowed.has(field));
}

function validLanguage(language) {
  return typeof language === 'string' &&
    LANGUAGES.has(language.toLowerCase());
}

function validPushToken(token) {
  return token === null || (
    typeof token === 'string' &&
    token === token.trim() &&
    token.length > 0 &&
    token.length <= 512 &&
    Buffer.from(token, 'utf8').toString('utf8') === token
  );
}

function validStoredPushState(status, hasToken, enabled, count) {
  if (!Number.isInteger(count) || count < 0 || count > 8) return false;
  if (status === 'unknown') return true;
  if (status === 'present') return hasToken;
  if (status === 'none') return !hasToken && !enabled;
  if (status === 'invalidated') return !hasToken && !enabled && count > 0;
  return false;
}

function credentialMatchesRow(row, credential, keyring) {
  const keyVersion = Number(row.credential_key_version);
  const key = keyring.keys.get(keyVersion);
  const candidate = key
    ? createCredentialVerifier({
      key,
      installationId: credential.installationId,
      secret: credential.secret,
    })
    : Buffer.alloc(32);
  return Boolean(
    row.auth_state === 'authenticated' &&
    key &&
    safeVerifierEqual(candidate, row.credential_verifier)
  );
}

function mapInstallation(row) {
  return {
    installationId: row.installation_id,
    status: row.auth_state,
    platform: row.platform,
    language: row.language,
    notificationsEnabled: Boolean(row.notifications_enabled),
    metadataRevision: row.metadata_revision,
    lastIntentSequence: row.last_intent_sequence,
    pushTokenStatus: row.push_token_status,
    createdAt: row.created_at,
    authenticatedAt: row.authenticated_at,
    credentialRotatedAt: row.credential_rotated_at,
  };
}

function uuidToBuffer(uuid) {
  return Buffer.from(uuid.replace(/-/g, ''), 'hex');
}

function sameRotationId(left, right) {
  return (
    Buffer.isBuffer(left) &&
    Buffer.isBuffer(right) &&
    left.length === 16 &&
    right.length === 16 &&
    left.equals(right)
  );
}

function createInstallationsV2Controller({
  acquireConnection = getConnection,
  keyring,
  tokenKeyring,
  registrationEnabled = false,
} = {}) {
  async function register(req, res, next) {
    if (!registrationEnabled) {
      return respondError(
        res,
        503,
        'Installation registration is unavailable',
        'REGISTRATION_DISABLED'
      );
    }
    if (!keyring || !keyring.configured) {
      return respondError(
        res,
        503,
        'Private authentication is unavailable',
        'AUTH_UNAVAILABLE'
      );
    }

    const body = req.body;
    if (!readObjectBody(body)) {
      return respondError(res, 400, 'Invalid request body', 'INVALID_REQUEST');
    }
    if (!hasOnlyFields(body, REGISTRATION_FIELDS)) {
      return respondError(res, 400, 'Unsupported request field', 'INVALID_REQUEST');
    }
    if (body.platform !== 'android') {
      return respondError(res, 400, 'Only Android is supported', 'INVALID_PLATFORM');
    }
    if (
      body.language !== undefined &&
      !validLanguage(body.language)
    ) {
      return respondError(res, 400, 'Unsupported language', 'INVALID_LANGUAGE');
    }
    if (
      body.notificationsEnabled !== undefined &&
      typeof body.notificationsEnabled !== 'boolean'
    ) {
      return respondError(
        res,
        400,
        'notificationsEnabled must be a boolean',
        'INVALID_NOTIFICATIONS_ENABLED'
      );
    }
    const pushToken = body.pushToken === undefined ? null : body.pushToken;
    if (!validPushToken(pushToken)) {
      return respondError(res, 400, 'Invalid push token', 'INVALID_PUSH_TOKEN');
    }
    if (body.notificationsEnabled === true || pushToken !== null) {
      return respondError(
        res, 400, 'Initial push metadata is not allowed',
        'INITIAL_PUSH_METADATA_NOT_ALLOWED'
      );
    }

    const bearer = readBearer(req);
    if (bearer.missing) {
      return respondError(res, 401, 'Authorization is required', 'AUTH_REQUIRED');
    }
    if (!bearer.credential) {
      return sendInvalidCredential(res);
    }

    const activeKey = keyring.keys.get(keyring.activeVersion);
    const verifier = createCredentialVerifier({
      key: activeKey,
      installationId: bearer.credential.installationId,
      secret: bearer.credential.secret,
    });
    const language = body.language
      ? body.language.toLowerCase()
      : 'en';
    const notificationsEnabled =
      body.notificationsEnabled === true ? 1 : 0;
    let connection;
    try {
      connection = await acquireConnection();
      const outcome = await inTransaction(
        connection,
        async () => {
        const [existingRows] = await connection.execute(
          `
            SELECT installation_id
            FROM push_devices
            WHERE installation_id = ?
            FOR UPDATE
          `,
          [bearer.credential.installationId]
        );
        await connection.execute(
          `
            INSERT INTO push_devices (
              installation_id,
              push_token,
              platform,
              language,
              notifications_enabled,
              push_token_status,
              auth_state,
              credential_verifier,
              credential_key_version,
              authenticated_at,
              last_seen_at
            )
            VALUES (?, ?, 'android', ?, ?, 'none', 'authenticated', ?, ?, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))
            ON DUPLICATE KEY UPDATE
              installation_id = VALUES(installation_id)
          `,
          [
            bearer.credential.installationId,
            pushToken,
            language,
            notificationsEnabled,
            verifier,
            keyring.activeVersion,
          ]
        );
        const [rows] = await connection.execute(
          `
            SELECT
              installation_id,
              auth_state,
              credential_verifier,
              credential_key_version
            FROM push_devices
            WHERE installation_id = ?
            FOR UPDATE
          `,
          [bearer.credential.installationId]
        );
        const row = rows[0];
        if (
          !row ||
          row.auth_state !== 'authenticated' ||
          !credentialMatchesRow(row, bearer.credential, keyring)
        ) {
          return {
            commit: false,
            status: 409,
            body: GENERIC_CONFLICT,
          };
        }

        if (Number(row.credential_key_version) !== keyring.activeVersion) {
          await connection.execute(
            `
              UPDATE push_devices
              SET
                credential_verifier = ?,
                credential_key_version = ?
              WHERE installation_id = ?
                AND auth_state = 'authenticated'
                AND credential_key_version = ?
            `,
            [
              verifier,
              keyring.activeVersion,
              bearer.credential.installationId,
              row.credential_key_version,
            ]
          );
        }

        return {
          status: existingRows.length ? 200 : 201,
          body: {
            installationId: bearer.credential.installationId,
            status: 'authenticated',
          },
        };
        }
      );
      return res.status(outcome.status).json(outcome.body);
    } catch (error) {
      return next(error);
    } finally {
      if (connection) {
        await connection.end();
      }
    }
  }

  async function getMe(req, res, next) {
    const context = getAuthenticationContext(req);
    let connection;
    try {
      connection = await acquireConnection();
      const outcome = await inTransaction(connection, async () => {
        const authorization = await lockInstallationForRequest(
          connection,
          req,
          context.installationId
        );
        if (authorization.kind !== 'authenticated') {
          return {
            commit: false,
            status: 401,
            body: {
              error: 'Invalid credential',
              code: 'INVALID_CREDENTIAL',
            },
          };
        }
        await connection.execute(
          `
            UPDATE push_devices
            SET last_seen_at = UTC_TIMESTAMP(6)
            WHERE installation_id = ?
              AND last_seen_at < UTC_TIMESTAMP(6) - INTERVAL 15 MINUTE
          `,
          [context.installationId]
        );
        const [rows] = await connection.execute(
          `
            SELECT
              installation_id,
              auth_state,
              platform,
              language,
              notifications_enabled,
              CAST(metadata_revision AS CHAR) AS metadata_revision,
              CAST(last_intent_sequence AS CHAR) AS last_intent_sequence,
              push_token_status,
              push_token IS NOT NULL AS has_push_token,
              (SELECT COUNT(*) FROM push_device_invalid_tokens h
                WHERE h.installation_id = push_devices.installation_id) AS invalid_token_count,
              created_at,
              authenticated_at,
              credential_rotated_at
            FROM push_devices
            WHERE installation_id = ?
          `,
          [context.installationId]
        );
        const row = rows[0];
        if (!row || !isUint64(row.metadata_revision) || !isUint64(row.last_intent_sequence) ||
          !validStoredPushState(row.push_token_status, Boolean(row.has_push_token),
            Boolean(row.notifications_enabled), Number(row.invalid_token_count))) {
          throw new Error('Invalid push token state');
        }
        return { status: 200, body: mapInstallation(rows[0]) };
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

  function validatePatch(req, res, next) {
    const body = req.body;
    if (!readObjectBody(body) || !hasOnlyFields(body, PATCH_FIELDS)) {
      return respondError(res, 400, 'Unsupported request field', 'INVALID_REQUEST');
    }
    if (!isUint64(body.expectedRevision)) {
      return respondError(res, 400, 'Invalid metadata revision', 'INVALID_METADATA_REVISION');
    }
    if (!isUint64(body.intentSequence, true)) {
      return respondError(res, 400, 'Invalid metadata intent sequence', 'INVALID_METADATA_INTENT_SEQUENCE');
    }
    if (!['language', 'notificationsEnabled', 'pushToken'].some((key) => key in body)) {
      return respondError(res, 400, 'No fields to update', 'NO_FIELDS_TO_UPDATE');
    }
    if (body.language !== undefined && !validLanguage(body.language)) {
      return respondError(res, 400, 'Unsupported language', 'INVALID_LANGUAGE');
    }
    if (
      body.notificationsEnabled !== undefined &&
      typeof body.notificationsEnabled !== 'boolean'
    ) {
      return respondError(
        res,
        400,
        'notificationsEnabled must be a boolean',
        'INVALID_NOTIFICATIONS_ENABLED'
      );
    }
    if (
      body.pushToken !== undefined &&
      !validPushToken(body.pushToken)
    ) {
      return respondError(res, 400, 'Invalid push token', 'INVALID_PUSH_TOKEN');
    }
    if (body.notificationsEnabled === true &&
      (typeof body.pushToken !== 'string' || !body.pushToken)) {
      return respondError(res, 400, 'A push token is required', 'INVALID_PUSH_TOKEN');
    }
    return next();
  }

  async function patchMe(req, res, next) {
    const context = getAuthenticationContext(req);
    const body = req.body;
    let connection;
    try {
      connection = await acquireConnection();
      const outcome = await inTransaction(connection, async () => {
        const authorization = await lockInstallationForRequest(
          connection,
          req,
          context.installationId
        );
        if (authorization.kind !== 'authenticated') {
          return {
            commit: false,
            status: 401,
            body: {
              error: 'Invalid credential',
              code: 'INVALID_CREDENTIAL',
            },
          };
        }
        const [rows] = await connection.execute(
          `SELECT CAST(metadata_revision AS CHAR) AS metadata_revision,
            CAST(last_intent_sequence AS CHAR) AS last_intent_sequence,
            push_token_status, push_token, notifications_enabled,
            (SELECT COUNT(*) FROM push_device_invalid_tokens h
              WHERE h.installation_id = push_devices.installation_id) AS invalid_token_count
           FROM push_devices WHERE installation_id = ?`,
          [context.installationId]
        );
        const row = rows[0];
        if (!row || !isUint64(row.metadata_revision) || !isUint64(row.last_intent_sequence)) {
          throw new Error('Invalid metadata state');
        }
        const failure = (status, error, code) => ({
          commit: false, status, body: { error, code },
        });
        if (row.metadata_revision !== body.expectedRevision) {
          return failure(409, 'Metadata revision conflict', 'METADATA_REVISION_CONFLICT');
        }
        if (BigInt(row.last_intent_sequence) === UINT64_MAX) {
          return failure(409, 'Metadata intent sequence exhausted', 'METADATA_INTENT_SEQUENCE_EXHAUSTED');
        }
        if (BigInt(body.intentSequence) <= BigInt(row.last_intent_sequence)) {
          return failure(409, 'Metadata intent is stale', 'METADATA_INTENT_STALE');
        }
        if (BigInt(row.metadata_revision) === UINT64_MAX) {
          return failure(409, 'Metadata revision exhausted', 'METADATA_REVISION_EXHAUSTED');
        }
        if (!validStoredPushState(row.push_token_status, row.push_token !== null,
          Boolean(row.notifications_enabled), Number(row.invalid_token_count))) {
          throw new Error('Invalid push token state');
        }
        let nextStatus = row.push_token_status;
        if (typeof body.pushToken === 'string') {
          if (row.push_token_status === 'unknown') {
            return failure(409, 'Push token recovery is required', 'PUSH_TOKEN_RECOVERY_REQUIRED');
          }
          if (!await tokenKeyringReady(connection, tokenKeyring)) {
            return failure(503, 'Token verification is unavailable', 'TOKEN_VERIFIER_UNAVAILABLE');
          }
          const [history] = await connection.execute(
            `SELECT slot, invalidated_token_verifier, invalidated_token_key_version
             FROM push_device_invalid_tokens WHERE installation_id = ? ORDER BY slot`,
            [context.installationId]
          );
          const comparison = compareRetainedToken(tokenKeyring, context.installationId, body.pushToken, history);
          if (!comparison.available) {
            return failure(503, 'Token verification is unavailable', 'TOKEN_VERIFIER_UNAVAILABLE');
          }
          if (comparison.matches) {
            return failure(409, 'Push token was invalidated', 'PUSH_TOKEN_INVALIDATED');
          }
          if (history.length >= 8) {
            return failure(409, 'Push token history is full', 'PUSH_TOKEN_HISTORY_FULL');
          }
          nextStatus = 'present';
        } else if (body.pushToken === null && row.push_token_status === 'present') {
          nextStatus = 'none';
        }
        const assignments = [
          'metadata_revision = metadata_revision + 1',
          'last_intent_sequence = ?',
          'last_seen_at = CASE WHEN last_seen_at < UTC_TIMESTAMP(6) - INTERVAL 15 MINUTE THEN UTC_TIMESTAMP(6) ELSE last_seen_at END',
        ];
        const values = [body.intentSequence];
        if (body.language !== undefined) {
          assignments.push('language = ?');
          values.push(body.language.toLowerCase());
        }
        if (body.notificationsEnabled !== undefined || body.pushToken === null) {
          assignments.push('notifications_enabled = ?');
          values.push(body.pushToken === null ? 0 : (body.notificationsEnabled ? 1 : 0));
        }
        if (body.pushToken !== undefined) {
          assignments.push('push_token = ?', 'push_token_status = ?');
          values.push(body.pushToken, nextStatus);
        }
        await connection.execute(
          `UPDATE push_devices SET ${assignments.join(', ')} WHERE installation_id = ?`,
          [...values, context.installationId]
        );
        return {
          status: 200,
          body: {
            installationId: context.installationId,
            updated: true,
            metadataRevision: (BigInt(row.metadata_revision) + 1n).toString(),
            lastIntentSequence: body.intentSequence,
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

  async function revoke(req, res, next) {
    const context = getAuthenticationContext(req);
    let connection;
    try {
      connection = await acquireConnection();
      const outcome = await inTransaction(connection, async () => {
        const authorization = await lockInstallationForRequest(
          connection,
          req,
          context.installationId
        );
        if (authorization.kind !== 'authenticated') {
          return { commit: false, status: 401 };
        }
        await connection.execute(
          `
            UPDATE push_devices
            SET
              auth_state = 'revoked',
              credential_verifier = NULL,
              credential_key_version = NULL,
              revoked_at = UTC_TIMESTAMP(6),
              pending_verifier = NULL,
              pending_key_version = NULL,
              pending_rotation_id = NULL,
              pending_expires_at = NULL,
              push_token = NULL,
              notifications_enabled = 0,
              push_token_status = 'none',
              metadata_revision = CASE
                WHEN metadata_revision < 18446744073709551615
                THEN metadata_revision + 1 ELSE metadata_revision END
            WHERE installation_id = ?
              AND auth_state = 'authenticated'
          `,
          [context.installationId]
        );
        await connection.execute(
          'DELETE FROM push_device_invalid_tokens WHERE installation_id = ?',
          [context.installationId]
        );
        return { status: 204 };
      });
      if (outcome.status === 401) {
        return sendInvalidCredential(res);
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

  async function rotate(req, res, next) {
    const body = req.body;
    const context = getAuthenticationContext(req);
    if (!readObjectBody(body)) {
      return respondError(res, 400, 'Invalid request body', 'INVALID_REQUEST');
    }

    const candidateText = body.newCredential;
    const isPrepare = candidateText !== undefined;
    const allowedFields = isPrepare
      ? new Set(['rotationId', 'newCredential'])
      : new Set(['rotationId']);
    if (
      !hasOnlyFields(body, allowedFields) ||
      !isCanonicalUuidV4(body.rotationId)
    ) {
      return respondError(res, 400, 'Invalid rotation request', 'INVALID_REQUEST');
    }

    const rotationId = uuidToBuffer(body.rotationId);
    const candidate = isPrepare ? parseCredential(candidateText) : null;
    if (
      (isPrepare && (
        !candidate ||
        candidate.installationId !== context.installationId
      ))
    ) {
      return respondError(res, 400, 'Invalid rotation candidate', 'INVALID_REQUEST');
    }

    const candidateKey = isPrepare
      ? keyring.keys.get(keyring.activeVersion)
      : null;
    const candidateVerifier = isPrepare
      ? createCredentialVerifier({
        key: candidateKey,
        installationId: candidate.installationId,
        secret: candidate.secret,
      })
      : null;
    let connection;
    try {
      connection = await acquireConnection();
      const outcome = await inTransaction(connection, async () => {
        const [rows] = await connection.execute(
          `
            SELECT
              installation_id,
              auth_state,
              credential_verifier,
              credential_key_version,
              pending_verifier,
              pending_key_version,
              pending_rotation_id,
              pending_expires_at,
              last_completed_rotation_id,
              (
                pending_expires_at IS NOT NULL
                AND pending_expires_at <= UTC_TIMESTAMP(6)
              ) AS pending_expired
            FROM push_devices
            WHERE installation_id = ?
            FOR UPDATE
          `,
          [context.installationId]
        );
        const row = rows[0];
        if (
          !row ||
          row.auth_state !== 'authenticated' ||
          !matchesCurrentCredential(
            row,
            context,
            context.credentialKind === 'pending' ? 'pending' : 'credential'
          )
        ) {
          return {
            commit: false,
            status: 401,
            body: { error: 'Invalid credential', code: 'INVALID_CREDENTIAL' },
          };
        }

        if (row.pending_verifier && Number(row.pending_expired) === 1) {
          await connection.execute(
            `
              UPDATE push_devices
              SET
                pending_verifier = NULL,
                pending_key_version = NULL,
                pending_rotation_id = NULL,
                pending_expires_at = NULL
              WHERE installation_id = ?
            `,
            [context.installationId]
          );
          return { status: 409, body: ROTATION_EXPIRED };
        }

        if (isPrepare) {
          if (context.credentialKind !== 'active') {
            return {
              commit: false,
              status: 401,
              body: { error: 'Invalid credential', code: 'INVALID_CREDENTIAL' },
            };
          }
          const currentKey = keyring.keys.get(
            Number(row.credential_key_version)
          );
          const sameAsCurrent = currentKey
            ? safeVerifierEqual(
              createCredentialVerifier({
                key: currentKey,
                installationId: context.installationId,
                secret: candidate.secret,
              }),
              row.credential_verifier
            )
            : false;
          if (sameAsCurrent) {
            return {
              commit: false,
              status: 400,
              body: {
                error: 'New credential must differ from the active credential',
                code: 'INVALID_REQUEST',
              },
            };
          }

          if (row.pending_verifier) {
            const pendingKey = keyring.keys.get(
              Number(row.pending_key_version)
            );
            const candidateForPendingKey = pendingKey
              ? createCredentialVerifier({
                key: pendingKey,
                installationId: context.installationId,
                secret: candidate.secret,
              })
              : Buffer.alloc(32);
            const sameCandidate =
              row.pending_rotation_id &&
              sameRotationId(row.pending_rotation_id, rotationId) &&
              safeVerifierEqual(
                candidateForPendingKey,
                row.pending_verifier
              );
            if (sameCandidate) {
              return {
                status: 200,
                body: { status: 'pending' },
              };
            }
            return {
              commit: false,
              status: 409,
              body: row.pending_rotation_id &&
                sameRotationId(row.pending_rotation_id, rotationId)
                ? ROTATION_CONFLICT
                : ROTATION_IN_PROGRESS,
            };
          }

          if (
            row.last_completed_rotation_id &&
            sameRotationId(row.last_completed_rotation_id, rotationId)
          ) {
            return {
              commit: false,
              status: 409,
              body: ROTATION_CONFLICT,
            };
          }

          await connection.execute(
            `
              UPDATE push_devices
              SET
                pending_verifier = ?,
                pending_key_version = ?,
                pending_rotation_id = ?,
                pending_expires_at = UTC_TIMESTAMP(6) + INTERVAL 24 HOUR
              WHERE installation_id = ?
                AND auth_state = 'authenticated'
            `,
            [
              candidateVerifier,
              keyring.activeVersion,
              rotationId,
              context.installationId,
            ]
          );
          return { status: 200, body: { status: 'pending' } };
        }

        if (context.credentialKind === 'active') {
          if (
            row.last_completed_rotation_id &&
            sameRotationId(row.last_completed_rotation_id, rotationId)
          ) {
            return { status: 200, body: { status: 'completed' } };
          }
          return {
            commit: false,
            status: 401,
            body: { error: 'Invalid credential', code: 'INVALID_CREDENTIAL' },
          };
        }

        if (
          !row.pending_rotation_id ||
          !sameRotationId(row.pending_rotation_id, rotationId)
        ) {
          return {
            commit: false,
            status: 409,
            body: ROTATION_CONFLICT,
          };
        }

        const [result] = await connection.execute(
          `
            UPDATE push_devices
            SET
              credential_verifier = pending_verifier,
              credential_key_version = pending_key_version,
              credential_rotated_at = UTC_TIMESTAMP(6),
              last_completed_rotation_id = pending_rotation_id,
              pending_verifier = NULL,
              pending_key_version = NULL,
              pending_rotation_id = NULL,
              pending_expires_at = NULL
            WHERE installation_id = ?
              AND auth_state = 'authenticated'
              AND pending_rotation_id = ?
              AND pending_expires_at > UTC_TIMESTAMP(6)
          `,
          [context.installationId, rotationId]
        );
        if (result.affectedRows !== 1) {
          await connection.execute(
            `
              UPDATE push_devices
              SET
                pending_verifier = NULL,
                pending_key_version = NULL,
                pending_rotation_id = NULL,
                pending_expires_at = NULL
              WHERE installation_id = ?
            `,
            [context.installationId]
          );
          return { status: 409, body: ROTATION_EXPIRED };
        }
        return { status: 200, body: { status: 'completed' } };
      });
      if (outcome.status === 401) {
        return sendInvalidCredential(res);
      }
      return res.status(outcome.status).json(outcome.body);
    } catch (error) {
      return next(error);
    } finally {
      if (connection) {
        await connection.end();
      }
    }
  }

  return {
    getMe,
    patchMe,
    validatePatch,
    register,
    revoke,
    rotate,
  };
}

module.exports = {
  createInstallationsV2Controller,
  credentialMatchesRow,
  hasOnlyFields,
  mapInstallation,
};
