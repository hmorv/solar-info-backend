# Phase 7.1 — Deployment and rollback instructions

These are instructions only. No deployment, production connection, cron edit,
or migration was performed.

## Files to deploy

Deploy the backend changes, tests, and scripts in this phase, including:

- `src/config/alarmLimits.js`
- `src/services/alarmRules.js`
- Updated alarm controller, evaluator, server, collector, push service, and
  alarm routes
- `src/config/loadEnv.js` and `src/startServer.js` for root-based dotenv loading
- `scripts/run_solar_collector.sh`
- `crontab.txt` as the proposed schedule only
- Updated `.env.example` and `docs/phase-07-1-*`

`scripts/test_solar_collector_lock.sh` is a test-only helper and is not required
by the runtime. Do not deploy test fixtures as runtime dependencies. No
frontend files or database migration are required.

## Configuration

Set `MAX_ALARMS_PER_DEVICE=20` explicitly in the backend service environment
unless the default is intended. It must be a positive safe integer. Invalid
configuration fails API startup; correct the value before restarting. The
limit includes enabled and disabled alarms and applies per installation.

Existing `.env` files and configured database credentials must remain under
operator control. The collector now uses the same environment-based DB
configuration module as the API; confirm its existing environment supplies
the expected DB host, user, name, and password before deployment, without
printing credentials into logs or reports.

The `start`, `dev`, and `start:prod` scripts select an environment file via
`src/startServer.js`; relative paths resolve from the backend root rather than
the current working directory. The cron wrapper exports an absolute
`DOTENV_CONFIG_PATH` before starting the collector. Keep the environment file
readable only by the service account and never print its contents.

## Deployment order

1. Back up the current backend release and current server crontab.
2. Review the existing environment without exposing secrets. Set and validate
   `MAX_ALARMS_PER_DEVICE`.
3. Deploy the application files. No schema migration is required.
4. Restart the API and check logs for successful startup and absence of an
   invalid limit configuration.
5. Call `GET /api/alarms/limits`; confirm it returns the intended cap.
6. In a non-production environment, exercise create, limit, duplicate, PATCH,
   GET-array, and delete behavior.
7. Against an isolated MariaDB 11.8.9-compatible test schema, validate the
   concurrent alarm cases documented in
   [`phase-07-1-mariadb-integration.md`](./phase-07-1-mariadb-integration.md).
   The PATCH routing lookup now occurs before the transaction; the transaction
   still locks the installation and current alarm before applying changes.
8. Confirm `/usr/bin/flock`, the configured Node binary, and write access to
   the lock/log paths on the Linux host.
9. Run the fake-worker test in
   [`phase-07-1-cron-lock-test.md`](./phase-07-1-cron-lock-test.md) using the
   cron service account and a temporary copy of the wrapper.
10. Replace the existing cron line with the proposal below only after the
   wrapper has been reviewed for the host's actual paths. Do not edit the
   server's crontab until explicitly approved by its operator.
11. Inspect the cron log for normal collector completion and a recognizable
   `alarm collector cycle skipped: lock is held` entry during an intentionally
   overlapping test in a non-production environment.

## Database concurrency integration

The real-connection alarm concurrency suite is opt-in. Run it only against a
new disposable loopback MariaDB container as described in
[`phase-07-1-mariadb-integration.md`](./phase-07-1-mariadb-integration.md).
Do not use production credentials or point the test at an existing/local
database whose disposable status has not been explicitly confirmed.

## Proposed cron line

```cron
*/5 * * * * /bin/sh /home/hugo/dxsun/scripts/run_solar_collector.sh
```

The wrapper uses non-blocking `/usr/bin/flock` and the Node binary/path from
the existing checked-in cron example. Adapt these paths to the actual host
before installation. The lock is local to one host and does not coordinate
separate servers; multi-host deployment requires a shared database/advisory
lock or another distributed coordination mechanism.

## Post-deployment checks

- Verify `GET /api/alarms/limits` and that GET alarms still returns an array.
- Review only response status, code, count, and limit; do not log installation
  IDs or FCM tokens.
- Confirm normal push delivery using a non-production Firebase project only.
- Confirm a limit and duplicate conflict return HTTP 409 and stable codes.
- Check that collector failures produce nonzero process exit status and are
  visible to cron logging.
- Do not create or delete real user alarms as a smoke test.

## Rollback

1. Restore the prior application release and prior cron line from the operator
   backup.
2. Restore the prior environment configuration if it was changed; do not copy
   credential values into tickets or logs.
3. Restart the prior API and verify `/health`.
4. No database rollback is needed because this phase introduces no migration.
   The PATCH lookup-order correction changes no schema or public contract; if
   rolling back application code, restore the complete previous backend release
   rather than selectively reverting transaction statements.
5. Do not delete alarms created while the new version was running; inspect and
   handle any operationally necessary cleanup through an independently
   authorized procedure.
