//! Redis/Valkey-backed distributed board hub.
//!
//! PostgreSQL is the ordering authority; Redis carries ephemeral board events
//! (APPLY/PRESENCE/CURSOR/BOARD_DELETED), presence entries with TTLs, and
//! health signalling between replicas.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex, Weak};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::Utc;
use futures_util::StreamExt;
use redis::aio::ConnectionManager;
use tokio::sync::{broadcast, oneshot, watch, Mutex};
use tokio::task::AbortHandle;
use uuid::Uuid;

use crate::edits::{apply_edit, EditActor};
use crate::fanout::{
    board_channel, presence_key, sorted_roster, FanoutEvent, PresenceEntry, SequenceTracker,
};
use crate::hub::{BoardHub, CloseReason, HubError, JoinedBoard};
use crate::model::Board;
use crate::protocol::{msg, Apply, CursorPresence, Edit, Frame, Participant, Presence};
use crate::storage::Storage;

const PRESENCE_LUA: &str = r#"
local key = KEYS[1]
local now = tonumber(ARGV[1])
local op = ARGV[2]
local conn = ARGV[3]
local value = ARGV[4]
local entries = redis.call('HGETALL', key)
for i = 1, #entries, 2 do
  local field = entries[i]
  local raw = entries[i + 1]
  local ok, entry = pcall(cjson.decode, raw)
  if not ok or not entry.expires_at_ms or tonumber(entry.expires_at_ms) <= now then
    redis.call('HDEL', key, field)
  end
end
if op == 'remove' then
  redis.call('HDEL', key, conn)
elseif op == 'upsert' then
  redis.call('HSET', key, conn, value)
end
local remaining = redis.call('HGETALL', key)
local result = {}
for i = 2, #remaining, 2 do
  table.insert(result, remaining[i])
end
return result
"#;

#[derive(Debug, Clone)]
pub struct RedisHubConfig {
    pub url: String,
    pub presence_ttl: Duration,
    pub reconcile_interval: Duration,
    pub gap_timeout: Duration,
    pub command_timeout: Duration,
    pub presence_tick: Duration,
}

impl RedisHubConfig {
    pub fn new(url: impl Into<String>) -> Self {
        Self {
            url: url.into(),
            presence_ttl: Duration::from_secs(75),
            reconcile_interval: Duration::from_secs(30),
            gap_timeout: Duration::from_millis(2000),
            command_timeout: Duration::from_millis(2000),
            presence_tick: Duration::from_secs(15),
        }
    }
}

/// Redact credentials from a Redis/Valkey URL for logging.
pub fn redact_redis_url(url: &str) -> String {
    match url::Url::parse(url) {
        Ok(mut parsed) => {
            if parsed.password().is_some() {
                let _ = parsed.set_password(Some("***"));
            }
            parsed.to_string()
        }
        Err(_) => url.to_string(),
    }
}

struct DistributedRoom {
    board_id: Uuid,
    state: Mutex<RoomMirror>,
    frames: broadcast::Sender<Vec<u8>>,
    close: watch::Sender<Option<CloseReason>>,
    local: Mutex<HashMap<Uuid, Participant>>,
    last_presence: Mutex<String>,
    subscriber: StdMutex<Option<AbortHandle>>,
}

struct RoomMirror {
    board: Board,
    tracker: SequenceTracker,
}

impl DistributedRoom {
    fn new(board_id: Uuid, board: Board, revision: i64) -> Self {
        let (frames, _) = broadcast::channel(128);
        let (close, _) = watch::channel(None);
        Self {
            board_id,
            state: Mutex::new(RoomMirror {
                board,
                tracker: SequenceTracker::new(revision),
            }),
            frames,
            close,
            local: Mutex::new(HashMap::new()),
            last_presence: Mutex::new(String::new()),
            subscriber: StdMutex::new(None),
        }
    }
}

pub struct RedisBoardHub {
    storage: Arc<dyn Storage>,
    config: RedisHubConfig,
    client: redis::Client,
    commands: ConnectionManager,
    rooms: Mutex<HashMap<Uuid, Arc<DistributedRoom>>>,
    healthy: Arc<AtomicBool>,
    self_weak: StdMutex<Option<Weak<RedisBoardHub>>>,
}

impl RedisBoardHub {
    pub async fn connect(
        storage: Arc<dyn Storage>,
        config: RedisHubConfig,
    ) -> Result<Arc<Self>, HubError> {
        let client = redis::Client::open(config.url.as_str())
            .map_err(|err| HubError::Unavailable(format!("invalid Redis URL: {err}")))?;
        let commands = client
            .get_connection_manager()
            .await
            .map_err(|err| HubError::Unavailable(format!("Redis connect failed: {err}")))?;
        let mut ping_conn = commands.clone();
        let ping: String = redis::cmd("PING")
            .query_async(&mut ping_conn)
            .await
            .map_err(|err| HubError::Unavailable(format!("Redis PING failed: {err}")))?;
        if !ping.eq_ignore_ascii_case("PONG") {
            return Err(HubError::Unavailable("Redis PING returned no PONG".into()));
        }
        let mut probe = client
            .get_async_pubsub()
            .await
            .map_err(|err| HubError::Unavailable(format!("Redis pub/sub connect failed: {err}")))?;
        probe.subscribe("mori:__health").await.map_err(|err| {
            HubError::Unavailable(format!("Redis pub/sub subscribe failed: {err}"))
        })?;
        drop(probe);

        let hub = Arc::new(Self {
            storage,
            config,
            client,
            commands,
            rooms: Mutex::new(HashMap::new()),
            healthy: Arc::new(AtomicBool::new(true)),
            self_weak: StdMutex::new(None),
        });
        *hub.self_weak.lock().unwrap() = Some(Arc::downgrade(&hub));
        hub.spawn_background_tasks();
        Ok(hub)
    }

    pub fn is_healthy(&self) -> bool {
        self.healthy.load(Ordering::SeqCst)
    }

    fn spawn_background_tasks(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let interval = self.config.presence_tick;
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(interval);
            loop {
                ticker.tick().await;
                let Some(hub) = weak.upgrade() else { break };
                hub.presence_tick().await;
            }
        });

        let weak = Arc::downgrade(self);
        let interval = self.config.reconcile_interval;
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(interval);
            ticker.tick().await;
            loop {
                ticker.tick().await;
                let Some(hub) = weak.upgrade() else { break };
                hub.reconcile().await;
            }
        });

        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(2));
            loop {
                ticker.tick().await;
                let Some(hub) = weak.upgrade() else { break };
                if !hub.is_healthy() {
                    hub.try_recover().await;
                }
            }
        });
    }

    async fn command<T>(&self, cmd: &redis::Cmd, timeout: Duration) -> Result<T, HubError>
    where
        T: redis::FromRedisValue,
    {
        let mut conn = self.commands.clone();
        match tokio::time::timeout(timeout, cmd.query_async::<T>(&mut conn)).await {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(err)) => Err(HubError::Unavailable(format!(
                "Redis command failed: {err}"
            ))),
            Err(_) => Err(HubError::Unavailable("Redis command timed out".into())),
        }
    }

    async fn publish_event(&self, board_id: Uuid, event: &FanoutEvent) -> Result<(), HubError> {
        let payload =
            serde_json::to_string(event).map_err(|err| HubError::Other(err.to_string()))?;
        let mut cmd = redis::cmd("PUBLISH");
        cmd.arg(board_channel(board_id)).arg(payload);
        self.command::<i64>(&cmd, self.config.command_timeout)
            .await
            .map(|_| ())
    }

    async fn fail_closed(&self, reason: &str) {
        let was_healthy = self.healthy.swap(false, Ordering::SeqCst);
        if was_healthy {
            tracing::error!(reason, "Redis/Valkey fanout unavailable; failing closed");
        }
        let rooms: Vec<Arc<DistributedRoom>> = {
            let mut map = self.rooms.lock().await;
            map.drain().map(|(_, room)| room).collect()
        };
        for room in rooms {
            let _ = room.close.send(Some(CloseReason::Reconnect));
            if let Some(handle) = room.subscriber.lock().unwrap().take() {
                handle.abort();
            }
        }
    }

    async fn try_recover(&self) -> bool {
        let mut conn = self.commands.clone();
        let ping = tokio::time::timeout(
            self.config.command_timeout,
            redis::cmd("PING").query_async::<String>(&mut conn),
        )
        .await;
        let ok = matches!(ping, Ok(Ok(value)) if value.eq_ignore_ascii_case("PONG"));
        if !ok {
            return false;
        }
        let probe = tokio::time::timeout(self.config.command_timeout, async {
            let mut pubsub = self.client.get_async_pubsub().await?;
            pubsub.subscribe("mori:__health").await?;
            Ok::<(), redis::RedisError>(())
        })
        .await;
        if !matches!(probe, Ok(Ok(()))) {
            return false;
        }
        self.healthy.store(true, Ordering::SeqCst);
        tracing::info!("Redis/Valkey fanout recovered");
        true
    }

    async fn presence_update(
        &self,
        board_id: Uuid,
        op: &str,
        connection_id: Uuid,
        entry: Option<&PresenceEntry>,
    ) -> Result<Presence, HubError> {
        let now = Utc::now().timestamp_millis();
        let key = presence_key(board_id);
        let conn = connection_id.to_string();
        let value = match entry {
            Some(entry) => entry
                .encode()
                .map_err(|err| HubError::Other(err.to_string()))?,
            None => String::new(),
        };
        let mut cmd = redis::cmd("EVAL");
        cmd.arg(PRESENCE_LUA)
            .arg(1)
            .arg(key)
            .arg(now)
            .arg(op)
            .arg(conn)
            .arg(value);
        let raw_entries: Vec<String> = self.command(&cmd, self.config.command_timeout).await?;
        let participants = raw_entries
            .iter()
            .filter_map(|raw| PresenceEntry::decode(raw).ok())
            .filter(|entry| entry.expires_at_ms > now)
            .map(|entry| entry.participant);
        Ok(sorted_roster(participants))
    }

    async fn publish_presence_if_changed(
        &self,
        room: &Arc<DistributedRoom>,
        presence: Presence,
    ) -> Result<(), HubError> {
        let serialized = serde_json::to_string(&presence).unwrap_or_default();
        let changed = {
            let mut last = room.last_presence.lock().await;
            if *last == serialized {
                false
            } else {
                *last = serialized;
                true
            }
        };
        if changed {
            self.publish_event(room.board_id, &FanoutEvent::Presence { presence })
                .await?;
        }
        Ok(())
    }

    async fn upsert_presence_for(
        &self,
        room: &Arc<DistributedRoom>,
        participant: &Participant,
    ) -> Result<(), HubError> {
        let entry = PresenceEntry {
            participant: participant.clone(),
            expires_at_ms: Utc::now().timestamp_millis()
                + self.config.presence_ttl.as_millis() as i64,
        };
        let presence = self
            .presence_update(
                room.board_id,
                "upsert",
                participant.connection_id,
                Some(&entry),
            )
            .await?;
        self.publish_presence_if_changed(room, presence).await
    }

    async fn remove_presence_for(
        &self,
        board_id: Uuid,
        room: Option<&Arc<DistributedRoom>>,
        connection_id: Uuid,
    ) {
        match self
            .presence_update(board_id, "remove", connection_id, None)
            .await
        {
            Ok(presence) => {
                if let Some(room) = room {
                    let _ = self.publish_presence_if_changed(room, presence).await;
                }
            }
            Err(err) => tracing::warn!(%board_id, error = %err, "failed to remove presence entry"),
        }
    }

    async fn start_subscriber(
        &self,
        room: Arc<DistributedRoom>,
    ) -> Result<(AbortHandle, oneshot::Sender<()>), HubError> {
        let client = self.client.clone();
        let channel = board_channel(room.board_id);
        let weak = self
            .self_weak
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| HubError::Unavailable("hub weak reference unavailable".into()))?;
        let (ready_tx, ready_rx) = oneshot::channel::<Result<(), String>>();
        let (go_tx, go_rx) = oneshot::channel::<()>();
        let task_room = room.clone();
        let gap_timeout = self.config.gap_timeout;
        let task = tokio::spawn(async move {
            let setup = async {
                let mut pubsub = client
                    .get_async_pubsub()
                    .await
                    .map_err(|err| err.to_string())?;
                pubsub
                    .subscribe(&channel)
                    .await
                    .map_err(|err| err.to_string())?;
                Ok::<redis::aio::PubSub, String>(pubsub)
            }
            .await;
            let mut pubsub = match setup {
                Ok(pubsub) => {
                    let _ = ready_tx.send(Ok(()));
                    pubsub
                }
                Err(err) => {
                    let _ = ready_tx.send(Err(err));
                    return;
                }
            };
            if go_rx.await.is_err() {
                return;
            }
            loop {
                let msg = match pubsub.on_message().next().await {
                    Some(msg) => msg,
                    None => {
                        Self::report_subscriber_failure(
                            &weak,
                            task_room.board_id,
                            "subscriber stream ended",
                        );
                        return;
                    }
                };
                let payload = match msg.get_payload::<String>() {
                    Ok(payload) => payload,
                    Err(err) => {
                        tracing::warn!(board_id = %task_room.board_id, error = %err, "invalid fanout payload");
                        continue;
                    }
                };
                let event: FanoutEvent = match serde_json::from_str(&payload) {
                    Ok(event) => event,
                    Err(err) => {
                        tracing::warn!(board_id = %task_room.board_id, error = %err, "invalid fanout event JSON");
                        continue;
                    }
                };
                let Some(hub) = weak.upgrade() else { return };
                match event {
                    FanoutEvent::Apply { apply } => {
                        let frame = Frame::json(msg::APPLY, &apply).encode();
                        let seq = apply.seq as i64;
                        let deliver = {
                            let mut state = task_room.state.lock().await;
                            let delivered = state.tracker.accept(seq, frame);
                            for bytes in &delivered {
                                if let Ok(decoded) = Frame::decode(bytes) {
                                    if let Ok(applied) = decoded.parse_payload::<Apply>() {
                                        apply_edit(&mut state.board, &applied.edit);
                                        state.board.updated_at = Utc::now();
                                    }
                                }
                            }
                            let gap = state.tracker.gap_expired(Instant::now(), gap_timeout);
                            (delivered, gap)
                        };
                        for bytes in deliver.0 {
                            let _ = task_room.frames.send(bytes);
                        }
                        if deliver.1 {
                            tracing::warn!(board_id = %task_room.board_id, "APPLY sequence gap unresolved; resyncing");
                            hub.close_room(
                                task_room.board_id,
                                &task_room,
                                CloseReason::Reconnect,
                                false,
                            )
                            .await;
                            // Pod-local resync: leave removes this pod's presence
                            // entries; never delete the shared roster.
                            return;
                        }
                    }
                    FanoutEvent::Presence { presence } => {
                        let _ = task_room
                            .frames
                            .send(Frame::json(msg::PRESENCE, &presence).encode());
                    }
                    FanoutEvent::Cursor { cursor } => {
                        let _ = task_room
                            .frames
                            .send(Frame::json(msg::CURSOR, &cursor).encode());
                    }
                    FanoutEvent::BoardDeleted => {
                        hub.close_room(
                            task_room.board_id,
                            &task_room,
                            CloseReason::BoardDeleted,
                            false,
                        )
                        .await;
                        hub.remove_presence_key(task_room.board_id).await;
                        return;
                    }
                }
            }
        });
        let abort = task.abort_handle();
        match ready_rx.await {
            Ok(Ok(())) => Ok((abort, go_tx)),
            Ok(Err(err)) => {
                abort.abort();
                Err(HubError::Unavailable(format!(
                    "Redis subscribe failed: {err}"
                )))
            }
            Err(_) => {
                abort.abort();
                Err(HubError::Unavailable(
                    "Redis subscriber setup cancelled".into(),
                ))
            }
        }
    }

    fn report_subscriber_failure(weak: &Weak<RedisBoardHub>, board_id: Uuid, reason: &str) {
        let reason = format!("{reason} on board {board_id}");
        if let Some(hub) = weak.upgrade() {
            tokio::spawn(async move {
                hub.fail_closed(&reason).await;
            });
        }
    }

    async fn close_room(
        &self,
        board_id: Uuid,
        room: &Arc<DistributedRoom>,
        reason: CloseReason,
        abort_subscriber: bool,
    ) {
        let removed = {
            let mut map = self.rooms.lock().await;
            let matches = map
                .get(&board_id)
                .map(|current| Arc::ptr_eq(current, room))
                .unwrap_or(false);
            if matches {
                map.remove(&board_id);
                true
            } else {
                false
            }
        };
        if removed {
            let _ = room.close.send(Some(reason));
            if abort_subscriber {
                if let Some(handle) = room.subscriber.lock().unwrap().take() {
                    handle.abort();
                }
            }
        }
    }

    async fn remove_presence_key(&self, board_id: Uuid) {
        let mut cmd = redis::cmd("DEL");
        cmd.arg(presence_key(board_id));
        let _ = self.command::<i64>(&cmd, self.config.command_timeout).await;
    }

    async fn presence_tick(&self) {
        if !self.is_healthy() {
            return;
        }
        let rooms: Vec<Arc<DistributedRoom>> = self.rooms.lock().await.values().cloned().collect();
        for room in rooms {
            let local: Vec<Participant> = room.local.lock().await.values().cloned().collect();
            // Refresh every local participant and prune expired entries once.
            if local.is_empty() {
                match self
                    .presence_update(room.board_id, "prune", Uuid::nil(), None)
                    .await
                {
                    Ok(presence) => {
                        if let Err(err) = self.publish_presence_if_changed(&room, presence).await {
                            tracing::warn!(error = %err, "presence prune publish failed");
                            self.fail_closed("presence tick publish failed").await;
                            return;
                        }
                    }
                    Err(err) => {
                        tracing::warn!(error = %err, "presence prune failed");
                        self.fail_closed("presence tick command failed").await;
                        return;
                    }
                }
                continue;
            }
            for participant in local {
                if let Err(err) = self.upsert_presence_for(&room, &participant).await {
                    tracing::warn!(error = %err, "presence heartbeat failed");
                    self.fail_closed("presence heartbeat failed").await;
                    return;
                }
            }
        }
    }

    async fn reconcile(&self) {
        if !self.is_healthy() {
            return;
        }
        let rooms: Vec<Arc<DistributedRoom>> = self.rooms.lock().await.values().cloned().collect();
        for room in rooms {
            match self.storage.board_revision(room.board_id).await {
                Ok(None) => {
                    tracing::warn!(board_id = %room.board_id, "reconcile: board missing; closing");
                    self.close_room(room.board_id, &room, CloseReason::BoardDeleted, true)
                        .await;
                    self.remove_presence_key(room.board_id).await;
                }
                Ok(Some(revision)) => {
                    let last = room.state.lock().await.tracker.last_seq();
                    if revision != last {
                        tracing::warn!(board_id = %room.board_id, revision, last, "reconcile: revision mismatch; reconnecting");
                        self.close_room(room.board_id, &room, CloseReason::Reconnect, true)
                            .await;
                        // Pod-local resync: leave owns per-connection presence cleanup.
                    }
                }
                Err(err) => {
                    tracing::warn!(board_id = %room.board_id, error = %err, "reconcile: storage error");
                }
            }
        }
    }
}

#[async_trait]
impl BoardHub for RedisBoardHub {
    async fn join(
        &self,
        board_id: Uuid,
        user_id: Uuid,
        participant: Participant,
    ) -> Result<Option<JoinedBoard>, HubError> {
        if !self.is_healthy() {
            return Err(HubError::Unavailable("fanout is unhealthy".into()));
        }
        let mut map = self.rooms.lock().await;
        if let Some(room) = map.get(&board_id).cloned() {
            drop(map);
            let Some(stored) = self.storage.get_board(board_id, user_id).await? else {
                return Ok(None);
            };
            let room_still_registered = self
                .rooms
                .lock()
                .await
                .get(&board_id)
                .map(|current| Arc::ptr_eq(current, &room))
                .unwrap_or(false);
            if !self.is_healthy() || !room_still_registered {
                return Err(HubError::Unavailable(
                    "fanout state changed during join".into(),
                ));
            }
            let mut state = room.state.lock().await;
            if stored.revision != state.tracker.last_seq() {
                let _ = room.close.send(Some(CloseReason::Reconnect));
                state.board = stored.board;
                state.tracker.rebase(stored.revision);
            }
            let board = state.board.clone();
            let frames = room.frames.subscribe();
            let close = room.close.subscribe();
            drop(state);
            room.local
                .lock()
                .await
                .insert(participant.connection_id, participant.clone());
            if let Err(err) = self.upsert_presence_for(&room, &participant).await {
                self.fail_closed("join presence failed").await;
                return Err(err);
            }
            return Ok(Some(JoinedBoard {
                board,
                frames,
                close,
            }));
        }

        let Some(initial) = self.storage.get_board(board_id, user_id).await? else {
            return Ok(None);
        };
        let room = Arc::new(DistributedRoom::new(
            board_id,
            initial.board,
            initial.revision,
        ));
        let (abort, go_tx) = self.start_subscriber(room.clone()).await?;
        *room.subscriber.lock().unwrap() = Some(abort);
        let stored = match self.storage.get_board(board_id, user_id).await {
            Ok(Some(stored)) => stored,
            Ok(None) => {
                if let Some(handle) = room.subscriber.lock().unwrap().take() {
                    handle.abort();
                }
                return Ok(None);
            }
            Err(err) => {
                if let Some(handle) = room.subscriber.lock().unwrap().take() {
                    handle.abort();
                }
                return Err(err.into());
            }
        };
        {
            let mut state = room.state.lock().await;
            state.board = stored.board.clone();
            state.tracker.rebase(stored.revision);
        }
        let frames = room.frames.subscribe();
        let close = room.close.subscribe();
        room.local
            .lock()
            .await
            .insert(participant.connection_id, participant.clone());
        map.insert(board_id, room.clone());
        drop(map);
        let _ = go_tx.send(());
        if let Err(err) = self.upsert_presence_for(&room, &participant).await {
            self.fail_closed("join presence failed").await;
            return Err(err);
        }
        Ok(Some(JoinedBoard {
            board: stored.board,
            frames,
            close,
        }))
    }

    async fn edit(&self, board_id: Uuid, edit: Edit, actor: EditActor) -> Result<(), HubError> {
        if !self.is_healthy() {
            return Err(HubError::Unavailable("fanout is unhealthy".into()));
        }
        let Some(committed) = self.storage.commit_edit(board_id, &edit, &actor).await? else {
            return Err(HubError::Other("board not found".into()));
        };
        let origin = if actor.origin == "agent" {
            crate::protocol::ActorKind::Agent
        } else {
            crate::protocol::ActorKind::User
        };
        let apply = Apply {
            seq: committed.revision as u64,
            edit,
            origin,
        };
        if let Err(err) = self
            .publish_event(board_id, &FanoutEvent::Apply { apply })
            .await
        {
            self.fail_closed("edit publish failed").await;
            return Err(err);
        }
        Ok(())
    }

    async fn cursor(&self, board_id: Uuid, cursor: CursorPresence) -> Result<(), HubError> {
        if !self.is_healthy() {
            return Err(HubError::Unavailable("fanout is unhealthy".into()));
        }
        if let Err(err) = self
            .publish_event(board_id, &FanoutEvent::Cursor { cursor })
            .await
        {
            self.fail_closed("cursor publish failed").await;
            return Err(err);
        }
        Ok(())
    }

    async fn heartbeat(&self, board_id: Uuid, connection_id: Uuid) -> Result<(), HubError> {
        if !self.is_healthy() {
            return Err(HubError::Unavailable("fanout is unhealthy".into()));
        }
        let room = self.rooms.lock().await.get(&board_id).cloned();
        let Some(room) = room else { return Ok(()) };
        let participant = room.local.lock().await.get(&connection_id).cloned();
        let Some(participant) = participant else {
            return Ok(());
        };
        if let Err(err) = self.upsert_presence_for(&room, &participant).await {
            self.fail_closed("heartbeat presence failed").await;
            return Err(err);
        }
        Ok(())
    }

    async fn leave(&self, board_id: Uuid, connection_id: Uuid) {
        let room = self.rooms.lock().await.get(&board_id).cloned();
        if let Some(room) = &room {
            room.local.lock().await.remove(&connection_id);
        }
        // Remove presence even when fail-closed already drained the local room,
        // otherwise reconnects see stale participants until the TTL expires.
        self.remove_presence_for(board_id, room.as_ref(), connection_id)
            .await;
        if let Some(room) = room {
            let empty = room.local.lock().await.is_empty();
            if empty {
                self.close_room(board_id, &room, CloseReason::Reconnect, true)
                    .await;
            }
        }
    }

    async fn delete_board(&self, board_id: Uuid, owner_id: Uuid) -> Result<bool, HubError> {
        let deleted = self.storage.delete_board(board_id, owner_id).await?;
        if !deleted {
            return Ok(false);
        }
        let room = { self.rooms.lock().await.get(&board_id).cloned() };
        if let Some(room) = room {
            self.close_room(board_id, &room, CloseReason::BoardDeleted, true)
                .await;
        }
        self.remove_presence_key(board_id).await;
        if let Err(err) = self
            .publish_event(board_id, &FanoutEvent::BoardDeleted)
            .await
        {
            tracing::warn!(%board_id, error = %err, "board_deleted publish failed");
            self.fail_closed("board_deleted publish failed").await;
        }
        Ok(true)
    }

    async fn health(&self) -> Result<(), HubError> {
        if !self.is_healthy() {
            return Err(HubError::Unavailable("fanout is unhealthy".into()));
        }
        let cmd = redis::cmd("PING");
        match self
            .command::<String>(&cmd, self.config.command_timeout)
            .await
        {
            Ok(pong) if pong.eq_ignore_ascii_case("PONG") => Ok(()),
            Ok(_) => {
                self.fail_closed("readiness PING returned no PONG").await;
                Err(HubError::Unavailable("Redis PING returned no PONG".into()))
            }
            Err(err) => {
                self.fail_closed("readiness PING failed").await;
                Err(err)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_defaults_match_design() {
        let config = RedisHubConfig::new("redis://localhost:6379");
        assert_eq!(config.presence_ttl, Duration::from_secs(75));
        assert_eq!(config.reconcile_interval, Duration::from_secs(30));
        assert_eq!(config.gap_timeout, Duration::from_millis(2000));
        assert_eq!(config.command_timeout, Duration::from_millis(2000));
        assert_eq!(config.presence_tick, Duration::from_secs(15));
    }

    #[test]
    fn redis_url_redacts_password() {
        let redacted = redact_redis_url("rediss://user:secret@example.com:6380/0");
        assert!(!redacted.contains("secret"));
        assert!(redacted.contains("***"));
        assert_eq!(
            redact_redis_url("redis://localhost:6379"),
            "redis://localhost:6379"
        );
    }
}
