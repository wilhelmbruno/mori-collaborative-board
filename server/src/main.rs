//! Binary entrypoint.

use std::env;
use std::sync::Arc;

use tokio::net::TcpListener;
use uuid::Uuid;

use mori_server::app::{self, AppState};
use mori_server::auth::{discover, AuthConfig, AuthMode, OidcConfig, SessionSigner};
use mori_server::hub::{BoardHub, LocalBoardHub};
use mori_server::limits::{AgentLimits, AgentRateLimiter};
use mori_server::pg_storage::PostgresStorage;
use mori_server::storage::{SqliteStorage, Storage, User};

/// Default fixed identity for the dev auth mode.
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
    let mut args = env::args().skip(1);
    match args.next().as_deref() {
        Some("migrate") => {
            if args.next().is_some() {
                eprintln!("usage: mori-server [migrate]");
                std::process::exit(2);
            }
            mori_server::migrations::migrate_database(&database_url).await?;
            tracing::info!(
                database = %redact_database_url(&database_url),
                "database migrations applied"
            );
            return Ok(());
        }
        Some(other) => {
            eprintln!("unknown command '{other}' (supported: migrate)");
            std::process::exit(2);
        }
        None => {}
    }

    let auth_mode = match env::var("MORI_AUTH_MODE")
        .unwrap_or_else(|_| "dev".to_string())
        .to_ascii_lowercase()
        .as_str()
    {
        "dev" => AuthMode::Dev,
        "oidc" => AuthMode::Oidc,
        other => {
            eprintln!("unknown MORI_AUTH_MODE '{other}' (expected 'dev' or 'oidc')");
            std::process::exit(2);
        }
    };

    if auth_mode == AuthMode::Dev {
        if env::var("MORI_ENV")
            .unwrap_or_default()
            .eq_ignore_ascii_case("production")
        {
            eprintln!("refusing to start with dev auth while MORI_ENV=production (use 'oidc')");
            std::process::exit(2);
        }
        tracing::warn!("authentication is in DEV mode — do not use in production");
    }

    let static_dir = env::var("MORI_STATIC_DIR").unwrap_or_else(|_| "../client/dist".to_string());

    // In OIDC mode, discover and validate the provider before serving.
    let oidc = if auth_mode == AuthMode::Oidc {
        let config = match OidcConfig::from_env() {
            Ok(config) => config,
            Err(err) => {
                eprintln!("OIDC configuration error: {err}");
                std::process::exit(2);
            }
        };
        match discover(config).await {
            Ok(provider) => {
                tracing::info!(
                    issuer = %provider.metadata.issuer,
                    authorization_endpoint = %provider.metadata.authorization_endpoint,
                    public_url = %provider.config.public_url,
                    "OIDC provider discovered"
                );
                Some(Arc::new(provider))
            }
            Err(err) => {
                eprintln!("OIDC discovery failed: {err}");
                std::process::exit(2);
            }
        }
    } else {
        None
    };

    let default_user_id = env::var("MORI_DEV_USER_ID")
        .ok()
        .and_then(|s| Uuid::parse_str(&s).ok())
        .unwrap_or_else(|| Uuid::parse_str(DEFAULT_DEV_USER).expect("valid default uuid"));
    let default_user_name =
        env::var("MORI_DEV_USER_NAME").unwrap_or_else(|_| "Dev User".to_string());

    let (shutdown_tx, _) = tokio::sync::watch::channel(false);

    let storage: Arc<dyn Storage> = if is_postgres(&database_url) {
        tracing::info!(database = %redact_database_url(&database_url), "using PostgreSQL storage");
        match PostgresStorage::connect(&database_url).await {
            Ok(storage) => Arc::new(storage),
            Err(err) => {
                eprintln!("{err}");
                return Err(err.into());
            }
        }
    } else {
        tracing::info!(database = %database_url, "using SQLite storage");
        match SqliteStorage::connect(&database_url).await {
            Ok(storage) => Arc::new(storage),
            Err(err) => {
                eprintln!("{err}");
                return Err(err.into());
            }
        }
    };

    // Agent throttling: edits per second per API token, with a burst. 0 disables.
    let agent_per_second = env::var("MORI_AGENT_EDITS_PER_SEC")
        .ok()
        .and_then(|value| value.trim().parse::<f64>().ok())
        .unwrap_or(20.0);
    let agent_burst = env::var("MORI_AGENT_EDIT_BURST")
        .ok()
        .and_then(|value| value.trim().parse::<f64>().ok())
        .unwrap_or(40.0);
    let agent_limits = AgentLimits::new(agent_per_second, agent_burst);
    if agent_limits.is_enabled() {
        tracing::info!(
            per_second = agent_limits.per_second,
            burst = agent_limits.burst,
            "agent edit rate limiting enabled"
        );
    } else {
        tracing::warn!("agent edit rate limiting is disabled (MORI_AGENT_EDITS_PER_SEC=0)");
    }

    // Audit retention: prune rows older than this on startup and every six hours.
    // 0 keeps audit rows forever.
    let audit_retention_days = env::var("MORI_AUDIT_RETENTION_DAYS")
        .ok()
        .and_then(|value| value.trim().parse::<i64>().ok())
        .unwrap_or(90);
    if audit_retention_days > 0 {
        let prune_storage = storage.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(tokio::time::Duration::from_secs(6 * 60 * 60));
            loop {
                ticker.tick().await;
                let cutoff = chrono::Utc::now() - chrono::Duration::days(audit_retention_days);
                match prune_storage.prune_board_edits(cutoff).await {
                    Ok(0) => {}
                    Ok(count) => tracing::info!(count, "pruned expired audit rows"),
                    Err(err) => tracing::warn!(error = %err, "audit prune failed"),
                }
            }
        });
    }
    if auth_mode == AuthMode::Dev {
        storage
            .upsert_user(&User {
                id: default_user_id,
                issuer: "dev".to_string(),
                subject: default_user_id.to_string(),
                display_name: default_user_name.clone(),
            })
            .await?;
    }

    let hub: Arc<dyn BoardHub> = Arc::new(LocalBoardHub::new(storage.clone()));
    let state = Arc::new(AppState {
        storage,
        hub,
        auth: AuthConfig {
            mode: auth_mode,
            default_user_id,
            default_user_name,
        },
        oidc,
        public_url: env::var("MORI_PUBLIC_URL").ok(),
        invite_signer: invite_signer(),
        shutdown: shutdown_tx.clone(),
        agent_limiter: AgentRateLimiter::new(agent_limits),
    });

    let app = app::router(state, &static_dir);

    let bind = env::var("MORI_BIND").unwrap_or_else(|_| "0.0.0.0:3000".to_string());
    let listener = TcpListener::bind(&bind).await?;
    tracing::info!(%bind, "mori server listening");

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal(shutdown_tx))
        .await?;
    Ok(())
}

/// Wait for SIGINT/SIGTERM, then notify open WebSockets to close.
async fn shutdown_signal(shutdown: tokio::sync::watch::Sender<bool>) {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }

    tracing::info!("shutdown signal received; draining connections");
    let _ = shutdown.send(true);
}

fn is_postgres(url: &str) -> bool {
    url.starts_with("postgres://") || url.starts_with("postgresql://")
}

/// Avoid logging database credentials.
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

/// Invitation tokens use a key domain-separated from session cookies.
fn invite_signer() -> SessionSigner {
    let secret = match env::var("MORI_SESSION_SECRET") {
        Ok(secret) => secret,
        Err(_) => {
            let generated = Uuid::new_v4().to_string();
            tracing::warn!(
                "MORI_SESSION_SECRET not set; invite links use an ephemeral key and will not survive a restart"
            );
            generated
        }
    };
    SessionSigner::new(&format!("{secret}:mori-invite"))
}
