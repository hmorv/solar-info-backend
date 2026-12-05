const {
  getAuthenticationContext,
  matchesCurrentCredential,
} = require('./middleware');

async function lockInstallationForRequest(
  connection,
  req,
  installationId
) {
  const context = getAuthenticationContext(req);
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
    [installationId]
  );
  const installation = rows[0];
  if (!installation) {
    return { kind: 'not-found' };
  }

  if (context) {
    if (
      context.installationId !== installationId ||
      !matchesCurrentCredential(installation, context)
    ) {
      return { kind: 'unauthorized' };
    }
    return { kind: 'authenticated', installation };
  }

  if (installation.auth_state !== 'legacy') {
    return { kind: 'protected' };
  }
  return { kind: 'legacy', installation };
}

module.exports = {
  lockInstallationForRequest,
};
