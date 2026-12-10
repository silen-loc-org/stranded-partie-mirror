//! Rooms, membership and fan-out. No game logic lives here.
//!
//! Locking: `Hub::rooms` may be held while taking a `Room::inner` lock, never
//! the other way round. No lock is held across an `.await`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex};

use axum::extract::ws::{Message, Utf8Bytes};
use bytes::Bytes;
use partie_protocol::{
    ClientFrame, GameId, PeerId, PeerInfo, RoomName, RoomSummary, Route, ServerMsg, StateKey,
    StoredEvent, encode_event, encode_live, encode_live_at, now_ms,
};
use partie_storage::{DeleteOutcome, PendingHistory, RoomId, Storage, StorageError};
use serde_json::value::RawValue;
use tokio::sync::{Notify, mpsc};
use tracing::{debug, info, warn};

use crate::lock;

/// Outgoing queue of one connection.
pub(crate) type Tx = mpsc::Sender<Message>;

/// A connection's handles as stored in a room.
#[derive(Clone)]
pub(crate) struct Member {
    pub(crate) info: PeerInfo,
    pub(crate) tx: Tx,
    /// Notified when the connection cannot keep up and must be dropped.
    pub(crate) kick: Arc<Notify>,
    /// Gets live events as `KIND_LIVE_AT` (with the relay's receive time).
    pub(crate) stamps: bool,
}

impl Member {
    fn deliver(&self, msg: Message) {
        if let Err(mpsc::error::TrySendError::Full(_)) = self.tx.try_send(msg) {
            warn!(
                peer = self.info.id.0,
                "outbox full; disconnecting slow client"
            );
            self.kick.notify_one();
        }
    }
}

pub(crate) struct Room {
    game: GameId,
    name: RoomName,
    db: RoomId,
    /// `uid` of whoever created the room, if known.
    creator: Option<String>,
    inner: Mutex<RoomInner>,
}

struct RoomInner {
    members: Vec<Member>,
    next_seq: u64,
    last_active: f64,
    state: BTreeMap<String, Box<RawValue>>,
    max: Option<u16>,
    closed: bool,
}

impl Room {
    pub(crate) fn is(&self, game: &GameId, name: &RoomName) -> bool {
        self.game == *game && self.name == *name
    }

    fn summary(&self, inner: &RoomInner) -> RoomSummary {
        RoomSummary {
            game: self.game.to_string(),
            room: self.name.to_string(),
            players: u16::try_from(inner.members.len()).unwrap_or(u16::MAX),
            max: inner.max,
            seq: inner.next_seq - 1,
            last_active: inner.last_active,
            mine: false,
        }
    }
}

/// Whether the player `viewer` created a room whose creator is `creator`.
fn is_creator(creator: Option<&str>, viewer: Option<&str>) -> bool {
    creator.is_some() && creator == viewer
}

/// Everything a connection needs after a successful join.
pub(crate) struct Joined {
    pub(crate) room: Arc<Room>,
    pub(crate) welcome: ServerMsg,
    pub(crate) seq: u64,
    pub(crate) history: PendingHistory,
}

/// Why a request was refused: `(code, message)`.
pub(crate) type Refusal = (&'static str, String);

/// A lobby subscriber: its outbox and `uid` (to mark the rooms it created).
struct Watcher {
    tx: Tx,
    uid: Option<String>,
}

pub(crate) struct Hub {
    rooms: Mutex<HashMap<(GameId, RoomName), Arc<Room>>>,
    lobby: Mutex<HashMap<PeerId, Watcher>>,
    ids: Mutex<(u16, HashSet<u16>)>,
    storage: Storage,
    history_limit: u32,
}

pub(crate) fn text(msg: &ServerMsg) -> Message {
    Message::Text(Utf8Bytes::from(msg.to_json()))
}

impl Hub {
    pub(crate) fn new(storage: Storage, history_limit: u32) -> Self {
        Self {
            rooms: Mutex::default(),
            lobby: Mutex::default(),
            ids: Mutex::new((0, HashSet::new())),
            storage,
            history_limit,
        }
    }

    pub(crate) fn alloc_id(&self) -> Option<PeerId> {
        let mut guard = lock(&self.ids);
        let (next, used) = &mut *guard;
        if used.len() >= usize::from(u16::MAX) {
            return None;
        }
        loop {
            *next = next.wrapping_add(1);
            if *next != 0 && used.insert(*next) {
                return Some(PeerId(*next));
            }
        }
    }

    pub(crate) fn free_id(&self, id: PeerId) {
        lock(&self.ids).1.remove(&id.0);
        lock(&self.lobby).remove(&id);
    }

    pub(crate) fn lobby(&self, id: PeerId, tx: &Tx, uid: Option<&str>, on: bool) {
        let mut lobby = lock(&self.lobby);
        if on {
            let watcher = Watcher {
                tx: tx.clone(),
                uid: uid.map(str::to_owned),
            };
            lobby.insert(id, watcher);
        } else {
            lobby.remove(&id);
        }
    }

    /// Send a room's new summary to every lobby subscriber, marked `mine`
    /// for its creator.
    fn notify_lobby(&self, room: &Room, summary: &RoomSummary) {
        let (mut mine, mut theirs) = (None, None);
        for w in lock(&self.lobby).values() {
            let is_mine = is_creator(room.creator.as_deref(), w.uid.as_deref());
            let slot = if is_mine { &mut mine } else { &mut theirs };
            let msg = slot.get_or_insert_with(|| {
                text(&ServerMsg::Room {
                    room: RoomSummary {
                        mine: is_mine,
                        ..summary.clone()
                    },
                })
            });
            let _ = w.tx.try_send(msg.clone());
        }
    }

    /// The live room for `key`, or a fresh one loaded from storage.
    async fn room(
        &self,
        game: &GameId,
        name: &RoomName,
        max: Option<u16>,
        uid: &str,
    ) -> Result<Arc<Room>, StorageError> {
        let key = (game.clone(), name.clone());
        let live = |rooms: &HashMap<_, Arc<Room>>| {
            rooms.get(&key).filter(|r| !lock(&r.inner).closed).cloned()
        };
        if let Some(room) = live(&lock(&self.rooms)) {
            return Ok(room);
        }
        let record = self.storage.open_room(game, name, uid).await?;
        let mut rooms = lock(&self.rooms);
        if let Some(room) = live(&rooms) {
            return Ok(room);
        }
        let state = record
            .state
            .into_iter()
            .filter_map(|(k, v)| RawValue::from_string(v).ok().map(|v| (k, v)))
            .collect();
        let room = Arc::new(Room {
            game: game.clone(),
            name: name.clone(),
            db: record.id,
            creator: record.creator,
            inner: Mutex::new(RoomInner {
                members: Vec::new(),
                next_seq: record.last_seq + 1,
                last_active: now_ms(),
                state,
                max: max.filter(|m| *m > 0),
                closed: false,
            }),
        });
        info!(game = %game, room = %name, seq = record.last_seq, "room opened");
        rooms.insert(key, Arc::clone(&room));
        Ok(room)
    }

    /// Add `member` to a room. The history read is queued under the room lock,
    /// so it ends exactly where live delivery to the new member begins.
    pub(crate) async fn join(
        &self,
        member: Member,
        game: &GameId,
        name: &RoomName,
        since: Option<u64>,
        max: Option<u16>,
    ) -> Result<Joined, Refusal> {
        loop {
            let room = self
                .room(game, name, max, &member.info.uid)
                .await
                .map_err(|e| ("storage", format!("could not open room: {e}")))?;
            let mut inner = lock(&room.inner);
            if inner.closed {
                continue; // emptied while we waited; `room()` opens a fresh one
            }
            if inner
                .max
                .is_some_and(|m| inner.members.len() >= usize::from(m))
            {
                return Err(("room_full", format!("{name} is full")));
            }
            let joined = text(&ServerMsg::PeerJoined {
                peer: member.info.clone(),
            });
            inner.members.iter().for_each(|m| m.deliver(joined.clone()));
            inner.members.push(member);
            let seq = inner.next_seq - 1;
            let after = since.filter(|s| *s <= seq).unwrap_or(0);
            let history = self
                .storage
                .history(room.db, after, seq, self.history_limit);
            let welcome = ServerMsg::Joined {
                game: game.to_string(),
                room: name.to_string(),
                host: inner.members[0].info.id,
                peers: inner.members.iter().map(|m| m.info.clone()).collect(),
                state: inner.state.clone(),
                seq,
            };
            let summary = room.summary(&inner);
            drop(inner);
            self.notify_lobby(&room, &summary);
            return Ok(Joined {
                room,
                welcome,
                seq,
                history,
            });
        }
    }

    pub(crate) fn leave(&self, room: &Arc<Room>, id: PeerId) {
        let mut inner = lock(&room.inner);
        let Some(pos) = inner.members.iter().position(|m| m.info.id == id) else {
            return;
        };
        inner.members.remove(pos);
        let left = text(&ServerMsg::PeerLeft { id });
        inner.members.iter().for_each(|m| m.deliver(left.clone()));
        if pos == 0
            && let Some(host) = inner.members.first().map(|m| m.info.id)
        {
            let msg = text(&ServerMsg::Host { id: host });
            inner.members.iter().for_each(|m| m.deliver(msg.clone()));
        }
        inner.closed = inner.members.is_empty();
        let (closed, summary) = (inner.closed, room.summary(&inner));
        drop(inner);
        if closed {
            let mut rooms = lock(&self.rooms);
            let key = (room.game.clone(), room.name.clone());
            if rooms.get(&key).is_some_and(|r| Arc::ptr_eq(r, room)) {
                rooms.remove(&key);
                debug!(game = %room.game, room = %room.name, "room closed");
            }
        }
        self.notify_lobby(room, &summary);
    }

    /// Delete a room if `creator` created it (`None`: whoever did, for
    /// admins): its history and state go, its members are sent out and the
    /// lobby is told. `by` (the requester) is skipped; the caller answers it.
    pub(crate) async fn delete(
        &self,
        game: &GameId,
        name: &RoomName,
        by: PeerId,
        creator: Option<&str>,
    ) -> Result<(), Refusal> {
        let id = match self.storage.delete_room(game, name, creator).await {
            Ok(DeleteOutcome::Deleted(id)) => id,
            Ok(DeleteOutcome::Missing) => {
                return Err(("no_room", format!("{name} does not exist")));
            }
            Ok(DeleteOutcome::NotCreator) => {
                return Err((
                    "not_creator",
                    "only the room's creator can delete it".into(),
                ));
            }
            Err(e) => return Err(("storage", format!("could not delete room: {e}"))),
        };
        let msg = text(&ServerMsg::Deleted {
            game: game.to_string(),
            room: name.to_string(),
        });
        let key = (game.clone(), name.clone());
        let live = {
            let mut rooms = lock(&self.rooms);
            let live = rooms.get(&key).is_some_and(|r| r.db == id);
            live.then(|| rooms.remove(&key)).flatten()
        };
        if let Some(room) = live {
            let mut inner = lock(&room.inner);
            inner.closed = true;
            let members = std::mem::take(&mut inner.members);
            drop(inner);
            broadcast(&members, &msg, Some(by));
        }
        for (peer, w) in lock(&self.lobby).iter() {
            if *peer != by {
                let _ = w.tx.try_send(msg.clone());
            }
        }
        Ok(())
    }

    /// Fan a client event out to its room, persisting it first if asked.
    pub(crate) fn relay(&self, room: &Room, from: PeerId, frame: ClientFrame<'_>) {
        if frame.persist {
            let mut inner = lock(&room.inner);
            if inner.closed {
                return; // deleted under us
            }
            let event = StoredEvent {
                seq: inner.next_seq,
                at: now_ms(),
                from,
                payload: frame.payload.to_vec(),
            };
            inner.next_seq += 1;
            inner.last_active = event.at;
            let msg = Message::Binary(Bytes::from(encode_event(&event)));
            self.storage.append(room.db, event);
            broadcast(
                &inner.members,
                &msg,
                (frame.route == Route::Others).then_some(from),
            );
            return;
        }
        let live = Live::new(from, frame.payload);
        let inner = lock(&room.inner);
        match frame.route {
            Route::Others => live.broadcast(&inner.members, Some(from)),
            Route::All => live.broadcast(&inner.members, None),
            Route::Direct(to) => {
                if let Some(m) = inner.members.iter().find(|m| m.info.id == to) {
                    m.deliver(live.for_member(m));
                }
            }
        }
    }

    /// Update one shared-state key and tell the whole room.
    pub(crate) fn set_state(
        &self,
        room: &Room,
        from: PeerId,
        key: &str,
        value: &serde_json::Value,
    ) -> Result<(), Refusal> {
        let key = StateKey::new(key).map_err(|e| ("bad_key", e.to_string()))?;
        let raw = value.to_string();
        if raw.len() > partie_protocol::MAX_STATE_VALUE_BYTES {
            return Err(("too_large", "state value too large".into()));
        }
        let raw = RawValue::from_string(raw).map_err(|e| ("bad_value", e.to_string()))?;
        let mut inner = lock(&room.inner);
        if inner.closed {
            return Err(("not_in_room", "this room was deleted".into()));
        }
        let key = key.as_str().to_owned();
        if value.is_null() {
            inner.state.remove(&key);
            self.storage.set_state(room.db, key.clone(), None);
        } else {
            if !inner.state.contains_key(&key)
                && inner.state.len() >= partie_protocol::MAX_STATE_KEYS
            {
                return Err(("too_many_keys", "room state is full".into()));
            }
            inner.state.insert(key.clone(), raw.clone());
            self.storage
                .set_state(room.db, key.clone(), Some(raw.get().to_owned()));
        }
        let msg = text(&ServerMsg::Set {
            k: key,
            v: raw,
            from,
        });
        broadcast(&inner.members, &msg, None);
        Ok(())
    }

    /// Known rooms with live player counts, busiest first.
    /// `viewer` is the asking player's `uid`, to mark the rooms they created.
    pub(crate) async fn rooms(
        &self,
        game: Option<&GameId>,
        viewer: Option<&str>,
    ) -> Result<Vec<RoomSummary>, Refusal> {
        let rows = self
            .storage
            .list_rooms(game, 200)
            .await
            .map_err(|e| ("storage", e.to_string()))?;
        let live = lock(&self.rooms);
        let mut rooms: Vec<RoomSummary> = rows
            .into_iter()
            .map(|row| {
                let key = GameId::new(&row.game)
                    .ok()
                    .zip(RoomName::new(&row.name).ok());
                let mine = is_creator(row.creator.as_deref(), viewer);
                match key.and_then(|k| live.get(&k)) {
                    Some(room) => RoomSummary {
                        mine,
                        ..room.summary(&lock(&room.inner))
                    },
                    None => RoomSummary {
                        game: row.game,
                        room: row.name,
                        players: 0,
                        max: None,
                        seq: row.last_seq,
                        last_active: row.last_active,
                        mine,
                    },
                }
            })
            .collect();
        drop(live);
        rooms.sort_by(|a, b| {
            b.players
                .cmp(&a.players)
                .then(b.last_active.total_cmp(&a.last_active))
        });
        rooms.truncate(100);
        Ok(rooms)
    }
}

/// An ephemeral event in both encodings: plain, and stamped for members that asked.
struct Live {
    plain: Message,
    stamped: Message,
}

impl Live {
    fn new(from: PeerId, payload: &[u8]) -> Self {
        Self {
            plain: Message::Binary(Bytes::from(encode_live(from, payload))),
            stamped: Message::Binary(Bytes::from(encode_live_at(from, now_ms(), payload))),
        }
    }

    fn for_member(&self, m: &Member) -> Message {
        if m.stamps {
            self.stamped.clone()
        } else {
            self.plain.clone()
        }
    }

    fn broadcast(&self, members: &[Member], skip: Option<PeerId>) {
        members
            .iter()
            .filter(|m| Some(m.info.id) != skip)
            .for_each(|m| m.deliver(self.for_member(m)));
    }
}

fn broadcast(members: &[Member], msg: &Message, skip: Option<PeerId>) {
    members
        .iter()
        .filter(|m| Some(m.info.id) != skip)
        .for_each(|m| m.deliver(msg.clone()));
}
