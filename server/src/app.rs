//! HTTP application: REST bootstrap endpoints, WebSocket upgrade, and static
//! file serving.

use std::sync::Arc;

use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use tower_http::services::{ServeDir, ServeFile};
use tower_http::trace::TraceLayer;
use uuid::Uuid;

use crate::auth::{AuthConfig, CurrentUser, OidcProvider};
use crate::model::Board;
use crate::oidc;
use crate::rooms::Rooms;
use crate::storage::{BoardSummary, Storage};
use crate::ws;

/// Shared application state.
pub struct AppState {
    pub storage: Arc<dyn Storage>,
    pub rooms: Rooms,
    pub auth: AuthConfig,
    /// Present when `MORI_AUTH_MODE=oidc`; provider discovered at startup.
    pub oidc: Option<Arc<OidcProvider>>,
}

/// Build the router.
pub fn router(state: Arc<AppState>, static_dir: &str) -> Router {
    let index = format!("{static_dir}/index.html");
    let serve_dir = ServeDir::new(static_dir).not_found_service(ServeFile::new(index));

    Router::new()
        .route("/healthz", get(healthz))
        .route("/auth/login", get(oidc::login))
        .route("/auth/callback", get(oidc::callback))
        .route("/auth/logout", get(oidc::logout))
        .route("/api/boards", get(list_boards).post(create_board))
        .route("/api/boards/:id", get(get_board))
        .route("/api/me", get(me))
        .route("/ws", get(ws_handler))
        .fallback_service(serve_dir)
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

async fn healthz() -> &'static str {
    "ok"
}

#[derive(Deserialize)]
struct WsQuery {
    board: String,
}

#[derive(Deserialize)]
struct CreateBoard {
    #[serde(default)]
    title: Option<String>,
}

type ApiError = (StatusCode, String);

fn internal<E: std::fmt::Display>(err: E) -> ApiError {
    (StatusCode::INTERNAL_SERVER_ERROR, err.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MeResponse {
    id: Uuid,
    display_name: String,
    auth_mode: &'static str,
}

/// Identity of the current session/user; lets the SPA know whether it is in
/// `dev` or `oidc` mode (e.g. to show a sign-out affordance).
async fn me(
    State(state): State<Arc<AppState>>,
    CurrentUser(principal): CurrentUser,
) -> Json<MeResponse> {
    Json(MeResponse {
        id: principal.user_id,
        display_name: principal.display_name,
        auth_mode: match state.auth.mode {
            crate::auth::AuthMode::Dev => "dev",
            crate::auth::AuthMode::Oidc => "oidc",
        },
    })
}

async fn list_boards(
    State(state): State<Arc<AppState>>,
    CurrentUser(principal): CurrentUser,
) -> Result<Json<Vec<BoardSummary>>, ApiError> {
    let boards = state
        .storage
        .list_boards(principal.user_id)
        .await
        .map_err(internal)?;
    Ok(Json(boards))
}

async fn create_board(
    State(state): State<Arc<AppState>>,
    CurrentUser(principal): CurrentUser,
    Json(body): Json<CreateBoard>,
) -> Result<Json<Board>, ApiError> {
    let title = body.title.unwrap_or_else(|| "Untitled".to_string());
    let board = state
        .storage
        .create_board(principal.user_id, &title)
        .await
        .map_err(internal)?;
    Ok(Json(board))
}

async fn get_board(
    State(state): State<Arc<AppState>>,
    CurrentUser(principal): CurrentUser,
    Path(id): Path<String>,
) -> Result<Json<Board>, ApiError> {
    let board_id = Uuid::parse_str(&id)
        .map_err(|_| (StatusCode::BAD_REQUEST, "invalid board id".to_string()))?;
    match state.storage.get_board(board_id, principal.user_id).await {
        Ok(Some(stored)) => Ok(Json(stored.board)),
        Ok(None) => Err((StatusCode::NOT_FOUND, "board not found".to_string())),
        Err(err) => Err(internal(err)),
    }
}

async fn ws_handler(
    State(state): State<Arc<AppState>>,
    CurrentUser(principal): CurrentUser,
    Query(query): Query<WsQuery>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    let board_id = match Uuid::parse_str(&query.board) {
        Ok(id) => id,
        Err(_) => return (StatusCode::BAD_REQUEST, "invalid board id").into_response(),
    };
    ws.on_upgrade(move |socket| ws::handle_socket(socket, board_id, principal.user_id, state))
}
