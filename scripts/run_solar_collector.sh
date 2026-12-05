#!/bin/sh

set -u

APP_DIR=/home/hugo/dxsun
NODE=/home/hugo/.nvm/versions/node/v20.5.1/bin/node
LOG_FILE="$APP_DIR/cron.log"
LOCK_FILE="$APP_DIR/.solar-collector.lock"

cd "$APP_DIR" || exit 1

DOTENV_CONFIG_PATH="$APP_DIR/.env" /usr/bin/flock -n -E 75 "$LOCK_FILE" \
  "$NODE" src/fetch_and_store_extended.js \
  >> "$LOG_FILE" 2>&1
STATUS=$?

if [ "$STATUS" -eq 75 ]; then
  printf '%s alarm collector cycle skipped: lock is held\n' \
    "$(date -Is)" >> "$LOG_FILE"
  exit 0
fi

exit "$STATUS"
