#![no_main]

use libfuzzer_sys::fuzz_target;
use mori_server::protocol::{CursorUpdate, Edit, Frame, Hello};

fuzz_target!(|data: &[u8]| {
    if let Ok(frame) = Frame::decode(data) {
        let _ = frame.parse_payload::<Edit>();
        let _ = frame.parse_payload::<Hello>();
        let _ = frame.parse_payload::<CursorUpdate>();
        let _ = frame.parse_payload::<serde_json::Value>();
        let _ = Frame::decode(&frame.encode());
    }
});
