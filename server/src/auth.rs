//! Authentication boundary.
//!
//! Every auth mechanism resolves a request to a single [`Principal`]. Domain
//! and storage code depend only on the internal user id, never on OIDC types.
//! See `docs/auth/oidc.md` (Auth modes, Testing & CI) and ADR-0008.
//!
//! This module currently implements:
//! - the `dev` auth mode (fixed user, with an optional per-request test identity),
//! - OIDC configuration + discovery (validated at startup),
//! - a signed session-cookie helper.
//!
//! The OIDC login/callback/session flow is the next increment.

use std::sync::Arc;

use axum::async_trait;
use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use axum::http::{header, HeaderMap, StatusCode};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::Utc;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::app::AppState;
use crate::storage::User;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthMode {
    /// Fixed/synthetic identity for local dev, e2e, and CI. Never for production.
    Dev,
    /// Real OIDC session.
    Oidc,
}

/// How the current request proved its identity.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Credential {
    /// Browser session cookie (OIDC) or the fixed dev identity.
    Session,
    /// User-scoped API token (agents, scripts, the MCP adapter).
    ApiToken,
}

#[derive(Debug, Clone)]
pub struct Principal {
    pub user_id: Uuid,
    pub display_name: String,
    pub credential: Credential,
    /// A board-scoped API token may only touch this board.
    pub board_scope: Option<Uuid>,
    /// The API token row that authenticated this principal, when applicable.
    /// Recorded on every audited edit so a token's writes are attributable even
    /// after the token is revoked.
    pub token_id: Option<Uuid>,
}

/// Auth configuration held in application state.
#[derive(Debug, Clone)]
pub struct AuthConfig {
    pub mode: AuthMode,
    pub default_user_id: Uuid,
    pub default_user_name: String,
}

const DEV_ISSUER: &str = "dev";

/// Session cookie name (signed with `SessionSigner`).
pub const SESSION_COOKIE: &str = "mori_session";
/// Short-lived cookie holding the OIDC login request state (state/nonce/PKCE).
pub const OIDC_STATE_COOKIE: &str = "mori_oidc_state";

/// Read a cookie value from request headers.
pub fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    let raw = headers.get(axum::http::header::COOKIE)?.to_str().ok()?;
    for part in raw.split(';') {
        let mut kv = part.trim().splitn(2, '=');
        if kv.next() == Some(name) {
            return Some(kv.next().unwrap_or("").to_string());
        }
    }
    None
}

/// Build a `Set-Cookie` value. `max_age = Some(0)` clears the cookie.
pub fn build_cookie(
    name: &str,
    value: &str,
    max_age: Option<i64>,
    path: &str,
    secure: bool,
) -> String {
    let mut cookie = format!("{name}={value}; Path={path}; HttpOnly; SameSite=Lax");
    if let Some(age) = max_age {
        cookie.push_str(&format!("; Max-Age={age}"));
    }
    if secure {
        cookie.push_str("; Secure");
    }
    cookie
}

/// Extractor that resolves the request to the authenticated principal.
pub struct CurrentUser(pub Principal);

#[async_trait]
impl FromRequestParts<Arc<AppState>> for CurrentUser {
    type Rejection = StatusCode;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        if let Some(token) = bearer_token(&parts.headers) {
            return resolve_api_token(state, &token).await.map(CurrentUser);
        }

        let principal = match state.auth.mode {
            AuthMode::Dev => resolve_dev(state, parts).await?,
            AuthMode::Oidc => {
                let provider = state
                    .oidc
                    .as_ref()
                    .ok_or(StatusCode::INTERNAL_SERVER_ERROR)?;
                let token =
                    cookie_value(&parts.headers, SESSION_COOKIE).ok_or(StatusCode::UNAUTHORIZED)?;
                let payload = provider
                    .session
                    .verify(&token)
                    .ok_or(StatusCode::UNAUTHORIZED)?;

                // A session can outlive its users row (DB reset/restore). Recreate it
                // lazily when the session carries a stable provider identity.
                let exists = state
                    .storage
                    .user_exists(payload.user_id)
                    .await
                    .map_err(|err| {
                        tracing::error!(error = %err, "failed to check session user");
                        StatusCode::INTERNAL_SERVER_ERROR
                    })?;
                if !exists {
                    let (Some(issuer), Some(subject)) =
                        (payload.issuer.as_deref(), payload.subject.as_deref())
                    else {
                        // Older sessions predate issuer/subject; force a fresh login.
                        return Err(StatusCode::UNAUTHORIZED);
                    };
                    state
                        .storage
                        .upsert_user(&User {
                            id: payload.user_id,
                            issuer: issuer.to_string(),
                            subject: subject.to_string(),
                            display_name: payload.display_name.clone(),
                        })
                        .await
                        .map_err(|err| {
                            tracing::error!(error = %err, "failed to recreate session user");
                            StatusCode::INTERNAL_SERVER_ERROR
                        })?;
                }

                Principal {
                    user_id: payload.user_id,
                    display_name: payload.display_name,
                    credential: Credential::Session,
                    board_scope: None,
                    token_id: None,
                }
            }
        };
        Ok(CurrentUser(principal))
    }
}

/// Generate a new user-scoped API token. The secret is only returned at creation.
pub fn generate_api_token() -> String {
    let mut bytes = Vec::with_capacity(32);
    bytes.extend_from_slice(Uuid::new_v4().as_bytes());
    bytes.extend_from_slice(Uuid::new_v4().as_bytes());
    format!("mori_pat_{}", URL_SAFE_NO_PAD.encode(bytes))
}

/// Hash a token for storage/lookup (the plaintext is never stored).
pub fn hash_api_token(token: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(token.as_bytes()))
}

fn bearer_token(headers: &HeaderMap) -> Option<String> {
    let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let (scheme, token) = value.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = token.trim();
    (!token.is_empty()).then(|| token.to_string())
}

async fn resolve_api_token(state: &Arc<AppState>, token: &str) -> Result<Principal, StatusCode> {
    let hash = hash_api_token(token);
    let record = state
        .storage
        .find_api_token(&hash)
        .await
        .map_err(|err| {
            tracing::error!(error = %err, "failed to resolve API token");
            StatusCode::INTERNAL_SERVER_ERROR
        })?
        .ok_or(StatusCode::UNAUTHORIZED)?;

    if let Some(expires_at) = record.expires_at {
        if expires_at <= Utc::now() {
            return Err(StatusCode::UNAUTHORIZED);
        }
    }

    // Best-effort usage tracking; never fail the request for it.
    let _ = state.storage.touch_api_token(record.id).await;

    Ok(Principal {
        user_id: record.user_id,
        display_name: record.display_name,
        credential: Credential::ApiToken,
        board_scope: record.board_id,
        token_id: Some(record.id),
    })
}

/* ------------------------------- OIDC ---------------------------------- */

/// Subset of the provider's discovery document that Mori needs.
#[derive(Debug, Clone, Deserialize)]
#[allow(dead_code)]
pub struct OidcMetadata {
    pub issuer: String,
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    pub jwks_uri: String,
    #[serde(default)]
    pub end_session_endpoint: Option<String>,
}

/// OIDC settings gathered from the environment.
#[derive(Debug, Clone)]
pub struct OidcConfig {
    pub client_id: String,
    pub client_secret: String,
    pub public_url: String,
    pub session_secret: String,
    pub scopes: String,
    pub well_known_url: String,
}

impl OidcConfig {
    pub fn from_env() -> Result<Self, String> {
        let client_id = required("MORI_OIDC_CLIENT_ID")?;
        let client_secret = required("MORI_OIDC_CLIENT_SECRET")?;
        let public_url = required("MORI_PUBLIC_URL")?;
        let session_secret = required("MORI_SESSION_SECRET")?;
        let scopes = std::env::var("MORI_OIDC_SCOPES")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| "openid profile email".to_string());

        let well_known_url = match std::env::var("MORI_OIDC_WELL_KNOWN_URL")
            .ok()
            .filter(|value| !value.trim().is_empty())
        {
            Some(url) => url,
            None => {
                let issuer = required("MORI_OIDC_ISSUER_URL")?;
                well_known_url_from_issuer(&issuer)
            }
        };

        Ok(Self {
            client_id,
            client_secret,
            public_url,
            session_secret,
            scopes,
            well_known_url,
        })
    }
}

fn required(key: &str) -> Result<String, String> {
    std::env::var(key)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| format!("{key} is required for OIDC auth mode"))
}

/// Derive the discovery URL from an issuer base URL, tolerating a trailing slash
/// or a caller that already passed the full well-known URL.
fn well_known_url_from_issuer(issuer: &str) -> String {
    let trimmed = issuer.trim_end_matches('/');
    if trimmed.ends_with("/.well-known/openid-configuration") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/.well-known/openid-configuration")
    }
}

/// The discovered provider plus the settings needed for the login flow.
#[derive(Clone)]
#[allow(dead_code)]
pub struct OidcProvider {
    pub config: OidcConfig,
    pub metadata: OidcMetadata,
    pub http: reqwest::Client,
    pub session: SessionSigner,
}

/// Fetch and validate the provider's discovery document at startup.
pub async fn discover(config: OidcConfig) -> Result<OidcProvider, String> {
    let http = reqwest::Client::new();
    let metadata = http
        .get(&config.well_known_url)
        .send()
        .await
        .map_err(|err| {
            format!(
                "OIDC discovery request to {} failed: {err}",
                config.well_known_url
            )
        })?
        .error_for_status()
        .map_err(|err| format!("OIDC discovery returned an error status: {err}"))?
        .json::<OidcMetadata>()
        .await
        .map_err(|err| format!("OIDC discovery response could not be parsed: {err}"))?;

    let session = SessionSigner::new(&config.session_secret);
    Ok(OidcProvider {
        config,
        metadata,
        http,
        session,
    })
}

/* ------------------------------ Sessions -------------------------------- */

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionPayload {
    pub user_id: Uuid,
    pub display_name: String,
    pub exp: i64,
    /// Stable provider identity, so a missing users row can be recreated.
    #[serde(default)]
    pub issuer: Option<String>,
    #[serde(default)]
    pub subject: Option<String>,
}

impl OidcProvider {
    /// Whether cookies should be marked `Secure` (public URL uses HTTPS).
    pub fn secure(&self) -> bool {
        self.config.public_url.starts_with("https://")
    }
}

/// Signs and verifies the session cookie payload (HMAC-SHA256).
#[derive(Clone)]
pub struct SessionSigner {
    key: Vec<u8>,
}

impl SessionSigner {
    pub fn new(secret: &str) -> Self {
        Self {
            key: secret.as_bytes().to_vec(),
        }
    }

    fn mac(&self, data: &[u8]) -> Vec<u8> {
        let mut mac =
            Hmac::<Sha256>::new_from_slice(&self.key).expect("hmac accepts any key length");
        mac.update(data);
        mac.finalize().into_bytes().to_vec()
    }

    /// Sign arbitrary bytes, returning `body.signature` (base64url).
    pub fn sign_bytes(&self, data: &[u8]) -> String {
        let body = URL_SAFE_NO_PAD.encode(data);
        let signature = URL_SAFE_NO_PAD.encode(self.mac(body.as_bytes()));
        format!("{body}.{signature}")
    }

    /// Verify a `body.signature` token and return the original bytes.
    pub fn verify_bytes(&self, token: &str) -> Option<Vec<u8>> {
        let (body, signature) = token.split_once('.')?;
        let expected = self.mac(body.as_bytes());
        let provided = URL_SAFE_NO_PAD.decode(signature).ok()?;
        if !constant_time_eq(&expected, &provided) {
            return None;
        }
        URL_SAFE_NO_PAD.decode(body).ok()
    }

    pub fn issue(
        &self,
        user_id: Uuid,
        display_name: &str,
        issuer: &str,
        subject: &str,
        ttl_secs: i64,
    ) -> String {
        let payload = SessionPayload {
            user_id,
            display_name: display_name.to_string(),
            exp: Utc::now().timestamp() + ttl_secs,
            issuer: Some(issuer.to_string()),
            subject: Some(subject.to_string()),
        };
        let json = serde_json::to_vec(&payload).expect("serialize session payload");
        self.sign_bytes(&json)
    }

    pub fn verify(&self, token: &str) -> Option<SessionPayload> {
        let json = self.verify_bytes(token)?;
        let payload: SessionPayload = serde_json::from_slice(&json).ok()?;
        if payload.exp < Utc::now().timestamp() {
            return None;
        }
        Some(payload)
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b) {
        diff |= x ^ y;
    }
    diff == 0
}

/* ------------------------------- Dev mode ------------------------------- */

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
        credential: Credential::Session,
        board_scope: None,
        token_id: None,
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
    use super::*;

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

    #[test]
    fn derives_well_known_url() {
        assert_eq!(
            well_known_url_from_issuer("https://idp.example/tenant/v2.0"),
            "https://idp.example/tenant/v2.0/.well-known/openid-configuration"
        );
        assert_eq!(
            well_known_url_from_issuer("https://idp.example/tenant/v2.0/"),
            "https://idp.example/tenant/v2.0/.well-known/openid-configuration"
        );
        assert_eq!(
            well_known_url_from_issuer("https://idp.example/.well-known/openid-configuration"),
            "https://idp.example/.well-known/openid-configuration"
        );
    }

    #[test]
    fn session_roundtrip_and_tamper() {
        let signer = SessionSigner::new("secret");
        let id = Uuid::new_v4();
        let token = signer.issue(id, "Alice", "issuer", "subject", 60);

        let payload = signer.verify(&token).expect("valid token");
        assert_eq!(payload.user_id, id);
        assert_eq!(payload.display_name, "Alice");
        assert_eq!(payload.issuer.as_deref(), Some("issuer"));
        assert_eq!(payload.subject.as_deref(), Some("subject"));

        assert!(signer.verify(&format!("{token}x")).is_none(), "tampered");
        let expired = signer.issue(id, "Alice", "issuer", "subject", -10);
        assert!(signer.verify(&expired).is_none(), "expired");
    }

    #[test]
    fn api_tokens_are_random_and_hashed() {
        let first = generate_api_token();
        let second = generate_api_token();
        assert!(first.starts_with("mori_pat_"));
        assert_ne!(first, second);
        assert_ne!(hash_api_token(&first), hash_api_token(&second));
        assert_eq!(hash_api_token(&first), hash_api_token(&first));
    }
}
