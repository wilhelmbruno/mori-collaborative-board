//! Binary entrypoint.

use std::env;
use std::sync::Arc;

use tokio::net::TcpListener;
use uuid::Uuid;

use mori_server::app::{self, AppState};
use mori_server::rooms::Rooms;
use mori_server::storage::{SqliteStorage, Storage, User};

/// Default fixed identity for the dev auth stub.
const DEFAULT_DEV_USER: &str = "00000000-0000-0000-0000-000000000001";

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,mori_server=debug".into()),
        )
        .init();

    let database_url =
        env::var("MORI_DATABASE_URL").unwrap_or_else(|_| "sqlite://mori.db".to_string());
    let static_dir = env::var("MORI_STATIC_DIR").unwrap_or_else(|_| "../client/dist".to_string());
    let dev_user = env::var("MORI_DEV_USER_ID")
        .ok()
        .and_then(|s| Uuid::parse_str(&s).ok())
        .unwrap_or_else(|| Uuid::parse_str(DEFAULT_DEV_USER).expect("valid default uuid"));
    let dev_user_name = env::var("MORI_DEV_USER_NAME").unwrap_or_else(|_| "Dev User".to_string());

    let storage = SqliteStorage::connect(&database_url).await?;
    storage
        .upsert_user(&User {
            id: dev_user,
            issuer: "dev".to_string(),
            subject: dev_user.to_string(),
            display_name: dev_user_name.clone(),
        })
        .await?;

    let state = Arc::new(AppState {
        storage: Arc::new(storage),
        rooms: Rooms::default(),
        dev_user,
        dev_user_name,
    });

    let app = app::router(state, &static_dir);

    let bind = env::var("MORI_BIND").unwrap_or_else(|_| "0.0.0.0:3000".to_string());
    let listener = TcpListener::bind(&bind).await?;
    tracing::info!(%bind, database = %database_url, "mori server listening");

    axum::serve(listener, app).await?;
    Ok(())
}
