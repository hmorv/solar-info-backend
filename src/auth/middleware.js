const { getConnection } = require('../config/mysql');
const {
  createCredentialVerifier,
  parseCredential,
  safeVerifierEqual,
} = require('./credential');
const {
  getAuthenticationContext,
  setAuthenticationContext,
} = require('./requestContext');

const DUMMY_HMAC_KEY = Buffer.alloc(32);

function sendInvalidCredential(res) {
  return res.status(401).json({
    error: 'Invalid credential',
    code: 'INVALID_CREDENTIAL',
  });
}

function readBearer(req) {
  const header = req.get('authorization');
  if (header === undefined) {
    return { missing: true, credential: null };
  }
  const match = /^Bearer ([^\s,]+)$/i.exec(header);
  if (!match) {
    return { missing: false, credential: null };
  }
  return {
    missing: false,
    credential: parseCredential(match[1]),
  };
}

function createAuthenticationMiddleware({
  acquireConnection = getConnection,
  keyring,
  allowPending = false,
} = {}) {
  return async function authenticate(req, res, next) {
    const bearer = readBearer(req);
    if (bearer.missing) {
      return res.status(401).json({
        error: 'Authorization is required',
        code: 'AUTH_REQUIRED',
      });
    }
    if (!bearer.credential) {
      return sendInvalidCredential(res);
    }
    if (!keyring || !keyring.configured) {
      return res.status(503).json({
        error: 'Private authentication is unavailable',
        code: 'AUTH_UNAVAILABLE',
      });
    }

    let connection;
    try {
      connection = await acquireConnection();
      const [rows] = await connection.execute(
        `
          SELECT
            installation_id,
            auth_state,
            credential_verifier,
            credential_key_version,
            pending_verifier,
            pending_key_version
          FROM push_devices
          WHERE installation_id = ?
          LIMIT 1
        `,
        [bearer.credential.installationId]
      );
      const row = rows[0] || null;
      const activeVersion = row
        ? Number(row.credential_key_version)
        : -1;
      const activeKey = keyring.keys.get(activeVersion);
      const activeCandidate = createCredentialVerifier({
        key: activeKey || DUMMY_HMAC_KEY,
        installationId: bearer.credential.installationId,
        secret: bearer.credential.secret,
      });
      const activeVerifierMatches = safeVerifierEqual(
        activeCandidate,
        row && row.credential_verifier
      );
      const isActive = Boolean(
        row &&
        row.auth_state === 'authenticated' &&
        activeKey &&
        activeVerifierMatches
      );

      const pendingVersion = row
        ? Number(row.pending_key_version)
        : -1;
      const pendingKey = keyring.keys.get(pendingVersion);
      const pendingCandidate = createCredentialVerifier({
        key: pendingKey || DUMMY_HMAC_KEY,
        installationId: bearer.credential.installationId,
        secret: bearer.credential.secret,
      });
      const pendingVerifierMatches = safeVerifierEqual(
        pendingCandidate,
        row && row.pending_verifier
      );
      const isPending = Boolean(
        allowPending &&
        !isActive &&
        row &&
        row.auth_state === 'authenticated' &&
        pendingKey &&
        pendingVerifierMatches
      );

      if (!isActive && !isPending) {
        return sendInvalidCredential(res);
      }

      const keyVersion = isPending
        ? pendingVersion
        : activeVersion;
      const presentedVerifier = isPending
        ? pendingCandidate
        : activeCandidate;
      setAuthenticationContext(req, {
        installationId: bearer.credential.installationId,
        keyVersion,
        presentedVerifier,
        credentialKind: isPending ? 'pending' : 'active',
      });
      return next();
    } catch (error) {
      return next(error);
    } finally {
      if (connection) {
        await connection.end();
      }
    }
  };
}

function matchesCurrentCredential(row, context, field = 'credential') {
  if (!row || !context || row.auth_state !== 'authenticated') {
    return false;
  }
  const pending = field === 'pending';
  const version = Number(
    pending ? row.pending_key_version : row.credential_key_version
  );
  const stored = pending
    ? row.pending_verifier
    : row.credential_verifier;
  return (
    version === context.keyVersion &&
    safeVerifierEqual(stored, context.presentedVerifier)
  );
}

module.exports = {
  createAuthenticationMiddleware,
  getAuthenticationContext,
  matchesCurrentCredential,
  readBearer,
  sendInvalidCredential,
};
