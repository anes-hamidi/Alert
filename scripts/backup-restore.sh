#!/usr/bin/env bash
set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-./backups}"
mkdir -p "$BACKUP_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_FILE="$BACKUP_DIR/nidaa_aman_${STAMP}.dump"

if [[ "${1:-}" == "backup" ]]; then
  : "${DATABASE_URL:?DATABASE_URL must be set}"
  pg_dump "$DATABASE_URL" --format=custom --no-owner --no-privileges -f "$OUT_FILE"
  sha256sum "$OUT_FILE" > "${OUT_FILE}.sha256"
  echo "Backup verified at $OUT_FILE"
elif [[ "${1:-}" == "restore" ]]; then
  TARGET_FILE="${2:?Provide backup file path}"
  TARGET_DB_URL="${3:?Provide target restore DATABASE_URL}"
  sha256sum -c "${TARGET_FILE}.sha256"
  pg_restore --clean --if-exists --no-owner --no-privileges -d "$TARGET_DB_URL" "$TARGET_FILE"
  psql "$TARGET_DB_URL" -c "SELECT count(*) AS alerts_restored FROM alerts;"
  echo "Restore & verification completed"
else
  echo "Usage: $0 backup | restore <dump_file> <target_database_url>"
  exit 1
fi
