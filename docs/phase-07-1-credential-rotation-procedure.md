# Phase 7.1 — Database credential rotation procedure

This is an operator procedure for the database credential that may have
appeared as a literal in an earlier collector source revision. It is not a
rotation record: no credential was read, changed, or tested in this phase.
Perform the steps only with the database and deployment owners' authorization.
Never put credential values in source, shell history, reports, tickets, or
application logs.

## Preparation

1. Use repository history and the deployment inventory to identify which
   database account may be affected and every API, collector, cron, backup, or
   maintenance process that uses it. Do not copy the suspected value into the
   investigation record.
2. Confirm a tested administrator recovery path, the database host and schema,
   the required grants, and the change window. Record service names and
   verification outcomes, not passwords.
3. Generate a replacement credential in the approved secret manager or
   password-management system. Prefer separate least-privilege accounts for
   the API and collector if their required grants can be confirmed without
   changing application behavior.
4. Validate the replacement in an isolated staging environment using the
   same backend release and environment-loading path. Do not test by writing
   production solar readings or sending Firebase notifications.

## Rotation

1. Create or enable the replacement database account with only the required
   host restrictions and grants. Keep the existing account available during
   the controlled transition.
2. Update the approved runtime secret source. Confirm the API and collector
   load it through their configured environment files or service environment;
   the cron wrapper sets `DOTENV_CONFIG_PATH` to an absolute backend `.env`
   path. Do not print or `cat` the secret file.
3. Restart or reload each dependent process using the normal deployment
   procedure. Verify API health and database connectivity using the approved
   health/diagnostic path. For the collector, verify successful execution and
   database connection using non-sensitive log outcomes; do not run it in
   production solely as a test if it would fetch or write data.
4. Confirm every process is using the replacement account, then revoke the
   old account's password or disable the old account. Do not leave both
   credentials active beyond the approved transition window.
5. Monitor connection and authentication failures without logging passwords,
   connection strings, push tokens, or installation identifiers. Update the
   operator inventory to mark the old credential revoked.

## Rollback and recovery

- If the replacement fails before the old account is revoked, restore the
  prior secret reference only if the database owner confirms the old credential
  is still trusted. If it may have been exposed, do **not** reactivate it;
  issue a second replacement credential and correct the environment reference.
- If failure occurs after revocation, create a new credential and grant set,
  update the runtime secret source, and restart the affected services. Do not
  roll back by restoring a possibly exposed password.
- If a service cannot be recovered within the approved window, follow the
  operator's availability plan and keep the affected integration disabled
  rather than placing credentials in code or logs.
- Rewriting repository history is a separate, potentially disruptive
  operation. It is not a substitute for rotation and requires separate owner
  approval; do not rewrite history as part of this procedure.

## Status in this consolidation

Not executed. No production or existing database was accessed, no configured
credential was displayed or modified, and no account or deployment was
changed.
