#!/bin/sh
# Restore a Mori database from a backup produced by scripts/backup.sh.
#
#   MORI_DATABASE_URL=postgres://… ./scripts/restore.sh backups/mori-postgres-….dump
#   MORI_DATABASE_URL=sqlite://server/mori.db ./scripts/restore.sh backups/mori-sqlite-….db
#
# Stop the Mori server first. Restoring replaces data under a running server.

set -eu

INPUT="${1:?usage: restore.sh <backup-file>}"
if [ ! -f "$INPUT" ]; then
  echo "Backup file not found: $INPUT" >&2
  exit 1
fi

default_url="sqlite://server/mori.db"
[ -f "server/mori.db" ] || default_url="sqlite://mori.db"
URL="${MORI_DATABASE_URL:-$default_url}"

echo "Stop the Mori server before continuing."
echo "Restoring $INPUT into $URL"

case "$URL" in
  sqlite://*|file:*)
    DB="${URL#sqlite://}"
    DB="${DB#file:}"
    # A stale write-ahead log would be replayed on top of the restored file.
    rm -f "$DB-wal" "$DB-shm"
    cp "$INPUT" "$DB"
    echo "Restored $DB"
    ;;
  postgres://*|postgresql://*)
    command -v pg_restore >/dev/null 2>&1 || {
      echo "pg_restore is required for PostgreSQL restores" >&2
      exit 1
    }
    pg_restore --clean --if-exists --no-owner --dbname="$URL" "$INPUT"
    echo "Restored into PostgreSQL"
    ;;
  *)
    echo "Unsupported MORI_DATABASE_URL: $URL" >&2
    exit 1
    ;;
esac

echo "Start the server and check /readyz, then open a board."
