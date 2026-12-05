# Phase 7.1 — Disposable MariaDB integration procedure

This procedure runs the opt-in alarm integration suite against a new,
loopback-only MariaDB container with no persistent volume. It does not use
application `.env` values or any existing database. Do not install Docker or
connect to an existing MariaDB service without the database owner's explicit
authorization.

## Requirements and isolation

- Run on Windows 11 with Docker Desktop/WSL 2, or an authorized Linux host.
- Production's confirmed server version is MariaDB 11.8.9. Prefer the
  `mariadb:11.8.9` image; if unavailable, use `mariadb:11.8` and record the
  actual `SELECT VERSION()` result. Never use `latest` or MariaDB 10.11 for
  this comparison.
- Choose an unused loopback host port (the example uses `33067`).
- Use a unique container name. Do not add a volume or publish a non-loopback
  port.
- Do not enable shell tracing (`set -x`), print either generated password, or
  copy credentials into logs or tickets.

## Windows PowerShell 5.1 with Docker Desktop

From the backend root, check Docker Desktop is using the Linux engine and run
the following in a fresh PowerShell process. It checks the dedicated name and
loopback port, creates a no-volume container, generates temporary credentials,
waits for health, prints only server version/isolation, runs the opt-in test,
restores any prior process environment, and stops/removes only its own
container in `finally`.

```powershell
$ErrorActionPreference = 'Stop'
$docker = (Get-Command docker.exe).Source
$container = "dxsun-phase71-mariadb-$PID"
$database = 'dxsun_test_phase71'
$port = 33187

if (& $docker ps -a --filter "name=$container" --format '{{.Names}}') {
  throw 'Dedicated container name already exists; choose a different name.'
}
if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) {
  throw 'Test port is occupied; choose another port.'
}
& $docker image inspect mariadb:11.8.9 *> $null
if ($LASTEXITCODE -ne 0) {
  & $docker pull mariadb:11.8.9
  if ($LASTEXITCODE -ne 0) { throw 'mariadb:11.8.9 is unavailable; try the approved 11.8 tag.' }
}

function New-TestSecret {
  $bytes = New-Object byte[] 24
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $rng.GetBytes($bytes)
  $hex = [BitConverter]::ToString($bytes).Replace('-', '')
  $rng.Dispose()
  return $hex
}

$rootPassword = New-TestSecret
$testPassword = New-TestSecret
$keys = @(
  'ALARM_TEST_ALLOW_DISPOSABLE_DB', 'ALARM_TEST_DB_NAME',
  'ALARM_TEST_DB_HOST', 'ALARM_TEST_DB_PORT',
  'ALARM_TEST_DB_USER', 'ALARM_TEST_DB_PASSWORD'
)
$previous = @{}
foreach ($key in $keys) {
  $previous[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
}
$started = $false

try {
  & $docker run --detach --rm --name $container `
    --publish "127.0.0.1:$($port):3306" `
    --health-cmd 'healthcheck.sh --connect --innodb_initialized' `
    --health-interval 2s --health-timeout 3s --health-retries 30 `
    --env "MARIADB_ROOT_PASSWORD=$rootPassword" `
    --env "MARIADB_DATABASE=$database" `
    --env 'MARIADB_USER=dxsun_alarm_test' `
    --env "MARIADB_PASSWORD=$testPassword" mariadb:11.8.9 | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Could not start disposable MariaDB.' }
  $started = $true

  $healthy = $false
  for ($attempt = 0; $attempt -lt 90; $attempt++) {
    Start-Sleep -Seconds 1
    $health = & $docker inspect --format '{{.State.Health.Status}}' $container 2>$null
    if ($LASTEXITCODE -eq 0 -and $health -eq 'healthy') {
      $healthy = $true
      break
    }
  }
  if (-not $healthy) { throw 'MariaDB health check timed out.' }

  & $docker exec --env "MYSQL_PWD=$rootPassword" $container mariadb `
    --user=root --batch --skip-column-names `
    --execute 'SELECT VERSION(), @@SESSION.tx_isolation'
  if ($LASTEXITCODE -ne 0) { throw 'Could not inspect isolated MariaDB.' }

  $env:ALARM_TEST_ALLOW_DISPOSABLE_DB = 'YES_I_CREATED_A_DISPOSABLE_SCHEMA'
  $env:ALARM_TEST_DB_NAME = $database
  $env:ALARM_TEST_DB_HOST = '127.0.0.1'
  $env:ALARM_TEST_DB_PORT = [string]$port
  $env:ALARM_TEST_DB_USER = 'dxsun_alarm_test'
  $env:ALARM_TEST_DB_PASSWORD = $testPassword
  npm.cmd run test:integration:alarms
  if ($LASTEXITCODE -ne 0) { throw 'MariaDB integration tests failed.' }
}
finally {
  foreach ($key in $keys) {
    [Environment]::SetEnvironmentVariable($key, $previous[$key], 'Process')
  }
  $rootPassword = $null
  $testPassword = $null
  if ($started) { & $docker stop --time 5 $container | Out-Null }
}
```

The test command loads no application `.env` file and requires the explicit
disposable-schema confirmation. Do not use production or local `DB_*`
credentials.

## Start the isolated database

From the backend root on the authorized host:

```sh
set +x
CONTAINER=dxsun-alarms-mariadb-test
ROOT_PASSWORD="$(openssl rand -hex 24)"
TEST_DB_PASSWORD="$(openssl rand -hex 24)"

docker run --detach --rm \
  --name "$CONTAINER" \
  --env MARIADB_ROOT_PASSWORD="$ROOT_PASSWORD" \
  --env MARIADB_DATABASE=dxsun_test_phase71 \
  --env MARIADB_USER=dxsun_alarm_test \
  --env MARIADB_PASSWORD="$TEST_DB_PASSWORD" \
  --publish 127.0.0.1:33067:3306 \
  mariadb:11.8.9
```

Wait until it accepts local connections:

```sh
ready=
for attempt in $(seq 1 60); do
  if docker exec \
      --env MYSQL_PWD="$ROOT_PASSWORD" \
      "$CONTAINER" mariadb-admin ping --host=127.0.0.1 --user=root --silent \
      >/dev/null 2>&1; then
    ready=yes
    break
  fi
  sleep 1
done
test "$ready" = yes || {
  docker logs "$CONTAINER"
  exit 1
}
```

`docker logs` is for startup diagnostics only. Review it for accidental
credential output before sharing logs.

## Run the real-connection tests

Export only the dedicated values for this test process. Do not export the
normal application `DB_*` values into the test command.

```sh
export ALARM_TEST_ALLOW_DISPOSABLE_DB=YES_I_CREATED_A_DISPOSABLE_SCHEMA
export ALARM_TEST_DB_NAME=dxsun_test_phase71
export ALARM_TEST_DB_HOST=127.0.0.1
export ALARM_TEST_DB_PORT=33067
export ALARM_TEST_DB_USER=dxsun_alarm_test
export ALARM_TEST_DB_PASSWORD="$TEST_DB_PASSWORD"

npm run test:integration:alarms
```

The test refuses non-loopback hosts, root users, unexpected table names, and
nonempty `alarms` or `push_devices` tables. It creates only those two InnoDB
tables in the explicitly selected disposable schema. Each HTTP operation opens
an independent MariaDB connection. The suite records the session isolation
level and checks stored rows, transaction rollback, lock release, and that
opened connection IDs are no longer active.

The concurrent cases cover the last slot, equivalent conditions, create/edit,
two edits toward the same condition, independent installations, delete/create,
delete/edit, and duplicate-free final state. A passing run demonstrates
behavior for the selected MariaDB version and configured isolation level; it
does not prove behavior for a different server configuration or independent
SQL writers that bypass the per-installation lock.

## Stop and verify cleanup

After the test completes, stop the container. `--rm` removes its ephemeral
database files; no host directory or named volume was mounted.

```sh
docker stop "$CONTAINER"
unset ALARM_TEST_ALLOW_DISPOSABLE_DB ALARM_TEST_DB_NAME ALARM_TEST_DB_HOST
unset ALARM_TEST_DB_PORT ALARM_TEST_DB_USER ALARM_TEST_DB_PASSWORD
unset ROOT_PASSWORD TEST_DB_PASSWORD
```

If a test fails or is interrupted, still stop the container. Do not reuse the
schema unless it is confirmed empty and disposable; the harness deliberately
refuses residual test rows.

## Final isolated result

- Image: `mariadb:11.8.9`, pulled digest
  `sha256:e1d5495f445654134f226f55a41ce0da227116f6f27f283101f405c794d841fc`.
- Container server reported `11.8.9-MariaDB-ubu2404`; test connections
  reported `REPEATABLE-READ`. The production server version was provided as
  `11.8.9-MariaDB-0+deb13u1`; this test therefore matches the release number
  but uses the official Ubuntu-based image, not the Debian package build.
- Four independent suite runs passed, each **8/8 test events, 0 failures**;
  durations were 1.283 s, 1.248 s, 1.193 s, and 1.263 s.
- Across each run, the scenarios validated the final available slot (20
  alarms), normalized duplicate creation, create/edit duplicate serialization,
  two simultaneous edits toward the same condition, independent installations,
  delete/create and delete/edit races, rollback, row-lock release, closed
  connections, and final table contents.
- No deadlock occurred in these runs. The tests do not establish that deadlocks
  are impossible, and the controller does not retry them.
- An initial run before the PATCH lookup correction exposed MariaDB
  `ER_CHECKREAD`. The cause and correction are recorded in the
  [consolidation report](./phase-07-1-consolidation-report.md); all four runs
  after that correction passed.
- Every MariaDB container was stopped and removed. No volume was mounted, no
  existing MariaDB service was contacted, and temporary variables were
  restored/cleared.
