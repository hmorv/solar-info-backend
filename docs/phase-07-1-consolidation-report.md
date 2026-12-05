# Phase 7.1 — Consolidation report

## Scope and safety

This consolidation is limited to backend alarm correctness, environment
loading, verification, and operational documentation. No frontend, API data
contract, scientific algorithm, production database, production cron, Firebase
delivery, migration, deployment, or commit was changed or used.

The local MariaDB service was not contacted. The tests used new disposable
Docker containers with no volumes; MariaDB was published only on loopback,
and Debian had no published ports. Temporary test credentials were generated
for the database container and cleared after the run. The reproducible
procedures are in
[`phase-07-1-mariadb-integration.md`](./phase-07-1-mariadb-integration.md).

## Corrections and findings

### PATCH validation

- A supplied `value` is validated independently even when its normalized
  representation compares equal to a historical threshold. Explicitly invalid
  values, including `null`, now return `400 INVALID_THRESHOLD` rather than
  being accepted as an unchanged legacy value.
- A PATCH that only disables a historical alarm still works without validating
  its unchanged legacy threshold. Such an alarm can still be deleted.
- A real condition change must result in a valid complete condition. Valid
  equivalent representations do not count as a condition change and do not
  rearm the alarm.
- The installation-ID lookup that routes PATCH is now performed before the
  transaction. The transaction then locks the installation row and re-reads
  the alarm with `FOR UPDATE`. This avoids establishing a stale
  REPEATABLE-READ snapshot before waiting for the installation lock.
- After resolving an alarm's installation, PATCH now requires that its device
  row can be locked before reading the current alarm. This makes the
  installation-lock invariant explicit when a concurrent device deletion has
  removed that row.
- Focused tests cover these cases and preserve existing client fields and
  response behavior.

### Evaluator ABA window

The current conditional evaluator writes compare final values: alarm ID,
enabled state, last state, parameter, operator, and threshold. They detect a
condition change or disable operation that remains in effect while the
notification is pending. They do **not** detect ABA changes:

1. A matching alarm is evaluated and a push is in flight.
2. Its condition changes and is changed back to its original representation,
   or the alarm is disabled and then re-enabled.
3. The old evaluation sees the same final values and can write its stale
   triggered state.

A characterization test demonstrates both cases. This is a confirmed
limitation, not a passing correctness guarantee. Closing the window across
processes requires a persistent monotonic revision/version updated for every
condition and enabled-state change, or holding a database lock through the
external push (not recommended). A revision requires a schema migration; no
field or migration was added because it was outside the authorized scope.
Approval is required before implementing either design.

The remaining external side-effect window also remains: a condition may change
after the evaluator's fresh pre-send read but before Firebase accepts the
notification. A conditional database update cannot retract a push already
accepted. Delivery is not exactly-once.

### MariaDB transaction behavior

The integration test uses separate MariaDB connections per operation and
barriers to start competing HTTP requests together. It covers the final
available slot, equivalent creates, create/edit, two edits, independent
installations, delete/create and delete/edit races, rollback, lock release,
connection closure, final stored rows, and observed session isolation.

The implementation does not set a transaction isolation level. It relies on
InnoDB row locks: create and condition-changing PATCH lock the installation row
first; PATCH then uses `FOR UPDATE` for the current alarm and duplicate
candidates. Create's count and duplicate checks are consistent reads after
acquiring the installation lock. This ordering serializes the covered writes
for one installation while allowing different installations to proceed
independently. The test records the server's session isolation and exercises
those operations under that configured level. Against MariaDB 11.8.9 with
`REPEATABLE-READ`, all seven integration scenarios passed in four separate
suite runs (8/8 test events per run).

The first integration run exposed `ER_CHECKREAD` on competing PATCH requests:
the in-transaction, nonlocking installation lookup established an old
REPEATABLE-READ snapshot before waiting for the installation lock. Moving this
routing lookup before `beginTransaction()` fixed the stale-read failure; the
transaction still locks the installation and re-reads the alarm using
`FOR UPDATE` before making decisions. The concurrent create/edit state check
also passed after this correction. No deadlocks occurred in the four runs.
There is no automatic deadlock retry: an untested deadlock still rolls back and
uses the existing Express error path. Connection closure and post-error lock
release were verified by the integration suite.

### Environment and collector configuration

Dotenv now resolves explicit relative paths from the backend root, independent
of the process working directory. Server entry points load the selected
environment file before importing the server and database configuration. The
cron wrapper supplies an absolute `DOTENV_CONFIG_PATH`. Missing password
configuration produces a clear error without embedding the secret value in the
message. Connection creation checks configuration before connecting, and the
collector closes its connection in its cleanup path.

Tests use synthetic environment values only. No configured credential value
was printed or manually inspected. No credential rotation was performed; the
independent operator procedure is in
[`phase-07-1-credential-rotation-procedure.md`](./phase-07-1-credential-rotation-procedure.md).

### Cron lock

The wrapper was tested in Debian 13 (trixie) with `flock` 2.41.5, using only a
temporary copy and fake worker. The first cycle ran; an overlapping cycle was
skipped and logged without launching another worker or queuing it. The lock
file was mode 644 and writable by the test account. The absolute dotenv path
reached the worker. Worker exit 23 and termination exit 143 were preserved,
termination released the lock, and the next cycle ran. The real collector and
production crontab were not invoked or modified. The reproducible procedure is
in [`phase-07-1-cron-lock-test.md`](./phase-07-1-cron-lock-test.md).

## Files changed for this consolidation

- `package.json`: includes environment tests in the normal test command and
  adds the explicit opt-in `test:integration:alarms` command.
- `src/controllers/alarmsController.js` and
  `src/controllers/alarmsController.test.js`: strict explicit PATCH-value
  validation, legacy-alarm behavior, locked-device handling, and a preflight
  installation lookup outside the transaction to avoid stale snapshot errors.
- `src/services/alarmEvaluator.test.js`: ABA characterization coverage; no
  mitigation or schema change was introduced.
- `src/controllers/alarmsController.integration.test.js`: isolated,
  loopback-only MariaDB harness. It requires dedicated `ALARM_TEST_DB_*`
  variables and an explicit disposable-schema confirmation; it refuses
  unrelated tables or nonempty alarm/device tables.
- `.gitattributes` and `scripts/test_solar_collector_lock.sh`: enforce LF
  endings for POSIX shell scripts and provide the isolated fake-worker test.
- `src/config/loadEnv.js`, `src/config/loadEnv.test.js`,
  `src/config/db.js`, `src/config/mysql.js`, `src/startServer.js`,
  `src/server.js`, `src/fetch_and_store_extended.js`, and
  `scripts/run_solar_collector.sh`: root-based environment initialization and
  shared collector configuration.
- `docs/phase-07-1-backend-report.md`,
  `docs/phase-07-1-deployment.md`, and this report: validation and operational
  limits.
- New procedures: `docs/phase-07-1-mariadb-integration.md`,
  `docs/phase-07-1-cron-lock-test.md`, and
  `docs/phase-07-1-credential-rotation-procedure.md`; final results are in
  `docs/phase-07-1-final-validation.md`.

The working tree also contains earlier phase changes and a modified backend
archive. Those pre-existing phase artifacts were not cleaned up or reverted.

## Regression results

| Check | Result |
|---|---|
| Full `npm.cmd test` | **73 passed, 0 failed, 0 skipped**; 1.892 s wall |
| Directed alarm, evaluator, and environment tests | **23 passed, 0 failed**; 0.687 s wall |
| JavaScript syntax | **32 source files passed `node --check`** |
| `git diff --check` | Passed |
| MariaDB 11.8.9 integration | **4 runs; 8/8 test events each; 0 failed** |
| Cron wrapper, Debian 13 | All fake-worker checks passed |
| Lint | No lint script is defined in `package.json` |
| Production build | No build script is defined for this Node.js backend |

The prior phase's **66 passing tests are preserved**. Seven tests were added in
this consolidation: three PATCH cases, three environment-loading cases, and
one ABA characterization test. No test was removed, skipped, weakened, or
disabled. The MariaDB integration test is intentionally opt-in and is not
included in `npm test`; its results are reported separately above, not mixed
into the unit-test count.

## Remaining limitations

The ABA guarantee remains incomplete without an approved persistent revision
design and migration. Authentication remains explicitly out of scope. No
deadlock retry was added. Credential rotation remains an independent pending
operation. No commit, deployment, production database access, Firebase send,
or phase 7.1.1 work was performed. All disposable test containers were
removed, temporary helper files and variables were cleared, and the test port
was confirmed free. The downloaded images were retained as permitted.
