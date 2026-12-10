//! One WebSocket connection: reads client frames, writes queued output.

use std::sync::Arc;

use axum::extract::ws::{CloseFrame, Message, WebSocket};
use bytes::Bytes;
use futures_util::stream::SplitSink;
use futures_util::{SinkExt, StreamExt};
use partie_protocol::{
    ClientMsg, GameId, PROTOCOL_VERSION, PeerId, PeerInfo, PlayerName, RoomName, ServerMsg,
    encode_history, now_ms, parse_client_frame,
};
use tokio::sync::{Notify, mpsc, watch};
use tracing::{debug, warn};

use crate::auth::Auth;
use crate::hub::{Hub, Member, Refusal, Room, Tx, text};

/// Queued messages per connection before it counts as too slow.
const OUTBOX: usize = 2048;
/// Target size of one history frame.
const HISTORY_FRAME_BYTES: usize = 256 * 1024;

type Sink = SplitSink<WebSocket, Message>;

struct Session {
    id: PeerId,
    tx: Tx,
    kick: Arc<Notify>,
    me: Option<PeerInfo>,
    room: Option<Arc<Room>>,
    auth: Arc<Auth>,
    /// Admin mode: may delete any room.
    admin: bool,
    /// Wants live events stamped with the relay's receive time (`KIND_LIVE_AT`).
    stamps: bool,
}

pub(crate) async fn run(
    socket: WebSocket,
    hub: Arc<Hub>,
    auth: Arc<Auth>,
    mut shutdown: watch::Receiver<bool>,
) {
    let (mut sink, mut stream) = socket.split();
    let Some(id) = hub.alloc_id() else {
        let _ = sink.send(close(1013, "server full")).await;
        return;
    };
    let (tx, mut rx) = mpsc::channel(OUTBOX);
    let mut session = Session {
        id,
        tx,
        kick: Arc::new(Notify::new()),
        me: None,
        room: None,
        auth,
        admin: false,
        stamps: false,
    };
    debug!(peer = id.0, "connected");
    let welcome = text(&ServerMsg::Welcome {
        id,
        now: now_ms(),
        version: PROTOCOL_VERSION,
    });
    if sink.send(welcome).await.is_ok() {
        let kick = Arc::clone(&session.kick);
        loop {
            tokio::select! {
                biased;
                _ = shutdown.changed() => {
                    let _ = sink.send(close(1012, "server restarting")).await;
                    break;
                }
                () = kick.notified() => {
                    let _ = sink.send(close(1013, "too slow")).await;
                    break;
                }
                Some(msg) = rx.recv() => {
                    if flush(&mut sink, msg, &mut rx).await.is_err() {
                        break;
                    }
                }
                incoming = stream.next() => match incoming {
                    Some(Ok(Message::Binary(bytes))) => session.on_binary(&hub, &bytes),
                    Some(Ok(Message::Text(json))) => {
                        if session.on_text(&hub, json.as_str(), &mut sink).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                },
            }
        }
    }
    if let Some(room) = session.room.take() {
        hub.leave(&room, id);
    }
    hub.free_id(id);
    debug!(peer = id.0, "disconnected");
}

/// Write `first` plus everything else already queued, then flush once.
async fn flush(
    sink: &mut Sink,
    first: Message,
    rx: &mut mpsc::Receiver<Message>,
) -> Result<(), axum::Error> {
    sink.feed(first).await?;
    for _ in 0..256 {
        match rx.try_recv() {
            Ok(msg) => sink.feed(msg).await?,
            Err(_) => break,
        }
    }
    sink.flush().await
}

fn close(code: u16, reason: &'static str) -> Message {
    Message::Close(Some(CloseFrame {
        code,
        reason: reason.into(),
    }))
}

fn error(code: &'static str, msg: impl Into<String>) -> Message {
    text(&ServerMsg::Error {
        code,
        msg: msg.into(),
    })
}

impl Session {
    fn on_binary(&self, hub: &Hub, bytes: &Bytes) {
        let Some(room) = &self.room else { return };
        match parse_client_frame(bytes) {
            Ok(frame) => hub.relay(room, self.id, frame),
            Err(err) => warn!(peer = self.id.0, %err, "dropping bad frame"),
        }
    }

    async fn on_text(&mut self, hub: &Hub, json: &str, sink: &mut Sink) -> Result<(), axum::Error> {
        let msg = match serde_json::from_str::<ClientMsg>(json) {
            Ok(msg) => msg,
            Err(err) => return sink.send(error("bad_message", err.to_string())).await,
        };
        let reply = match msg {
            ClientMsg::Ping { c } => Some(text(&ServerMsg::Pong { c, s: now_ms() })),
            ClientMsg::Hello { name, uid, stamps } => {
                self.stamps = stamps;
                self.hello(&name, &uid).err().map(|(c, m)| error(c, m))
            }
            ClientMsg::Join {
                game,
                room,
                since,
                max,
            } => return self.join(hub, &game, &room, since, max, sink).await,
            ClientMsg::Leave => {
                if let Some(room) = self.room.take() {
                    hub.leave(&room, self.id);
                }
                Some(text(&ServerMsg::Left))
            }
            ClientMsg::Set { k, v } => match &self.room {
                Some(room) => hub
                    .set_state(room, self.id, &k, &v)
                    .err()
                    .map(|(c, m)| error(c, m)),
                None => Some(error("not_in_room", "join a room first")),
            },
            ClientMsg::Rooms { game } => Some(match game.as_deref().map(GameId::new).transpose() {
                Ok(game) => match hub.rooms(game.as_ref(), self.uid()).await {
                    Ok(rooms) => text(&ServerMsg::Rooms { rooms }),
                    Err((c, m)) => error(c, m),
                },
                Err(e) => error("bad_game", e.to_string()),
            }),
            ClientMsg::Lobby { on } => {
                hub.lobby(self.id, &self.tx, self.uid(), on);
                None
            }
            ClientMsg::Delete { game, room } => Some(self.delete(hub, &game, &room).await),
            ClientMsg::Admin { token } => {
                self.admin = token
                    .as_deref()
                    .is_some_and(|t| self.auth.check_admin_token(t));
                Some(text(&ServerMsg::Admin { on: self.admin }))
            }
        };
        match reply {
            Some(msg) => sink.send(msg).await,
            None => Ok(()),
        }
    }

    fn uid(&self) -> Option<&str> {
        self.me.as_ref().map(|me| me.uid.as_str())
    }

    async fn delete(&mut self, hub: &Hub, game: &str, room: &str) -> Message {
        let Some(uid) = self.uid() else {
            return error("no_hello", "send hello before delete");
        };
        let (game, room) = match (GameId::new(game), RoomName::new(room)) {
            (Ok(g), Ok(r)) => (g, r),
            (Err(e), _) | (_, Err(e)) => return error("bad_room", e.to_string()),
        };
        let creator = (!self.admin).then_some(uid);
        match hub.delete(&game, &room, self.id, creator).await {
            Ok(()) => {
                if self.room.as_ref().is_some_and(|r| r.is(&game, &room)) {
                    self.room = None;
                }
                text(&ServerMsg::Deleted {
                    game: game.to_string(),
                    room: room.to_string(),
                })
            }
            Err((code, msg)) => error(code, msg),
        }
    }

    fn hello(&mut self, name: &str, uid: &str) -> Result<(), Refusal> {
        let name = PlayerName::new(name).map_err(|e| ("bad_name", e.to_string()))?;
        let uid_ok = (1..=64).contains(&uid.len())
            && uid.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
        if !uid_ok {
            return Err((
                "bad_uid",
                "uid must be 1-64 letters, digits or dashes".into(),
            ));
        }
        self.me = Some(PeerInfo {
            id: self.id,
            name: name.to_string(),
            uid: uid.to_owned(),
        });
        Ok(())
    }

    async fn join(
        &mut self,
        hub: &Hub,
        game: &str,
        room: &str,
        since: Option<u64>,
        max: Option<u16>,
        sink: &mut Sink,
    ) -> Result<(), axum::Error> {
        let Some(me) = self.me.clone() else {
            return sink.send(error("no_hello", "send hello before join")).await;
        };
        let (game, room) = match (GameId::new(game), RoomName::new(room)) {
            (Ok(g), Ok(r)) => (g, r),
            (Err(e), _) | (_, Err(e)) => return sink.send(error("bad_room", e.to_string())).await,
        };
        if let Some(old) = self.room.take() {
            hub.leave(&old, self.id);
        }
        let member = Member {
            info: me,
            tx: self.tx.clone(),
            kick: Arc::clone(&self.kick),
            stamps: self.stamps,
        };
        let joined = match hub.join(member, &game, &room, since, max).await {
            Ok(joined) => joined,
            Err((code, msg)) => return sink.send(error(code, msg)).await,
        };
        self.room = Some(joined.room);
        // Live traffic for this member is already queued in `rx`; it is only
        // written after the snapshot and history below, so nothing is lost or reordered.
        sink.feed(text(&joined.welcome)).await?;
        let events = joined.history.wait().await.unwrap_or_else(|err| {
            warn!(%err, "history read failed");
            Vec::new()
        });
        for frame in encode_history(&events, HISTORY_FRAME_BYTES) {
            sink.feed(Message::Binary(Bytes::from(frame))).await?;
        }
        let replayed = u32::try_from(events.len()).unwrap_or(u32::MAX);
        sink.send(text(&ServerMsg::Synced {
            seq: joined.seq,
            replayed,
        }))
        .await
    }
}
