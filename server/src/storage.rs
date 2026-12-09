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

use crate::model::{Board, Element, Group};

#[derive(Debug, thiserror::Error)]
pub enum StorageError {
    #[error(transparent)]
    Sqlx(#[from] sqlx::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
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

/// The serialized payload stored in the `snapshot` column.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct BoardBody {
    #[serde(default)]
    elements: Vec<Element>,
    #[serde(default)]
    groups: Vec<Group>,
}

#[async_trait]
pub trait Storage: Send + Sync {
    /// Insert the user if absent (idempotent).
    async fn upsert_user(&self, user: &User) -> Result<(), StorageError>;

    /// Create an empty board owned by `owner_id`.
    async fn create_board(&self, owner_id: Uuid, title: &str) -> Result<Board, StorageError>;

    /// Fetch a board the user may access (owner or collaborator), or `None`.
    async fn get_board(
        &self,
        board_id: Uuid,
        user_id: Uuid,
    ) -> Result<Option<StoredBoard>, StorageError>;

    /// Persist the board body at the given revision.
    async fn save_board(&self, board: &Board, revision: i64) -> Result<(), StorageError>;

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
}

/// SQLite-backed storage.
pub struct SqliteStorage {
    pool: SqlitePool,
}

impl SqliteStorage {
    /// Open (creating if needed) a SQLite database at `url` and ensure the schema.
    pub async fn connect(url: &str) -> Result<Self, StorageError> {
        let options = SqliteConnectOptions::from_str(url)?.create_if_missing(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(5)
            .connect_with(options)
            .await?;
        let storage = Self { pool };
        storage.init_schema().await?;
        Ok(storage)
    }

    /// An in-memory database for tests.
    pub async fn in_memory() -> Result<Self, StorageError> {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await?;
        let storage = Self { pool };
        storage.init_schema().await?;
        Ok(storage)
    }

    async fn init_schema(&self) -> Result<(), StorageError> {
        let statements = [
            "CREATE TABLE IF NOT EXISTS users (
                id           TEXT PRIMARY KEY,
                issuer       TEXT NOT NULL,
                subject      TEXT NOT NULL,
                display_name TEXT,
                created_at   TEXT NOT NULL,
                UNIQUE (issuer, subject)
            )",
            "CREATE TABLE IF NOT EXISTS boards (
                id         TEXT PRIMARY KEY,
                owner_id   TEXT NOT NULL,
                title      TEXT NOT NULL,
                snapshot   TEXT NOT NULL,
                revision   INTEGER NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )",
            "CREATE INDEX IF NOT EXISTS boards_owner_idx ON boards (owner_id)",
            "CREATE TABLE IF NOT EXISTS board_collaborators (
                board_id TEXT NOT NULL,
                user_id  TEXT NOT NULL,
                role     TEXT NOT NULL,
                added_at TEXT NOT NULL,
                PRIMARY KEY (board_id, user_id)
            )",
            "CREATE TABLE IF NOT EXISTS board_invite_state (
                board_id TEXT PRIMARY KEY,
                epoch    INTEGER NOT NULL DEFAULT 0
            )",
        ];
        for sql in statements {
            sqlx::query(sql).execute(&self.pool).await?;
        }
        Ok(())
    }
}

#[async_trait]
impl Storage for SqliteStorage {
    async fn upsert_user(&self, user: &User) -> Result<(), StorageError> {
        sqlx::query(
            "INSERT INTO users (id, issuer, subject, display_name, created_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (id) DO UPDATE SET display_name = excluded.display_name",
        )
        .bind(user.id.to_string())
        .bind(&user.issuer)
        .bind(&user.subject)
        .bind(&user.display_name)
        .bind(Utc::now().to_rfc3339())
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
}

fn default_schema() -> String {
    "https://mori.example/schemas/board-v1.json".to_string()
}

fn parse_ts(value: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(value)
        .map(|dt| dt.with_timezone(&Utc))
        .unwrap_or_else(|_| Utc::now())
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
    async fn create_get_save_round_trip() {
        let storage = SqliteStorage::in_memory().await.unwrap();
        let user_id = dev_user(&storage).await;

        let mut board = storage.create_board(user_id, "Untitled").await.unwrap();
        assert!(storage.list_boards(user_id).await.unwrap().len() == 1);

        board
            .elements
            .push(Element::Rectangle(crate::model::Rectangle {
                base: crate::model::ElementBase {
                    id: "r1".to_string(),
                    rotation: 0.0,
                    stroke: None,
                    fill: None,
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
}
