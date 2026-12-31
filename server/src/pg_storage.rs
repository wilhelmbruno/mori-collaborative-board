//! PostgreSQL-backed storage.
//!
//! Mirrors [`SqliteStorage`](crate::storage::SqliteStorage) behind the same
//! [`Storage`] trait. Production target; SQLite remains the zero-dependency
//! local option.

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use sqlx::postgres::PgPoolOptions;
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::edits::{apply_edit, CommittedEdit, EditActor};
use crate::model::Board;
use crate::protocol::Edit;
use crate::storage::{
    default_schema, ApiTokenRecord, ApiTokenSummary, BoardBody, BoardSummary, EditAudit, Storage,
    StorageError, StoredBoard, User,
};

/// PostgreSQL-backed storage.
pub struct PostgresStorage {
    pool: PgPool,
}

impl PostgresStorage {
    /// Connect to PostgreSQL.
    ///
    /// Migrations are not applied here; the database must already be migrated
    /// (`mori-server migrate`), otherwise this fails with `PendingMigrations`.
    pub async fn connect(url: &str) -> Result<Self, StorageError> {
        let pool = PgPoolOptions::new()
            .max_connections(10)
            .connect(url)
            .await?;
        let pending = crate::migrations::pending_postgres(&pool).await?;
        if !pending.is_empty() {
            return Err(StorageError::PendingMigrations(pending));
        }
        Ok(Self { pool })
    }
}

#[async_trait]
impl Storage for PostgresStorage {
    async fn upsert_user(&self, user: &User) -> Result<(), StorageError> {
        // Both `id` and `(issuer, subject)` are unique. A concurrent insert of
        // the same user can conflict on either constraint, so let the insert
        // ignore any conflict and refresh the display name by natural identity.
        sqlx::query(
            "INSERT INTO users (id, issuer, subject, display_name, created_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT DO NOTHING",
        )
        .bind(user.id)
        .bind(&user.issuer)
        .bind(&user.subject)
        .bind(&user.display_name)
        .bind(Utc::now())
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "UPDATE users SET display_name = $1
              WHERE issuer = $2 AND subject = $3 AND display_name IS DISTINCT FROM $1",
        )
        .bind(&user.display_name)
        .bind(&user.issuer)
        .bind(&user.subject)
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
        let snapshot = serde_json::to_value(BoardBody::default())?;
        sqlx::query(
            "INSERT INTO boards (id, owner_id, title, snapshot, revision, created_at, updated_at)
             VALUES ($1, $2, $3, $4, 0, $5, $6)",
        )
        .bind(board.id)
        .bind(owner_id)
        .bind(&board.title)
        .bind(snapshot)
        .bind(now)
        .bind(now)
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
            "UPDATE boards SET title = $1, updated_at = $2 WHERE id = $3 AND owner_id = $4",
        )
        .bind(title)
        .bind(Utc::now())
        .bind(board_id)
        .bind(owner_id)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() > 0)
    }

    async fn delete_board(&self, board_id: Uuid, owner_id: Uuid) -> Result<bool, StorageError> {
        // Collaborators, invites, board-scoped tokens and audit rows all have
        // ON DELETE CASCADE foreign keys in this schema.
        let result = sqlx::query("DELETE FROM boards WHERE id = $1 AND owner_id = $2")
            .bind(board_id)
            .bind(owner_id)
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected() > 0)
    }

    async fn get_board(
        &self,
        board_id: Uuid,
        user_id: Uuid,
    ) -> Result<Option<StoredBoard>, StorageError> {
        let row = sqlx::query(
            "SELECT id, title, snapshot, revision, created_at, updated_at
               FROM boards b
              WHERE b.id = $1
                AND (b.owner_id = $2
                     OR EXISTS (SELECT 1 FROM board_collaborators c
                                 WHERE c.board_id = b.id AND c.user_id = $2))",
        )
        .bind(board_id)
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await?;

        let Some(row) = row else { return Ok(None) };

        let snapshot: serde_json::Value = row.get("snapshot");
        let body: BoardBody = serde_json::from_value(snapshot)?;
        let board = Board {
            schema: default_schema(),
            kind: "mori.board".to_string(),
            version: 1,
            id: row.get("id"),
            title: row.get("title"),
            created_at: row.get("created_at"),
            updated_at: row.get("updated_at"),
            elements: body.elements,
            groups: body.groups,
        };
        Ok(Some(StoredBoard {
            board,
            revision: row.get("revision"),
        }))
    }

    async fn save_board(&self, board: &Board, revision: i64) -> Result<(), StorageError> {
        let snapshot = serde_json::to_value(BoardBody {
            elements: board.elements.clone(),
            groups: board.groups.clone(),
        })?;
        sqlx::query(
            "UPDATE boards SET snapshot = $1, revision = $2, updated_at = $3 WHERE id = $4",
        )
        .bind(snapshot)
        .bind(revision)
        .bind(Utc::now())
        .bind(board.id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn commit_edit(
        &self,
        board_id: Uuid,
        edit: &Edit,
        actor: &EditActor,
    ) -> Result<Option<CommittedEdit>, StorageError> {
        let mut tx = self.pool.begin().await?;
        let row = sqlx::query(
            "SELECT id, title, snapshot, revision, created_at, updated_at
               FROM boards WHERE id = $1 FOR UPDATE",
        )
        .bind(board_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(row) = row else {
            tx.rollback().await?;
            return Ok(None);
        };

        let snapshot: serde_json::Value = row.get("snapshot");
        let body: BoardBody = serde_json::from_value(snapshot)?;
        let mut board = Board {
            schema: default_schema(),
            kind: "mori.board".to_string(),
            version: 1,
            id: row.get("id"),
            title: row.get("title"),
            created_at: row.get("created_at"),
            updated_at: row.get("updated_at"),
            elements: body.elements,
            groups: body.groups,
        };
        apply_edit(&mut board, edit);
        let now = Utc::now();
        board.updated_at = now;
        let revision: i64 = row.get::<i64, _>("revision") + 1;
        let next_snapshot = serde_json::to_value(BoardBody {
            elements: board.elements.clone(),
            groups: board.groups.clone(),
        })?;
        sqlx::query(
            "UPDATE boards SET snapshot = $1, revision = $2, updated_at = $3 WHERE id = $4",
        )
        .bind(next_snapshot)
        .bind(revision)
        .bind(now)
        .bind(board_id)
        .execute(&mut *tx)
        .await?;
        let audit = EditAudit {
            seq: revision,
            user_id: actor.user_id,
            token_id: actor.token_id,
            origin: actor.origin.clone(),
            op: edit.op_name().to_string(),
            payload: serde_json::to_value(edit)?,
            created_at: now,
        };
        sqlx::query(
            "INSERT INTO board_edits (board_id, seq, user_id, token_id, origin, op, payload, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        )
        .bind(board_id)
        .bind(audit.seq)
        .bind(audit.user_id)
        .bind(audit.token_id)
        .bind(&audit.origin)
        .bind(&audit.op)
        .bind(&audit.payload)
        .bind(audit.created_at)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(Some(CommittedEdit { board, revision }))
    }

    async fn board_revision(&self, board_id: Uuid) -> Result<Option<i64>, StorageError> {
        let row = sqlx::query("SELECT revision FROM boards WHERE id = $1")
            .bind(board_id)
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
        let snapshot = serde_json::to_value(BoardBody {
            elements: board.elements.clone(),
            groups: board.groups.clone(),
        })?;
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            "UPDATE boards SET snapshot = $1, revision = $2, updated_at = $3 WHERE id = $4",
        )
        .bind(snapshot)
        .bind(revision)
        .bind(audit.created_at)
        .bind(board.id)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO board_edits (board_id, seq, user_id, token_id, origin, op, payload, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        )
        .bind(board.id)
        .bind(audit.seq)
        .bind(audit.user_id)
        .bind(audit.token_id)
        .bind(&audit.origin)
        .bind(&audit.op)
        .bind(&audit.payload)
        .bind(audit.created_at)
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
               FROM board_edits WHERE board_id = $1 ORDER BY seq DESC LIMIT $2",
        )
        .bind(board_id)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        let mut edits = Vec::with_capacity(rows.len());
        for row in rows {
            edits.push(EditAudit {
                seq: row.get("seq"),
                user_id: row.get("user_id"),
                token_id: row.get("token_id"),
                origin: row.get("origin"),
                op: row.get("op"),
                payload: row.get("payload"),
                created_at: row.get("created_at"),
            });
        }
        Ok(edits)
    }

    async fn prune_board_edits(&self, before: DateTime<Utc>) -> Result<u64, StorageError> {
        let result = sqlx::query("DELETE FROM board_edits WHERE created_at < $1")
            .bind(before)
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected())
    }

    async fn list_boards(&self, user_id: Uuid) -> Result<Vec<BoardSummary>, StorageError> {
        let rows = sqlx::query(
            "SELECT id, title, updated_at
               FROM boards b
              WHERE b.owner_id = $1
                 OR EXISTS (SELECT 1 FROM board_collaborators c
                             WHERE c.board_id = b.id AND c.user_id = $1)
              ORDER BY b.updated_at DESC",
        )
        .bind(user_id)
        .fetch_all(&self.pool)
        .await?;

        Ok(rows
            .into_iter()
            .map(|row| BoardSummary {
                id: row.get("id"),
                title: row.get("title"),
                updated_at: row.get("updated_at"),
            })
            .collect())
    }

    async fn board_owner(&self, board_id: Uuid) -> Result<Option<Uuid>, StorageError> {
        let owner: Option<Uuid> = sqlx::query_scalar("SELECT owner_id FROM boards WHERE id = $1")
            .bind(board_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(owner)
    }

    async fn add_collaborator(
        &self,
        board_id: Uuid,
        user_id: Uuid,
        role: &str,
    ) -> Result<(), StorageError> {
        sqlx::query(
            "INSERT INTO board_collaborators (board_id, user_id, role, added_at)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (board_id, user_id) DO UPDATE SET role = EXCLUDED.role",
        )
        .bind(board_id)
        .bind(user_id)
        .bind(role)
        .bind(Utc::now())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn invite_epoch(&self, board_id: Uuid) -> Result<i64, StorageError> {
        let epoch: Option<i64> =
            sqlx::query_scalar("SELECT epoch FROM board_invite_state WHERE board_id = $1")
                .bind(board_id)
                .fetch_optional(&self.pool)
                .await?;
        Ok(epoch.unwrap_or(0))
    }

    async fn bump_invite_epoch(&self, board_id: Uuid) -> Result<i64, StorageError> {
        let epoch: i64 = sqlx::query_scalar(
            "INSERT INTO board_invite_state (board_id, epoch) VALUES ($1, 1)
             ON CONFLICT (board_id) DO UPDATE SET epoch = board_invite_state.epoch + 1
             RETURNING epoch",
        )
        .bind(board_id)
        .fetch_one(&self.pool)
        .await?;
        Ok(epoch)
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
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        )
        .bind(id)
        .bind(user_id)
        .bind(name)
        .bind(token_hash)
        .bind(prefix)
        .bind(board_id)
        .bind(now)
        .bind(expires_at)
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
              WHERE user_id = $1
              ORDER BY created_at DESC",
        )
        .bind(user_id)
        .fetch_all(&self.pool)
        .await?;

        Ok(rows
            .into_iter()
            .map(|row| ApiTokenSummary {
                id: row.get("id"),
                name: row.get("name"),
                prefix: row.get("prefix"),
                board_id: row.get("board_id"),
                created_at: row.get("created_at"),
                last_used_at: row.get("last_used_at"),
                expires_at: row.get("expires_at"),
                revoked_at: row.get("revoked_at"),
            })
            .collect())
    }

    async fn revoke_api_token(&self, token_id: Uuid, user_id: Uuid) -> Result<bool, StorageError> {
        let result = sqlx::query(
            "UPDATE api_tokens
                SET revoked_at = $1
              WHERE id = $2 AND user_id = $3 AND revoked_at IS NULL",
        )
        .bind(Utc::now())
        .bind(token_id)
        .bind(user_id)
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
              WHERE t.token_hash = $1",
        )
        .bind(token_hash)
        .fetch_optional(&self.pool)
        .await?;

        let Some(row) = row else { return Ok(None) };
        let revoked_at: Option<DateTime<Utc>> = row.get("revoked_at");
        if revoked_at.is_some() {
            return Ok(None);
        }
        let expires_at: Option<DateTime<Utc>> = row.get("expires_at");
        if expires_at.is_some_and(|value| value <= Utc::now()) {
            return Ok(None);
        }

        Ok(Some(ApiTokenRecord {
            id: row.get("id"),
            user_id: row.get("user_id"),
            display_name: row.get("display_name"),
            board_id: row.get("board_id"),
            expires_at,
        }))
    }

    async fn touch_api_token(&self, token_id: Uuid) -> Result<(), StorageError> {
        sqlx::query("UPDATE api_tokens SET last_used_at = $1 WHERE id = $2")
            .bind(Utc::now())
            .bind(token_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn health(&self) -> Result<(), StorageError> {
        sqlx::query("SELECT 1").execute(&self.pool).await?;
        Ok(())
    }

    async fn user_exists(&self, user_id: Uuid) -> Result<bool, StorageError> {
        let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users WHERE id = $1)")
            .bind(user_id)
            .fetch_one(&self.pool)
            .await?;
        Ok(exists)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs only when a test database is provided, so `cargo test` stays
    /// dependency-free by default:
    ///
    ///   MORI_TEST_POSTGRES_URL=postgres://mori:mori@localhost:5432/mori cargo test
    #[tokio::test]
    async fn postgres_upsert_user_concurrent_same_identity_when_configured() {
        let Ok(url) = std::env::var("MORI_TEST_POSTGRES_URL") else {
            return;
        };
        crate::migrations::migrate_database(&url).await.unwrap();
        let storage = PostgresStorage::connect(&url).await.unwrap();
        let user = User {
            id: Uuid::new_v4(),
            issuer: "test".to_string(),
            subject: Uuid::new_v4().to_string(),
            display_name: "Concurrent User".to_string(),
        };
        let (first, second) = tokio::join!(storage.upsert_user(&user), storage.upsert_user(&user),);
        first.unwrap();
        second.unwrap();
    }

    #[tokio::test]
    async fn postgres_round_trip_when_configured() {
        let Ok(url) = std::env::var("MORI_TEST_POSTGRES_URL") else {
            return;
        };
        crate::migrations::migrate_database(&url).await.unwrap();
        let storage = PostgresStorage::connect(&url).await.unwrap();

        let user = User {
            id: Uuid::new_v4(),
            issuer: "test".to_string(),
            subject: Uuid::new_v4().to_string(),
            display_name: "Postgres User".to_string(),
        };
        storage.upsert_user(&user).await.unwrap();

        let mut board = storage.create_board(user.id, "PG board").await.unwrap();
        assert_eq!(storage.list_boards(user.id).await.unwrap().len(), 1);
        assert_eq!(storage.board_owner(board.id).await.unwrap(), Some(user.id));

        board
            .elements
            .push(crate::model::Element::Rectangle(crate::model::Rectangle {
                base: crate::model::ElementBase {
                    id: "pg-rect".to_string(),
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

        let stored = storage.get_board(board.id, user.id).await.unwrap().unwrap();
        assert_eq!(stored.revision, 1);
        assert_eq!(stored.board.elements.len(), 1);

        let guest = Uuid::new_v4();
        storage
            .upsert_user(&User {
                id: guest,
                issuer: "test".to_string(),
                subject: guest.to_string(),
                display_name: "Guest".to_string(),
            })
            .await
            .unwrap();
        storage
            .add_collaborator(board.id, guest, "collaborator")
            .await
            .unwrap();
        assert!(storage.get_board(board.id, guest).await.unwrap().is_some());

        let token = storage
            .create_api_token(
                user.id,
                "pg",
                "pg-hash",
                "mori_pat_pg",
                Some(board.id),
                None,
            )
            .await
            .unwrap();
        assert_eq!(storage.list_api_tokens(user.id).await.unwrap().len(), 1);
        assert!(storage.find_api_token("pg-hash").await.unwrap().is_some());
        assert!(storage.revoke_api_token(token.id, user.id).await.unwrap());
        assert!(storage.find_api_token("pg-hash").await.unwrap().is_none());

        assert_eq!(storage.bump_invite_epoch(board.id).await.unwrap(), 1);
        assert_eq!(storage.invite_epoch(board.id).await.unwrap(), 1);
    }

    #[tokio::test]
    async fn postgres_commit_edit_serializes_when_configured() {
        use crate::edits::EditActor;
        use crate::model::{Bounds, Element, ElementBase, Rectangle};
        use crate::protocol::Edit;

        let Ok(url) = std::env::var("MORI_TEST_POSTGRES_URL") else {
            return;
        };
        crate::migrations::migrate_database(&url).await.unwrap();
        let storage = PostgresStorage::connect(&url).await.unwrap();

        let user = User {
            id: Uuid::new_v4(),
            issuer: "test".to_string(),
            subject: Uuid::new_v4().to_string(),
            display_name: "Postgres Edit".to_string(),
        };
        storage.upsert_user(&user).await.unwrap();
        let board = storage.create_board(user.id, "PG edits").await.unwrap();
        assert_eq!(storage.board_revision(board.id).await.unwrap(), Some(0));

        let actor = EditActor {
            user_id: user.id,
            token_id: None,
            origin: "user".to_string(),
        };
        let rect = |id: &str| {
            Element::Rectangle(Rectangle {
                base: ElementBase {
                    id: id.to_string(),
                    rotation: 0.0,
                    stroke: None,
                    fill: None,
                    meta: None,
                    group_id: None,
                },
                bounds: Bounds {
                    x: 0.0,
                    y: 0.0,
                    width: 10.0,
                    height: 10.0,
                },
                text: None,
            })
        };
        let edit_a = Edit::UpsertElement { element: rect("a") };
        let edit_b = Edit::UpsertElement { element: rect("b") };
        let (first, second) = tokio::join!(
            storage.commit_edit(board.id, &edit_a, &actor),
            storage.commit_edit(board.id, &edit_b, &actor),
        );
        let mut revisions = vec![
            first.unwrap().unwrap().revision,
            second.unwrap().unwrap().revision,
        ];
        revisions.sort();
        assert_eq!(revisions, vec![1, 2]);
        assert_eq!(storage.board_revision(board.id).await.unwrap(), Some(2));
        let stored = storage.get_board(board.id, user.id).await.unwrap().unwrap();
        assert_eq!(stored.revision, 2);
        assert_eq!(stored.board.elements.len(), 2);
        assert_eq!(
            storage.list_board_edits(board.id, 10).await.unwrap().len(),
            2
        );

        assert!(storage
            .commit_edit(Uuid::new_v4(), &edit_a, &actor)
            .await
            .unwrap()
            .is_none());

        assert!(storage.delete_board(board.id, user.id).await.unwrap());
        assert!(storage
            .commit_edit(board.id, &edit_a, &actor)
            .await
            .unwrap()
            .is_none());
        assert_eq!(storage.board_revision(board.id).await.unwrap(), None);
    }
}
