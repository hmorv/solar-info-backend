# DXSun Phase 7.1 — Final validation

## Executive summary

The previously pending real MariaDB integration and Linux cron-lock validations
are complete in disposable Docker containers. The MariaDB concurrency suite
passed four runs after correcting an `ER_CHECKREAD` failure found in the first
run. The cron wrapper passed its fake-worker checks in Debian 13.

The original **73 unit tests remain intact and pass**. Syntax checks and
`git diff --check` pass. No production service, database, VPS, Firebase, or
crontab was accessed. The phase is ready for owner review and formal closure;
known security, ABA, deadlock-retry, credential-rotation, and Firebase delivery
limitations remain explicit and are not represented as solved.

## Test environment and isolation

| Component | Observed version |
|---|---|
| Host | Windows 11 Pro, PowerShell 5.1 |
| Docker Desktop | 4.101.0 |
| Docker Engine | 29.10.1, Linux `desktop-linux`, amd64 |
| MariaDB image | `mariadb:11.8.9`, digest `sha256:e1d5495f445654134f226f55a41ce0da227116f6f27f283101f405c794d841fc` |
| MariaDB server in test container | `11.8.9-MariaDB-ubu2404` |
| Debian image | `debian:13`, digest `sha256:3cda3ca472ce45507a5109c6a3907093e24d9ae67d55954c9a07a45665dafba2` |
| Debian runtime | Debian GNU/Linux 13 (trixie), 13.8 |
| `flock` | util-linux 2.41.5 |

Production's `11.8.9-MariaDB-0+deb13u1` version is supplied by the owner; the
VPS was not accessed. The MariaDB test used the same release number but the
official Ubuntu-based container build, not the Debian production package.
The Docker test containers had no mounted volumes. MariaDB was published only
to `127.0.0.1:33187`; the Debian container published no ports. Both used
temporary test-only database credentials. No production or local MariaDB
credentials, `.env` files, or data dumps were used.

## MariaDB integration results

The test connections reported `REPEATABLE-READ`. The controller does not
override transaction isolation. Each suite run contains seven scenario
subtests plus the parent test event; all **8/8 test events passed** in four
independent runs.

| Scenario | Observed result |
|---|---|
| Simultaneous creates with one remaining slot | One create returned 201, one 409; final installation count was exactly 20 |
| Simultaneous equivalent creates | One 201 and one 409; one equivalent condition remained |
| Create racing with a condition edit that would duplicate | One operation succeeded and the other returned 409; exactly one target condition remained |
| Two simultaneous edits toward the same condition | One PATCH returned 200, the other 409; no duplicate identity remained |
| Operations for different installations | Both creates returned 201 |
| Delete racing with create, then delete racing with edit | Delete/create left at most one equivalent row; delete/edit left the target absent |
| Rollback and cleanup after SQL error | Deliberate primary-key collision returned 500, made no partial insert, released the device lock, and a retry returned 201 |

The suite also verified InnoDB tables, final table rows, no equivalent duplicate
identities, and that opened MariaDB connection IDs were no longer active.
No deadlocks occurred in these runs; this does not prove that all possible
deadlocks are impossible. The controller does not automatically retry a
deadlock.

### Failure found and correction

Before the fix, MariaDB returned `ER_CHECKREAD` (`Record has changed since last
read in table 'alarms'; try restarting transaction`) during concurrent PATCH
operations. The transaction performed a nonlocking alarm-to-installation
lookup before waiting on the installation lock. Under REPEATABLE-READ, that
lookup established a stale consistent-read snapshot.

The routing lookup now runs before the transaction. Once the transaction
starts, it locks the installation and reads the alarm with `FOR UPDATE` before
validating or writing. The API contract and database schema are unchanged. The
create/edit final-state assertion and two-edit race both passed after this
change. No test was weakened.

| Run | Node test duration | Result |
|---|---:|---|
| 1 | 1.283 s | 8 passed, 0 failed |
| 2 | 1.248 s | 8 passed, 0 failed |
| 3 | 1.193 s | 8 passed, 0 failed |
| 4 | 1.263 s | 8 passed, 0 failed |

The first failed run is documented as an investigation result, not counted as a
pass.

## Cron-lock results

The checked-in wrapper was copied into a temporary Debian 13 container and
adapted only to a temporary directory, `/bin/sh`, and a fake worker. No
collector, solar-data source, database, Firebase service, or production
crontab was used. `scripts/test_solar_collector_lock.sh` now makes this
procedure repeatable.

- First cycle ran; an overlapping second cycle returned success, wrote the
  expected skip record, and did not launch a second worker or queue a cycle.
- The lock file was mode `644` and writable by the test account. The worker
  received the absolute temporary `.env` path in `DOTENV_CONFIG_PATH`.
- A worker exit status of 23 propagated as 23.
- Terminating the hanging worker produced 143, released the lock, and allowed
  a subsequent cycle.
- The helper waited for child executions and removed its temporary directory.
  The Docker test container was removed afterward.
- The helper's wall time was not separately measured; the concurrency check
  deliberately holds the first worker for 3 seconds.

`flock` coordinates only users of the same lock file on the same host; it is
not a distributed lock.

## Final regression

| Check | Result | Duration |
|---|---|---:|
| Full `npm.cmd test` | **73 passed, 0 failed, 0 skipped** | 1.892 s wall; Node reported 1.062 s |
| Directed alarm, evaluator, environment tests | **23 passed, 0 failed** | 0.687 s wall; Node reported 0.581 s |
| MariaDB integration | **4 runs; 8/8 test events each** | 1.193–1.283 s per Node run |
| JavaScript syntax | **32 files passed `node --check`** | — |
| POSIX shell syntax | Both wrapper and test helper passed `/bin/sh -n` in Debian 13 | — |
| `git diff --check` | Passed | — |
| Lint / production build | Not configured in this backend's `package.json` | N/A |

The unit suite remains at 73 tests; the MariaDB suite is opt-in and is reported
separately. No test was removed, skipped, disabled, or weakened.

## Files changed for final validation

- `.gitattributes` — enforce LF endings for `scripts/*.sh`.
- `src/controllers/alarmsController.js` — move the routing lookup outside the
  transaction to prevent a stale REPEATABLE-READ snapshot before lock wait.
- `src/controllers/alarmsController.integration.test.js` — improve isolated
  error diagnostics and report final condition state for the concurrent
  create/edit check.
- `scripts/run_solar_collector.sh` — normalize its POSIX line endings for
  Linux execution.
- `scripts/test_solar_collector_lock.sh` — add a repeatable fake-worker test.
- `docs/phase-07-1-consolidation-report.md`
- `docs/phase-07-1-backend-report.md`
- `docs/phase-07-1-mariadb-integration.md`
- `docs/phase-07-1-cron-lock-test.md`
- `docs/phase-07-1-deployment.md`
- This final validation report.

The cumulative phase worktree also contains earlier Phase 7.1 implementation
files and artifacts. The existing modified `solar-info-backend.zip` and
untracked audit JSON were not changed or cleaned up by this final validation.

## Known limitations and risk

- Alarm and device registration routes remain unauthenticated; authentication
  and installation authorization remain explicitly reserved for Phase 7.1.1.
- The evaluator's final-value guards do not detect condition/enabled-state ABA
  changes while a push is in flight. The characterization tests remain. No
  revision column or migration was added.
- The controller does not retry deadlocks. None occurred in the exercised
  concurrency runs; an untested deadlock is rolled back and surfaced through
  the existing error path.
- Firebase and MariaDB are not one transaction. Notifications are not
  guaranteed exactly once, and an accepted notification cannot be retracted.
- Credential rotation remains an independent operator action. It was not
  performed.
- The integration environment used the same MariaDB release number but a
  different package build/base distribution than production. The result
  verifies this application against the specified image and isolation level,
  not every production configuration or external SQL writer.

## Cleanup and closure assessment

All disposable MariaDB and Debian test containers were stopped and removed.
The loopback test port was confirmed free; temporary PowerShell variables were
restored/cleared; temporary helper files and Linux test directories were
removed; and no test worker remained running. Docker images were retained as
permitted. No production access, migration, credential rotation, Firebase
send, crontab edit, deployment, or commit occurred.

All validation acceptance criteria for unit tests, isolated integration,
cron-lock behavior, syntax, diff checks, and documentation are met. The phase
is prepared for final review/closure with the known limitations above; no
Phase 7.1.1 work has begun.
