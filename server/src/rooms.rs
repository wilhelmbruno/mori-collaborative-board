//! In-memory authoritative board state and per-board broadcast fanout.
//!
//! Each active board has a single [`BoardRoom`] holding the authoritative board
//! plus a broadcast channel. Edits are applied under the room's lock, persisted,
//! then broadcast to all connected subscribers. This serializes concurrent edits
//! per board (single-writer), which is sufficient for the vertical slice; making
//! fanout multi-instance is a documented future step (see `adr-0004`).

use std::collections::HashMap;
use std::sync::Arc;

use tokio::sync::{broadcast, watch, Mutex};
use uuid::Uuid;

use crate::hub::CloseReason;
use crate::model::Board;
use crate::protocol::{msg, Frame, Participant, Presence};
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
    /// Live connections on this board. Ephemeral; never persisted.
    pub participants: Mutex<HashMap<Uuid, Participant>>,
    /// Why the room closed; `None` while open.
    pub closed: watch::Sender<Option<CloseReason>>,
}

impl BoardRoom {
    /// Register a connection and broadcast the updated roster to everyone.
    pub async fn add_participant(&self, participant: Participant) {
        let roster = {
            let mut participants = self.participants.lock().await;
            participants.insert(participant.connection_id, participant);
            roster(&participants)
        };
        self.broadcast_presence(roster);
    }

    /// Remove a connection and broadcast the updated roster to everyone left.
    pub async fn remove_participant(&self, connection_id: Uuid) {
        let roster = {
            let mut participants = self.participants.lock().await;
            participants.remove(&connection_id);
            roster(&participants)
        };
        self.broadcast_presence(roster);
    }

    fn broadcast_presence(&self, roster: Presence) {
        // No receivers is fine (last connection just left).
        let _ = self.tx.send(Frame::json(msg::PRESENCE, &roster).encode());
    }
}

/// Build a stable roster: alphabetical by display name, then connection id.
fn roster(participants: &HashMap<Uuid, Participant>) -> Presence {
    let mut list: Vec<Participant> = participants.values().cloned().collect();
    list.sort_by(|a, b| {
        a.display_name
            .to_lowercase()
            .cmp(&b.display_name.to_lowercase())
            .then_with(|| a.connection_id.cmp(&b.connection_id))
    });
    Presence { participants: list }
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
        let (closed, _) = watch::channel(None);
        let room = Arc::new(BoardRoom {
            state: Mutex::new(RoomState {
                board: stored.board,
                revision: stored.revision,
            }),
            tx,
            participants: Mutex::new(HashMap::new()),
            closed,
        });
        map.insert(board_id, room.clone());
        room
    }

    /// The room for a board, if it is active in this process.
    pub async fn get(&self, board_id: Uuid) -> Option<Arc<BoardRoom>> {
        self.inner.lock().await.get(&board_id).cloned()
    }

    /// Close a board's room: remove it from the registry and tell every live
    /// connection to leave. The caller must already have deleted the board from
    /// storage (or be prepared for clients to reconnect to a missing board).
    pub async fn close(&self, board_id: Uuid, reason: CloseReason) {
        let room = self.inner.lock().await.remove(&board_id);
        if let Some(room) = room {
            let _ = room.closed.send(Some(reason));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::ActorKind;

    fn participant(connection: u128, name: &str) -> Participant {
        Participant {
            connection_id: Uuid::from_u128(connection),
            user_id: Uuid::nil(),
            display_name: name.to_string(),
            kind: ActorKind::User,
        }
    }

    #[test]
    fn roster_sorts_by_name_then_connection() {
        let mut participants = HashMap::new();
        let bob = participant(2, "bob");
        let alice = participant(1, "Alice");
        participants.insert(bob.connection_id, bob);
        participants.insert(alice.connection_id, alice);

        let roster = roster(&participants);
        let names: Vec<&str> = roster
            .participants
            .iter()
            .map(|p| p.display_name.as_str())
            .collect();
        assert_eq!(names, vec!["Alice", "bob"]);
    }
}
