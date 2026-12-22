#!/usr/bin/env bash
set -euo pipefail

# FUD Campus Bike — Automated MySQL Backup & Clean Restore Verification Drill
# Verifies Section 9 requirement: "Back up the database daily and test restoring a backup at least once."

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MYSQL_BIN="${MYSQL_BIN:-/Applications/XAMPP/xamppfiles/bin/mysql}"
if [ ! -x "$MYSQL_BIN" ]; then
  MYSQL_BIN="$(command -v mysql)"
fi

DB_HOST="${DB_HOST:-127.0.0.1}"
DB_PORT="${DB_PORT:-3306}"
SOURCE_DB="${DB_NAME:-fud_bike}"
RESTORE_DB="${RESTORE_DB_NAME:-fud_bike_restore_test}"
ADMIN_USER="${MYSQL_ADMIN_USER:-root}"
ADMIN_PASSWORD="${MYSQL_ADMIN_PASSWORD:-}"

# 1. Create a fresh backup
BACKUP_OUTPUT="$(bash "${SCRIPT_DIR}/backup-db.sh")"
echo "$BACKUP_OUTPUT"
BACKUP_FILE="$(echo "$BACKUP_OUTPUT" | awk -F'Backup created: ' '{print $2}' | tr -d '\r\n')"

if [ ! -f "$BACKUP_FILE" ]; then
  echo "ERROR: Backup file was not produced: $BACKUP_FILE" >&2
  exit 1
fi

# 2. Verify archive integrity
gzip -t "$BACKUP_FILE"
echo "Archive gzip integrity verified: $BACKUP_FILE"

mysql_admin() {
  if [ -n "$ADMIN_PASSWORD" ]; then
    MYSQL_PWD="$ADMIN_PASSWORD" "$MYSQL_BIN" --host="$DB_HOST" --port="$DB_PORT" --user="$ADMIN_USER" "$@"
  else
    "$MYSQL_BIN" --host="$DB_HOST" --port="$DB_PORT" --user="$ADMIN_USER" "$@"
  fi
}

cleanup() {
  mysql_admin -e "DROP DATABASE IF EXISTS \`${RESTORE_DB}\`;" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# 3. Restore dump into a brand-new temporary MySQL database
mysql_admin -e "DROP DATABASE IF EXISTS \`${RESTORE_DB}\`; CREATE DATABASE \`${RESTORE_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
gunzip -c "$BACKUP_FILE" | mysql_admin "$RESTORE_DB"
echo "Restored backup into clean temporary database: $RESTORE_DB"

# 4. Compare table counts and critical operational tables
SRC_TABLES="$(mysql_admin -N -B -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='${SOURCE_DB}';")"
DST_TABLES="$(mysql_admin -N -B -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='${RESTORE_DB}';")"

echo "Table count check: source=${SRC_TABLES}, restored=${DST_TABLES}"
if [ "$SRC_TABLES" -ne "$DST_TABLES" ] || [ "$DST_TABLES" -lt 19 ]; then
  echo "ERROR: Restored table count mismatch (expected >= 19 and equal to source)" >&2
  exit 1
fi

for TBL in campus_zones campus_places zone_fares ledger_accounts audit_logs; do
  SRC_CNT="$(mysql_admin -N -B -e "SELECT COUNT(*) FROM \`${SOURCE_DB}\`.\`${TBL}\`;")"
  DST_CNT="$(mysql_admin -N -B -e "SELECT COUNT(*) FROM \`${RESTORE_DB}\`.\`${TBL}\`;")"
  echo "Row check [${TBL}]: source=${SRC_CNT}, restored=${DST_CNT}"
  if [ "$SRC_CNT" -ne "$DST_CNT" ]; then
    echo "ERROR: Row count mismatch for ${TBL}" >&2
    exit 1
  fi
done

# 5. Verify append-only audit_logs immutability triggers survived backup & restore
mysql_admin "$RESTORE_DB" -e "INSERT INTO audit_logs (action, reason, ip_address) VALUES ('RESTORE_DRILL_CHECK', 'Verifying restored trigger', '127.0.0.1');"
if mysql_admin "$RESTORE_DB" -e "UPDATE audit_logs SET reason='tampered' WHERE action='RESTORE_DRILL_CHECK';" >/dev/null 2>&1; then
  echo "ERROR: Restored audit_logs allowed UPDATE — immutability trigger missing!" >&2
  exit 1
fi
echo "Restored audit_logs immutability trigger verified (UPDATE rejected with SQLSTATE 45000)."

echo "SUCCESS: MySQL backup and clean restore verification drill passed."
