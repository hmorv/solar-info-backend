#!/bin/sh

set -eu

source_wrapper=${1:?Usage: test_solar_collector_lock.sh <source-wrapper>}
if [ ! -f "$source_wrapper" ]; then
  printf 'Wrapper not found: %s\n' "$source_wrapper" >&2
  exit 2
fi

base="$(mktemp -d /tmp/dxsun-cron-check.XXXXXX)"
app="$base/app"
mkdir -p "$app"

cleanup() {
  if [ -s "$app/worker.pid" ]; then
    kill -TERM "$(cat "$app/worker.pid")" 2>/dev/null || true
  fi
  if [ -n "${first_wrapper-}" ]; then
    kill "$first_wrapper" 2>/dev/null || true
    wait "$first_wrapper" 2>/dev/null || true
  fi
  if [ -n "${hanging_wrapper-}" ]; then
    kill "$hanging_wrapper" 2>/dev/null || true
    wait "$hanging_wrapper" 2>/dev/null || true
  fi
  rm -rf -- "$base"
}
trap cleanup EXIT

sed -e 's/\r$//' \
  -e "s|^APP_DIR=/home/hugo/dxsun$|APP_DIR=$app|" \
  -e 's|^NODE=/home/hugo/.nvm/versions/node/v20.5.1/bin/node$|NODE=/bin/sh|' \
  -e 's|src/fetch_and_store_extended.js|fake-worker.sh|' \
  "$source_wrapper" > "$app/test-wrapper.sh"

grep -q "^APP_DIR=$app$" "$app/test-wrapper.sh"
grep -q '^NODE=/bin/sh$' "$app/test-wrapper.sh"
grep -q 'fake-worker.sh' "$app/test-wrapper.sh"
if grep -q 'src/fetch_and_store_extended.js' "$app/test-wrapper.sh"; then
  printf 'Test wrapper still references the real collector\n' >&2
  exit 1
fi

cat > "$app/fake-worker.sh" <<'SH'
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
chmod 700 "$app/fake-worker.sh"

export FAKE_WORKER_LOG="$app/worker.log"
export FAKE_WORKER_PID_FILE="$app/worker.pid"
first_wrapper=
hanging_wrapper=

FAKE_WORKER_SLEEP=3 /bin/sh "$app/test-wrapper.sh" &
first_wrapper=$!
for attempt in $(seq 1 100); do
  [ -s "$app/worker.pid" ] && break
  sleep 0.05
done
test -s "$app/worker.pid"

FAKE_WORKER_SLEEP=1 /bin/sh "$app/test-wrapper.sh"
second_status=$?
wait "$first_wrapper"
first_status=$?
first_wrapper=

test "$second_status" -eq 0
test "$first_status" -eq 0
worker_count=$(wc -l < "$app/worker.log")
test "$worker_count" -eq 1
grep -q 'alarm collector cycle skipped: lock is held' "$app/cron.log"

expected_env="$app/.env"
while IFS='|' read -r worker_pid env_path; do
  test "$env_path" = "$expected_env"
done < "$app/worker.log"

test -e "$app/.solar-collector.lock"
lock_mode=$(stat -c '%a' "$app/.solar-collector.lock")
test -w "$app/.solar-collector.lock"
printf 'Overlap passed: one worker launch, skip logged, statuses %s/%s\n' \
  "$first_status" "$second_status"
printf 'Lock mode: %s; absolute DOTENV_CONFIG_PATH propagated\n' "$lock_mode"

if FAKE_WORKER_EXIT=23 /bin/sh "$app/test-wrapper.sh"; then
  printf 'Expected worker exit status 23\n' >&2
  exit 1
else
  exit_status=$?
fi
test "$exit_status" -eq 23
printf 'Nonzero worker status preserved: %s\n' "$exit_status"

rm -f -- "$app/worker.pid"
FAKE_WORKER_MODE=hang /bin/sh "$app/test-wrapper.sh" &
hanging_wrapper=$!
for attempt in $(seq 1 100); do
  [ -s "$app/worker.pid" ] && break
  sleep 0.05
done
test -s "$app/worker.pid"
hanging_worker=$(cat "$app/worker.pid")
kill -TERM "$hanging_worker"
if wait "$hanging_wrapper"; then
  printf 'Expected termination exit status 143\n' >&2
  exit 1
else
  termination_status=$?
fi
hanging_wrapper=
test "$termination_status" -eq 143

/bin/sh "$app/test-wrapper.sh"
worker_count=$(wc -l < "$app/worker.log")
test "$worker_count" -eq 4
printf 'Termination released lock; next cycle ran; status %s\n' \
  "$termination_status"
