//! `mori-db` — inspect the Mori database (SQLite or PostgreSQL).
//!
//! Usage (run from `server/`, or set `MORI_DATABASE_URL`):
//!
//!   cargo run --bin mori-db                 # summary: users, boards, collaborators
//!   cargo run --bin mori-db -- <board-id>   # dump one board's elements/groups JSON
//!
//! The database URL defaults to `sqlite://mori.db` (the same default the server
//! uses). Run the server once first so the schema exists.

use std::env;
use std::process::ExitCode;
use std::str::FromStr;

use chrono::{DateTime, Utc};
use sqlx::postgres::PgPoolOptions;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::{PgPool, Row, SqlitePool};
use uuid::Uuid;

#[tokio::main]
async fn main() -> ExitCode {
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("error: {err}");
            ExitCode::FAILURE
        }
    }
}

async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let url = env::var("MORI_DATABASE_URL").unwrap_or_else(|_| "sqlite://mori.db".to_string());
    let args: Vec<String> = env::args().skip(1).collect();

    if is_postgres(&url) {
        let pool = PgPoolOptions::new()
            .max_connections(1)
            .connect(&url)
            .await
            .map_err(|err| {
                format!(
                    "could not connect to PostgreSQL at {}: {err}",
                    redact_database_url(&url)
                )
            })?;
        match args.first() {
            Some(board_id) => dump_board_pg(&pool, board_id).await?,
            None => summary_pg(&pool).await?,
        }
        return Ok(());
    }

    let options = SqliteConnectOptions::from_str(&url)?.read_only(true);
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .map_err(|err| {
            format!("could not open database at {url}: {err}\n(hint: start the server once to create it)")
        })?;

    match args.first() {
        Some(board_id) => dump_board(&pool, board_id).await?,
        None => summary(&pool).await?,
    }
    Ok(())
}

async fn summary(pool: &SqlitePool) -> Result<(), Box<dyn std::error::Error>> {
    let users = sqlx::query("SELECT id, issuer, display_name FROM users ORDER BY display_name")
        .fetch_all(pool)
        .await?;
    println!("Users ({}):", users.len());
    for row in &users {
        let id: String = row.get("id");
        let issuer: String = row.get("issuer");
        let name: Option<String> = row.get("display_name");
        println!("  {id}  [{issuer}]  {}", name.unwrap_or_default());
    }

    let boards = sqlx::query(
        "SELECT id, owner_id, title, revision, updated_at, snapshot
           FROM boards ORDER BY updated_at DESC",
    )
    .fetch_all(pool)
    .await?;
    println!("\nBoards ({}):", boards.len());
    for row in &boards {
        let id: String = row.get("id");
        let owner: String = row.get("owner_id");
        let title: String = row.get("title");
        let revision: i64 = row.get("revision");
        let updated_at: String = row.get("updated_at");
        let snapshot: String = row.get("snapshot");
        println!(
            "  {id}  \"{title}\"  owner={owner}  rev={revision}  elements={}  updated={updated_at}",
            element_count(&snapshot)
        );
    }

    let collaborators = sqlx::query("SELECT board_id, user_id, role FROM board_collaborators")
        .fetch_all(pool)
        .await?;
    println!("\nCollaborators ({}):", collaborators.len());
    for row in &collaborators {
        let board: String = row.get("board_id");
        let user: String = row.get("user_id");
        let role: String = row.get("role");
        println!("  board={board}  user={user}  role={role}");
    }

    println!("\nTip: `cargo run --bin mori-db -- <board-id>` dumps a board's JSON.");
    Ok(())
}

async fn dump_board(pool: &SqlitePool, board_id: &str) -> Result<(), Box<dyn std::error::Error>> {
    let row = sqlx::query(
        "SELECT id, owner_id, title, revision, updated_at, snapshot FROM boards WHERE id = ?",
    )
    .bind(board_id)
    .fetch_optional(pool)
    .await?;

    let Some(row) = row else {
        eprintln!("no board with id {board_id}");
        return Ok(());
    };

    let snapshot: String = row.get("snapshot");
    let value: serde_json::Value =
        serde_json::from_str(&snapshot).unwrap_or(serde_json::Value::Null);
    print_board(
        &row.get::<String, _>("id"),
        &row.get::<String, _>("owner_id"),
        &row.get::<String, _>("title"),
        row.get::<i64, _>("revision"),
        &row.get::<String, _>("updated_at"),
        &value,
    );
    Ok(())
}

async fn summary_pg(pool: &PgPool) -> Result<(), Box<dyn std::error::Error>> {
    let users = sqlx::query("SELECT id, issuer, display_name FROM users ORDER BY display_name")
        .fetch_all(pool)
        .await?;
    println!("Users ({}):", users.len());
    for row in &users {
        let id: Uuid = row.get("id");
        let issuer: String = row.get("issuer");
        let name: String = row.get("display_name");
        println!("  {id}  [{issuer}]  {name}");
    }

    let boards = sqlx::query(
        "SELECT id, owner_id, title, revision, updated_at, snapshot
           FROM boards ORDER BY updated_at DESC",
    )
    .fetch_all(pool)
    .await?;
    println!("\nBoards ({}):", boards.len());
    for row in &boards {
        let id: Uuid = row.get("id");
        let owner: Uuid = row.get("owner_id");
        let title: String = row.get("title");
        let revision: i64 = row.get("revision");
        let updated_at: DateTime<Utc> = row.get("updated_at");
        let snapshot: serde_json::Value = row.get("snapshot");
        println!(
            "  {id}  \"{title}\"  owner={owner}  rev={revision}  elements={}  updated={}",
            element_count_value(&snapshot),
            updated_at.to_rfc3339()
        );
    }

    let collaborators = sqlx::query("SELECT board_id, user_id, role FROM board_collaborators")
        .fetch_all(pool)
        .await?;
    println!("\nCollaborators ({}):", collaborators.len());
    for row in &collaborators {
        let board: Uuid = row.get("board_id");
        let user: Uuid = row.get("user_id");
        let role: String = row.get("role");
        println!("  board={board}  user={user}  role={role}");
    }

    println!("\nTip: `cargo run --bin mori-db -- <board-id>` dumps a board's JSON.");
    Ok(())
}

async fn dump_board_pg(pool: &PgPool, board_id: &str) -> Result<(), Box<dyn std::error::Error>> {
    let Ok(board_id) = Uuid::parse_str(board_id) else {
        eprintln!("invalid board id: {board_id}");
        return Ok(());
    };
    let row = sqlx::query(
        "SELECT id, owner_id, title, revision, updated_at, snapshot FROM boards WHERE id = $1",
    )
    .bind(board_id)
    .fetch_optional(pool)
    .await?;

    let Some(row) = row else {
        eprintln!("no board with id {board_id}");
        return Ok(());
    };

    let snapshot: serde_json::Value = row.get("snapshot");
    print_board(
        &row.get::<Uuid, _>("id").to_string(),
        &row.get::<Uuid, _>("owner_id").to_string(),
        &row.get::<String, _>("title"),
        row.get::<i64, _>("revision"),
        &row.get::<DateTime<Utc>, _>("updated_at").to_rfc3339(),
        &snapshot,
    );
    Ok(())
}

fn print_board(
    id: &str,
    owner: &str,
    title: &str,
    revision: i64,
    updated_at: &str,
    snapshot: &serde_json::Value,
) {
    println!("Board {id}");
    println!("  title:      {title}");
    println!("  owner:      {owner}");
    println!("  revision:   {revision}");
    println!("  updated_at: {updated_at}");
    println!("  elements:   {}", element_count_value(snapshot));
    println!(
        "\n{}",
        serde_json::to_string_pretty(snapshot).unwrap_or_else(|_| "<invalid JSON>".to_string())
    );
}

fn is_postgres(url: &str) -> bool {
    url.starts_with("postgres://") || url.starts_with("postgresql://")
}

fn redact_database_url(url: &str) -> String {
    match url::Url::parse(url) {
        Ok(mut parsed) => {
            if parsed.password().is_some() {
                let _ = parsed.set_password(Some("***"));
            }
            parsed.to_string()
        }
        Err(_) => url.to_string(),
    }
}

fn element_count(snapshot: &str) -> usize {
    serde_json::from_str::<serde_json::Value>(snapshot)
        .ok()
        .as_ref()
        .map(element_count_value)
        .unwrap_or(0)
}

fn element_count_value(snapshot: &serde_json::Value) -> usize {
    snapshot
        .get("elements")
        .and_then(|elements| elements.as_array())
        .map(Vec::len)
        .unwrap_or(0)
}
