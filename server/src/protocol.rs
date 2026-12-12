//! Wire protocol: framing and message payloads.
//!
//! See `docs/architecture/protocol.md`. Each WebSocket binary message carries a
//! single frame: an 8-byte big-endian header followed by a JSON payload.
//!
//! ```text
//! +-----------+-----------+----------+---------+-------------+
//! |  version  |  msg_type |  length  |  flags  |   payload   |
//! |  u16      |  u8       |  u32     |  u8      |  length     |
//! +-----------+-----------+----------+---------+-------------+
//! ```

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::model::Board;

/// Current protocol version.
pub const PROTOCOL_VERSION: u16 = 1;

/// Header size in bytes.
pub const HEADER_LEN: usize = 8;

/// Message type discriminators.
pub mod msg {
    pub const HELLO: u8 = 1;
    pub const WELCOME: u8 = 2;
    pub const EDIT: u8 = 4;
    pub const APPLY: u8 = 5;
    pub const PING: u8 = 6;
    pub const PONG: u8 = 7;
    pub const ERROR: u8 = 8;
    pub const PRESENCE: u8 = 9;
    pub const CURSOR: u8 = 10;
}

/// A decoded protocol frame.
#[derive(Debug, Clone, PartialEq)]
pub struct Frame {
    pub version: u16,
    pub msg_type: u8,
    pub flags: u8,
    pub payload: Vec<u8>,
}

#[derive(Debug, thiserror::Error)]
pub enum FrameError {
    #[error("frame shorter than header")]
    TooShort,
    #[error("declared payload length {declared} exceeds available {available}")]
    LengthMismatch { declared: usize, available: usize },
}

impl Frame {
    /// Build a frame carrying a JSON-serializable payload.
    pub fn json<T: Serialize>(msg_type: u8, value: &T) -> Self {
        let payload = serde_json::to_vec(value).expect("serialize payload");
        Frame {
            version: PROTOCOL_VERSION,
            msg_type,
            flags: 0,
            payload,
        }
    }

    /// Build a frame with an empty payload (e.g. PING/PONG).
    pub fn empty(msg_type: u8) -> Self {
        Frame {
            version: PROTOCOL_VERSION,
            msg_type,
            flags: 0,
            payload: Vec::new(),
        }
    }

    /// Encode into wire bytes.
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(HEADER_LEN + self.payload.len());
        out.extend_from_slice(&self.version.to_be_bytes());
        out.push(self.msg_type);
        out.extend_from_slice(&(self.payload.len() as u32).to_be_bytes());
        out.push(self.flags);
        out.extend_from_slice(&self.payload);
        out
    }

    /// Decode from wire bytes.
    pub fn decode(bytes: &[u8]) -> Result<Frame, FrameError> {
        if bytes.len() < HEADER_LEN {
            return Err(FrameError::TooShort);
        }
        let version = u16::from_be_bytes([bytes[0], bytes[1]]);
        let msg_type = bytes[2];
        let length = u32::from_be_bytes([bytes[3], bytes[4], bytes[5], bytes[6]]) as usize;
        let flags = bytes[7];
        let available = bytes.len() - HEADER_LEN;
        if length > available {
            return Err(FrameError::LengthMismatch {
                declared: length,
                available,
            });
        }
        let payload = bytes[HEADER_LEN..HEADER_LEN + length].to_vec();
        Ok(Frame {
            version,
            msg_type,
            flags,
            payload,
        })
    }

    /// Deserialize the payload as JSON.
    pub fn parse_payload<T: for<'de> Deserialize<'de>>(&self) -> Result<T, serde_json::Error> {
        serde_json::from_slice(&self.payload)
    }
}

/// Client → server: open a session for a board.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hello {
    pub client_version: u16,
}

/// Server → client: session accepted, carrying the current board snapshot.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Welcome {
    pub server_version: u16,
    /// Identifies this connection so clients can ignore their own cursor echoes.
    pub connection_id: Uuid,
    pub board: Board,
}

/// An edit applied to a board.
///
/// The enum intentionally owns `UpsertElement.element` so `apply_edit` can take
/// the edit straight from the wire. That makes it the largest variant, but an
/// edit is a short-lived message on a serialized per-board path — boxing it
/// would trade a cheap stack copy for an allocation without changing the JSON.
#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Edit {
    /// Insert or replace an element by id.
    UpsertElement { element: crate::model::Element },
    /// Remove an element by id.
    DeleteElement { id: String },
    /// Apply several edits as one atomic operation: one revision, one APPLY.
    /// Used by the agent adapter so a tool call that produces many elements is
    /// one frame and one undo step for a human. Edits apply in array order.
    Batch { edits: Vec<Edit> },
    /// Reorder the given elements to the front (end) or back (start) of z-order.
    Reorder {
        ids: Vec<String>,
        position: ReorderPosition,
    },
    /// Set (or clear) the group id of the given elements.
    SetGroup {
        ids: Vec<String>,
        #[serde(rename = "groupId")]
        group_id: Option<String>,
    },
    /// Place the listed elements into the given relative order. Each one keeps
    /// the z-order slot it already occupies, so unlisted ids stay where they are
    /// (used to restore order after an undo).
    SetOrder { ids: Vec<String> },
}

/// Maximum number of primitive edits a single batch may carry. Keeps one
/// client from holding the per-board lock (and one persist) for unbounded work.
pub const MAX_BATCH_EDITS: usize = 512;

/// Count the primitive edits in an edit, flattening nested batches.
pub fn edit_count(edit: &Edit) -> usize {
    match edit {
        Edit::Batch { edits } => edits.iter().map(edit_count).sum(),
        _ => 1,
    }
}

/// Which end of the z-order to move elements to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReorderPosition {
    Front,
    Back,
}

impl Edit {
    /// Stable wire name for the `op` discriminator (used by the audit log).
    pub fn op_name(&self) -> &'static str {
        match self {
            Edit::UpsertElement { .. } => "upsert_element",
            Edit::DeleteElement { .. } => "delete_element",
            Edit::Batch { .. } => "batch",
            Edit::Reorder { .. } => "reorder",
            Edit::SetGroup { .. } => "set_group",
            Edit::SetOrder { .. } => "set_order",
        }
    }
}

/// Who produced an edit, or what kind of client holds a connection: a human
/// browser session or an API-token client (an agent, script, or the MCP adapter).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActorKind {
    #[default]
    User,
    Agent,
}

/// Server → client: an authoritative edit with its per-board sequence number.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Apply {
    pub seq: u64,
    pub edit: Edit,
    /// Whether the edit came from a browser session or an agent connection.
    #[serde(default)]
    pub origin: ActorKind,
}

/// Server → client: an error.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ErrorMsg {
    pub message: String,
}

/// One live connection on a board. Ephemeral: never persisted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Participant {
    pub connection_id: Uuid,
    pub user_id: Uuid,
    pub display_name: String,
    /// `agent` for connections authenticated with an API token.
    #[serde(default)]
    pub kind: ActorKind,
}

/// Server → client: the full set of connections currently on the board.
///
/// Sent on join and leave (a roster snapshot), so clients never need to infer
/// departures from timeouts. Cursor updates will be added as a separate message
/// shape once presence cursors land (see ADR-0007).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Presence {
    pub participants: Vec<Participant>,
}

/// Client → server: an ephemeral pointer position in board coordinates.
/// Identity is supplied by the authenticated connection, never the client.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorUpdate {
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub selection: Vec<String>,
}

/// Server → client: a peer's cursor, enriched with connection identity.
/// Relayed to all board members; clients ignore their own connection id.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorPresence {
    pub connection_id: Uuid,
    pub user_id: Uuid,
    pub display_name: String,
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub selection: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_round_trips() {
        let frame = Frame::empty(msg::PING);
        let bytes = frame.encode();
        assert_eq!(bytes.len(), HEADER_LEN);
        let decoded = Frame::decode(&bytes).unwrap();
        assert_eq!(decoded, frame);
    }

    #[test]
    fn json_payload_round_trips() {
        let apply = Apply {
            seq: 7,
            edit: Edit::DeleteElement {
                id: "e1".to_string(),
            },
            origin: ActorKind::Agent,
        };
        let frame = Frame::json(msg::APPLY, &apply);
        let json = serde_json::to_value(&apply).unwrap();
        assert_eq!(json["origin"], "agent");
        let decoded = Frame::decode(&frame.encode()).unwrap();
        let parsed: Apply = decoded.parse_payload().unwrap();
        assert_eq!(parsed.seq, 7);
    }

    #[test]
    fn short_frame_is_rejected() {
        assert!(matches!(
            Frame::decode(&[0, 1, 2]),
            Err(FrameError::TooShort)
        ));
    }

    #[test]
    fn structural_edits_serialize_with_expected_tags() {
        let reorder = Edit::Reorder {
            ids: vec!["a".to_string()],
            position: ReorderPosition::Front,
        };
        let json = serde_json::to_value(&reorder).unwrap();
        assert_eq!(json["op"], "reorder");
        assert_eq!(json["position"], "front");

        let group = Edit::SetGroup {
            ids: vec!["a".to_string()],
            group_id: Some("g1".to_string()),
        };
        let json = serde_json::to_value(&group).unwrap();
        assert_eq!(json["op"], "set_group");
        assert_eq!(json["groupId"], "g1");

        let cleared = Edit::SetGroup {
            ids: vec![],
            group_id: None,
        };
        let json = serde_json::to_value(&cleared).unwrap();
        assert!(json["groupId"].is_null());

        let order = Edit::SetOrder {
            ids: vec!["a".to_string(), "b".to_string()],
        };
        let json = serde_json::to_value(&order).unwrap();
        assert_eq!(json["op"], "set_order");
        assert_eq!(json["ids"][1], "b");
    }
}
