//! WebSocket connection handling and the per-board edit loop.

use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::ws::{CloseFrame, Message, Utf8Bytes, WebSocket};
use chrono::Utc;
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{Credential, Principal};
use crate::model::{Board, Element, Group};
use crate::protocol::{
    self, msg, ActorKind, Apply, CursorPresence, CursorUpdate, Edit, ErrorMsg, Frame, Participant,
    ReorderPosition, Welcome,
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

/// Apply an edit to a board in place. Upsert replaces by element id; delete
/// removes by id. Idempotent, so re-applying an echoed edit is safe.
pub fn apply_edit(board: &mut Board, edit: &Edit) {
    match edit {
        Edit::Batch { edits } => {
            for inner in edits {
                apply_edit(board, inner);
            }
        }
        Edit::UpsertElement { element } => {
            let id = element.id();
            if let Some(existing) = board.elements.iter_mut().find(|e| e.id() == id) {
                *existing = element.clone();
            } else {
                board.elements.push(element.clone());
            }
            // Keep the groups list in sync if the element carries a group.
            if let Some(gid) = element.group_id() {
                if !board.groups.iter().any(|g| &g.id == gid) {
                    board.groups.push(Group {
                        id: gid.clone(),
                        label: None,
                    });
                }
            }
        }
        Edit::DeleteElement { id } => {
            board.elements.retain(|e| e.id() != id);
            prune_groups(board);
        }
        Edit::Reorder { ids, position } => {
            let selected: HashSet<&str> = ids.iter().map(String::as_str).collect();
            let mut chosen: Vec<Element> = Vec::new();
            let mut rest: Vec<Element> = Vec::new();
            for element in board.elements.drain(..) {
                if selected.contains(element.id()) {
                    chosen.push(element);
                } else {
                    rest.push(element);
                }
            }
            board.elements = match position {
                ReorderPosition::Front => {
                    rest.extend(chosen);
                    rest
                }
                ReorderPosition::Back => {
                    chosen.extend(rest);
                    chosen
                }
            };
        }
        Edit::SetGroup { ids, group_id } => {
            let selected: HashSet<&str> = ids.iter().map(String::as_str).collect();
            for element in board.elements.iter_mut() {
                if selected.contains(element.id()) {
                    element.set_group_id(group_id.clone());
                }
            }
            match group_id {
                Some(gid) => {
                    if !board.groups.iter().any(|g| &g.id == gid) {
                        board.groups.push(Group {
                            id: gid.clone(),
                            label: None,
                        });
                    }
                }
                None => {
                    prune_groups(board);
                }
            }
        }
        Edit::SetOrder { ids } => {
            // Reorder the listed elements among the slots they already occupy,
            // leaving unlisted (e.g. peer-added) elements where they are.
            let rank: HashMap<&str, usize> = ids
                .iter()
                .enumerate()
                .map(|(index, id)| (id.as_str(), index))
                .collect();
            let mut listed: Vec<Element> = board
                .elements
                .iter()
                .filter(|element| rank.contains_key(element.id()))
                .cloned()
                .collect();
            listed.sort_by_key(|element| rank.get(element.id()).copied().unwrap_or(usize::MAX));
            let mut next = 0;
            for slot in board.elements.iter_mut() {
                if rank.contains_key(slot.id()) {
                    if let Some(element) = listed.get(next) {
                        *slot = element.clone();
                        next += 1;
                    }
                }
            }
        }
    }
}

/// Remove group definitions that no longer have any member elements.
fn prune_groups(board: &mut Board) {
    let used: HashSet<String> = board
        .elements
        .iter()
        .filter_map(|e| e.group_id().cloned())
        .collect();
    board.groups.retain(|g| used.contains(&g.id));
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
    use crate::model::{Bounds, ElementBase, Rectangle};
    use crate::protocol::ReorderPosition;

    fn rect(id: &str, group: Option<&str>) -> Element {
        Element::Rectangle(Rectangle {
            base: ElementBase {
                id: id.to_string(),
                rotation: 0.0,
                stroke: None,
                fill: None,
                meta: None,
                group_id: group.map(str::to_string),
            },
            bounds: Bounds {
                x: 0.0,
                y: 0.0,
                width: 10.0,
                height: 10.0,
            },
            text: None,
        })
    }

    fn empty_board() -> Board {
        Board {
            schema: "board-v1".to_string(),
            kind: "mori.board".to_string(),
            version: 1,
            id: Uuid::nil(),
            title: "t".to_string(),
            created_at: Utc::now(),
            updated_at: Utc::now(),
            elements: Vec::new(),
            groups: Vec::new(),
        }
    }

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
    fn upsert_with_group_creates_group_definition() {
        let mut board = empty_board();
        apply_edit(
            &mut board,
            &Edit::UpsertElement {
                element: rect("a", Some("g1")),
            },
        );
        assert_eq!(board.elements.len(), 1);
        assert!(board.groups.iter().any(|g| g.id == "g1"));
    }

    #[test]
    fn delete_prunes_empty_groups() {
        let mut board = empty_board();
        apply_edit(
            &mut board,
            &Edit::UpsertElement {
                element: rect("a", Some("g1")),
            },
        );
        apply_edit(
            &mut board,
            &Edit::DeleteElement {
                id: "a".to_string(),
            },
        );
        assert!(board.elements.is_empty());
        assert!(board.groups.is_empty());
    }

    #[test]
    fn reorder_moves_selected_to_front() {
        let mut board = empty_board();
        for id in ["a", "b", "c"] {
            apply_edit(
                &mut board,
                &Edit::UpsertElement {
                    element: rect(id, None),
                },
            );
        }
        apply_edit(
            &mut board,
            &Edit::Reorder {
                ids: vec!["a".to_string()],
                position: ReorderPosition::Front,
            },
        );
        let order: Vec<&str> = board.elements.iter().map(|e| e.id()).collect();
        assert_eq!(order, vec!["b", "c", "a"]);
    }

    #[test]
    fn set_order_reorders_listed_elements_in_place() {
        let mut board = empty_board();
        for id in ["a", "b", "c", "d"] {
            apply_edit(
                &mut board,
                &Edit::UpsertElement {
                    element: rect(id, None),
                },
            );
        }
        // Put "a" and "c" back into the relative order "c", "a" without
        // disturbing "b" and "d", which keep their slots.
        apply_edit(
            &mut board,
            &Edit::SetOrder {
                ids: vec!["c".to_string(), "a".to_string()],
            },
        );
        let order: Vec<&str> = board.elements.iter().map(|e| e.id()).collect();
        assert_eq!(order, vec!["c", "b", "a", "d"]);
    }

    #[test]
    fn set_group_assigns_and_merges() {
        let mut board = empty_board();
        for id in ["a", "b"] {
            apply_edit(
                &mut board,
                &Edit::UpsertElement {
                    element: rect(id, None),
                },
            );
        }
        apply_edit(
            &mut board,
            &Edit::SetGroup {
                ids: vec!["a".to_string(), "b".to_string()],
                group_id: Some("g9".to_string()),
            },
        );
        assert!(board
            .elements
            .iter()
            .all(|e| e.group_id().map(String::as_str) == Some("g9")));
        assert!(board.groups.iter().any(|g| g.id == "g9"));
    }

    #[test]
    fn batch_applies_edits_in_order() {
        let mut board = empty_board();
        apply_edit(
            &mut board,
            &Edit::Batch {
                edits: vec![
                    Edit::UpsertElement {
                        element: rect("a", None),
                    },
                    Edit::UpsertElement {
                        element: rect("b", None),
                    },
                    Edit::UpsertElement {
                        element: rect("c", None),
                    },
                    Edit::DeleteElement {
                        id: "a".to_string(),
                    },
                ],
            },
        );
        let order: Vec<&str> = board.elements.iter().map(|e| e.id()).collect();
        assert_eq!(order, vec!["b", "c"]);
    }

    #[test]
    fn edit_count_flattens_nested_batches() {
        let edit = Edit::Batch {
            edits: vec![
                Edit::UpsertElement {
                    element: rect("a", None),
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
