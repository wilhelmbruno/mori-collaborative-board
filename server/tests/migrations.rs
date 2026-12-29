use std::path::PathBuf;
use std::str::FromStr;

use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::SqlitePool;
use uuid::Uuid;

use mori_server::migrations;
use mori_server::pg_storage::PostgresStorage;
use mori_server::storage::{SqliteStorage, Storage, StorageError, User};

fn temp_db() -> (PathBuf, String) {
    let path = std::env::temp_dir().join(format!("mori-migrate-{}.db", Uuid::new_v4()));
    let url = format!("sqlite://{}", path.display());
    (path, url)
}

async fn sqlite_pool(url: &str) -> SqlitePool {
    let options = SqliteConnectOptions::from_str(url)
        .unwrap()
        .create_if_missing(true);
    SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .unwrap()
}

const LEGACY_SQLITE_SCHEMA: &[&str] = &[
    "CREATE TABLE users (
        id           TEXT PRIMARY KEY,
        issuer       TEXT NOT NULL,
        subject      TEXT NOT NULL,
        display_name TEXT,
        created_at   TEXT NOT NULL,
        UNIQUE (issuer, subject)
    )",
    "CREATE TABLE boards (
        id         TEXT PRIMARY KEY,
        owner_id   TEXT NOT NULL,
        title      TEXT NOT NULL,
        snapshot   TEXT NOT NULL,
        revision   INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    )",
    "CREATE INDEX boards_owner_idx ON boards (owner_id)",
    "CREATE TABLE board_collaborators (
        board_id TEXT NOT NULL,
        user_id  TEXT NOT NULL,
        role     TEXT NOT NULL,
        added_at TEXT NOT NULL,
        PRIMARY KEY (board_id, user_id)
    )",
    "CREATE TABLE board_invite_state (
        board_id TEXT PRIMARY KEY,
        epoch    INTEGER NOT NULL DEFAULT 0
    )",
    "CREATE TABLE api_tokens (
        id           TEXT PRIMARY KEY,
        user_id      TEXT NOT NULL,
        name         TEXT NOT NULL,
        token_hash   TEXT NOT NULL UNIQUE,
        prefix       TEXT NOT NULL,
        board_id     TEXT,
        created_at   TEXT NOT NULL,
        last_used_at TEXT,
        expires_at   TEXT,
        revoked_at   TEXT
    )",
    "CREATE INDEX api_tokens_user_idx ON api_tokens (user_id)",
    "CREATE TABLE board_edits (
        board_id   TEXT NOT NULL,
        seq        INTEGER NOT NULL,
        user_id    TEXT NOT NULL,
        token_id   TEXT,
        origin     TEXT NOT NULL,
        op         TEXT NOT NULL,
        payload    TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (board_id, seq)
    )",
    "CREATE INDEX board_edits_created_idx ON board_edits (created_at)",
];

#[tokio::test]
async fn fresh_sqlite_requires_migrate_and_migrate_is_idempotent() {
    let (path, url) = temp_db();

    let err = match SqliteStorage::connect(&url).await {
        Ok(_) => panic!("connect must fail while migrations are pending"),
        Err(err) => err,
    };
    assert!(
        matches!(err, StorageError::PendingMigrations(ref pending) if pending == &vec![1]),
        "unexpected error: {err}"
    );

    migrations::migrate_database(&url).await.unwrap();
    migrations::migrate_database(&url).await.unwrap();

    let storage = SqliteStorage::connect(&url).await.unwrap();
    let user = User {
        id: Uuid::new_v4(),
        issuer: "test".to_string(),
        subject: Uuid::new_v4().to_string(),
        display_name: "Migrated User".to_string(),
    };
    storage.upsert_user(&user).await.unwrap();
    let board = storage
        .create_board(user.id, "Migrated board")
        .await
        .unwrap();
    assert_eq!(storage.list_boards(user.id).await.unwrap().len(), 1);
    assert_eq!(storage.board_owner(board.id).await.unwrap(), Some(user.id));

    std::fs::remove_file(path).ok();
}

#[tokio::test]
async fn baseline_adopts_legacy_sqlite_schema_without_losing_data() {
    let (path, url) = temp_db();
    let pool = sqlite_pool(&url).await;
    for statement in LEGACY_SQLITE_SCHEMA {
        sqlx::query(*statement).execute(&pool).await.unwrap();
    }
    let user_id = Uuid::new_v4();
    let board_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO users (id, issuer, subject, display_name, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(user_id.to_string())
    .bind("legacy")
    .bind("subject")
    .bind("Legacy User")
    .bind("2026-12-01T00:00:00Z")
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO boards (id, owner_id, title, snapshot, revision, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, ?, ?)",
    )
    .bind(board_id.to_string())
    .bind(user_id.to_string())
    .bind("Legacy board")
    .bind(r#"{"elements":[],"groups":[]}"#)
    .bind("2026-12-01T00:00:00Z")
    .bind("2026-12-01T00:00:00Z")
    .execute(&pool)
    .await
    .unwrap();
    pool.close().await;

    migrations::migrate_database(&url).await.unwrap();

    let verify = sqlite_pool(&url).await;
    let title: String = sqlx::query_scalar("SELECT title FROM boards WHERE id = ?")
        .bind(board_id.to_string())
        .fetch_one(&verify)
        .await
        .unwrap();
    assert_eq!(title, "Legacy board");
    let versions: Vec<i64> = sqlx::query_scalar("SELECT version FROM _sqlx_migrations")
        .fetch_all(&verify)
        .await
        .unwrap();
    assert_eq!(versions, vec![1]);
    verify.close().await;

    let storage = SqliteStorage::connect(&url).await.unwrap();
    assert_eq!(storage.board_owner(board_id).await.unwrap(), Some(user_id));

    std::fs::remove_file(path).ok();
}

#[tokio::test]
async fn pending_versions_are_reported() {
    let (path, url) = temp_db();
    let pool = sqlite_pool(&url).await;
    assert_eq!(migrations::pending_sqlite(&pool).await.unwrap(), vec![1]);
    pool.close().await;

    migrations::migrate_database(&url).await.unwrap();
    let pool = sqlite_pool(&url).await;
    assert!(migrations::pending_sqlite(&pool).await.unwrap().is_empty());
    pool.close().await;

    std::fs::remove_file(path).ok();
}

#[tokio::test]
async fn postgres_migrations_when_configured() {
    let Ok(url) = std::env::var("MORI_TEST_POSTGRES_URL") else {
        return;
    };
    migrations::migrate_database(&url).await.unwrap();
    migrations::migrate_database(&url).await.unwrap();
    let _storage = PostgresStorage::connect(&url).await.unwrap();
}
