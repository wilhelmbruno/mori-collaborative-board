//! OIDC authorization-code (with PKCE) login flow.
//!
//! Endpoints:
//! - `GET /auth/login`    → redirect to the provider with state/nonce/PKCE.
//! - `GET /auth/callback` → exchange the code, verify the id_token, set session.
//! - `GET /auth/logout`   → clear the session cookie.
//!
//! The resulting session cookie is validated by the `CurrentUser` extractor.

use std::sync::Arc;

use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::Utc;
use jsonwebtoken::jwk::JwkSet;
use jsonwebtoken::{decode, decode_header, DecodingKey, Validation};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{build_cookie, cookie_value, OidcProvider, OIDC_STATE_COOKIE, SESSION_COOKIE};
use crate::storage::User;

const SESSION_TTL_SECS: i64 = 24 * 60 * 60;
const STATE_TTL_SECS: i64 = 10 * 60;

#[derive(Debug, Serialize, Deserialize)]
struct AuthState {
    state: String,
    nonce: String,
    verifier: String,
    exp: i64,
    /// Local path to return to after login (e.g. an invite link).
    #[serde(default)]
    return_to: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct LoginParams {
    #[serde(rename = "returnTo")]
    return_to: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CallbackParams {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
    error_description: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TokenResponse {
    id_token: String,
}

#[derive(Debug, Deserialize)]
struct IdClaims {
    sub: String,
    iss: String,
    #[serde(default)]
    nonce: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    preferred_username: Option<String>,
    #[serde(default)]
    email: Option<String>,
}

pub async fn login(
    State(state): State<Arc<AppState>>,
    Query(params): Query<LoginParams>,
) -> Response {
    let return_to = sanitize_return_to(params.return_to);
    let Some(provider) = state.oidc.as_deref() else {
        // OIDC not enabled (dev mode): go straight to the requested path.
        return Redirect::to(return_to.as_deref().unwrap_or("/")).into_response();
    };
    match build_authorize(provider, return_to) {
        Ok((url, cookie)) => {
            let mut res = Redirect::to(&url).into_response();
            append_cookie(&mut res, cookie);
            res
        }
        Err(err) => error(StatusCode::INTERNAL_SERVER_ERROR, err),
    }
}

pub async fn callback(
    State(state): State<Arc<AppState>>,
    Query(params): Query<CallbackParams>,
    headers: HeaderMap,
) -> Response {
    let Some(provider) = state.oidc.as_deref() else {
        return error(StatusCode::BAD_REQUEST, "OIDC is not enabled");
    };

    if let Some(err) = params.error {
        let description = params.error_description.unwrap_or(err);
        return error(StatusCode::UNAUTHORIZED, description);
    }

    let (Some(code), Some(returned_state)) = (params.code, params.state) else {
        return error(StatusCode::BAD_REQUEST, "missing code or state");
    };

    let Some(cookie) = cookie_value(&headers, OIDC_STATE_COOKIE) else {
        return error(StatusCode::BAD_REQUEST, "missing login state cookie");
    };
    let Some(bytes) = provider.session.verify_bytes(&cookie) else {
        return error(StatusCode::BAD_REQUEST, "invalid login state cookie");
    };
    let Ok(auth_state) = serde_json::from_slice::<AuthState>(&bytes) else {
        return error(StatusCode::BAD_REQUEST, "invalid login state cookie");
    };
    if auth_state.exp < Utc::now().timestamp() {
        return error(StatusCode::BAD_REQUEST, "login state expired");
    }
    if auth_state.state != returned_state {
        return error(StatusCode::BAD_REQUEST, "login state mismatch");
    }

    match complete_login(&state, provider, &code, &auth_state).await {
        Ok((user_id, display_name, issuer, subject)) => {
            let session =
                provider
                    .session
                    .issue(user_id, &display_name, &issuer, &subject, SESSION_TTL_SECS);
            let target = auth_state.return_to.as_deref().unwrap_or("/");
            let mut res = Redirect::to(target).into_response();
            append_cookie(
                &mut res,
                build_cookie(
                    SESSION_COOKIE,
                    &session,
                    Some(SESSION_TTL_SECS),
                    "/",
                    provider.secure(),
                ),
            );
            append_cookie(
                &mut res,
                build_cookie(OIDC_STATE_COOKIE, "", Some(0), "/", provider.secure()),
            );
            res
        }
        Err(err) => {
            tracing::warn!(error = %err, "OIDC login failed");
            error(StatusCode::UNAUTHORIZED, "login failed")
        }
    }
}

pub async fn logout(State(state): State<Arc<AppState>>) -> Response {
    let secure = state
        .oidc
        .as_deref()
        .map(OidcProvider::secure)
        .unwrap_or(false);
    let mut res = Redirect::to("/").into_response();
    append_cookie(
        &mut res,
        build_cookie(SESSION_COOKIE, "", Some(0), "/", secure),
    );
    res
}

fn build_authorize(
    provider: &OidcProvider,
    return_to: Option<String>,
) -> Result<(String, String), String> {
    // Random, unguessable values (uuid hex is fine for state/nonce/verifier).
    let login_state = Uuid::new_v4().simple().to_string();
    let nonce = Uuid::new_v4().simple().to_string();
    let verifier = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let challenge = pkce_challenge(&verifier);
    let redirect_uri = redirect_uri(provider);

    let mut url = Url::parse(&provider.metadata.authorization_endpoint)
        .map_err(|err| format!("invalid authorization endpoint: {err}"))?;
    url.query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", &provider.config.client_id)
        .append_pair("redirect_uri", &redirect_uri)
        .append_pair("scope", &provider.config.scopes)
        .append_pair("state", &login_state)
        .append_pair("nonce", &nonce)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256");

    let auth_state = AuthState {
        state: login_state,
        nonce,
        verifier,
        exp: Utc::now().timestamp() + STATE_TTL_SECS,
        return_to,
    };
    let json =
        serde_json::to_vec(&auth_state).map_err(|err| format!("serialize login state: {err}"))?;
    let cookie = build_cookie(
        OIDC_STATE_COOKIE,
        &provider.session.sign_bytes(&json),
        Some(STATE_TTL_SECS),
        "/",
        provider.secure(),
    );
    Ok((url.to_string(), cookie))
}

async fn complete_login(
    state: &AppState,
    provider: &OidcProvider,
    code: &str,
    auth_state: &AuthState,
) -> Result<(Uuid, String, String, String), String> {
    let redirect_uri = redirect_uri(provider);
    let form = [
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", redirect_uri.as_str()),
        ("client_id", provider.config.client_id.as_str()),
        ("client_secret", provider.config.client_secret.as_str()),
        ("code_verifier", auth_state.verifier.as_str()),
    ];

    let token: TokenResponse = provider
        .http
        .post(&provider.metadata.token_endpoint)
        .form(&form)
        .send()
        .await
        .map_err(|err| format!("token request failed: {err}"))?
        .error_for_status()
        .map_err(|err| format!("token endpoint error: {err}"))?
        .json()
        .await
        .map_err(|err| format!("token response parse failed: {err}"))?;

    let claims = verify_id_token(provider, &token.id_token, &auth_state.nonce).await?;

    let user_id = Uuid::new_v5(
        &Uuid::NAMESPACE_URL,
        format!("{}|{}", claims.iss, claims.sub).as_bytes(),
    );
    let display_name = claims
        .name
        .clone()
        .or_else(|| claims.preferred_username.clone())
        .or_else(|| claims.email.clone())
        .unwrap_or_else(|| claims.sub.clone());

    state
        .storage
        .upsert_user(&User {
            id: user_id,
            issuer: claims.iss.clone(),
            subject: claims.sub.clone(),
            display_name: display_name.clone(),
        })
        .await
        .map_err(|err| format!("storage error: {err}"))?;

    Ok((user_id, display_name, claims.iss, claims.sub))
}

async fn verify_id_token(
    provider: &OidcProvider,
    id_token: &str,
    expected_nonce: &str,
) -> Result<IdClaims, String> {
    let header = decode_header(id_token).map_err(|err| format!("id_token header: {err}"))?;

    let jwks: JwkSet = provider
        .http
        .get(&provider.metadata.jwks_uri)
        .send()
        .await
        .map_err(|err| format!("jwks request failed: {err}"))?
        .error_for_status()
        .map_err(|err| format!("jwks endpoint error: {err}"))?
        .json()
        .await
        .map_err(|err| format!("jwks parse failed: {err}"))?;

    let jwk = match header.kid.as_deref() {
        Some(kid) => jwks
            .keys
            .iter()
            .find(|key| key.common.key_id.as_deref() == Some(kid)),
        None => jwks.keys.first(),
    }
    .ok_or_else(|| "no matching JWKS key".to_string())?;

    let key = DecodingKey::from_jwk(jwk).map_err(|err| format!("decoding key: {err}"))?;

    let mut validation = Validation::new(header.alg);
    validation.set_issuer(&[provider.metadata.issuer.as_str()]);
    validation.set_audience(&[provider.config.client_id.as_str()]);

    let data = decode::<IdClaims>(id_token, &key, &validation)
        .map_err(|err| format!("id_token invalid: {err}"))?;

    if data.claims.nonce.as_deref() != Some(expected_nonce) {
        return Err("id_token nonce mismatch".to_string());
    }
    Ok(data.claims)
}

fn pkce_challenge(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(digest)
}

/// Only allow local absolute paths: prevents open redirects via `returnTo`.
pub fn sanitize_return_to(value: Option<String>) -> Option<String> {
    let value = value?.trim().to_string();
    if !value.starts_with('/')
        || value.starts_with("//")
        || value.contains('\\')
        || value.contains('\r')
        || value.contains('\n')
    {
        return None;
    }
    Some(value)
}

fn redirect_uri(provider: &OidcProvider) -> String {
    format!(
        "{}/auth/callback",
        provider.config.public_url.trim_end_matches('/')
    )
}

fn append_cookie(res: &mut Response, cookie: String) {
    if let Ok(value) = HeaderValue::from_str(&cookie) {
        res.headers_mut().append(header::SET_COOKIE, value);
    }
}

fn error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, message.into()).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn return_to_is_sanitized() {
        assert_eq!(
            sanitize_return_to(Some("/invite/abc".to_string())).as_deref(),
            Some("/invite/abc")
        );
        assert_eq!(
            sanitize_return_to(Some("/?board=1&as=bob".to_string())).as_deref(),
            Some("/?board=1&as=bob")
        );
        assert_eq!(
            sanitize_return_to(Some("https://evil.example".into())),
            None
        );
        assert_eq!(sanitize_return_to(Some("//evil.example".into())), None);
        assert_eq!(sanitize_return_to(Some("/\\evil".into())), None);
        assert_eq!(sanitize_return_to(None), None);
    }
}
