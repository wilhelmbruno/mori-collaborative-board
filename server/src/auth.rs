//! Authentication boundary.
//!
//! Every auth mechanism resolves a request to a single [`Principal`]. Domain
//! and storage code depend only on the internal user id, never on OIDC types.
//! See `docs/auth/oidc.md` (Auth modes, Testing & CI) and ADR-0008.

use std::sync::Arc;

use axum::async_trait;
use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use axum::http::StatusCode;
use uuid::Uuid;

use crate::app::AppState;
use crate::storage::User;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthMode {
    /// Fixed/synthetic identity for local dev, e2e, and CI. Never for production.
    Dev,
    /// Real OIDC session (not implemented yet).
    Oidc,
}

#[derive(Debug, Clone)]
pub struct Principal {
    pub user_id: Uuid,
    #[allow(dead_code)]
    pub display_name: String,
}

/// Auth configuration held in application state.
#[derive(Debug, Clone)]
pub struct AuthConfig {
    pub mode: AuthMode,
    pub default_user_id: Uuid,
    pub default_user_name: String,
}

const DEV_ISSUER: &str = "dev";

/// Extractor that resolves the request to the authenticated principal.
///
/// Handlers use `CurrentUser(principal)` instead of trusting any client data.
pub struct CurrentUser(pub Principal);

#[async_trait]
impl FromRequestParts<Arc<AppState>> for CurrentUser {
    type Rejection = StatusCode;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        let principal = match state.auth.mode {
            AuthMode::Dev => resolve_dev(state, parts).await?,
            // OIDC is not wired yet; startup refuses this mode.
            AuthMode::Oidc => return Err(StatusCode::UNAUTHORIZED),
        };
        Ok(CurrentUser(principal))
    }
}

/// Dev mode: default dev user, unless the request selects a test identity via
/// the `X-Mori-Test-User` header or `?as=` query parameter. This lets tests
/// simulate multiple distinct users (collaboration/presence) without an IdP.
async fn resolve_dev(state: &Arc<AppState>, parts: &Parts) -> Result<Principal, StatusCode> {
    let test_user = parts
        .headers
        .get("x-mori-test-user")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .or_else(|| query_param(parts.uri.query(), "as"));

    let (user_id, display_name) = match test_user {
        Some(name) => (Uuid::new_v5(&Uuid::NAMESPACE_DNS, name.as_bytes()), name),
        None => (
            state.auth.default_user_id,
            state.auth.default_user_name.clone(),
        ),
    };

    state
        .storage
        .upsert_user(&User {
            id: user_id,
            issuer: DEV_ISSUER.to_string(),
            subject: user_id.to_string(),
            display_name: display_name.clone(),
        })
        .await
        .map_err(|err| {
            tracing::error!(error = %err, "failed to upsert dev user");
            StatusCode::INTERNAL_SERVER_ERROR
        })?;

    Ok(Principal {
        user_id,
        display_name,
    })
}

fn query_param(query: Option<&str>, key: &str) -> Option<String> {
    for pair in query?.split('&') {
        let mut parts = pair.splitn(2, '=');
        if parts.next() == Some(key) {
            let value = parts.next().unwrap_or("");
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::query_param;

    #[test]
    fn parses_query_param() {
        assert_eq!(
            query_param(Some("board=1&as=alice"), "as").as_deref(),
            Some("alice")
        );
        assert_eq!(query_param(Some("as=bob"), "as").as_deref(), Some("bob"));
        assert_eq!(query_param(Some("board=1"), "as"), None);
        assert_eq!(query_param(None, "as"), None);
        assert_eq!(query_param(Some("as="), "as"), None);
    }
}
