//! Stable property tests for untrusted protocol/document/token inputs.
//!
//! These run in the normal `cargo test` suite. The `server/fuzz` targets exercise
//! the same parsers with coverage-guided libFuzzer smoke runs on a schedule.

use chrono::Utc;
use mori_server::auth::SessionSigner;
use mori_server::edits::apply_edit;
use mori_server::fanout::FanoutEvent;
use mori_server::invite;
use mori_server::model::Board;
use mori_server::protocol::{CursorUpdate, Edit, Frame, Hello, Welcome};
use proptest::prelude::*;
use uuid::Uuid;

proptest! {
    #[test]
    fn frame_decode_never_panics_and_round_trips(bytes in prop::collection::vec(any::<u8>(), 0..4096)) {
        if let Ok(frame) = Frame::decode(&bytes) {
            prop_assert!(frame.payload.len() <= bytes.len().saturating_sub(8));
            let _ = frame.parse_payload::<Edit>();
            let _ = frame.parse_payload::<Hello>();
            let _ = frame.parse_payload::<CursorUpdate>();
            prop_assert_eq!(Frame::decode(&frame.encode()).unwrap(), frame);
        }
    }

    #[test]
    fn arbitrary_json_inputs_never_panic(bytes in prop::collection::vec(any::<u8>(), 0..4096)) {
        if let Ok(edit) = serde_json::from_slice::<Edit>(&bytes) {
            let mut board = empty_board();
            apply_edit(&mut board, &edit);
        }
        let _ = serde_json::from_slice::<Board>(&bytes);
        let _ = serde_json::from_slice::<FanoutEvent>(&bytes);
        let _ = serde_json::from_slice::<Welcome>(&bytes);
        let _ = serde_json::from_slice::<serde_json::Value>(&bytes);
    }

    #[test]
    fn arbitrary_tokens_never_panic(token in any::<String>()) {
        let signer = SessionSigner::new("fuzz-property-key");
        let now = Utc::now().timestamp();
        let _ = invite::verify(&signer, &token, now);
        let _ = signer.verify(&token);
        let _ = signer.verify_bytes(&token);
    }
}

fn empty_board() -> Board {
    Board {
        schema: "/schemas/board-v1.json".to_string(),
        kind: "mori.board".to_string(),
        version: 1,
        id: Uuid::new_v4(),
        title: "Fuzz".to_string(),
        created_at: Utc::now(),
        updated_at: Utc::now(),
        elements: Vec::new(),
        groups: Vec::new(),
    }
}

#[test]
fn board_json_property_round_trip() {
    let board = empty_board();
    let json = serde_json::to_vec(&board).unwrap();
    let decoded: Board = serde_json::from_slice(&json).unwrap();
    assert_eq!(decoded, board);
}
