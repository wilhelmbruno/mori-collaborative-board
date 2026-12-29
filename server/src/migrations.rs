//! Database schema migrations (embedded per SQL dialect).
//!
//! Migrations are applied explicitly by `mori-server migrate` (or the Compose
//! one-shot service / pre-deploy job). Server startup only verifies that the
//! database has all known migrations applied and fails fast otherwise.

use std::collections::HashSet;
use std::str::FromStr;

use sqlx::migrate::Migrator;
use sqlx::postgres::PgPoolOptions;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::{PgPool, SqlitePool};

use crate::storage::StorageError;

pub static SQLITE_MIGRATOR: Migrator = sqlx::migrate!("./migrations/sqlite");
pub static POSTGRES_MIGRATOR: Migrator = sqlx::migrate!("./migrations/postgres");

pub fn is_postgres_url(url: &str) -> bool {
    url.starts_with("postgres://") || url.starts_with("postgresql://")
}

/// Apply pending migrations on an existing SQLite pool.
pub async fn migrate_sqlite_pool(pool: &SqlitePool) -> Result<(), StorageError> {
    SQLITE_MIGRATOR.run(pool).await?;
    Ok(())
}

/// Apply pending migrations on an existing PostgreSQL pool.
pub async fn migrate_postgres_pool(pool: &PgPool) -> Result<(), StorageError> {
    POSTGRES_MIGRATOR.run(pool).await?;
    Ok(())
}

/// Connect to `url` and apply all pending migrations.
pub async fn migrate_database(url: &str) -> Result<(), StorageError> {
    if is_postgres_url(url) {
        let pool = PgPoolOptions::new().max_connections(1).connect(url).await?;
        migrate_postgres_pool(&pool).await
    } else {
        let options = SqliteConnectOptions::from_str(url)?.create_if_missing(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await?;
        migrate_sqlite_pool(&pool).await
    }
}

fn missing_versions(migrator: &Migrator, applied: &[i64]) -> Vec<i64> {
    let applied: HashSet<i64> = applied.iter().copied().collect();
    let mut pending: Vec<i64> = migrator
        .iter()
        .map(|migration| migration.version)
        .filter(|version| !applied.contains(version))
        .collect();
    pending.sort_unstable();
    pending
}

/// Versions known to the embedded SQLite migrator that are not applied yet.
pub async fn pending_sqlite(pool: &SqlitePool) -> Result<Vec<i64>, StorageError> {
    let has_table: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = '_sqlx_migrations'",
    )
    .fetch_one(pool)
    .await?;
    let applied: Vec<i64> = if has_table == 0 {
        Vec::new()
    } else {
        sqlx::query_scalar("SELECT version FROM _sqlx_migrations")
            .fetch_all(pool)
            .await?
    };
    Ok(missing_versions(&SQLITE_MIGRATOR, &applied))
}

/// Versions known to the embedded PostgreSQL migrator that are not applied yet.
pub async fn pending_postgres(pool: &PgPool) -> Result<Vec<i64>, StorageError> {
    let has_table: bool =
        sqlx::query_scalar("SELECT to_regclass('_sqlx_migrations') IS NOT NULL")
            .fetch_one(pool)
            .await?;
    let applied: Vec<i64> = if !has_table {
        Vec::new()
    } else {
        sqlx::query_scalar("SELECT version FROM _sqlx_migrations")
            .fetch_all(pool)
            .await?
    };
    Ok(missing_versions(&POSTGRES_MIGRATOR, &applied))
}
