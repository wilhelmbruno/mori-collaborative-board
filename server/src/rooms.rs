//! In-memory authoritative board state and per-board broadcast fanout.
//!
//! Each active board has a single [`BoardRoom`] holding the authoritative board
//! plus a broadcast channel. Edits are applied under the room's lock, persisted,
//! then broadcast to all connected subscribers. This serializes concurrent edits
//! per board (single-writer), which is sufficient for the vertical slice; making
//! fanout multi-instance is a documented future step (see `adr-0004`).

use std::collections::HashMap;
use std::sync::Arc;

use tokio::sync::{broadcast, Mutex};
use uuid::Uuid;

use crate::model::Board;
use crate::storage::StoredBoard;

/// Broadcast buffer depth per board.
const BROADCAST_CAPACITY: usize = 128;

/// Authoritative state for one board.
pub struct RoomState {
    pub board: Board,
    pub revision: i64,
}

/// One active board: its authoritative state and its fanout channel.
pub struct BoardRoom {
    pub state: Mutex<RoomState>,
    pub tx: broadcast::Sender<Vec<u8>>,
}

/// Registry of active board rooms.
#[derive(Default)]
pub struct Rooms {
    inner: Mutex<HashMap<Uuid, Arc<BoardRoom>>>,
}

impl Rooms {
    /// Get an existing room, or create one seeded from a stored board.
    pub async fn get_or_create(&self, stored: StoredBoard) -> Arc<BoardRoom> {
        let board_id = stored.board.id;
        let mut map = self.inner.lock().await;
        if let Some(room) = map.get(&board_id) {
            return room.clone();
        }
        let (tx, _rx) = broadcast::channel(BROADCAST_CAPACITY);
        let room = Arc::new(BoardRoom {
            state: Mutex::new(RoomState {
                board: stored.board,
                revision: stored.revision,
            }),
            tx,
        });
        map.insert(board_id, room.clone());
        room
    }
}
