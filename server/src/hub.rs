//! Board session hub abstraction.
//!
//! Local mode uses in-memory [`Rooms`]; distributed mode will replace this
//! implementation with one backed by PostgreSQL ordering and Redis/Valkey
//! fanout without changing the WebSocket handler's contract.

use std::sync::Arc;

use async_trait::async_trait;
use chrono::Utc;
use tokio::sync::{broadcast, watch};
use uuid::Uuid;

use crate::edits::{apply_edit, EditActor};
use crate::model::Board;
use crate::protocol::{Apply, CursorPresence, Edit, Frame, Participant};
use crate::rooms::Rooms;
use crate::storage::{EditAudit, Storage, StorageError};

/// Why a hub closed a joined board session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseReason {
    /// The board was deleted; clients should leave instead of reconnecting.
    BoardDeleted,
    /// The session must reconnect/resync (e.g. distributed fanout failure or gap).
    Reconnect,
}

/// Result of joining a board session.
pub struct JoinedBoard {
    pub board: Board,
    pub frames: broadcast::Receiver<Vec<u8>>,
    pub close: watch::Receiver<Option<CloseReason>>,
}

#[derive(Debug, thiserror::Error)]
pub enum HubError {
    #[error(transparent)]
    Storage(#[from] StorageError),
    #[error("board hub is unavailable: {0}")]
    Unavailable(String),
    #[error("{0}")]
    Other(String),
}

#[async_trait]
pub trait BoardHub: Send + Sync {
    async fn join(
        &self,
        board_id: Uuid,
        user_id: Uuid,
        participant: Participant,
    ) -> Result<Option<JoinedBoard>, HubError>;

    async fn edit(&self, board_id: Uuid, edit: Edit, actor: EditActor) -> Result<(), HubError>;

    async fn cursor(&self, board_id: Uuid, cursor: CursorPresence) -> Result<(), HubError>;

    async fn heartbeat(&self, board_id: Uuid, connection_id: Uuid) -> Result<(), HubError>;

    async fn leave(&self, board_id: Uuid, connection_id: Uuid);

    async fn delete_board(&self, board_id: Uuid, owner_id: Uuid) -> Result<bool, HubError>;

    async fn health(&self) -> Result<(), HubError>;
}

/// Preserve the original in-process single-instance behavior.
pub struct LocalBoardHub {
    storage: Arc<dyn Storage>,
    rooms: Rooms,
}

impl LocalBoardHub {
    pub fn new(storage: Arc<dyn Storage>) -> Self {
        Self {
            storage,
            rooms: Rooms::default(),
        }
    }
}

#[async_trait]
impl BoardHub for LocalBoardHub {
    async fn join(
        &self,
        board_id: Uuid,
        user_id: Uuid,
        participant: Participant,
    ) -> Result<Option<JoinedBoard>, HubError> {
        let Some(stored) = self.storage.get_board(board_id, user_id).await? else {
            return Ok(None);
        };
        let room = self.rooms.get_or_create(stored).await;
        let frames = room.tx.subscribe();
        let close = room.closed.subscribe();
        let board = {
            let state = room.state.lock().await;
            state.board.clone()
        };
        room.add_participant(participant).await;
        Ok(Some(JoinedBoard {
            board,
            frames,
            close,
        }))
    }

    async fn edit(&self, board_id: Uuid, edit: Edit, actor: EditActor) -> Result<(), HubError> {
        let room = self
            .rooms
            .get(board_id)
            .await
            .ok_or_else(|| HubError::Other("board room is not open".to_string()))?;
        let encoded = {
            let mut state = room.state.lock().await;
            let seq = state.revision + 1;
            let mut board = state.board.clone();
            apply_edit(&mut board, &edit);
            board.updated_at = Utc::now();
            let audit = EditAudit {
                seq,
                user_id: actor.user_id,
                token_id: actor.token_id,
                origin: actor.origin.clone(),
                op: edit.op_name().to_string(),
                payload: serde_json::to_value(&edit)
                    .map_err(|err| HubError::Other(err.to_string()))?,
                created_at: Utc::now(),
            };
            self.storage
                .save_board_with_audit(&board, seq, &audit)
                .await?;
            state.board = board;
            state.revision = seq;
            let origin = if actor.origin == "agent" {
                crate::protocol::ActorKind::Agent
            } else {
                crate::protocol::ActorKind::User
            };
            let apply = Apply {
                seq: seq as u64,
                edit: edit.clone(),
                origin,
            };
            Frame::json(crate::protocol::msg::APPLY, &apply).encode()
        };
        let _ = room.tx.send(encoded);
        Ok(())
    }

    async fn cursor(&self, board_id: Uuid, cursor: CursorPresence) -> Result<(), HubError> {
        if let Some(room) = self.rooms.get(board_id).await {
            let _ = room
                .tx
                .send(Frame::json(crate::protocol::msg::CURSOR, &cursor).encode());
        }
        Ok(())
    }

    async fn heartbeat(&self, _board_id: Uuid, _connection_id: Uuid) -> Result<(), HubError> {
        Ok(())
    }

    async fn leave(&self, board_id: Uuid, connection_id: Uuid) {
        if let Some(room) = self.rooms.get(board_id).await {
            room.remove_participant(connection_id).await;
        }
    }

    async fn delete_board(&self, board_id: Uuid, owner_id: Uuid) -> Result<bool, HubError> {
        let room = self.rooms.get(board_id).await;
        let guard = match &room {
            Some(room) => Some(room.state.lock().await),
            None => None,
        };
        let deleted = self.storage.delete_board(board_id, owner_id).await?;
        drop(guard);
        if deleted {
            self.rooms.close(board_id, CloseReason::BoardDeleted).await;
        }
        Ok(deleted)
    }

    async fn health(&self) -> Result<(), HubError> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::ActorKind;
    use crate::storage::SqliteStorage;

    fn participant(connection: u128) -> Participant {
        Participant {
            connection_id: Uuid::from_u128(connection),
            user_id: Uuid::nil(),
            display_name: "Local".to_string(),
            kind: ActorKind::User,
        }
    }

    #[tokio::test]
    async fn local_delete_carries_board_deleted_close_reason() {
        let storage = SqliteStorage::in_memory().await.unwrap();
        let user = Uuid::new_v4();
        storage
            .upsert_user(&crate::storage::User {
                id: user,
                issuer: "dev".to_string(),
                subject: user.to_string(),
                display_name: "Local".to_string(),
            })
            .await
            .unwrap();
        let board = storage.create_board(user, "Local").await.unwrap();
        let hub = LocalBoardHub::new(Arc::new(storage));
        let joined = hub
            .join(board.id, user, participant(1))
            .await
            .unwrap()
            .unwrap();
        assert!(joined.close.borrow().is_none());
        assert!(hub.delete_board(board.id, user).await.unwrap());
        assert_eq!(
            joined.close.borrow().clone(),
            Some(CloseReason::BoardDeleted)
        );
    }
}
