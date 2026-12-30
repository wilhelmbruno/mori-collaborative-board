//! Shared board edit semantics and distributed edit-commit types.
//!
//! `apply_edit` is the pure domain transition used by both the local in-memory
//! room and PostgreSQL's row-locked distributed edit transaction.

use std::collections::{HashMap, HashSet};

use uuid::Uuid;

use crate::model::{Board, Element, Group};
use crate::protocol::{Edit, ReorderPosition};

/// Identity and attribution for an edit committed through a [`crate::storage::Storage`].
#[derive(Debug, Clone)]
pub struct EditActor {
    pub user_id: Uuid,
    pub token_id: Option<Uuid>,
    /// `user` or `agent`, matching the APPLY frame's origin.
    pub origin: String,
}

/// Result of a committed distributed edit transaction.
#[derive(Debug, Clone)]
pub struct CommittedEdit {
    pub board: Board,
    pub revision: i64,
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Bounds, ElementBase, Rectangle};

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
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
            elements: Vec::new(),
            groups: Vec::new(),
        }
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
}
