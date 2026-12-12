#!/bin/sh
# Back up a Mori database.
#
#   MORI_DATABASE_URL=postgres://… ./scripts/backup.sh [output-dir]
#
# SQLite uses `sqlite3 .backup` (safe while the server is running).
# PostgreSQL uses `pg_dump --format=custom`.
#
# Retention: files named mori-* older than MORI_BACKUP_RETENTION_DAYS
# (default 30; 0 disables pruning) are removed after a successful backup.

set -eu

default_url="sqlite://server/mori.db"
[ -f "server/mori.db" ] || default_url="sqlite://mori.db"
URL="${MORI_DATABASE_URL:-$default_url}"
OUT_DIR="${1:-backups}"
RETENTION_DAYS="${MORI_BACKUP_RETENTION_DAYS:-30}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"

mkdir -p "$OUT_DIR"

case "$URL" in
  sqlite://*|file:*)
    DB="${URL#sqlite://}"
    DB="${DB#file:}"
    if [ ! -f "$DB" ]; then
      echo "SQLite database not found: $DB" >&2
      echo "Set MORI_DATABASE_URL to the database path, or run from the right directory." >&2
      exit 1
    fi
    command -v sqlite3 >/dev/null 2>&1 || {
      echo "sqlite3 is required for SQLite backups" >&2
      exit 1
    }
    OUT="$OUT_DIR/mori-sqlite-$STAMP.db"
    sqlite3 "$DB" ".backup '$OUT'"
    ;;
  postgres://*|postgresql://*)
    command -v pg_dump >/dev/null 2>&1 || {
      echo "pg_dump is required for PostgreSQL backups" >&2
      exit 1
    }
    OUT="$OUT_DIR/mori-postgres-$STAMP.dump"
    pg_dump --format=custom --no-owner --file="$OUT" "$URL"
    ;;
  *)
    echo "Unsupported MORI_DATABASE_URL: $URL" >&2
    exit 1
    ;;
esac

echo "Backup written to $OUT"

case "$RETENTION_DAYS" in
  ''|*[!0-9]*)
    ;;
  0)
    ;;
  *)
    find "$OUT_DIR" -type f -name 'mori-*' -mtime +"$RETENTION_DAYS" -print -delete
    ;;
esac
