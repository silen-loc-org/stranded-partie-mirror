//! Wire protocol of the Partie relay.
//!
//! The relay knows nothing about games. Clients talk to it with two kinds of
//! WebSocket frames:
//!
//! * **Text frames** carry JSON control messages ([`ClientMsg`] / [`ServerMsg`]):
//!   joining rooms, clock sync, shared room state, lobby updates.
//! * **Binary frames** carry opaque game events. The first byte of a client
//!   frame says where the event goes ([`Route`]) and whether the relay should
//!   keep it in the room's event history ([`FLAG_PERSIST`]). The relay stamps
//!   the sender (and for persisted events a sequence number and timestamp) and
//!   fans the payload out unchanged. See [`parse_client_frame`] and the
//!   `encode_*` functions for the exact layouts.
//!
//! This crate is pure: no I/O, no async runtime.

mod frame;
mod names;

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

pub use frame::{
    ClientFrame, FLAG_PERSIST, FrameError, KIND_EVENT, KIND_HISTORY, KIND_LIVE, KIND_LIVE_AT,
    ROUTE_ALL, ROUTE_DIRECT, ROUTE_MASK, ROUTE_OTHERS, Route, StoredEvent, encode_event,
    encode_history, encode_live, encode_live_at, parse_client_frame,
};
pub use names::{GameId, NameError, PlayerName, RoomName, StateKey};

/// Version of this protocol, sent to clients in [`ServerMsg::Welcome`].
pub const PROTOCOL_VERSION: u32 = 1;

/// Largest binary frame a client may send, in bytes.
pub const MAX_FRAME_BYTES: usize = 64 * 1024;

/// Largest JSON value accepted for one shared room-state key, in bytes.
pub const MAX_STATE_VALUE_BYTES: usize = 16 * 1024;

/// Most keys one room's shared state may hold.
pub const MAX_STATE_KEYS: usize = 256;

/// Connection-scoped id the relay gives each client. Never 0.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct PeerId(pub u16);

/// A connected client as other members of a room see it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerInfo {
    /// Connection id, used as the sender of relayed events.
    pub id: PeerId,
    /// Display name chosen by the player (kept only in memory on the server).
    pub name: String,
    /// Stable, client-generated id so games can recognise a returning player.
    pub uid: String,
}

/// One room as listed in the lobby.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RoomSummary {
    /// Game the room belongs to.
    pub game: String,
    /// Room name, unique within its game.
    pub room: String,
    /// Players connected right now.
    pub players: u16,
    /// Optional capacity set by the room's creator.
    pub max: Option<u16>,
    /// Sequence number of the newest persisted event.
    pub seq: u64,
    /// Last time an event was persisted, in Unix milliseconds.
    pub last_active: f64,
    /// Whether the client receiving this summary created the room (and so
    /// may delete it).
    #[serde(default)]
    pub mine: bool,
}

/// Control messages from client to relay (JSON text frames, tagged by `t`).
#[derive(Debug, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum ClientMsg {
    /// Introduce yourself. Must precede [`ClientMsg::Join`].
    Hello {
        /// Display name.
        name: String,
        /// Stable client id (random, stored in the browser).
        uid: String,
        /// Receive live events as `KIND_LIVE_AT` frames, stamped with the
        /// relay's receive time (for latency measurement). Takes effect on the next join.
        #[serde(default)]
        stamps: bool,
    },
    /// Join (or create) a room. Leaves the current room first.
    Join {
        /// Game id, e.g. `arcana`.
        game: String,
        /// Room name within the game.
        room: String,
        /// Replay persisted events with a sequence number above this.
        /// `None` replays the most recent history window.
        #[serde(default)]
        since: Option<u64>,
        /// Capacity to apply if this join creates the room.
        #[serde(default)]
        max: Option<u16>,
    },
    /// Leave the current room.
    Leave,
    /// Clock-sync probe; answered with [`ServerMsg::Pong`].
    Ping {
        /// Client send time, echoed back.
        c: f64,
    },
    /// Set (or, with `null`, delete) a key of the room's shared state.
    Set {
        /// State key.
        k: String,
        /// Any JSON value. (`RawValue` cannot be used here: serde buffers
        /// internally tagged enums, which loses the raw text.)
        v: serde_json::Value,
    },
    /// Ask for the room list, optionally filtered by game.
    Rooms {
        /// Only list rooms of this game.
        #[serde(default)]
        game: Option<String>,
    },
    /// Subscribe to (or unsubscribe from) live lobby updates.
    Lobby {
        /// `true` to subscribe.
        on: bool,
    },
    /// Delete a room with its history and state. Only the room's creator
    /// (matched by `uid`) or an admin may do this; anyone inside is sent out.
    Delete {
        /// Game id.
        game: String,
        /// Room name.
        room: String,
    },
    /// Turn admin mode on with an admin token (from `POST /api/admin`), or
    /// off with `null`. Answered with [`ServerMsg::Admin`].
    Admin {
        /// Admin token, or `None` to leave admin mode.
        #[serde(default)]
        token: Option<String>,
    },
}

/// Control messages from relay to client (JSON text frames, tagged by `t`).
#[derive(Debug, Serialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum ServerMsg {
    /// First message on every connection.
    Welcome {
        /// Your peer id.
        id: PeerId,
        /// Server time in Unix milliseconds.
        now: f64,
        /// [`PROTOCOL_VERSION`].
        version: u32,
    },
    /// Answer to [`ClientMsg::Ping`].
    Pong {
        /// Echoed client time.
        c: f64,
        /// Server time in Unix milliseconds.
        s: f64,
    },
    /// You are in the room. History frames and [`ServerMsg::Synced`] follow.
    Joined {
        /// Game id.
        game: String,
        /// Room name.
        room: String,
        /// Current host (longest-connected member).
        host: PeerId,
        /// Everyone in the room, including you.
        peers: Vec<PeerInfo>,
        /// Shared room state.
        state: BTreeMap<String, Box<RawValue>>,
        /// Sequence number of the newest persisted event at join time.
        seq: u64,
    },
    /// History replay is complete; live traffic follows.
    Synced {
        /// Same as `seq` in [`ServerMsg::Joined`].
        seq: u64,
        /// Number of events replayed.
        replayed: u32,
    },
    /// Someone joined your room.
    PeerJoined {
        /// The new member.
        peer: PeerInfo,
    },
    /// Someone left your room.
    PeerLeft {
        /// Their peer id.
        id: PeerId,
    },
    /// The room has a new host.
    Host {
        /// New host's peer id.
        id: PeerId,
    },
    /// A shared-state key changed (`v` is `null` when deleted).
    Set {
        /// State key.
        k: String,
        /// New value.
        v: Box<RawValue>,
        /// Who changed it.
        from: PeerId,
    },
    /// You left the room.
    Left,
    /// Answer to [`ClientMsg::Rooms`].
    Rooms {
        /// Known rooms, busiest first.
        rooms: Vec<RoomSummary>,
    },
    /// Lobby update for one room.
    Room {
        /// The room's new summary.
        room: RoomSummary,
    },
    /// A room was deleted by its creator or an admin. Sent to its members
    /// (who are no longer in it), to lobby subscribers and to whoever deleted it.
    Deleted {
        /// Game id.
        game: String,
        /// Room name.
        room: String,
    },
    /// Answer to [`ClientMsg::Admin`]: whether this connection is now in
    /// admin mode. `false` after a token was sent means it is not valid
    /// (wrong, or the admin code changed).
    Admin {
        /// Admin mode on.
        on: bool,
    },
    /// A request failed.
    Error {
        /// Machine-readable code, e.g. `room_full`.
        code: &'static str,
        /// Human-readable message.
        msg: String,
    },
}

impl ServerMsg {
    /// Serialize to the JSON text sent over the wire.
    ///
    /// # Panics
    ///
    /// Never in practice: every variant contains only serializable data.
    #[must_use]
    pub fn to_json(&self) -> String {
        serde_json::to_string(self).expect("server messages always serialize")
    }
}

/// Current time in Unix milliseconds, with sub-millisecond precision.
#[must_use]
pub fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0.0, |d| d.as_secs_f64() * 1000.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_join_with_defaults() {
        let msg: ClientMsg =
            serde_json::from_str(r#"{"t":"join","game":"arcana","room":"main"}"#).unwrap();
        match msg {
            ClientMsg::Join {
                game,
                room,
                since,
                max,
            } => {
                assert_eq!(
                    (game.as_str(), room.as_str(), since, max),
                    ("arcana", "main", None, None)
                );
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn hello_stamps_default_off() {
        let msg: ClientMsg =
            serde_json::from_str(r#"{"t":"hello","name":"Ada","uid":"a"}"#).unwrap();
        assert!(matches!(msg, ClientMsg::Hello { stamps: false, .. }));
        let msg: ClientMsg =
            serde_json::from_str(r#"{"t":"hello","name":"Ada","uid":"a","stamps":true}"#).unwrap();
        assert!(matches!(msg, ClientMsg::Hello { stamps: true, .. }));
    }

    #[test]
    fn parses_state_values() {
        let msg: ClientMsg =
            serde_json::from_str(r#"{"t":"set","k":"map","v":{"seed":42,"x":[1,2]}}"#).unwrap();
        let ClientMsg::Set { v, .. } = msg else {
            panic!("expected set")
        };
        assert_eq!(v.to_string(), r#"{"seed":42,"x":[1,2]}"#);
    }

    #[test]
    fn serializes_tagged_server_messages() {
        let json = ServerMsg::PeerLeft { id: PeerId(7) }.to_json();
        assert_eq!(json, r#"{"t":"peer_left","id":7}"#);
        let raw = RawValue::from_string("[1, 2]".into()).unwrap();
        let json = ServerMsg::Set {
            k: "k".into(),
            v: raw,
            from: PeerId(1),
        }
        .to_json();
        assert_eq!(json, r#"{"t":"set","k":"k","v":[1, 2],"from":1}"#);
    }
}
