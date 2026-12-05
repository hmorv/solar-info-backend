# Phase 7.1 — Alarm backend robustness report

## Scope and baseline

This phase changes the Node.js/Express backend only. No frontend, API solar-data
field, propagation algorithm, production database, deployment, or Firebase
delivery was changed or accessed.

The pre-change `npm test` baseline was **41 passed, 0 failed, 0 skipped**. The
baseline command ran the two suites already listed by `package.json`.

## Implementation

- Added `src/services/alarmRules.js` to centralize the 13 accepted parameters,
  parameter normalization, strict decimal parsing, threshold validation,
  condition identity, and inclusive comparison.
- Added `src/config/alarmLimits.js`; `MAX_ALARMS_PER_DEVICE` defaults to 20 and
  invalid, non-positive, non-integer, or unsafe values fail module
  initialization. The API imports this setting during startup.
- Creation now locks the installation's `push_devices` row inside an InnoDB
  transaction before counting alarms, checking duplicates, and inserting.
  Disabled alarms count toward the cap. A 409 response reports the configured
  limit and count. Existing installations over the cap can still read, edit,
  disable, and delete alarms.
- Creation and condition-changing PATCH requests use the same per-installation
  lock order. Duplicate detection includes disabled alarms and normalizes
  parameter names and decimal values. X-ray identities use equivalent
  irradiance, so forms such as `M10` and `X1` compare equal. Historical
  duplicates are not changed and do not prevent non-condition edits.
- PATCH validates the effective complete condition when it changes, preserves
  legacy records for enable/disable operations, and only rearms for a real
  condition change or a disabled-to-enabled transition. The last accepted
  trigger timestamp is retained.
- Added `GET /api/alarms/limits`, registered before the installation-ID route.
  Existing success payloads, ID fields, parameter names, operator names, and
  GET-as-array response remain unchanged.
- Evaluation now distinguishes `MATCH`, `NO_MATCH`, and `UNKNOWN`. Invalid or
  absent readings leave both state fields unchanged. Conditional updates avoid
  writing unchanged state and prevent a stale evaluation from updating an
  alarm whose condition or enabled state changed while FCM was in flight.
- Invalid-token clearing is conditional on the token still matching the one
  reported invalid by FCM. One invalid token is not retried for every alarm in
  the same evaluation cycle. Database transactions are not held open across
  FCM calls.
- The collector now uses the shared environment-based DB configuration rather
  than carrying a separate embedded DB configuration in its source. No `.env`
  value was manually inspected or changed.
- Added a non-blocking `flock` cron wrapper. It records a recognizable skipped
  cycle, does not queue missed cycles, and releases its lock when the process
  exits. The checked-in `crontab.txt` is a deployment proposal only; the
  server crontab was not changed.
- Alarm IDs and installation IDs are no longer included in HTTP request-path
  logs. Push logs no longer contain alarm IDs or raw provider error messages.
- Explicit JSON body limit is 100 KB. Existing global API rate limiting remains
  in place.

## Files changed

- Runtime: `src/config/alarmLimits.js`, `src/controllers/alarmsController.js`,
  `src/routes/alarms.js`, `src/server.js`,
  `src/services/alarmRules.js`, `src/services/alarmEvaluator.js`,
  `src/services/pushService.js`, `src/fetch_and_store_extended.js`.
- Configuration/scheduling: `.env.example`, `crontab.txt`,
  `scripts/run_solar_collector.sh`.
- Tests/performance: `src/config/alarmLimits.test.js`,
  `src/controllers/alarmsController.test.js`,
  `src/controllers/pushController.test.js`,
  `src/services/alarmRules.test.js`,
  `src/services/alarmEvaluator.test.js`,
  `scripts/benchmark_alarm_rules.js`, `package.json`.
- Documentation: the five `docs/phase-07-1-*` deliverables.

## Parameter rules

| Parameter group | Threshold validation |
|---|---|
| K index | Integer from 0 through 9 |
| A index, sunspots | Non-negative integer |
| Solar, proton, electron, solar-wind flux | Finite non-negative number |
| Magnetic field (Bz) | Any finite number, including negative values |
| Helium line, aurora, normalization, latitude | Finite numeric value only; no unverified scale or physical maximum is imposed |
| X-ray class | A/B/C/M/X plus an explicit non-negative decimal magnitude; no missing-magnitude-as-zero interpretation |

JSON numbers and numeric strings, including scientific notation, are accepted
when their exact normalized value fits the existing `VARCHAR(32)` field and
JavaScript can represent it as a finite number. Boolean, null, empty, whitespace,
array, object, non-finite, and nonnumeric values are rejected. X-ray comparison
uses the scale A=10^-8, B=10^-7, C=10^-6, M=10^-5, X=10^-4 W/m² and exact
decimal arithmetic. Comparisons are inclusive.

Validation of current readings is a separate operation from threshold
validation. It applies the confirmed index/integer/nonnegative constraints;
the four parameters with unresolved scales remain finite-number-only.

### Historical X-ray semantics

The previous class-then-magnitude ordering considered every M-class event lower
than every X-class event, even when `M10` and `X1` represented the same
irradiance. The new comparison treats `M10` and `X1` as equivalent. Stored
values are not rewritten; new inputs retain their public X-ray class notation
(uppercased as before). This semantic correction applies when old thresholds
are evaluated, without a migration.

## Database and concurrency

The existing schema in `scripts/add_push_alerts.sql` uses InnoDB, `CHAR(36)`
primary keys, `VARCHAR(32)` alarm thresholds, an index on
`alarms.installation_id`, and a foreign key from alarms to devices with
`ON DELETE CASCADE`. Those structures support the new transaction approach;
no migration or schema edit is needed.

The installation row serializes all new backend creation and condition-edit
operations for that installation. Under this code path, count/duplicate checks
and their writes are atomic. This does not protect against a different legacy
server, direct SQL writer, or older deployed backend that does not take this
lock. A disposable MariaDB integration environment was not available, so
InnoDB lock behavior has not been integration-tested here; mocks verify SQL
shape and transaction sequencing only.

FCM and MariaDB cannot participate in one atomic transaction. A condition can
still change in the narrow interval after the fresh pre-send read and before
FCM accepts a notification. Conditional state writes prevent the old result
from overwriting the changed alarm, but cannot retract a notification already
accepted. Delivery is not exactly-once. Token invalidation is guarded against
clearing a renewed token.

## Initial validation results (before final integration)

The following captures the earlier phase run; current final results and the
real MariaDB/cron validations are recorded in
[`phase-07-1-final-validation.md`](./phase-07-1-final-validation.md).

- Baseline: 41 passed, 0 failed, 0 skipped.
- Expanded suite: **66 passed, 0 failed, 0 skipped**.
- Alarm-focused suites: **25 passed, 0 failed, 0 skipped** (configuration,
  alarm/device controllers, rules, and evaluator).
- JavaScript syntax checks: **28 source/test files passed**.
- `git diff --check`: **passed**.
- MariaDB concurrency integration test: not run. A local MariaDB service is
  present, but no disposable schema or isolated test credentials were
  confirmed. No database connection was made. MySQL/MariaDB client and
  Linux-shell tools were not available in this Windows session.
- Lint: not configured in `package.json`.
- Firebase integration/delivery: not run; no real notifications sent.

## Synthetic performance

`scripts/benchmark_alarm_rules.js` runs only fictitious in-process comparisons.
It does not connect to MariaDB or Firebase and cannot establish VPS capacity.
| Synthetic alarms | Comparisons | Time | Heap delta | DB queries/writes | FCM calls |
|---:|---:|---:|---:|---:|---:|
| 1,000 | 1,000 | 14.448 ms | 76,520 B alarm data; 4,208 B evaluation delta | 0 / 0 | 0 |
| 10,000 | 10,000 | 62.434 ms | 348,776 B alarm data; 1,187,768 B evaluation delta | 0 / 0 | 0 |
| 100,000 | 100,000 | 538.082 ms | 4,416,400 B alarm data; 3,755,744 B evaluation delta | 0 / 0 | 0 |

The measured loop includes decimal parsing, condition identity calculation,
and matching. Real evaluation additionally performs a database read for the
alarm set, one fresh read for each potential false-to-true transition, and
writes only on a real rearm, successful FCM acceptance, or token invalidation.
FCM network latency and database execution time are not represented by this
benchmark. Heap deltas are single-process `heapUsed` snapshots and can vary
with garbage collection; they are indicative, not a capacity guarantee.

## Compatibility, limitations, and pending risks

- No frontend contract change is required to keep existing clients working.
  Future clients can query the limit instead of hardcoding it.
- Alarm routes remain unauthenticated for compatibility in this phase.
  Knowing an installation ID is not proof of ownership; read, edit, delete,
  and token-registration operations remain exposed to the authorization risk
  documented in `phase-07-1-security-review.md`.
- `trust proxy` is configured globally. The deployment must ensure only trusted
  reverse proxies can supply forwarded client-IP headers, or the existing
  IP-based rate limit can be evaded.
- There is no OpenAPI/Swagger contract in this repository to update.
- No production data was queried, no migration was run, no real FCM notification
  was sent, and no deployment or commit was performed.

## Consolidation addendum

The follow-up validation and remaining limitations are documented in
[`phase-07-1-consolidation-report.md`](./phase-07-1-consolidation-report.md).
Since the original 66-test phase result, the full suite now passes **73/73**;
three PATCH cases, three environment-loading cases, and one ABA
characterization test were added. No existing test was removed, skipped,
weakened, or disabled.

PATCH now rejects an explicitly supplied invalid `value` even when its string
form matches an invalid historical value. Disabling an unchanged invalid
historical alarm and deleting it remain supported. A focused test also
documents that the evaluator's final-value SQL predicates do not detect a
condition or enablement change that changes away and back while a push is in
flight. A persistent revision would be needed to close that ABA window; no
schema change was approved or made.

Dotenv paths now resolve from the backend root, and the server entry points
load the selected file before importing configuration. The collector cron
wrapper supplies the absolute env-file path. No configured secret was read or
changed.

The final isolated regression and operational results, including the MariaDB
concurrency correction discovered under REPEATABLE-READ, are recorded in
[`phase-07-1-final-validation.md`](./phase-07-1-final-validation.md).
MariaDB 11.8.9 integration passed four times, and the fake-worker cron test
passed in Debian 13. The existing MariaDB and cron procedures were updated for
PowerShell/Docker Desktop reproduction. Credential rotation remains pending
and was not executed; see
[`phase-07-1-credential-rotation-procedure.md`](./phase-07-1-credential-rotation-procedure.md).
