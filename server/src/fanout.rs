//! Cross-pod fanout protocol helpers: Redis channel names, event envelopes,
//! per-board sequence ordering, and presence entries/roster formatting.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::protocol::{Apply, CursorPresence, Participant, Presence};

/// Maximum out-of-order APPLY frames buffered before forcing a resync.
pub const MAX_PENDING_FRAMES: usize = 256;

pub fn board_channel(board_id: Uuid) -> String {
    format!("mori:board:{board_id}")
}

pub fn presence_key(board_id: Uuid) -> String {
    format!("mori:presence:{board_id}")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
#[allow(clippy::large_enum_variant)]
pub enum FanoutEvent {
    Apply { apply: Apply },
    Presence { presence: Presence },
    Cursor { cursor: CursorPresence },
    BoardDeleted,
}

/// One participant entry stored in the Redis presence hash.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PresenceEntry {
    pub participant: Participant,
    pub expires_at_ms: i64,
}

impl PresenceEntry {
    pub fn encode(&self) -> Result<String, serde_json::Error> {
        serde_json::to_string(self)
    }

    pub fn decode(raw: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(raw)
    }
}

/// Stable roster formatting: case-insensitive display name, then connection id.
pub fn sorted_roster(entries: impl Iterator<Item = Participant>) -> Presence {
    let mut participants: Vec<Participant> = entries.collect();
    participants.sort_by(|a, b| {
        a.display_name
            .to_lowercase()
            .cmp(&b.display_name.to_lowercase())
            .then_with(|| a.connection_id.cmp(&b.connection_id))
    });
    Presence { participants }
}

/// Per-board sequential APPLY delivery state.
#[derive(Debug, Default)]
pub struct SequenceTracker {
    last: i64,
    pending: BTreeMap<i64, Vec<u8>>,
    gap_since: Option<Instant>,
    capped: bool,
}

impl SequenceTracker {
    pub fn new(last_seq: i64) -> Self {
        Self {
            last: last_seq,
            pending: BTreeMap::new(),
            gap_since: None,
            capped: false,
        }
    }

    pub fn last_seq(&self) -> i64 {
        self.last
    }

    pub fn has_gap(&self) -> bool {
        self.capped || !self.pending.is_empty()
    }

    pub fn gap_since(&self) -> Option<Instant> {
        self.gap_since
    }

    pub fn gap_expired(&self, now: Instant, timeout: Duration) -> bool {
        if self.capped {
            return true;
        }
        self.gap_since
            .map(|since| now.saturating_duration_since(since) >= timeout)
            .unwrap_or(false)
    }

    /// Accept an APPLY frame; return the contiguous frames ready to deliver.
    pub fn accept(&mut self, seq: i64, frame: Vec<u8>) -> Vec<Vec<u8>> {
        if seq <= self.last {
            return Vec::new();
        }
        if seq > self.last + 1 {
            if self.pending.len() >= MAX_PENDING_FRAMES {
                self.capped = true;
            } else {
                self.pending.entry(seq).or_insert(frame);
            }
            if self.gap_since.is_none() {
                self.gap_since = Some(Instant::now());
            }
            return Vec::new();
        }

        let mut out = vec![frame];
        self.last = seq;
        while let Some(next) = self.pending.remove(&(self.last + 1)) {
            out.push(next);
            self.last += 1;
        }
        if !self.capped && self.pending.is_empty() {
            self.gap_since = None;
        }
        out
    }

    /// Reset after a fresh snapshot/resync; buffered frames are discarded.
    pub fn rebase(&mut self, seq: i64) {
        self.last = seq;
        self.pending.clear();
        self.gap_since = None;
        self.capped = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{ActorKind, Apply, CursorPresence, Edit, Frame, Participant, Presence};
    use std::time::{Duration, Instant};
    use uuid::Uuid;

    fn participant(id: u128, name: &str) -> Participant {
        Participant {
            connection_id: Uuid::from_u128(id),
            user_id: Uuid::nil(),
            display_name: name.to_string(),
            kind: ActorKind::User,
        }
    }

    fn apply(seq: i64) -> Apply {
        Apply {
            seq: seq as u64,
            edit: Edit::DeleteElement { id: "x".into() },
            origin: ActorKind::User,
        }
    }

    #[test]
    fn channel_and_key_names_are_stable() {
        let id = Uuid::from_u128(7);
        assert_eq!(board_channel(id), format!("mori:board:{id}"));
        assert_eq!(presence_key(id), format!("mori:presence:{id}"));
    }

    #[test]
    fn fanout_events_round_trip_as_json() {
        let events = vec![
            FanoutEvent::Apply { apply: apply(3) },
            FanoutEvent::Presence {
                presence: Presence {
                    participants: vec![participant(1, "Alice")],
                },
            },
            FanoutEvent::Cursor {
                cursor: CursorPresence {
                    connection_id: Uuid::from_u128(1),
                    user_id: Uuid::nil(),
                    display_name: "Alice".into(),
                    x: 10.0,
                    y: 20.0,
                    selection: vec![],
                },
            },
            FanoutEvent::BoardDeleted,
        ];
        for event in events {
            let json = serde_json::to_string(&event).unwrap();
            assert!(json.contains("\"type\""));
            let back: FanoutEvent = serde_json::from_str(&json).unwrap();
            assert_eq!(format!("{event:?}"), format!("{back:?}"));
        }
    }

    #[test]
    fn presence_entry_round_trips() {
        let entry = PresenceEntry {
            participant: participant(2, "Bob"),
            expires_at_ms: 123456789,
        };
        let raw = entry.encode().unwrap();
        let back = PresenceEntry::decode(&raw).unwrap();
        assert_eq!(back.participant.connection_id, Uuid::from_u128(2));
        assert_eq!(back.expires_at_ms, 123456789);
    }

    #[test]
    fn roster_sorts_case_insensitively_then_connection() {
        let presence = sorted_roster(
            [
                participant(2, "bob"),
                participant(1, "Alice"),
                participant(3, "alice"),
            ]
            .into_iter(),
        );
        let names: Vec<(&str, u128)> = presence
            .participants
            .iter()
            .map(|p| (p.display_name.as_str(), p.connection_id.as_u128()))
            .collect();
        assert_eq!(names, vec![("Alice", 1), ("alice", 3), ("bob", 2)]);
    }

    #[test]
    fn sequence_tracker_orders_dedupes_and_drives_contiguous() {
        let mut t = SequenceTracker::new(4);
        assert_eq!(t.last_seq(), 4);
        assert!(t.accept(4, vec![4]).is_empty()); // duplicate
        assert!(t.accept(6, vec![6]).is_empty()); // ahead
        assert!(t.has_gap());
        assert_eq!(t.accept(5, vec![5]), vec![vec![5], vec![6]]);
        assert_eq!(t.last_seq(), 6);
        assert!(!t.has_gap());
        assert!(t.accept(5, vec![5]).is_empty());
    }

    #[test]
    fn sequence_tracker_gap_timeout_and_cap_and_rebase() {
        let mut t = SequenceTracker::new(0);
        assert!(!t.gap_expired(Instant::now(), Duration::from_secs(1)));
        t.accept(2, vec![2]);
        assert!(!t.gap_expired(Instant::now(), Duration::from_secs(5)));
        let future = Instant::now() + Duration::from_secs(10);
        assert!(t.gap_expired(future, Duration::from_secs(5)));
        t.rebase(7);
        assert_eq!(t.last_seq(), 7);
        assert!(!t.has_gap());

        let mut capped = SequenceTracker::new(0);
        for seq in 2..=260 {
            capped.accept(seq, vec![seq as u8]);
        }
        assert!(capped.has_gap());
        assert!(capped.gap_expired(Instant::now(), Duration::from_secs(999)));
        capped.rebase(300);
        assert!(!capped.has_gap());
        assert_eq!(capped.last_seq(), 300);
    }

    #[test]
    fn test_frame_encode_type() {
        let frame = Frame::json(crate::protocol::msg::PING, &apply(1));
        assert!(!frame.encode().is_empty());
    }
}
