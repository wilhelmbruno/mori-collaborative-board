//! Signed, expiring board invitation links.
//!
//! An invitation is a bearer capability: anyone who holds the link may join the
//! board as a collaborator **after authenticating**. The token is an HMAC-signed
//! JSON payload (reusing [`SessionSigner`]) with a board id, role, a board-level
//! epoch for revocation, and an expiry.
//!
//! Tokens are stateless (no per-link database row). Revoking a board's links
//! increments its epoch, which invalidates every token minted before the bump.

use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::auth::SessionSigner;

/// Only collaborator invitations exist today. The role is carried explicitly so
/// a future read-only role can be added without changing the token envelope.
pub const ROLE_COLLABORATOR: &str = "collaborator";

const INVITE_KIND: &str = "invite";
/// Invitation links are valid for one week by default.
pub const INVITE_TTL_SECS: i64 = 7 * 24 * 60 * 60;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InvitePayload {
    /// Distinguishes invite tokens from other signed tokens (e.g. sessions).
    pub kind: String,
    pub board_id: Uuid,
    pub role: String,
    /// Board invitation epoch at mint time.
    pub epoch: i64,
    pub iat: i64,
    pub exp: i64,
}

impl InvitePayload {
    pub fn is_valid(&self, now: i64) -> bool {
        self.kind == INVITE_KIND && self.exp > now
    }
}

/// Mint a signed invitation token for a board at the given epoch.
pub fn mint(
    signer: &SessionSigner,
    board_id: Uuid,
    role: &str,
    epoch: i64,
) -> (String, InvitePayload) {
    let now = Utc::now().timestamp();
    let payload = InvitePayload {
        kind: INVITE_KIND.to_string(),
        board_id,
        role: role.to_string(),
        epoch,
        iat: now,
        exp: now + INVITE_TTL_SECS,
    };
    let json = serde_json::to_vec(&payload).expect("serialize invite payload");
    (signer.sign_bytes(&json), payload)
}

/// Verify an invitation token's signature, kind, and expiry.
pub fn verify(signer: &SessionSigner, token: &str, now: i64) -> Option<InvitePayload> {
    let bytes = signer.verify_bytes(token)?;
    let payload: InvitePayload = serde_json::from_slice(&bytes).ok()?;
    payload.is_valid(now).then_some(payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_and_rejects_tampering() {
        let signer = SessionSigner::new("invite-test-secret");
        let board = Uuid::new_v4();
        let (token, payload) = mint(&signer, board, ROLE_COLLABORATOR, 3);

        let verified = verify(&signer, &token, Utc::now().timestamp()).expect("valid token");
        assert_eq!(verified, payload);
        assert_eq!(verified.board_id, board);
        assert_eq!(verified.role, ROLE_COLLABORATOR);
        assert_eq!(verified.epoch, 3);

        assert!(verify(&signer, &format!("{token}x"), Utc::now().timestamp()).is_none());
        assert!(verify(&SessionSigner::new("other"), &token, Utc::now().timestamp()).is_none());
    }

    #[test]
    fn expires() {
        let signer = SessionSigner::new("invite-test-secret");
        let (token, payload) = mint(&signer, Uuid::new_v4(), ROLE_COLLABORATOR, 0);
        assert!(verify(&signer, &token, payload.exp + 1).is_none());
    }

    #[test]
    fn session_tokens_are_not_invites() {
        let signer = SessionSigner::new("shared-key");
        let session = signer.sign_bytes(br#"{"userId":"00000000-0000-0000-0000-000000000000"}"#);
        assert!(verify(&signer, &session, Utc::now().timestamp()).is_none());
    }
}
