#!/usr/bin/env bash
set -euo pipefail

MYSQLDUMP_BIN="${MYSQLDUMP_BIN:-/Applications/XAMPP/xamppfiles/bin/mysqldump}"
if [ ! -x "$MYSQLDUMP_BIN" ]; then
  MYSQLDUMP_BIN="$(command -v mysqldump)"
fi

DB_HOST="${DB_HOST:-127.0.0.1}"
DB_PORT="${DB_PORT:-3306}"
DB_USER="${DB_USER:-fud_migrator}"
DB_PASSWORD="${DB_PASSWORD:-fud_migrator_dev_secret}"
DB_NAME="${DB_NAME:-fud_bike}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"

mkdir -p "$BACKUP_DIR"
STAMP="$(date +%Y-%m-%d_%H%M%S)"
OUT_FILE="${BACKUP_DIR}/${DB_NAME}_${STAMP}.sql.gz"

MYSQL_PWD="$DB_PASSWORD" "$MYSQLDUMP_BIN" \
  --host="$DB_HOST" \
  --port="$DB_PORT" \
  --user="$DB_USER" \
  --single-transaction \
  --triggers \
  "$DB_NAME" | gzip > "$OUT_FILE"

echo "Backup created: $OUT_FILE"
