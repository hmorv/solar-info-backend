# Phase 7.1 — Linux cron-lock test with a fake worker

This procedure validates a temporary copy of
`scripts/run_solar_collector.sh`; it never runs the real collector or edits the
production crontab. The reusable test helper is
[`../scripts/test_solar_collector_lock.sh`](../scripts/test_solar_collector_lock.sh).
It takes the source wrapper, creates a temporary copy with only its paths and
worker replaced, uses a fake worker, and removes its temporary directory on
exit.

Run natively on Linux as the same unprivileged account used by cron, or use the
PowerShell 5.1/Docker Desktop procedure below. The test container has no mounted
volumes or published ports.

## Windows PowerShell 5.1 with Docker Desktop

From the backend root, run this in a fresh PowerShell process. It creates one
Debian 13 container, copies only the two shell scripts, installs test-only
utilities inside that disposable container, runs syntax checks and the fake
worker suite, then removes only that container in `finally`.

```powershell
$ErrorActionPreference = 'Stop'
$docker = (Get-Command docker.exe).Source
$container = "dxsun-phase71-cron-$PID"
$created = $false

try {
  & $docker create --name $container debian:13 sleep infinity | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Could not create Debian test container.' }
  $created = $true

  & $docker cp 'scripts/run_solar_collector.sh' "${container}:/tmp/source-wrapper.sh"
  if ($LASTEXITCODE -ne 0) { throw 'Could not copy source wrapper.' }
  & $docker cp 'scripts/test_solar_collector_lock.sh' "${container}:/tmp/test_solar_collector_lock.sh"
  if ($LASTEXITCODE -ne 0) { throw 'Could not copy test helper.' }
  & $docker start $container | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Could not start Debian container.' }

  & $docker exec $container apt-get update -qq
  if ($LASTEXITCODE -ne 0) { throw 'Could not update Debian package indexes.' }
  & $docker exec --env 'DEBIAN_FRONTEND=noninteractive' $container `
    apt-get install -y -qq --no-install-recommends util-linux coreutils grep sed
  if ($LASTEXITCODE -ne 0) { throw 'Could not install test utilities.' }

  & $docker exec $container /bin/sh -n /tmp/source-wrapper.sh
  if ($LASTEXITCODE -ne 0) { throw 'Collector wrapper syntax check failed.' }
  & $docker exec $container /bin/sh -n /tmp/test_solar_collector_lock.sh
  if ($LASTEXITCODE -ne 0) { throw 'Test helper syntax check failed.' }
  & $docker exec $container /bin/sh /tmp/test_solar_collector_lock.sh /tmp/source-wrapper.sh
  if ($LASTEXITCODE -ne 0) { throw 'Cron lock test failed.' }
}
finally {
  if ($created) { & $docker rm -f $container | Out-Null }
}
```

`.gitattributes` enforces LF for `scripts/*.sh`, so `docker cp` provides shell
files that Debian can execute without line-ending conversion.

## Create the isolated copy

From the backend root:

```sh
set +x
TEST_DIR="$(mktemp -d)"
cp scripts/run_solar_collector.sh "$TEST_DIR/test-wrapper.sh"
```

Use Python to rewrite only the three path/command literals in the temporary
copy and fail if the expected source text differs:

```sh
python3 - "$TEST_DIR" <<'PY'
import pathlib
import shlex
import sys

root = pathlib.Path(sys.argv[1])
wrapper = root / "test-wrapper.sh"
text = wrapper.read_text(encoding="utf-8")
original = text
text = text.replace(
    "APP_DIR=/home/hugo/dxsun",
    "APP_DIR=" + shlex.quote(str(root)),
)
text = text.replace(
    "NODE=/home/hugo/.nvm/versions/node/v20.5.1/bin/node",
    "NODE=/bin/sh",
)
text = text.replace(
    "src/fetch_and_store_extended.js",
    "fake-worker.sh",
)
if text == original or "src/fetch_and_store_extended.js" in text:
    raise SystemExit("Expected wrapper literals were not replaced")
wrapper.write_text(text, encoding="utf-8")
PY
```

Create a fake worker. It records only its PID and the dotenv path, optionally
sleeps or exits with a selected status, and never loads configuration or
connects to a service:

```sh
cat > "$TEST_DIR/fake-worker.sh" <<'SH'
#!/bin/sh
printf '%s|%s\n' "$$" "${DOTENV_CONFIG_PATH-}" >> "$FAKE_WORKER_LOG"
printf '%s\n' "$$" > "$FAKE_WORKER_PID_FILE"
if [ "${FAKE_WORKER_MODE-}" = hang ]; then
  trap 'exit 143' TERM
  while :; do sleep 0.1; done
fi
sleep "${FAKE_WORKER_SLEEP-0}"
exit "${FAKE_WORKER_EXIT-0}"
SH
chmod 700 "$TEST_DIR/fake-worker.sh"
```

Review the temporary wrapper before continuing:

```sh
grep -nE '^(APP_DIR|NODE)=|flock|fake-worker|fetch_and_store' \
  "$TEST_DIR/test-wrapper.sh"
```

It must use `APP_DIR=$TEST_DIR`, `/bin/sh`, and `fake-worker.sh`; it must not
reference `src/fetch_and_store_extended.js`.

## Verify lock behavior

Start the first fake cycle and wait until the worker has started before
launching the second:

```sh
export FAKE_WORKER_LOG="$TEST_DIR/worker.log"
export FAKE_WORKER_PID_FILE="$TEST_DIR/worker.pid"
FAKE_WORKER_SLEEP=3 /bin/sh "$TEST_DIR/test-wrapper.sh" &
FIRST_PID=$!

for attempt in $(seq 1 100); do
  test -s "$FAKE_WORKER_PID_FILE" && break
  sleep 0.05
done
test -s "$FAKE_WORKER_PID_FILE"

FAKE_WORKER_SLEEP=1 /bin/sh "$TEST_DIR/test-wrapper.sh"
SECOND_STATUS=$?
wait "$FIRST_PID"
FIRST_STATUS=$?
test "$SECOND_STATUS" -eq 0
test "$FIRST_STATUS" -eq 0
grep -F 'alarm collector cycle skipped: lock is held' "$TEST_DIR/cron.log"
grep -F "$TEST_DIR/.env" "$TEST_DIR/worker.log"
test -e "$TEST_DIR/.solar-collector.lock"
stat -c '%a %n' "$TEST_DIR/.solar-collector.lock"
test -w "$TEST_DIR/.solar-collector.lock"
```

Expected: the first worker runs, the overlapping second cycle returns success
without launching a second worker, the skip is logged, and the lock file is
created with permissions that allow the test account to use it. The recorded
dotenv path must be the absolute temporary `.env` path; the fake worker does
not read that file.

Verify that normal nonzero worker exit status is preserved:

```sh
FAKE_WORKER_EXIT=23 /bin/sh "$TEST_DIR/test-wrapper.sh"
EXIT_STATUS=$?
test "$EXIT_STATUS" -eq 23
```

Verify lock release after worker termination and that a later cycle can run:

```sh
rm -f -- "$FAKE_WORKER_PID_FILE"
FAKE_WORKER_MODE=hang /bin/sh "$TEST_DIR/test-wrapper.sh" &
HANGING_WRAPPER_PID=$!
for attempt in $(seq 1 100); do
  test -s "$FAKE_WORKER_PID_FILE" && break
  sleep 0.05
done
WORKER_PID="$(head -n 1 "$FAKE_WORKER_PID_FILE")"
kill -TERM "$WORKER_PID"
wait "$HANGING_WRAPPER_PID"
TERMINATED_STATUS=$?
test "$TERMINATED_STATUS" -eq 143

/bin/sh "$TEST_DIR/test-wrapper.sh"
RETRY_STATUS=$?
test "$RETRY_STATUS" -eq 0
```

Finally, confirm that only the temporary directory is removed:

```sh
printf 'Temporary test directory: %s\n' "$TEST_DIR"
rm -r -- "$TEST_DIR"
unset FAKE_WORKER_LOG FAKE_WORKER_PID_FILE
```

If any expected status differs, preserve the temporary files for diagnosis and
stop; do not make changes to the production crontab as part of this test.

## Final isolated result

- Image: `debian:13`, digest
  `sha256:3cda3ca472ce45507a5109c6a3907093e24d9ae67d55954c9a07a45665dafba2`;
  container reported Debian GNU/Linux 13 (trixie), version 13.8.
- `flock`: util-linux 2.41.5.
- First execution was allowed. A concurrent second execution returned 0,
  wrote the identifiable skip log, did not launch a second worker, and did not
  queue a later cycle.
- Lock file mode was 644 and writable by the test account. The fake worker
  received the absolute temporary `DOTENV_CONFIG_PATH`.
- Worker exit status 23 and termination status 143 were preserved. After
  termination, a new cycle ran successfully.
- The test helper's `EXIT` trap removed its temporary directory. Both
  temporary containers were removed after their runs; no port or mount was
  used. The real collector and production crontab were not invoked or changed.

`flock` only coordinates processes using the same lock file on the same host;
it does not provide cross-host exclusion.
