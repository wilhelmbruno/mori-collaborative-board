#![no_main]

use libfuzzer_sys::fuzz_target;
use mori_server::fanout::FanoutEvent;
use mori_server::model::Board;
use mori_server::protocol::{Apply, CursorUpdate, Edit, Presence, Welcome};

fuzz_target!(|data: &[u8]| {
    let _ = serde_json::from_slice::<Edit>(data);
    let _ = serde_json::from_slice::<Board>(data);
    let _ = serde_json::from_slice::<FanoutEvent>(data);
    let _ = serde_json::from_slice::<Welcome>(data);
    let _ = serde_json::from_slice::<Apply>(data);
    let _ = serde_json::from_slice::<Presence>(data);
    let _ = serde_json::from_slice::<CursorUpdate>(data);
});
