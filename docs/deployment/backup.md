# Backup and restore

Mori's durable state lives in **one database**: boards (snapshot + revision), users,
collaborators, invite epochs, API tokens, and the per-edit audit log
(`board_edits`). Backing up that database is the whole backup story — there is no
separate object store or cache to preserve. Presence, cursors, and active rooms
are ephemeral by design.

## Scripts

Two small POSIX shell scripts live in `scripts/`:

```sh
# PostgreSQL (custom-format dump)
MORI_DATABASE_URL='postgres://mori:…@host:5432/mori' ./scripts/backup.sh

# SQLite (safe while the server is running; uses `sqlite3 .backup`)
MORI_DATABASE_URL='sqlite://server/mori.db' ./scripts/backup.sh

# Write somewhere else than ./backups
./scripts/backup.sh /var/backups/mori
```

`backup.sh` picks the backend from `MORI_DATABASE_URL`. If it is unset, it uses
`sqlite://server/mori.db` when that file exists, else `sqlite://mori.db` (the
server's default relative to its working directory).

Restore with the matching command **after stopping the server**:

```sh
MORI_DATABASE_URL='postgres://…' ./scripts/restore.sh backups/mori-postgres-….dump
MORI_DATABASE_URL='sqlite://server/mori.db' ./scripts/restore.sh backups/mori-sqlite-….db
```

For SQLite the script removes stale `-wal` / `-shm` files before replacing the
database; leaving them would replay writes on top of the restored file.

## Retention

Two independent retention knobs:

| What | Variable | Default | Effect |
|---|---|---|---|
| Backup files created by `backup.sh` | `MORI_BACKUP_RETENTION_DAYS` | `30` | Deletes `mori-*` files older than N days after a successful backup; `0` disables pruning |
| Per-edit audit rows (`board_edits`) | `MORI_AUDIT_RETENTION_DAYS` | `90` | The server prunes rows older than N days on startup and every six hours; `0` keeps them forever |

Backups are **not** managed by the server; retention is whatever your backup
system enforces. Recommended baseline: a daily backup, keep 30 days locally and
30–90 days off-cluster, and test a restore quarterly.

## Docker Compose

The application image is `distroless/static` and contains no shell, `pg_dump`, or
`sqlite3`. Run backup tooling on the host or in a separate job container.

```sh
# PostgreSQL running in Compose
docker compose exec -T postgres pg_dump -U mori -d mori -Fc > mori-$(date -u +%Y%m%dT%H%M%SZ).dump
```

For SQLite in Compose, stop the `mori` service and copy the database file from
its bind mount/volume, or run `scripts/backup.sh` from the host against the file
path. The provided Compose file uses PostgreSQL, which is the recommended choice
for any deployment where backups matter.

## Kubernetes / OpenShift

- Prefer **managed PostgreSQL automated backups / point-in-time recovery** where
  available. That is the production answer; Mori has no built-in PITR.
- Otherwise run a `CronJob` with a **separate image** that has `pg_dump`
  (e.g. `postgres:16-alpine`) and the database URL from a Secret. Do not add
  backup tools to the application image.
- Write dumps to object storage (S3-compatible) or a PVC with its own snapshot
  policy. Do not keep the only copy on the same volume as the database.
- A minimal job outline:

```yaml
apiVersion: batch/v1
kind: CronJob
metadata:
  name: mori-backup
spec:
  schedule: "17 2 * * *"
  jobTemplate:
    spec:
      template:
        spec:
          restartPolicy: OnFailure
          containers:
            - name: backup
              image: postgres:16-alpine
              env:
                - name: PGPASSWORD
                  valueFrom:
                    secretKeyRef: { name: mori-db, key: password }
              command:
                - sh
                - -c
                - >-
                  pg_dump --format=custom --no-owner
                  --file=/backup/mori-$(date -u +%Y%m%dT%H%M%SZ).dump
                  "postgres://mori@postgres:5432/mori"
              volumeMounts:
                - { name: backup, mountPath: /backup }
          volumes:
            - name: backup
              persistentVolumeClaim: { claimName: mori-backup }
```

Add object-storage upload and retention in the job or via the bucket's lifecycle
policy.

## Restore checklist

1. Stop every Mori replica (a restore under a running server is unsafe).
2. Restore into the target database (`scripts/restore.sh` or `pg_restore`).
3. Start one replica; check `/readyz`.
4. Open a board, confirm its elements, then check the audit log has rows for it.
5. Scale out again once the restored instance is healthy.

## Verifying a backup

A backup you have not restored is a guess. Periodically restore the latest dump
into a scratch database, start a server against it, and confirm:

- `/readyz` returns ready;
- `/api/boards` lists the expected boards for a known user;
- one board opens with its elements intact;
- `board_edits` has rows near the backup timestamp.
