//! HTTP application: REST bootstrap endpoints, WebSocket upgrade, and static
//! file serving.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{Path, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, delete, get, post};
use axum::{Json, Router};
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use tower_http::compression::CompressionLayer;
use tower_http::services::{ServeDir, ServeFile};
use tower_http::trace::TraceLayer;
use uuid::Uuid;

use crate::auth::{
    generate_api_token, hash_api_token, AuthConfig, Credential, CurrentUser, OidcProvider,
    Principal, SessionSigner,
};
use crate::hub::BoardHub;
use crate::invite;
use crate::limits::AgentRateLimiter;
use crate::model::Board;
use crate::oidc;
use crate::storage::{ApiTokenSummary, BoardSummary, Storage};
use crate::ws;

/// Shared application state.
pub struct AppState {
    pub storage: Arc<dyn Storage>,
    pub hub: Arc<dyn BoardHub>,
    /// Set on SIGTERM: readiness fails and new WebSocket upgrades are refused
    /// while existing connections drain.
    pub draining: Arc<AtomicBool>,
    pub auth: AuthConfig,
    /// Present when `MORI_AUTH_MODE=oidc`; provider discovered at startup.
    pub oidc: Option<Arc<OidcProvider>>,
    /// Public base URL for absolute links (falls back to the request host).
    pub public_url: Option<String>,
    /// Signs invitation tokens (domain-separated from session cookies).
    pub invite_signer: SessionSigner,
    /// Broadcasts shutdown so open WebSockets can close cleanly.
    pub shutdown: tokio::sync::watch::Sender<bool>,
    /// Per-API-token edit throttle (agents only).
    pub agent_limiter: AgentRateLimiter,
}

/// Build the router.
pub fn router(state: Arc<AppState>, static_dir: &str) -> Router {
    let index = format!("{static_dir}/index.html");
    // `fallback` (not `not_found_service`) keeps SPA deep links at HTTP 200.
    let serve_dir = ServeDir::new(static_dir).fallback(ServeFile::new(index));

    Router::new()
        .route("/healthz", get(healthz))
        .route("/readyz", get(readyz))
        .route("/auth/login", get(oidc::login))
        .route("/auth/callback", get(oidc::callback))
        .route("/auth/logout", get(oidc::logout))
        .route("/api/boards", get(list_boards).post(create_board))
        .route(
            "/api/boards/{id}",
            get(get_board).patch(rename_board).delete(delete_board),
        )
        .route(
            "/api/boards/{id}/invites",
            post(create_invite).delete(revoke_invites),
        )
        .route("/api/invites/accept", post(accept_invite))
        .route("/api/tokens", get(list_tokens).post(create_token))
        .route("/api/tokens/{id}", delete(revoke_token))
        .route("/api/me", get(me))
        .route("/api/{*path}", any(not_found))
        .route("/auth/{*path}", any(not_found))
        .route("/ws", get(ws_handler))
        .fallback_service(serve_dir)
        .layer(TraceLayer::new_for_http())
        .layer(CompressionLayer::new())
        .layer(middleware::from_fn(security_headers))
        .with_state(state)
}

const CONTENT_SECURITY_POLICY: &str = "default-src 'self'; base-uri 'self'; object-src 'none'; \
    frame-ancestors 'none'; form-action 'self'; connect-src 'self' ws: wss:; \
    img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self'; \
    script-src 'self'";

async fn security_headers(request: Request, next: Next) -> Response {
    let path = request.uri().path().to_owned();
    let mut response = next.run(request).await;
    let ok = response.status() == StatusCode::OK;
    let headers = response.headers_mut();

    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        HeaderName::from_static("referrer-policy"),
        HeaderValue::from_static("strict-origin-when-cross-origin"),
    );
    headers.insert(
        HeaderName::from_static("content-security-policy"),
        HeaderValue::from_static(CONTENT_SECURITY_POLICY),
    );

    let cache = if ok && path.starts_with("/assets/") {
        "public, max-age=31536000, immutable"
    } else if path.starts_with("/api") || path.starts_with("/auth") || path.starts_with("/ws") {
        "no-store"
    } else {
        "no-cache"
    };
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));

    response
}

async fn healthz() -> &'static str {
    "ok"
}

fn readiness_status(draining: bool, storage_ok: bool, hub_ok: bool) -> StatusCode {
    if draining || !storage_ok || !hub_ok {
        StatusCode::SERVICE_UNAVAILABLE
    } else {
        StatusCode::OK
    }
}

async fn readyz(State(state): State<Arc<AppState>>) -> StatusCode {
    let draining = state.draining.load(Ordering::SeqCst);
    if draining {
        tracing::debug!("readiness check while draining");
        return StatusCode::SERVICE_UNAVAILABLE;
    }
    let storage_ok = match state.storage.health().await {
        Ok(()) => true,
        Err(err) => {
            tracing::warn!(error = %err, "readiness storage check failed");
            false
        }
    };
    let hub_ok = match state.hub.health().await {
        Ok(()) => true,
        Err(err) => {
            tracing::warn!(error = %err, "readiness hub check failed");
            false
        }
    };
    readiness_status(false, storage_ok, hub_ok)
}

async fn not_found() -> (StatusCode, &'static str) {
    (StatusCode::NOT_FOUND, "not found")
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

#[derive(Deserialize)]
struct RenameBoard {
    #[serde(default)]
    title: Option<String>,
}

type ApiError = (StatusCode, String);

/// Trim a user-supplied title, falling back to `Untitled` when empty and
/// capping the length so list responses stay small.
fn normalize_title(title: Option<String>) -> String {
    title
        .map(|title| title.trim().to_string())
        .filter(|title| !title.is_empty())
        .map(|title| title.chars().take(200).collect())
        .unwrap_or_else(|| "Untitled".to_string())
}

fn internal<E: std::fmt::Display>(err: E) -> ApiError {
    (StatusCode::INTERNAL_SERVER_ERROR, err.to_string())
}

/// Token management and invitation management require a browser session; an
/// API token must not be able to mint more tokens or invites.
fn require_session(principal: &Principal) -> Result<(), ApiError> {
    if principal.credential == Credential::Session {
        Ok(())
    } else {
        Err((
            StatusCode::FORBIDDEN,
            "this action requires a browser session".to_string(),
        ))
    }
}

/// A board-scoped token may only touch its own board.
fn ensure_board_scope(principal: &Principal, board_id: Uuid) -> Result<(), ApiError> {
    match principal.board_scope {
        Some(scope) if scope != board_id => Err((
            StatusCode::FORBIDDEN,
            "this API token is scoped to another board".to_string(),
        )),
        _ => Ok(()),
    }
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
    let mut boards = state
        .storage
        .list_boards(principal.user_id)
        .await
        .map_err(internal)?;
    if let Some(scope) = principal.board_scope {
        boards.retain(|board| board.id == scope);
    }
    Ok(Json(boards))
}

async fn create_board(
    State(state): State<Arc<AppState>>,
    CurrentUser(principal): CurrentUser,
    Json(body): Json<CreateBoard>,
) -> Result<Json<Board>, ApiError> {
    if principal.board_scope.is_some() {
        return Err((
            StatusCode::FORBIDDEN,
            "a board-scoped API token cannot create boards".to_string(),
        ));
    }
    let title = normalize_title(body.title);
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
    ensure_board_scope(&principal, board_id)?;
    match state.storage.get_board(board_id, principal.user_id).await {
        Ok(Some(stored)) => Ok(Json(stored.board)),
        Ok(None) => Err((StatusCode::NOT_FOUND, "board not found".to_string())),
        Err(err) => Err(internal(err)),
    }
}

async fn rename_board(
    State(state): State<Arc<AppState>>,
    CurrentUser(principal): CurrentUser,
    Path(id): Path<String>,
    Json(body): Json<RenameBoard>,
) -> Result<Json<Board>, ApiError> {
    if principal.board_scope.is_some() {
        return Err((
            StatusCode::FORBIDDEN,
            "a board-scoped API token cannot rename boards".to_string(),
        ));
    }
    let board_id = Uuid::parse_str(&id)
        .map_err(|_| (StatusCode::BAD_REQUEST, "invalid board id".to_string()))?;
    let title = normalize_title(body.title);
    let renamed = state
        .storage
        .rename_board(board_id, principal.user_id, &title)
        .await
        .map_err(internal)?;
    if !renamed {
        return Err((StatusCode::NOT_FOUND, "board not found".to_string()));
    }
    match state.storage.get_board(board_id, principal.user_id).await {
        Ok(Some(stored)) => Ok(Json(stored.board)),
        Ok(None) => Err((StatusCode::NOT_FOUND, "board not found".to_string())),
        Err(err) => Err(internal(err)),
    }
}

/// Delete a board the current user owns. API tokens (agents) may not delete
/// boards, and an open board's room is closed with a reason so clients go home
/// instead of reconnecting.
async fn delete_board(
    State(state): State<Arc<AppState>>,
    CurrentUser(principal): CurrentUser,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    if principal.credential == Credential::ApiToken || principal.board_scope.is_some() {
        return Err((
            StatusCode::FORBIDDEN,
            "API tokens cannot delete boards".to_string(),
        ));
    }
    let board_id = parse_board_id(&id)?;
    require_owner(&state, board_id, principal.user_id).await?;

    let deleted = state
        .hub
        .delete_board(board_id, principal.user_id)
        .await
        .map_err(internal)?;
    if !deleted {
        return Err((StatusCode::NOT_FOUND, "board not found".to_string()));
    }
    Ok(StatusCode::NO_CONTENT)
}

/* ------------------------------ Invitations ------------------------------ */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InviteLinkResponse {
    url: String,
    token: String,
    expires_at: DateTime<Utc>,
}

#[derive(Deserialize)]
struct AcceptInvite {
    token: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AcceptInviteResponse {
    board_id: Uuid,
    role: String,
}

fn parse_board_id(id: &str) -> Result<Uuid, ApiError> {
    Uuid::parse_str(id).map_err(|_| (StatusCode::BAD_REQUEST, "invalid board id".to_string()))
}

/// Require that `user_id` is the owner of an existing board.
async fn require_owner(state: &AppState, board_id: Uuid, user_id: Uuid) -> Result<(), ApiError> {
    // Distinguish "no access" (404) from "access but not owner" (403).
    let stored = state
        .storage
        .get_board(board_id, user_id)
        .await
        .map_err(internal)?;
    if stored.is_none() {
        return Err((StatusCode::NOT_FOUND, "board not found".to_string()));
    }
    let owner = state
        .storage
        .board_owner(board_id)
        .await
        .map_err(internal)?;
    if owner != Some(user_id) {
        return Err((
            StatusCode::FORBIDDEN,
            "only the board owner can do that".to_string(),
        ));
    }
    Ok(())
}

/// Absolute base URL for links, preferring configuration over request headers.
fn public_base(state: &AppState, headers: &HeaderMap) -> String {
    if let Some(url) = state.public_url.as_deref() {
        return url.trim_end_matches('/').to_string();
    }
    let host = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(header::HOST))
        .and_then(|value| value.to_str().ok())
        .unwrap_or("localhost:3000");
    let proto = headers
        .get("x-forwarded-proto")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("http");
    format!("{proto}://{host}")
}

async fn create_invite(
    State(state): State<Arc<AppState>>,
    CurrentUser(principal): CurrentUser,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<InviteLinkResponse>, ApiError> {
    require_session(&principal)?;
    let board_id = parse_board_id(&id)?;
    require_owner(&state, board_id, principal.user_id).await?;

    let epoch = state
        .storage
        .invite_epoch(board_id)
        .await
        .map_err(internal)?;
    let (token, payload) = invite::mint(
        &state.invite_signer,
        board_id,
        invite::ROLE_COLLABORATOR,
        epoch,
    );
    let expires_at = DateTime::<Utc>::from_timestamp(payload.exp, 0).unwrap_or_else(Utc::now);
    let url = format!("{}/invite/{token}", public_base(&state, &headers));
    Ok(Json(InviteLinkResponse {
        url,
        token,
        expires_at,
    }))
}

async fn revoke_invites(
    State(state): State<Arc<AppState>>,
    CurrentUser(principal): CurrentUser,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    require_session(&principal)?;
    let board_id = parse_board_id(&id)?;
    require_owner(&state, board_id, principal.user_id).await?;
    let epoch = state
        .storage
        .bump_invite_epoch(board_id)
        .await
        .map_err(internal)?;
    tracing::info!(%board_id, epoch, "invite links revoked");
    Ok(StatusCode::NO_CONTENT)
}

async fn accept_invite(
    State(state): State<Arc<AppState>>,
    CurrentUser(principal): CurrentUser,
    Json(body): Json<AcceptInvite>,
) -> Result<Json<AcceptInviteResponse>, ApiError> {
    require_session(&principal)?;
    let now = Utc::now().timestamp();
    let payload = invite::verify(&state.invite_signer, &body.token, now).ok_or((
        StatusCode::BAD_REQUEST,
        "invalid or expired invite link".to_string(),
    ))?;
    if payload.role != invite::ROLE_COLLABORATOR {
        return Err((
            StatusCode::BAD_REQUEST,
            "unsupported invite role".to_string(),
        ));
    }

    let owner = state
        .storage
        .board_owner(payload.board_id)
        .await
        .map_err(internal)?;
    let Some(owner) = owner else {
        return Err((StatusCode::NOT_FOUND, "board not found".to_string()));
    };

    let epoch = state
        .storage
        .invite_epoch(payload.board_id)
        .await
        .map_err(internal)?;
    if payload.epoch != epoch {
        return Err((
            StatusCode::BAD_REQUEST,
            "invite link has been revoked".to_string(),
        ));
    }

    // An owner following their own link is a no-op.
    if owner == principal.user_id {
        return Ok(Json(AcceptInviteResponse {
            board_id: payload.board_id,
            role: "owner".to_string(),
        }));
    }

    state
        .storage
        .add_collaborator(payload.board_id, principal.user_id, &payload.role)
        .await
        .map_err(internal)?;
    tracing::info!(
        board_id = %payload.board_id,
        user_id = %principal.user_id,
        "invite accepted"
    );
    Ok(Json(AcceptInviteResponse {
        board_id: payload.board_id,
        role: payload.role,
    }))
}

/* ------------------------------- API tokens ------------------------------ */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateTokenRequest {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    board_id: Option<Uuid>,
    /// 0 = never expires; omitted = 30 days.
    #[serde(default)]
    expires_in_days: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CreatedTokenResponse {
    id: Uuid,
    name: String,
    prefix: String,
    board_id: Option<Uuid>,
    created_at: DateTime<Utc>,
    expires_at: Option<DateTime<Utc>>,
    /// The plaintext token. Returned exactly once, at creation.
    token: String,
}

async fn list_tokens(
    State(state): State<Arc<AppState>>,
    CurrentUser(principal): CurrentUser,
) -> Result<Json<Vec<ApiTokenSummary>>, ApiError> {
    require_session(&principal)?;
    let tokens = state
        .storage
        .list_api_tokens(principal.user_id)
        .await
        .map_err(internal)?;
    Ok(Json(tokens))
}

async fn create_token(
    State(state): State<Arc<AppState>>,
    CurrentUser(principal): CurrentUser,
    Json(body): Json<CreateTokenRequest>,
) -> Result<Json<CreatedTokenResponse>, ApiError> {
    require_session(&principal)?;

    if let Some(board_id) = body.board_id {
        let stored = state
            .storage
            .get_board(board_id, principal.user_id)
            .await
            .map_err(internal)?;
        if stored.is_none() {
            return Err((StatusCode::NOT_FOUND, "board not found".to_string()));
        }
    }

    let expires_at = match body.expires_in_days {
        Some(0) => None,
        Some(days) if (1..=3650).contains(&days) => Some(Utc::now() + Duration::days(days)),
        Some(_) => {
            return Err((
                StatusCode::BAD_REQUEST,
                "expiresInDays must be 0 (never) or between 1 and 3650".to_string(),
            ))
        }
        None => Some(Utc::now() + Duration::days(30)),
    };

    let name = body
        .name
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "Agent token".to_string());

    let token = generate_api_token();
    let hash = hash_api_token(&token);
    let prefix: String = token.chars().take(20).collect();
    let summary = state
        .storage
        .create_api_token(
            principal.user_id,
            &name,
            &hash,
            &prefix,
            body.board_id,
            expires_at,
        )
        .await
        .map_err(internal)?;

    tracing::info!(token_id = %summary.id, board_id = ?summary.board_id, "API token created");
    Ok(Json(CreatedTokenResponse {
        id: summary.id,
        name: summary.name,
        prefix: summary.prefix,
        board_id: summary.board_id,
        created_at: summary.created_at,
        expires_at: summary.expires_at,
        token,
    }))
}

async fn revoke_token(
    State(state): State<Arc<AppState>>,
    CurrentUser(principal): CurrentUser,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    require_session(&principal)?;
    let token_id = Uuid::parse_str(&id)
        .map_err(|_| (StatusCode::BAD_REQUEST, "invalid token id".to_string()))?;
    let revoked = state
        .storage
        .revoke_api_token(token_id, principal.user_id)
        .await
        .map_err(internal)?;
    if revoked {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err((StatusCode::NOT_FOUND, "token not found".to_string()))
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
    if let Err((status, message)) = ensure_board_scope(&principal, board_id) {
        return (status, message).into_response();
    }
    if state.draining.load(Ordering::SeqCst) {
        return (StatusCode::SERVICE_UNAVAILABLE, "server is draining").into_response();
    }
    if let Err(err) = state.hub.health().await {
        tracing::warn!(error = %err, "refusing WebSocket while board hub is unhealthy");
        return (StatusCode::SERVICE_UNAVAILABLE, "board hub unavailable").into_response();
    }
    let shutdown = state.shutdown.subscribe();
    ws.on_upgrade(move |socket| ws::handle_socket(socket, board_id, principal, state, shutdown))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn readiness_requires_storage_hub_and_not_draining() {
        assert_eq!(readiness_status(false, true, true), StatusCode::OK);
        assert_eq!(
            readiness_status(true, true, true),
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(
            readiness_status(false, false, true),
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(
            readiness_status(false, true, false),
            StatusCode::SERVICE_UNAVAILABLE
        );
    }
}
