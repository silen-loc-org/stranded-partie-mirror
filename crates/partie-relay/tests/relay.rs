//! End-to-end tests: a real server on a random port, real WebSocket clients.

use std::net::SocketAddr;
use std::path::Path;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use partie_relay::{Config, Relay};
use partie_storage::{Storage, StorageOptions, Writer};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

const CODE: &str = "dragon";
const ADMIN: &str = "hoard";

struct Server {
    addr: SocketAddr,
    stop: Option<oneshot::Sender<()>>,
    task: JoinHandle<()>,
    writer: Writer,
}

impl Server {
    async fn start(dir: &Path) -> Self {
        std::fs::write(
            dir.join("index.html"),
            "<!doctype html><title>partie</title>",
        )
        .unwrap();
        let (storage, writer) = Storage::open(
            &dir.join("storage/partie.sqlite"),
            StorageOptions::default(),
        )
        .unwrap();
        let relay = Relay::new(
            &Config {
                entry_code: CODE.into(),
                admin_code: Some(ADMIN.into()),
                static_dir: dir.to_path_buf(),
                history_limit: 100,
            },
            storage,
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (stop, stopped) = oneshot::channel::<()>();
        let closer = relay.clone();
        let task = tokio::spawn(async move {
            partie_relay::serve(listener, &relay, async move {
                let _ = stopped.await;
                closer.close_all();
            })
            .await
            .unwrap();
        });
        Self {
            addr,
            stop: Some(stop),
            task,
            writer,
        }
    }

    async fn stop(mut self) {
        let _ = self.stop.take().unwrap().send(());
        self.task.await.unwrap();
        self.writer.shutdown();
    }

    async fn http(&self, method: &str, path: &str, body: Option<&str>) -> (u16, String) {
        self.http_auth(method, path, body, None).await
    }

    async fn http_auth(
        &self,
        method: &str,
        path: &str,
        body: Option<&str>,
        bearer: Option<&str>,
    ) -> (u16, String) {
        let mut stream = TcpStream::connect(self.addr).await.unwrap();
        let body = body.unwrap_or("");
        let auth = bearer.map_or_else(String::new, |t| format!("Authorization: Bearer {t}\r\n"));
        let req = format!(
            "{method} {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n{auth}Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut buf = String::new();
        stream.read_to_string(&mut buf).await.unwrap();
        let status = buf[9..12].parse().unwrap();
        let body = buf
            .split_once("\r\n\r\n")
            .map(|(_, b)| b.to_owned())
            .unwrap_or_default();
        (status, body)
    }

    async fn token(&self) -> String {
        let (status, body) = self
            .http(
                "POST",
                "/api/login",
                Some(&json!({ "code": CODE }).to_string()),
            )
            .await;
        assert_eq!(status, 200);
        serde_json::from_str::<Value>(&body).unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned()
    }
}

struct Client {
    ws: WebSocketStream<MaybeTlsStream<TcpStream>>,
    id: u16,
}

enum Frame {
    Text(Value),
    Bin(Vec<u8>),
}

impl Client {
    async fn connect(server: &Server, name: &str) -> Self {
        let url = format!("ws://{}/ws?token={}", server.addr, server.token().await);
        let (ws, _) = connect_async(url).await.unwrap();
        let mut client = Self { ws, id: 0 };
        let welcome = client.json().await;
        assert_eq!(welcome["t"], "welcome");
        client.id = u16::try_from(welcome["id"].as_u64().unwrap()).unwrap();
        client
            .send(json!({ "t": "hello", "name": name, "uid": format!("uid-{name}") }))
            .await;
        client
    }

    async fn send(&mut self, v: Value) {
        self.ws.send(Message::text(v.to_string())).await.unwrap();
    }

    async fn send_bin(&mut self, bytes: &[u8]) {
        self.ws.send(Message::binary(bytes.to_vec())).await.unwrap();
    }

    async fn next(&mut self) -> Frame {
        loop {
            let msg = tokio::time::timeout(Duration::from_secs(3), self.ws.next())
                .await
                .expect("timed out waiting for a frame")
                .expect("socket closed")
                .unwrap();
            match msg {
                Message::Text(t) => return Frame::Text(serde_json::from_str(t.as_str()).unwrap()),
                Message::Binary(b) => return Frame::Bin(b.to_vec()),
                _ => {}
            }
        }
    }

    async fn json(&mut self) -> Value {
        match self.next().await {
            Frame::Text(v) => v,
            Frame::Bin(b) => panic!("expected text, got binary {b:?}"),
        }
    }

    async fn bin(&mut self) -> Vec<u8> {
        match self.next().await {
            Frame::Bin(b) => b,
            Frame::Text(v) => panic!("expected binary, got {v}"),
        }
    }

    async fn silent(&mut self) {
        let res = tokio::time::timeout(Duration::from_millis(150), self.ws.next()).await;
        assert!(res.is_err(), "expected no frame, got {res:?}");
    }

    /// Join and return `(joined, history events as (seq, payload), synced)`.
    async fn join(
        &mut self,
        room: &str,
        since: Option<u64>,
    ) -> (Value, Vec<(u64, Vec<u8>)>, Value) {
        self.send(json!({ "t": "join", "game": "arcana", "room": room, "since": since }))
            .await;
        let joined = self.json().await;
        assert_eq!(joined["t"], "joined", "{joined}");
        let mut events = Vec::new();
        loop {
            match self.next().await {
                Frame::Text(v) if v["t"] == "synced" => return (joined, events, v),
                Frame::Bin(b) => events.extend(decode_history(&b)),
                Frame::Text(v) => panic!("unexpected {v}"),
            }
        }
    }
}

fn decode_history(b: &[u8]) -> Vec<(u64, Vec<u8>)> {
    assert_eq!(b[0], 2);
    let count = u32::from_le_bytes(b[1..5].try_into().unwrap());
    let mut at = 5;
    (0..count)
        .map(|_| {
            let seq = u64::from_le_bytes(b[at + 2..at + 10].try_into().unwrap());
            let len = u32::from_le_bytes(b[at + 18..at + 22].try_into().unwrap()) as usize;
            let payload = b[at + 22..at + 22 + len].to_vec();
            at += 22 + len;
            (seq, payload)
        })
        .collect()
}

#[tokio::test]
async fn health_auth_and_static_files() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path()).await;
    assert_eq!(server.http("GET", "/up", None).await, (200, "ok".into()));
    let (status, _) = server
        .http("POST", "/api/login", Some(r#"{"code":"nope"}"#))
        .await;
    assert_eq!(status, 401);
    assert_eq!(server.http("GET", "/ws?token=bogus", None).await.0, 401);
    let (status, body) = server.http("GET", "/some/client/route", None).await;
    assert_eq!(status, 200);
    assert!(body.contains("partie"));
    assert!(server.token().await.len() == 64);
    server.stop().await;
}

#[tokio::test]
async fn relays_persists_and_catches_up() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path()).await;
    let mut a = Client::connect(&server, "Ada").await;
    let mut b = Client::connect(&server, "Bo").await;

    let (joined, history, _) = a.join("main", None).await;
    assert_eq!(
        (
            joined["host"].as_u64(),
            joined["seq"].as_u64(),
            history.len()
        ),
        (Some(u64::from(a.id)), Some(0), 0)
    );
    b.join("main", None).await;
    assert_eq!(a.json().await["t"], "peer_joined");

    // Ephemeral to others: B gets it with A's id, A gets nothing.
    a.send_bin(&[0, 42, 43]).await;
    let frame = b.bin().await;
    assert_eq!(
        frame,
        vec![0, a.id.to_le_bytes()[0], a.id.to_le_bytes()[1], 42, 43]
    );
    a.silent().await;

    // Persisted to everyone: both get sequence numbers 1..=3.
    for n in 1..=3u8 {
        a.send_bin(&[1 | 4, n]).await;
    }
    for client in [&mut a, &mut b] {
        for n in 1..=3u64 {
            let f = client.bin().await;
            assert_eq!(f[0], 1);
            assert_eq!(u64::from_le_bytes(f[3..11].try_into().unwrap()), n);
            assert_eq!(f[19..], [u8::try_from(n).unwrap()]);
        }
    }

    // Shared state is relayed and part of the join snapshot.
    b.send(json!({ "t": "set", "k": "round", "v": { "n": 2 } }))
        .await;
    assert_eq!(a.json().await["v"]["n"], 2);
    assert_eq!(b.json().await["t"], "set");

    // A late joiner catches up on the full history; `since` trims it.
    let mut c = Client::connect(&server, "Cy").await;
    let (joined, history, synced) = c.join("main", None).await;
    assert_eq!(joined["state"]["round"]["n"], 2);
    assert_eq!(
        history.iter().map(|e| e.0).collect::<Vec<_>>(),
        vec![1, 2, 3]
    );
    assert_eq!(synced["replayed"], 3);
    a.json().await;
    b.json().await;
    let mut d = Client::connect(&server, "Di").await;
    let (_, history, _) = d.join("main", Some(2)).await;
    assert_eq!(history, vec![(3, vec![3])]);
    for client in [&mut a, &mut b, &mut c] {
        assert_eq!(client.json().await["t"], "peer_joined");
    }

    // Direct message reaches only its target.
    let mut direct = vec![2];
    direct.extend_from_slice(&c.id.to_le_bytes());
    direct.push(7);
    b.send_bin(&direct).await;
    assert_eq!(c.bin().await[3..], [7]);
    a.silent().await;
    d.silent().await;

    // When the host leaves, the next oldest member becomes host.
    drop(a);
    let b_id = b.id;
    for client in [&mut b, &mut c, &mut d] {
        assert_eq!(client.json().await["t"], "peer_left");
        let host = client.json().await;
        assert_eq!(
            (host["t"].as_str(), host["id"].as_u64()),
            (Some("host"), Some(u64::from(b_id)))
        );
    }

    // The lobby lists the room with its live player count.
    b.send(json!({ "t": "rooms", "game": "arcana" })).await;
    let rooms = b.json().await;
    assert_eq!(rooms["rooms"][0]["room"], "main");
    assert_eq!(rooms["rooms"][0]["players"], 3);
    assert_eq!(rooms["rooms"][0]["seq"], 3);
    server.stop().await;
}

#[tokio::test]
async fn stamps_live_events_for_clients_that_ask() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path()).await;
    let mut a = Client::connect(&server, "Ada").await;
    let mut b = Client::connect(&server, "Bo").await;
    b.send(json!({ "t": "hello", "name": "Bo", "uid": "uid-Bo", "stamps": true }))
        .await;
    a.join("main", None).await;
    b.join("main", None).await;
    assert_eq!(a.json().await["t"], "peer_joined");

    let unix_ms = || {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs_f64()
            * 1000.0
    };
    let before = unix_ms();
    a.send_bin(&[0, 7]).await;
    let frame = b.bin().await;
    let after = unix_ms();
    assert_eq!(
        &frame[..3],
        &[3, a.id.to_le_bytes()[0], a.id.to_le_bytes()[1]]
    );
    let at = f64::from_le_bytes(frame[3..11].try_into().unwrap());
    assert!(
        before - 1.0 <= at && at <= after + 1.0,
        "{before} <= {at} <= {after}"
    );
    assert_eq!(&frame[11..], &[7]);

    // A did not ask, so it still gets plain live frames, also when sent directly.
    let [lo, hi] = b.id.to_le_bytes();
    b.send_bin(&[0, 8]).await;
    assert_eq!(a.bin().await, vec![0, lo, hi, 8]);
    let [alo, ahi] = a.id.to_le_bytes();
    a.send_bin(&[2, lo, hi, 9]).await;
    assert_eq!(b.bin().await[0], 3);
    b.send_bin(&[2, alo, ahi, 10]).await;
    assert_eq!(a.bin().await, vec![0, lo, hi, 10]);
    server.stop().await;
}

#[tokio::test]
async fn history_survives_restart() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path()).await;
    let mut a = Client::connect(&server, "Ada").await;
    a.join("keep", None).await;
    a.send_bin(&[4, 9, 9]).await;
    a.send(json!({ "t": "set", "k": "mode", "v": "duel" }))
        .await;
    assert_eq!(a.json().await["t"], "set");
    drop(a);
    server.stop().await;

    let server = Server::start(dir.path()).await;
    let mut b = Client::connect(&server, "Bo").await;
    let (joined, history, _) = b.join("keep", None).await;
    assert_eq!(joined["seq"], 1);
    assert_eq!(joined["state"]["mode"], "duel");
    assert_eq!(history, vec![(1, vec![9, 9])]);
    b.send_bin(&[1 | 4, 1]).await;
    let f = b.bin().await;
    assert_eq!(u64::from_le_bytes(f[3..11].try_into().unwrap()), 2);
    server.stop().await;
}

#[tokio::test]
async fn enforces_room_capacity_and_hello() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path()).await;
    let url = format!("ws://{}/ws?token={}", server.addr, server.token().await);
    let (ws, _) = connect_async(url).await.unwrap();
    let mut anon = Client { ws, id: 0 };
    anon.json().await;
    anon.send(json!({ "t": "join", "game": "arcana", "room": "x" }))
        .await;
    assert_eq!(anon.json().await["code"], "no_hello");

    let mut a = Client::connect(&server, "Ada").await;
    a.send(json!({ "t": "join", "game": "arcana", "room": "duo", "max": 1 }))
        .await;
    assert_eq!(a.json().await["t"], "joined");
    a.json().await; // synced
    let mut b = Client::connect(&server, "Bo").await;
    b.send(json!({ "t": "join", "game": "arcana", "room": "duo" }))
        .await;
    assert_eq!(b.json().await["code"], "room_full");
    server.stop().await;
}

#[tokio::test]
async fn only_the_creator_deletes_a_room() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path()).await;
    let mut a = Client::connect(&server, "Ada").await;
    let mut b = Client::connect(&server, "Bo").await;
    let mut watcher = Client::connect(&server, "Cy").await;

    // Ada creates the room and leaves a persisted event; Bo joins it.
    a.join("doomed", None).await;
    a.send_bin(&[4, 1]).await;
    a.send(json!({ "t": "leave" })).await;
    assert_eq!(a.json().await["t"], "left");
    b.join("doomed", None).await;

    // Only the creator sees the room as theirs.
    for (client, mine) in [(&mut a, true), (&mut b, false)] {
        client.send(json!({ "t": "rooms", "game": "arcana" })).await;
        let rooms = client.json().await;
        assert_eq!(rooms["rooms"][0]["mine"], mine, "{rooms}");
    }

    // Others may not delete it.
    b.send(json!({ "t": "delete", "game": "arcana", "room": "doomed" }))
        .await;
    assert_eq!(b.json().await["code"], "not_creator");

    // The creator can: members and the lobby are told, the requester gets one answer.
    watcher.send(json!({ "t": "lobby", "on": true })).await;
    watcher.send(json!({ "t": "rooms" })).await;
    assert_eq!(watcher.json().await["t"], "rooms");
    a.send(json!({ "t": "delete", "game": "arcana", "room": "doomed" }))
        .await;
    for client in [&mut a, &mut b, &mut watcher] {
        let msg = client.json().await;
        assert_eq!(
            (msg["t"].as_str(), msg["room"].as_str()),
            (Some("deleted"), Some("doomed"))
        );
    }
    a.silent().await;

    // Bo was sent out: their events go nowhere and the room is gone from the list.
    b.send_bin(&[4, 2]).await;
    b.send(json!({ "t": "rooms" })).await;
    assert_eq!(b.json().await["rooms"], json!([]));

    // A new room with the same name starts empty and belongs to whoever opens it.
    let (joined, history, _) = b.join("doomed", None).await;
    assert_eq!((joined["seq"].as_u64(), history.len()), (Some(0), 0));
    assert_eq!(watcher.json().await["room"]["mine"], false);
    a.send(json!({ "t": "delete", "game": "arcana", "room": "doomed" }))
        .await;
    assert_eq!(a.json().await["code"], "not_creator");
    server.stop().await;
}

#[tokio::test]
async fn admins_delete_any_room() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path()).await;

    // The admin code is exchanged for a token only with a session, and the
    // entry code is not an admin code.
    let code = |c: &str| json!({ "code": c }).to_string();
    let admin = |body: String, bearer: Option<String>| {
        let server = &server;
        async move {
            server
                .http_auth("POST", "/api/admin", Some(&body), bearer.as_deref())
                .await
        }
    };
    let session = server.token().await;
    assert_eq!(admin(code(ADMIN), None).await.0, 401);
    assert_eq!(admin(code(CODE), Some(session.clone())).await.0, 403);
    let (status, body) = admin(code(ADMIN), Some(session)).await;
    assert_eq!(status, 200);
    let token = serde_json::from_str::<Value>(&body).unwrap()["token"]
        .as_str()
        .unwrap()
        .to_owned();

    let mut ada = Client::connect(&server, "Ada").await;
    let mut boss = Client::connect(&server, "Boss").await;
    ada.join("hers", None).await;

    // A wrong token leaves admin mode off.
    boss.send(json!({ "t": "admin", "token": "bogus" })).await;
    assert_eq!(boss.json().await, json!({ "t": "admin", "on": false }));
    boss.send(json!({ "t": "delete", "game": "arcana", "room": "hers" }))
        .await;
    assert_eq!(boss.json().await["code"], "not_creator");

    // With the admin token, any room can be deleted and its members are told.
    boss.send(json!({ "t": "admin", "token": token })).await;
    assert_eq!(boss.json().await, json!({ "t": "admin", "on": true }));
    boss.send(json!({ "t": "delete", "game": "arcana", "room": "hers" }))
        .await;
    for client in [&mut boss, &mut ada] {
        let msg = client.json().await;
        assert_eq!(
            (msg["t"].as_str(), msg["room"].as_str()),
            (Some("deleted"), Some("hers"))
        );
    }

    // Leaving admin mode takes the power away again.
    boss.send(json!({ "t": "admin", "token": null })).await;
    assert_eq!(boss.json().await, json!({ "t": "admin", "on": false }));
    ada.join("hers", None).await;
    boss.send(json!({ "t": "delete", "game": "arcana", "room": "hers" }))
        .await;
    assert_eq!(boss.json().await["code"], "not_creator");
    server.stop().await;
}

#[tokio::test]
async fn admins_get_a_join_qr() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path()).await;
    let session = server.token().await;
    let admin_token = {
        let body = json!({ "code": ADMIN }).to_string();
        let (status, body) = server
            .http_auth("POST", "/api/admin", Some(&body), Some(&session))
            .await;
        assert_eq!(status, 200);
        serde_json::from_str::<Value>(&body).unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let qr = |base: &str, admin: Option<&str>, bearer: Option<&str>| {
        let path = format!("/api/join-qr?base={base}");
        let admin_header = admin.map_or_else(String::new, |t| format!("X-Admin-Token: {t}\r\n"));
        let server = &server;
        let bearer = bearer.map(str::to_owned);
        async move {
            let mut stream = TcpStream::connect(server.addr).await.unwrap();
            let auth =
                bearer.map_or_else(String::new, |t| format!("Authorization: Bearer {t}\r\n"));
            let req = format!(
                "GET {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n{auth}{admin_header}\r\n"
            );
            stream.write_all(req.as_bytes()).await.unwrap();
            let mut buf = String::new();
            stream.read_to_string(&mut buf).await.unwrap();
            let status: u16 = buf[9..12].parse().unwrap();
            let head_end = buf.find("\r\n\r\n").unwrap();
            (
                status,
                buf[..head_end].to_owned(),
                buf[head_end + 4..].to_owned(),
            )
        }
    };
    let origin = "https://partie.example";

    // Needs a session and the admin token; the entry code alone is not enough.
    assert_eq!(qr(origin, None, None).await.0, 401);
    assert_eq!(qr(origin, None, Some(&session)).await.0, 401);
    assert_eq!(qr(origin, Some(&admin_token), None).await.0, 401);
    assert_eq!(qr(origin, Some("bogus"), Some(&session)).await.0, 401);

    // Only a plain origin is accepted, so the code cannot point anywhere else.
    assert_eq!(
        qr("javascript:alert(1)", Some(&admin_token), Some(&session))
            .await
            .0,
        400
    );
    assert_eq!(
        qr(
            "https://partie.example/evil",
            Some(&admin_token),
            Some(&session)
        )
        .await
        .0,
        400
    );

    let (status, head, svg) = qr(origin, Some(&admin_token), Some(&session)).await;
    assert_eq!(status, 200);
    assert!(
        head.to_ascii_lowercase()
            .contains("content-type: image/svg+xml")
    );
    assert!(svg.starts_with("<?xml") || svg.contains("<svg"));
    server.stop().await;
}
