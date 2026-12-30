//! WebSocket connection handling and the per-board edit loop.

use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::ws::{CloseFrame, Message, Utf8Bytes, WebSocket};
use chrono::Utc;
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{Credential, Principal};
use crate::edits::apply_edit;
use crate::protocol::{
    self, msg, ActorKind, Apply, CursorPresence, CursorUpdate, Edit, ErrorMsg, Frame, Participant,
    Welcome,
};
use crate::storage::EditAudit;

/// Classify a connection by how it authenticated: API tokens are agents,
/// everything else is a human browser session.
fn actor_kind(principal: &Principal) -> ActorKind {
    match principal.credential {
        Credential::ApiToken => ActorKind::Agent,
        Credential::Session => ActorKind::User,
    }
}

/// Drive a single WebSocket connection bound to one board.
pub async fn handle_socket(
    socket: WebSocket,
    board_id: Uuid,
    principal: Principal,
    state: Arc<AppState>,
    mut shutdown: tokio::sync::watch::Receiver<bool>,
) {
    let stored = match state.storage.get_board(board_id, principal.user_id).await {
        Ok(Some(stored)) => stored,
        Ok(None) => {
            tracing::warn!(%board_id, "board not found or access denied");
            return;
        }
        Err(err) => {
            tracing::error!(%board_id, error = %err, "failed to load board");
            return;
        }
    };

    let room = state.rooms.get_or_create(stored).await;
    let mut rx = room.tx.subscribe();
    let mut closed = room.closed.subscribe();
    let (mut sink, mut stream) = socket.split();

    // One id per connection; used to distinguish tabs and filter cursor echoes.
    let connection_id = Uuid::new_v4();

    // Send WELCOME with the current snapshot.
    let welcome = {
        let s = room.state.lock().await;
        Welcome {
            server_version: protocol::PROTOCOL_VERSION,
            connection_id,
            board: s.board.clone(),
        }
    };

    use futures_util::{SinkExt, StreamExt};

    if let Err(err) = sink
        .send(Message::Binary(
            Frame::json(msg::WELCOME, &welcome).encode().into(),
        ))
        .await
    {
        tracing::debug!(error = %err, "failed to send welcome");
        return;
    }

    // Presence is per connection (a user may have several tabs open). The join
    // broadcast includes this connection's own roster snapshot.
    room.add_participant(Participant {
        connection_id,
        user_id: principal.user_id,
        display_name: principal.display_name.clone(),
        kind: actor_kind(&principal),
    })
    .await;

    // Keepalive: proxies close idle WebSockets, and dead peers should not linger.
    let mut heartbeat = tokio::time::interval_at(
        tokio::time::Instant::now() + Duration::from_secs(30),
        Duration::from_secs(30),
    );
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_seen = Instant::now();

    loop {
        tokio::select! {
            _ = heartbeat.tick() => {
                if last_seen.elapsed() > Duration::from_secs(75) {
                    tracing::debug!(%board_id, connection_id = %connection_id, "closing idle websocket");
                    break;
                }
                if sink
                    .send(Message::Binary(Frame::empty(msg::PING).encode().into()))
                    .await
                    .is_err()
                {
                    break;
                }
            }
            _ = shutdown.changed() => break,
            _ = closed.changed() => {
                // The board was deleted: close with a reason the client maps to
                // "go home" instead of reconnecting to a missing board.
                let _ = sink
                    .send(Message::Close(Some(CloseFrame {
                        code: 1000,
                        reason: Utf8Bytes::from_static("board deleted"),
                    })))
                    .await;
                break;
            }
            incoming = stream.next() => {
                last_seen = Instant::now();
                match incoming {
                    Some(Ok(Message::Binary(bytes))) => {
                        match Frame::decode(&bytes) {
                            Ok(frame) => {
                                if let Err(err) = handle_frame(
                                    &frame,
                                    &room,
                                    &state,
                                    &mut sink,
                                    connection_id,
                                    &principal,
                                )
                                .await
                                {
                                    tracing::warn!(error = %err, "frame handling failed");
                                }
                            }
                            Err(err) => tracing::warn!(error = %err, "malformed frame"),
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        let _ = sink.send(Message::Pong(payload)).await;
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(err)) => {
                        tracing::debug!(error = %err, "socket error");
                        break;
                    }
                    _ => {}
                }
            }
            broadcast = rx.recv() => {
                match broadcast {
                    Ok(bytes) => {
                        if sink.send(Message::Binary(bytes.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }

    let _ = sink.send(Message::Close(None)).await;
    room.remove_participant(connection_id).await;
}

use tokio::sync::broadcast;

async fn handle_frame(
    frame: &Frame,
    room: &Arc<crate::rooms::BoardRoom>,
    state: &Arc<AppState>,
    sink: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    connection_id: Uuid,
    principal: &Principal,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    use futures_util::SinkExt;

    match frame.msg_type {
        msg::HELLO => Ok(()), // Session is already established on upgrade.
        msg::PONG => Ok(()),  // Heartbeat acknowledgement; liveness already refreshed.
        msg::PING => {
            sink.send(Message::Binary(Frame::empty(msg::PONG).encode().into()))
                .await?;
            Ok(())
        }
        msg::EDIT => {
            let edit: Edit = frame.parse_payload()?;
            let edit_count = protocol::edit_count(&edit);
            if edit_count == 0 {
                return Ok(());
            }
            // Agents get a per-token edit budget; human sessions do not.
            if principal.credential == Credential::ApiToken {
                if let Some(token_id) = principal.token_id {
                    if !state.agent_limiter.allow(token_id) {
                        let limits = state.agent_limiter.limits();
                        let message = format!(
                            "agent edit rate limit exceeded ({:.0} edits/s, burst {:.0})",
                            limits.per_second, limits.burst
                        );
                        tracing::warn!(token_id = %token_id, %message, "throttled agent edit");
                        sink.send(Message::Binary(
                            Frame::json(msg::ERROR, &ErrorMsg { message })
                                .encode()
                                .into(),
                        ))
                        .await?;
                        return Ok(());
                    }
                }
            }
            if edit_count > protocol::MAX_BATCH_EDITS {
                return Err(format!(
                    "edit batch too large: {edit_count} edits (max {})",
                    protocol::MAX_BATCH_EDITS
                )
                .into());
            }
            let encoded = {
                let mut s = room.state.lock().await;
                let seq = s.revision + 1;
                // Apply to a copy and commit only after a successful save: a
                // failed persist must not leave the in-memory board ahead of
                // storage, and a batch is all-or-nothing for peers.
                let mut board = s.board.clone();
                apply_edit(&mut board, &edit);
                board.updated_at = Utc::now();
                let audit = EditAudit {
                    seq,
                    user_id: principal.user_id,
                    token_id: principal.token_id,
                    origin: match actor_kind(principal) {
                        ActorKind::User => "user",
                        ActorKind::Agent => "agent",
                    }
                    .to_string(),
                    op: edit.op_name().to_string(),
                    payload: serde_json::to_value(&edit)?,
                    created_at: Utc::now(),
                };
                state
                    .storage
                    .save_board_with_audit(&board, seq, &audit)
                    .await?;
                s.board = board;
                s.revision = seq;
                let apply = Apply {
                    seq: seq as u64,
                    edit: edit.clone(),
                    origin: actor_kind(principal),
                };
                Frame::json(msg::APPLY, &apply).encode()
            };
            let _ = room.tx.send(encoded);
            Ok(())
        }
        msg::CURSOR => {
            // Ephemeral: enrich with the connection's identity and fan out.
            // Clients ignore frames carrying their own connection id.
            let update: CursorUpdate = frame.parse_payload()?;
            let cursor = CursorPresence {
                connection_id,
                user_id: principal.user_id,
                display_name: principal.display_name.clone(),
                x: update.x,
                y: update.y,
                selection: update.selection,
            };
            let _ = room.tx.send(Frame::json(msg::CURSOR, &cursor).encode());
            Ok(())
        }
        other => {
            tracing::debug!(msg_type = other, "ignoring unhandled message type");
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn api_token_connections_are_agents() {
        let principal = Principal {
            user_id: Uuid::nil(),
            display_name: "agent".to_string(),
            credential: Credential::ApiToken,
            board_scope: None,
            token_id: None,
        };
        assert_eq!(actor_kind(&principal), ActorKind::Agent);

        let session = Principal {
            credential: Credential::Session,
            ..principal
        };
        assert_eq!(actor_kind(&session), ActorKind::User);
    }

    #[test]
    fn edit_count_flattens_nested_batches() {
        let edit = Edit::Batch {
            edits: vec![
                Edit::UpsertElement {
                    element: crate::model::Element::Rectangle(crate::model::Rectangle {
                        base: crate::model::ElementBase {
                            id: "a".to_string(),
                            rotation: 0.0,
                            stroke: None,
                            fill: None,
                            meta: None,
                            group_id: None,
                        },
                        bounds: crate::model::Bounds {
                            x: 0.0,
                            y: 0.0,
                            width: 10.0,
                            height: 10.0,
                        },
                        text: None,
                    }),
                },
                Edit::Batch {
                    edits: vec![
                        Edit::DeleteElement {
                            id: "b".to_string(),
                        },
                        Edit::DeleteElement {
                            id: "c".to_string(),
                        },
                    ],
                },
            ],
        };
        assert_eq!(protocol::edit_count(&edit), 3);
    }
}
