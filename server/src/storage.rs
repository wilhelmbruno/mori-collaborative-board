//! Durable storage for boards.
//!
//! The domain depends on the [`Storage`] trait, not on a concrete database, so
//! the backing store can change (SQLite in dev, Postgres in production) without
//! touching domain code. See `docs/architecture/data-layer.md`.

use std::str::FromStr;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::{Row, SqlitePool};
use uuid::Uuid;

use crate::edits::{CommittedEdit, EditActor};
use crate::model::{Board, Element, Group};
use crate::protocol::Edit;

#[derive(Debug, thiserror::Error)]
pub enum StorageError {
    #[error(transparent)]
    Sqlx(#[from] sqlx::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Migrate(#[from] sqlx::migrate::MigrateError),
    #[error("database has pending migrations: {0:?}; run `mori-server migrate` first")]
    PendingMigrations(Vec<i64>),
    #[error("{0}")]
    Unsupported(String),
}

/// A user identity, keyed by the stable `(issuer, subject)` pair from OIDC.
#[derive(Debug, Clone)]
pub struct User {
    pub id: Uuid,
    pub issuer: String,
    pub subject: String,
    pub display_name: String,
}

/// Lightweight board listing entry.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardSummary {
    pub id: Uuid,
    pub title: String,
    pub updated_at: DateTime<Utc>,
}

/// A board together with its edit revision (monotonic per-board counter).
#[derive(Debug, Clone)]
pub struct StoredBoard {
    pub board: Board,
    pub revision: i64,
}

/// Metadata for a user-scoped API token (never includes the secret or hash).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiTokenSummary {
    pub id: Uuid,
    pub name: String,
    pub prefix: String,
    pub board_id: Option<Uuid>,
    pub created_at: DateTime<Utc>,
    pub last_used_at: Option<DateTime<Utc>>,
    pub expires_at: Option<DateTime<Utc>>,
    pub revoked_at: Option<DateTime<Utc>>,
}

/// The record resolved from a bearer token during authentication.
#[derive(Debug, Clone)]
pub struct ApiTokenRecord {
    pub id: Uuid,
    pub user_id: Uuid,
    pub display_name: String,
    pub board_id: Option<Uuid>,
    pub expires_at: Option<DateTime<Utc>>,
}

/// The serialized payload stored in the `snapshot` column.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub(crate) struct BoardBody {
    #[serde(default)]
    pub(crate) elements: Vec<Element>,
    #[serde(default)]
    pub(crate) groups: Vec<Group>,
}

/// One audited edit, written alongside the board snapshot. The log is
/// append-only: rows carry the acting user and (for agents) the API token that
/// authenticated the change.
#[derive(Debug, Clone)]
pub struct EditAudit {
    pub seq: i64,
    pub user_id: Uuid,
    pub token_id: Option<Uuid>,
    /// `user` or `agent`, matching the `origin` on the APPLY frame.
    pub origin: String,
    pub op: String,
    pub payload: serde_json::Value,
    pub created_at: DateTime<Utc>,
}

#[async_trait]
pub trait Storage: Send + Sync {
    /// Insert or refresh a user by provider identity `(issuer, subject)`.
    async fn upsert_user(&self, user: &User) -> Result<(), StorageError>;

    /// Create an empty board owned by `owner_id`.
    async fn create_board(&self, owner_id: Uuid, title: &str) -> Result<Board, StorageError>;

    /// Rename a board owned by `owner_id`. Returns `false` if no such board exists
    /// for that owner.
    async fn rename_board(
        &self,
        board_id: Uuid,
        owner_id: Uuid,
        title: &str,
    ) -> Result<bool, StorageError>;

    /// Delete a board owned by `owner_id`, including its collaborators, invites,
    /// board-scoped API tokens and audit rows. Returns `false` if the user does
    /// not own the board.
    async fn delete_board(&self, board_id: Uuid, owner_id: Uuid) -> Result<bool, StorageError>;

    /// Fetch a board the user may access (owner or collaborator), or `None`.
    async fn get_board(
        &self,
        board_id: Uuid,
        user_id: Uuid,
    ) -> Result<Option<StoredBoard>, StorageError>;

    /// Persist the board body at the given revision.
    async fn save_board(&self, board: &Board, revision: i64) -> Result<(), StorageError>;

    /// Apply an edit under an exclusive board-row lock, persist snapshot +
    /// revision + audit atomically, and return the committed board/revision.
    /// Returns `None` if the board no longer exists. Distributed mode only.
    async fn commit_edit(
        &self,
        board_id: Uuid,
        edit: &Edit,
        actor: &EditActor,
    ) -> Result<Option<CommittedEdit>, StorageError>;

    /// Current revision for a board, or `None` if it no longer exists.
    async fn board_revision(&self, board_id: Uuid) -> Result<Option<i64>, StorageError>;

    /// Persist the board and its audit row in one transaction when the backend
    /// supports it, so a durable edit always has an attributable log entry.
    async fn save_board_with_audit(
        &self,
        board: &Board,
        revision: i64,
        audit: &EditAudit,
    ) -> Result<(), StorageError>;

    /// Audit rows for a board, newest first (bounded by `limit`).
    async fn list_board_edits(
        &self,
        board_id: Uuid,
        limit: i64,
    ) -> Result<Vec<EditAudit>, StorageError>;

    /// Delete audit rows older than `before`; returns how many were removed.
    async fn prune_board_edits(&self, before: DateTime<Utc>) -> Result<u64, StorageError>;

    /// List boards the user owns or collaborates on.
    async fn list_boards(&self, user_id: Uuid) -> Result<Vec<BoardSummary>, StorageError>;

    /// The owner of a board, or `None` if the board does not exist.
    async fn board_owner(&self, board_id: Uuid) -> Result<Option<Uuid>, StorageError>;

    /// Grant (or update) a collaborator's role. Idempotent.
    async fn add_collaborator(
        &self,
        board_id: Uuid,
        user_id: Uuid,
        role: &str,
    ) -> Result<(), StorageError>;

    /// The board's current invitation epoch (0 if never set).
    async fn invite_epoch(&self, board_id: Uuid) -> Result<i64, StorageError>;

    /// Invalidate all previously minted invites by incrementing the epoch.
    async fn bump_invite_epoch(&self, board_id: Uuid) -> Result<i64, StorageError>;

    /// Create a user-scoped API token. `token_hash` is stored; the secret is not.
    async fn create_api_token(
        &self,
        user_id: Uuid,
        name: &str,
        token_hash: &str,
        prefix: &str,
        board_id: Option<Uuid>,
        expires_at: Option<DateTime<Utc>>,
    ) -> Result<ApiTokenSummary, StorageError>;

    /// List a user's tokens (metadata only).
    async fn list_api_tokens(&self, user_id: Uuid) -> Result<Vec<ApiTokenSummary>, StorageError>;

    /// Revoke one of the user's tokens. Returns false if not found/owned.
    async fn revoke_api_token(&self, token_id: Uuid, user_id: Uuid) -> Result<bool, StorageError>;

    /// Resolve a token hash to its user and scope (valid, unrevoked tokens only).
    async fn find_api_token(
        &self,
        token_hash: &str,
    ) -> Result<Option<ApiTokenRecord>, StorageError>;

    /// Update a token's last-used timestamp.
    async fn touch_api_token(&self, token_id: Uuid) -> Result<(), StorageError>;

    /// Readiness probe: confirm the backing store is reachable.
    async fn health(&self) -> Result<(), StorageError>;

    /// Whether an internal user record exists for this id.
    async fn user_exists(&self, user_id: Uuid) -> Result<bool, StorageError>;
}

/// SQLite-backed storage.
pub struct SqliteStorage {
    pool: SqlitePool,
}

impl SqliteStorage {
    /// Open (creating if needed) a SQLite database at `url`.
    ///
    /// Migrations are not applied here; the database must already be migrated
    /// (`mori-server migrate`), otherwise this fails with `PendingMigrations`.
    pub async fn connect(url: &str) -> Result<Self, StorageError> {
        let options = SqliteConnectOptions::from_str(url)?.create_if_missing(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(5)
            .connect_with(options)
            .await?;
        let pending = crate::migrations::pending_sqlite(&pool).await?;
        if !pending.is_empty() {
            return Err(StorageError::PendingMigrations(pending));
        }
        Ok(Self { pool })
    }

    /// An in-memory database for tests (runs the embedded migrations).
    pub async fn in_memory() -> Result<Self, StorageError> {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await?;
        crate::migrations::migrate_sqlite_pool(&pool).await?;
        Ok(Self { pool })
    }
}

#[async_trait]
impl Storage for SqliteStorage {
    async fn upsert_user(&self, user: &User) -> Result<(), StorageError> {
        sqlx::query(
            "INSERT INTO users (id, issuer, subject, display_name, created_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT DO NOTHING",
        )
        .bind(user.id.to_string())
        .bind(&user.issuer)
        .bind(&user.subject)
        .bind(&user.display_name)
        .bind(Utc::now().to_rfc3339())
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "UPDATE users SET display_name = ?
              WHERE issuer = ? AND subject = ? AND display_name IS NOT ?",
        )
        .bind(&user.display_name)
        .bind(&user.issuer)
        .bind(&user.subject)
        .bind(&user.display_name)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn create_board(&self, owner_id: Uuid, title: &str) -> Result<Board, StorageError> {
        let now = Utc::now();
        let board = Board {
            schema: default_schema(),
            kind: "mori.board".to_string(),
            version: 1,
            id: Uuid::new_v4(),
            title: title.to_string(),
            created_at: now,
            updated_at: now,
            elements: Vec::new(),
            groups: Vec::new(),
        };
        let body = serde_json::to_string(&BoardBody::default())?;
        sqlx::query(
            "INSERT INTO boards (id, owner_id, title, snapshot, revision, created_at, updated_at)
             VALUES (?, ?, ?, ?, 0, ?, ?)",
        )
        .bind(board.id.to_string())
        .bind(owner_id.to_string())
        .bind(&board.title)
        .bind(body)
        .bind(now.to_rfc3339())
        .bind(now.to_rfc3339())
        .execute(&self.pool)
        .await?;
        Ok(board)
    }

    async fn rename_board(
        &self,
        board_id: Uuid,
        owner_id: Uuid,
        title: &str,
    ) -> Result<bool, StorageError> {
        let result = sqlx::query(
            "UPDATE boards SET title = ?, updated_at = ? WHERE id = ? AND owner_id = ?",
        )
        .bind(title)
        .bind(Utc::now().to_rfc3339())
        .bind(board_id.to_string())
        .bind(owner_id.to_string())
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() > 0)
    }

    async fn delete_board(&self, board_id: Uuid, owner_id: Uuid) -> Result<bool, StorageError> {
        // SQLite has no foreign keys here, so remove the board's dependants in
        // the same transaction. The board delete is the ownership check.
        let mut tx = self.pool.begin().await?;
        let result = sqlx::query("DELETE FROM boards WHERE id = ? AND owner_id = ?")
            .bind(board_id.to_string())
            .bind(owner_id.to_string())
            .execute(&mut *tx)
            .await?;
        if result.rows_affected() == 0 {
            tx.rollback().await?;
            return Ok(false);
        }
        let board = board_id.to_string();
        for sql in [
            "DELETE FROM board_edits WHERE board_id = ?",
            "DELETE FROM board_invite_state WHERE board_id = ?",
            "DELETE FROM board_collaborators WHERE board_id = ?",
            "DELETE FROM api_tokens WHERE board_id = ?",
        ] {
            sqlx::query(sql).bind(&board).execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(true)
    }

    async fn get_board(
        &self,
        board_id: Uuid,
        user_id: Uuid,
    ) -> Result<Option<StoredBoard>, StorageError> {
        let row = sqlx::query(
            "SELECT id, title, snapshot, revision, created_at, updated_at
               FROM boards
              WHERE id = ?
                AND (owner_id = ?
                     OR id IN (SELECT board_id FROM board_collaborators WHERE user_id = ?))",
        )
        .bind(board_id.to_string())
        .bind(user_id.to_string())
        .bind(user_id.to_string())
        .fetch_optional(&self.pool)
        .await?;

        let Some(row) = row else {
            return Ok(None);
        };

        let id: String = row.get("id");
        let title: String = row.get("title");
        let snapshot: String = row.get("snapshot");
        let revision: i64 = row.get("revision");
        let created_at: String = row.get("created_at");
        let updated_at: String = row.get("updated_at");

        let body: BoardBody = serde_json::from_str(&snapshot)?;
        let board = Board {
            schema: default_schema(),
            kind: "mori.board".to_string(),
            version: 1,
            id: Uuid::parse_str(&id).unwrap_or(board_id),
            title,
            created_at: parse_ts(&created_at),
            updated_at: parse_ts(&updated_at),
            elements: body.elements,
            groups: body.groups,
        };
        Ok(Some(StoredBoard { board, revision }))
    }

    async fn save_board(&self, board: &Board, revision: i64) -> Result<(), StorageError> {
        let body = serde_json::to_string(&BoardBody {
            elements: board.elements.clone(),
            groups: board.groups.clone(),
        })?;
        sqlx::query("UPDATE boards SET snapshot = ?, revision = ?, updated_at = ? WHERE id = ?")
            .bind(body)
            .bind(revision)
            .bind(Utc::now().to_rfc3339())
            .bind(board.id.to_string())
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn commit_edit(
        &self,
        _board_id: Uuid,
        _edit: &Edit,
        _actor: &EditActor,
    ) -> Result<Option<CommittedEdit>, StorageError> {
        Err(StorageError::Unsupported(
            "distributed edits require PostgreSQL".to_string(),
        ))
    }

    async fn board_revision(&self, board_id: Uuid) -> Result<Option<i64>, StorageError> {
        let row = sqlx::query("SELECT revision FROM boards WHERE id = ?")
            .bind(board_id.to_string())
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(|row| row.get("revision")))
    }

    async fn save_board_with_audit(
        &self,
        board: &Board,
        revision: i64,
        audit: &EditAudit,
    ) -> Result<(), StorageError> {
        let body = serde_json::to_string(&BoardBody {
            elements: board.elements.clone(),
            groups: board.groups.clone(),
        })?;
        let mut tx = self.pool.begin().await?;
        sqlx::query("UPDATE boards SET snapshot = ?, revision = ?, updated_at = ? WHERE id = ?")
            .bind(body)
            .bind(revision)
            .bind(audit.created_at.to_rfc3339())
            .bind(board.id.to_string())
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "INSERT INTO board_edits (board_id, seq, user_id, token_id, origin, op, payload, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(board.id.to_string())
        .bind(audit.seq)
        .bind(audit.user_id.to_string())
        .bind(audit.token_id.map(|id| id.to_string()))
        .bind(&audit.origin)
        .bind(&audit.op)
        .bind(serde_json::to_string(&audit.payload)?)
        .bind(audit.created_at.to_rfc3339())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    async fn list_board_edits(
        &self,
        board_id: Uuid,
        limit: i64,
    ) -> Result<Vec<EditAudit>, StorageError> {
        let rows = sqlx::query(
            "SELECT seq, user_id, token_id, origin, op, payload, created_at
               FROM board_edits WHERE board_id = ? ORDER BY seq DESC LIMIT ?",
        )
        .bind(board_id.to_string())
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        let mut edits = Vec::with_capacity(rows.len());
        for row in rows {
            let user_id: String = row.get("user_id");
            let token_id: Option<String> = row.get("token_id");
            let created_at: String = row.get("created_at");
            let payload: String = row.get("payload");
            edits.push(EditAudit {
                seq: row.get("seq"),
                user_id: Uuid::parse_str(&user_id).unwrap_or_else(|_| Uuid::nil()),
                token_id: token_id.and_then(|id| Uuid::parse_str(&id).ok()),
                origin: row.get("origin"),
                op: row.get("op"),
                payload: serde_json::from_str(&payload)?,
                created_at: parse_ts(&created_at),
            });
        }
        Ok(edits)
    }

    async fn prune_board_edits(&self, before: DateTime<Utc>) -> Result<u64, StorageError> {
        let result = sqlx::query("DELETE FROM board_edits WHERE created_at < ?")
            .bind(before.to_rfc3339())
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected())
    }

    async fn list_boards(&self, user_id: Uuid) -> Result<Vec<BoardSummary>, StorageError> {
        let rows = sqlx::query(
            "SELECT id, title, updated_at
               FROM boards
              WHERE owner_id = ?
                 OR id IN (SELECT board_id FROM board_collaborators WHERE user_id = ?)
              ORDER BY updated_at DESC",
        )
        .bind(user_id.to_string())
        .bind(user_id.to_string())
        .fetch_all(&self.pool)
        .await?;

        Ok(rows
            .into_iter()
            .map(|row| {
                let id: String = row.get("id");
                let title: String = row.get("title");
                let updated_at: String = row.get("updated_at");
                BoardSummary {
                    id: Uuid::parse_str(&id).unwrap_or_else(|_| Uuid::nil()),
                    title,
                    updated_at: parse_ts(&updated_at),
                }
            })
            .collect())
    }

    async fn board_owner(&self, board_id: Uuid) -> Result<Option<Uuid>, StorageError> {
        let row = sqlx::query("SELECT owner_id FROM boards WHERE id = ?")
            .bind(board_id.to_string())
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.and_then(|row| {
            let owner: String = row.get("owner_id");
            Uuid::parse_str(&owner).ok()
        }))
    }

    async fn add_collaborator(
        &self,
        board_id: Uuid,
        user_id: Uuid,
        role: &str,
    ) -> Result<(), StorageError> {
        sqlx::query(
            "INSERT INTO board_collaborators (board_id, user_id, role, added_at)
             SELECT ?, ?, ?, ?
              WHERE EXISTS (SELECT 1 FROM boards WHERE id = ?)
             ON CONFLICT (board_id, user_id) DO UPDATE SET role = excluded.role",
        )
        .bind(board_id.to_string())
        .bind(user_id.to_string())
        .bind(role)
        .bind(Utc::now().to_rfc3339())
        .bind(board_id.to_string())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn invite_epoch(&self, board_id: Uuid) -> Result<i64, StorageError> {
        let row = sqlx::query("SELECT epoch FROM board_invite_state WHERE board_id = ?")
            .bind(board_id.to_string())
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(|row| row.get("epoch")).unwrap_or(0))
    }

    async fn bump_invite_epoch(&self, board_id: Uuid) -> Result<i64, StorageError> {
        sqlx::query(
            "INSERT INTO board_invite_state (board_id, epoch) VALUES (?, 1)
             ON CONFLICT (board_id) DO UPDATE SET epoch = epoch + 1",
        )
        .bind(board_id.to_string())
        .execute(&self.pool)
        .await?;
        self.invite_epoch(board_id).await
    }

    async fn create_api_token(
        &self,
        user_id: Uuid,
        name: &str,
        token_hash: &str,
        prefix: &str,
        board_id: Option<Uuid>,
        expires_at: Option<DateTime<Utc>>,
    ) -> Result<ApiTokenSummary, StorageError> {
        let id = Uuid::new_v4();
        let now = Utc::now();
        sqlx::query(
            "INSERT INTO api_tokens
                (id, user_id, name, token_hash, prefix, board_id, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(id.to_string())
        .bind(user_id.to_string())
        .bind(name)
        .bind(token_hash)
        .bind(prefix)
        .bind(board_id.map(|value| value.to_string()))
        .bind(now.to_rfc3339())
        .bind(expires_at.map(|value| value.to_rfc3339()))
        .execute(&self.pool)
        .await?;

        Ok(ApiTokenSummary {
            id,
            name: name.to_string(),
            prefix: prefix.to_string(),
            board_id,
            created_at: now,
            last_used_at: None,
            expires_at,
            revoked_at: None,
        })
    }

    async fn list_api_tokens(&self, user_id: Uuid) -> Result<Vec<ApiTokenSummary>, StorageError> {
        let rows = sqlx::query(
            "SELECT id, name, prefix, board_id, created_at, last_used_at, expires_at, revoked_at
               FROM api_tokens
              WHERE user_id = ?
              ORDER BY created_at DESC",
        )
        .bind(user_id.to_string())
        .fetch_all(&self.pool)
        .await?;

        Ok(rows
            .into_iter()
            .map(|row| ApiTokenSummary {
                id: parse_uuid(row.get("id")),
                name: row.get("name"),
                prefix: row.get("prefix"),
                board_id: row
                    .get::<Option<String>, _>("board_id")
                    .and_then(|id| Uuid::parse_str(&id).ok()),
                created_at: parse_ts(&row.get::<String, _>("created_at")),
                last_used_at: parse_opt_ts(row.get("last_used_at")),
                expires_at: parse_opt_ts(row.get("expires_at")),
                revoked_at: parse_opt_ts(row.get("revoked_at")),
            })
            .collect())
    }

    async fn revoke_api_token(&self, token_id: Uuid, user_id: Uuid) -> Result<bool, StorageError> {
        let result = sqlx::query(
            "UPDATE api_tokens
                SET revoked_at = ?
              WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
        )
        .bind(Utc::now().to_rfc3339())
        .bind(token_id.to_string())
        .bind(user_id.to_string())
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() > 0)
    }

    async fn find_api_token(
        &self,
        token_hash: &str,
    ) -> Result<Option<ApiTokenRecord>, StorageError> {
        let row = sqlx::query(
            "SELECT t.id, t.user_id, t.board_id, t.expires_at, t.revoked_at, u.display_name
               FROM api_tokens t
               JOIN users u ON u.id = t.user_id
              WHERE t.token_hash = ?",
        )
        .bind(token_hash)
        .fetch_optional(&self.pool)
        .await?;

        let Some(row) = row else { return Ok(None) };
        let revoked_at: Option<String> = row.get("revoked_at");
        if revoked_at.is_some() {
            return Ok(None);
        }
        let expires_at = parse_opt_ts(row.get("expires_at"));
        if expires_at.is_some_and(|value| value <= Utc::now()) {
            return Ok(None);
        }

        Ok(Some(ApiTokenRecord {
            id: parse_uuid(row.get("id")),
            user_id: parse_uuid(row.get("user_id")),
            display_name: row.get("display_name"),
            board_id: row
                .get::<Option<String>, _>("board_id")
                .and_then(|id| Uuid::parse_str(&id).ok()),
            expires_at,
        }))
    }

    async fn touch_api_token(&self, token_id: Uuid) -> Result<(), StorageError> {
        sqlx::query("UPDATE api_tokens SET last_used_at = ? WHERE id = ?")
            .bind(Utc::now().to_rfc3339())
            .bind(token_id.to_string())
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn health(&self) -> Result<(), StorageError> {
        sqlx::query("SELECT 1").execute(&self.pool).await?;
        Ok(())
    }

    async fn user_exists(&self, user_id: Uuid) -> Result<bool, StorageError> {
        let exists: Option<i64> = sqlx::query_scalar("SELECT 1 FROM users WHERE id = ?")
            .bind(user_id.to_string())
            .fetch_optional(&self.pool)
            .await?;
        Ok(exists.is_some())
    }
}

pub(crate) fn default_schema() -> String {
    "/schemas/board-v1.json".to_string()
}

fn parse_ts(value: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(value)
        .map(|dt| dt.with_timezone(&Utc))
        .unwrap_or_else(|_| Utc::now())
}

fn parse_opt_ts(value: Option<String>) -> Option<DateTime<Utc>> {
    value.and_then(|raw| {
        DateTime::parse_from_rfc3339(&raw)
            .map(|dt| dt.with_timezone(&Utc))
            .ok()
    })
}

fn parse_uuid(value: String) -> Uuid {
    Uuid::parse_str(&value).unwrap_or_else(|_| Uuid::nil())
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn dev_user(storage: &SqliteStorage) -> Uuid {
        let user = User {
            id: Uuid::new_v4(),
            issuer: "dev".to_string(),
            subject: "dev-user".to_string(),
            display_name: "Dev User".to_string(),
        };
        storage.upsert_user(&user).await.unwrap();
        user.id
    }

    #[tokio::test]
    async fn upsert_user_conflicts_on_issuer_and_subject() {
        let storage = SqliteStorage::in_memory().await.unwrap();
        let first = User {
            id: Uuid::new_v4(),
            issuer: "oidc".to_string(),
            subject: "subject-1".to_string(),
            display_name: "First".to_string(),
        };
        storage.upsert_user(&first).await.unwrap();

        let second = User {
            id: Uuid::new_v4(),
            issuer: "oidc".to_string(),
            subject: "subject-1".to_string(),
            display_name: "Updated".to_string(),
        };
        storage.upsert_user(&second).await.unwrap();

        assert!(storage.user_exists(first.id).await.unwrap());
        assert!(!storage.user_exists(second.id).await.unwrap());
    }

    #[tokio::test]
    async fn create_get_save_round_trip() {
        let storage = SqliteStorage::in_memory().await.unwrap();
        let user_id = dev_user(&storage).await;

        let mut board = storage.create_board(user_id, "Untitled").await.unwrap();
        assert!(storage.list_boards(user_id).await.unwrap().len() == 1);
        assert!(storage.user_exists(user_id).await.unwrap());
        assert!(!storage.user_exists(Uuid::new_v4()).await.unwrap());

        board
            .elements
            .push(Element::Rectangle(crate::model::Rectangle {
                base: crate::model::ElementBase {
                    id: "r1".to_string(),
                    rotation: 0.0,
                    stroke: None,
                    fill: None,
                    meta: None,
                    group_id: None,
                },
                bounds: crate::model::Bounds {
                    x: 0.0,
                    y: 0.0,
                    width: 10.0,
                    height: 10.0,
                },
                text: None,
            }));
        storage.save_board(&board, 1).await.unwrap();

        let stored = storage.get_board(board.id, user_id).await.unwrap().unwrap();
        assert_eq!(stored.revision, 1);
        assert_eq!(stored.board.elements.len(), 1);
    }

    #[tokio::test]
    async fn rename_board_updates_title_for_owner_only() {
        let storage = SqliteStorage::in_memory().await.unwrap();
        let owner = dev_user(&storage).await;
        let other = Uuid::new_v4();
        let board = storage.create_board(owner, "Untitled").await.unwrap();

        assert!(!storage
            .rename_board(board.id, other, "Hijacked")
            .await
            .unwrap());
        assert_eq!(
            storage
                .get_board(board.id, owner)
                .await
                .unwrap()
                .unwrap()
                .board
                .title,
            "Untitled"
        );

        assert!(storage
            .rename_board(board.id, owner, "Renamed")
            .await
            .unwrap());
        assert_eq!(
            storage
                .get_board(board.id, owner)
                .await
                .unwrap()
                .unwrap()
                .board
                .title,
            "Renamed"
        );
        assert_eq!(
            storage.list_boards(owner).await.unwrap()[0].title,
            "Renamed"
        );
    }

    #[tokio::test]
    async fn users_cannot_see_others_boards() {
        let storage = SqliteStorage::in_memory().await.unwrap();
        let owner = dev_user(&storage).await;
        let other = Uuid::new_v4();
        let board = storage.create_board(owner, "Private").await.unwrap();

        assert!(storage.get_board(board.id, owner).await.unwrap().is_some());
        assert!(storage.get_board(board.id, other).await.unwrap().is_none());
        assert!(storage.list_boards(other).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn collaborator_grants_access() {
        let storage = SqliteStorage::in_memory().await.unwrap();
        let owner = dev_user(&storage).await;
        let guest = Uuid::new_v4();
        let board = storage.create_board(owner, "Shared").await.unwrap();

        storage
            .add_collaborator(board.id, guest, "collaborator")
            .await
            .unwrap();

        assert!(storage.get_board(board.id, guest).await.unwrap().is_some());
        assert_eq!(storage.list_boards(guest).await.unwrap().len(), 1);
        assert_eq!(storage.board_owner(board.id).await.unwrap(), Some(owner));
    }

    #[tokio::test]
    async fn invite_epoch_bumps() {
        let storage = SqliteStorage::in_memory().await.unwrap();
        let owner = dev_user(&storage).await;
        let board = storage.create_board(owner, "Invites").await.unwrap();

        assert_eq!(storage.invite_epoch(board.id).await.unwrap(), 0);
        assert_eq!(storage.bump_invite_epoch(board.id).await.unwrap(), 1);
        assert_eq!(storage.bump_invite_epoch(board.id).await.unwrap(), 2);
        assert_eq!(storage.invite_epoch(board.id).await.unwrap(), 2);
    }

    #[tokio::test]
    async fn api_token_lifecycle() {
        let storage = SqliteStorage::in_memory().await.unwrap();
        let user = dev_user(&storage).await;
        let board = storage.create_board(user, "Agent").await.unwrap();

        let token = storage
            .create_api_token(
                user,
                "agent",
                "hash-1",
                "mori_pat_abcd",
                Some(board.id),
                None,
            )
            .await
            .unwrap();

        let list = storage.list_api_tokens(user).await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, token.id);

        let record = storage.find_api_token("hash-1").await.unwrap().unwrap();
        assert_eq!(record.user_id, user);
        assert_eq!(record.display_name, "Dev User");
        assert_eq!(record.board_id, Some(board.id));

        assert!(storage.find_api_token("missing").await.unwrap().is_none());
        assert!(storage.revoke_api_token(token.id, user).await.unwrap());
        assert!(storage.find_api_token("hash-1").await.unwrap().is_none());
        assert!(!storage.revoke_api_token(token.id, user).await.unwrap());
    }

    #[tokio::test]
    async fn expired_api_token_is_not_resolved() {
        let storage = SqliteStorage::in_memory().await.unwrap();
        let user = dev_user(&storage).await;
        storage
            .create_api_token(
                user,
                "old",
                "hash-old",
                "mori_pat_old",
                None,
                Some(Utc::now() - chrono::Duration::hours(1)),
            )
            .await
            .unwrap();

        assert!(storage.find_api_token("hash-old").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn sqlite_distributed_edits_are_unsupported_but_revisions_work() {
        use crate::edits::EditActor;
        use crate::protocol::Edit;

        let storage = SqliteStorage::in_memory().await.unwrap();
        let user = dev_user(&storage).await;
        let board = storage.create_board(user, "SQLite local").await.unwrap();
        assert_eq!(storage.board_revision(board.id).await.unwrap(), Some(0));
        assert_eq!(storage.board_revision(Uuid::new_v4()).await.unwrap(), None);

        let actor = EditActor {
            user_id: user,
            token_id: None,
            origin: "user".to_string(),
        };
        let err = storage
            .commit_edit(
                board.id,
                &Edit::DeleteElement {
                    id: "missing".to_string(),
                },
                &actor,
            )
            .await
            .unwrap_err();
        assert!(matches!(err, StorageError::Unsupported(_)));
    }

    #[tokio::test]
    async fn board_edits_are_attributed_and_pruned() {
        let storage = SqliteStorage::in_memory().await.unwrap();
        let user = dev_user(&storage).await;
        let board = storage.create_board(user, "Agent").await.unwrap();
        let token = storage
            .create_api_token(
                user,
                "agent",
                "hash-audit",
                "mori_pat_audit",
                Some(board.id),
                None,
            )
            .await
            .unwrap();

        let audit = EditAudit {
            seq: 1,
            user_id: user,
            token_id: Some(token.id),
            origin: "agent".to_string(),
            op: "batch".to_string(),
            payload: serde_json::json!({ "op": "batch", "edits": [] }),
            created_at: Utc::now(),
        };
        storage
            .save_board_with_audit(&board, 1, &audit)
            .await
            .unwrap();

        let rows = storage.list_board_edits(board.id, 10).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].seq, 1);
        assert_eq!(rows[0].token_id, Some(token.id));
        assert_eq!(rows[0].origin, "agent");
        assert_eq!(rows[0].op, "batch");
        assert_eq!(rows[0].payload["op"], "batch");

        let pruned = storage
            .prune_board_edits(Utc::now() + chrono::Duration::seconds(1))
            .await
            .unwrap();
        assert_eq!(pruned, 1);
        assert!(storage
            .list_board_edits(board.id, 10)
            .await
            .unwrap()
            .is_empty());
    }
}
