# partie

A tiny shell for real-time browser games with friends.

- **A generic relay server in Rust.** Games send opaque events and the server fans them out to the other players in the room. The server has no game logic. It handles rooms, clock sync, shared room state, an event history in SQLite (so late joiners catch up) and entry-code auth.
- **A dashboard** where players pick a game, see the live rooms and join one. Every game has a screenshot (click it to quick-play). A toolbar searches the games, filters them by genre, sorts them by genre, name or players, and switches between cards, tiles and a list. The layout, sort and genre are remembered in the browser; `/` jumps to the search box.
- **Arcana**, the first game: a top-down arena where mages duel with spells and level up.
- **Arcana 3D**: the same game drawn in 3D with WebGL2, with rooms of its own.
- **Idea Board**: everyone pins short ideas to one big shared board in 3D, upvotes the ones they agree with, and can copy them out or download them with their votes as Markdown.
- **Pale Horde**: a co-op incremental first-person shooter at dusk. Zombies walk out of the fog toward your camp, every kill pays into one money pool the whole team spends, and the room wins when it has put down one billion of them.
- **Pale Horde: asset lobby**, for admins only: every model, effect and sound of Pale Horde on its own, to turn round and look at closely.

Planned work is in [ROADMAP.md](ROADMAP.md).

The web client is TypeScript with no runtime dependencies. It is bundled into one `index.html`, one JS file and one CSS file, and the server hosts them. Admin-only pages are split into their own JS file, loaded only when one opens, so players never download them.

```
crates/partie-protocol  wire format: JSON control messages + binary event frames (pure, no I/O)
crates/partie-storage   SQLite event history + room state on a batching writer thread
crates/partie-relay     axum HTTP/WebSocket front: auth, rooms, fan-out, static files
src/main.rs             thin binary: env config, tracing, graceful shutdown
client/                 dashboard + game SDK + games (bundled with `bun build`)
```

## Running locally

You need Rust 1.94+ and Bun 1.4+. `mise install` sets both up.

```sh
cp .env.example .env          # set ENTRY_CODE
mise run run                  # builds client/dist, then `cargo run`
# open http://localhost:8080
```

Without mise:

```sh
(cd client && bun install && bun run build)
ENTRY_CODE=letmein PORT=8080 STORAGE_DIR=./storage cargo run
```

`mise run verify` runs the same checks as CI: fmt, clippy (pedantic, `-D warnings`), tests and the client typecheck/build.

## Configuration

| Variable        | Default       | Meaning                                                         |
| --------------- | ------------- | --------------------------------------------------------------- |
| `ENTRY_CODE`    | (required)    | The code players type to get in. Changing it logs everyone out. |
| `ADMIN_CODE`    | (unset)       | Separate code that unlocks admin mode: deleting any room. Unset disables it. Must differ from `ENTRY_CODE`. |
| `PORT` / `BIND` | `80` / `0.0.0.0` | Listen address.                                              |
| `STORAGE_DIR`   | `/storage`    | Holds `partie.sqlite` (event history and room state).           |
| `STATIC_DIR`    | `client/dist` | The built web client (`/app/public` in the image).              |
| `HISTORY_LIMIT` | `5000`        | Most persisted events replayed to a joining client.             |
| `KEEP_EVENTS`   | `100000`      | Events kept per room before old ones are pruned (`0` = all).    |

## Auth

There are no accounts. `POST /api/login {"code": …}` checks the entry code and returns a session token, which is a hash of the code, so the browser never stores the code itself. Failed attempts are rate-limited. The token is needed for `/ws`. Players then choose a display name, which is only saved in their browser (`localStorage`). A random per-browser `uid` lets games recognise a returning player.

**Admin mode.** If `ADMIN_CODE` is set, the dashboard footer has an "admin" link. Entering the admin code there calls `POST /api/admin {"code": …}` (with the session token as `Authorization: Bearer …`) and returns an admin token, again a hash, so the code itself is never stored. The browser keeps the token and sends it on the WebSocket with an `admin` message. While admin mode is on, the admin line also has a "join QR" button. It shows a QR code that signs a phone in without typing the entry code: `GET /api/join-qr?base=<origin>` (with the session token and `X-Admin-Token`) returns an SVG of `<origin>/#join=<session token>`. Under the QR is the same address as a link (`<origin>/#join=<session token>`) with a copy button, so it can be sent by message. The QR and the link carry the session token, not the entry code, and changing the entry code makes both stop working. Opening a `#join=` link signs the browser in and removes the token from the address bar. While admin mode is on, every room in the dashboard has a Delete button, and the dashboard shows the admin-only pages (games with `adminOnly`, such as the [Pale Horde asset lobby](#pale-horde-asset-lobby)). Opening one without admin mode goes back to the dashboard, and so does leaving admin mode while one is open. These pages hold no secrets (their code is in the public bundle like everything else), so the check is in the browser only. Wrong admin codes count against the same rate limit as wrong entry codes. Changing `ADMIN_CODE` ends every admin session.

## The relay protocol

Clients use one WebSocket, `/ws?token=…`, with two kinds of frames.

**Text frames** carry JSON control messages tagged by `t`:
- `hello`: introduce yourself (name, uid). `stamps: true` asks for live events with the relay's timestamp (`live+at` below).
- `join` / `leave`: enter or leave a room (`since` limits catch-up).
- `ping` → `pong`: clock sync.
- `set`: write shared room state.
- `rooms` and `lobby`: the room list and live lobby updates.
- `delete`: delete a room with its history and state. Only the room's creator can do this, or a connection in admin mode. The creator is the player (by `uid`) whose join created the room. Anyone still inside is sent out.
- `admin`: turn admin mode on with an admin token, or off with `null`.

The server sends:
- `welcome`, `joined` (peers, host, state, seq) and `synced` (history replay done).
- `peer_joined`, `peer_left` and `host` (the longest-connected member becomes host when the host leaves).
- `set`, `rooms`, `room` (room summaries carry `mine` for rooms you created), `deleted`, `admin` (`on`: whether admin mode is now active) and `error`.

**Binary frames** carry game events. The client's first byte is the routing:

```
[flags u8] [target u16 if direct] [payload…]
flags: route 0 = others, 1 = everyone, 2 = direct  |  0x04 = persist
```

The server prepends the sender and relays the payload unchanged:

```
live      [0] [from u16] [payload]
persisted [1] [from u16] [seq u64] [at f64] [payload]
history   [2] [count u32] { [from u16] [seq u64] [at f64] [len u32] [payload] }*
live+at   [3] [from u16] [at f64] [payload]      (instead of live, for clients that sent stamps)
```

`at` is the relay's receive time in Unix milliseconds. The web client asks for stamped live events so it can measure how long events take to reach it (see [Measuring performance](#measuring-performance)). Clients that don't ask keep getting kind 0.

Persisted events get a per-room sequence number and are written to SQLite by a dedicated writer thread, one transaction per batch, so the relay never waits on disk. When a client joins, it gets the room snapshot and then the history up to the exact sequence number at which live delivery began. No event is missed or duplicated. Reconnecting clients rejoin with `since` and only fetch what they missed.

Performance on a laptop, measured with the release build: 16 players at 30 Hz see about 0.4 ms median latency, and 64 players (107k messages/s fanned out) stay under 6 ms at p99 with no drops. Each connection has a bounded outbox; a client that cannot keep up is disconnected instead of slowing the room down.

## Adding a game

Games live in `client/src/games/<id>/` and are registered in `client/src/games/index.ts`. A game is a `GameModule`:

```ts
export const myGame: GameModule = {
  id: "my-game", title: "My Game", tagline: "…", description: "…",
  maxPlayers: 8, accent: "#4fd1c5", controls: [["WASD", "move"]],
  genre: "Puzzle", keywords: "extra words for search",
  screenshot,                                // import screenshot from "./screenshot.webp"

  mount({ net, root, name, uid, room, perf, exit }) {
    // Subscribe before returning; the shell joins the room right after.
    const off = net.on("event", (e) => { /* e.from, e.data, e.replay */ });
    net.send(bytes);                         // to the others
    net.send(bytes, { persist: true });      // also into the room history (see below)
    net.send(bytes, { to: peerId });         // direct
    net.now();                               // server-synced clock
    // In the frame loop: perf.begin(); update(); perf.mark("update"); draw(); perf.mark("render");
    return () => off();
  },
};
```

Two optional fields change how the shell treats a game. `adminOnly: true` shows it on the dashboard, and lets it open, only while admin mode is on. `solo: true` means it needs no room: the shell joins none for it, and its dashboard card has an Open button instead of rooms.

Every game ships a `screenshot.webp` next to its `index.ts` (16:9, 960×540 is plenty). Importing it gives the bundled URL under `/assets/`. Take it from a real session with a few players in the room, so the dashboard shows the game as it is played.

Time your frame loop with `perf` (see [Measuring performance](#measuring-performance)): call `perf.begin()` first in the `requestAnimationFrame` callback and `perf.mark("<phase>")` after each phase. The marks are a few `performance.now()` calls, so leave them in.

Persist only events that still matter to someone who joins later: outcomes such as kills, scores, level-ups and chat. Do not persist positions, inputs, casts or hits. They are stale within milliseconds, and the next live update replaces them. Persisting them would fill the history and make every join replay noise.

Each game picks its own engine. Arcana uses a hand-written Canvas 2D renderer and synthesises its sounds with WebAudio. Arcana 3D reuses all of Arcana's logic, networking, sound and HUD and only swaps the renderer (see below). Idea Board uses CSS 3D transforms on plain DOM elements. Pale Horde has its own WebGL2 renderer and borrows only Arcana 3D's matrix and shader helpers.

## Measuring performance

Two tools measure each game on the client: a live overlay for playing, and a benchmark for numbers you can compare between commits.

**The overlay.** In any game, press `` ` `` (backquote) or add `?perf` to the URL. The choice is remembered in the browser. It shows:

- **fps** and frame-time p50/p95/p99 over the last ~10 s, with a graph of the last 240 frames (lines at 60 and 30 fps).
- **long:** frames the browser flagged as long (≥ 50 ms, from the Long Animation Frames API), the worst one and the total blocking time.
- **game:** the game's own JS time per frame and as a share of the main thread, split by the phases the game marks with `ctx.perf`. Handling incoming messages, including the game's event handlers, is counted as `net`.
- **heap:** the JS heap (Chromium only) and its peak, and the DOM node count.
- **ping:** median, p95 and jitter of the last 64 pings (one every 2 s), and pings lost (no answer within 5 s). The ping in the game HUDs is the best of the last 12, which hides spikes.
- **net:** messages and KB per second in each direction. **event:** how long live events take from the relay to this browser.

Pongs and events are handled on the main thread, so long frames show up as ping and event delay too. That delay is part of what players feel, but read it next to the frame times. Leaving a game with the overlay open logs a session summary to the console.

**The benchmark.** With a server running, `bun run bench` (in `client/`) opens every game in Chromium, warms up, measures and prints three tables: frames and main thread, CPU and memory, and network.

```sh
cd client
bun run bench -- --code letmein                                  # all games, 30 s each
bun run bench -- --code letmein --games pale-horde --players 2   # host and guest
bun run bench -- --code letmein --uncapped --json before.json    # fps headroom, raw results
```

- It drives Chromium over the DevTools protocol and needs no extra packages. It finds `chromium`, `google-chrome`, `brave` or Edge, or takes `--chrome`.
- It reads `window.partiePerf` in the page and adds what only the browser knows: main-thread task time, CPU time of the renderer and GPU processes, and their resident memory above an idle browser.
- `--players N` opens N windows in the same room and reports each one. Player 1 joins first, so in Pale Horde it is the host that runs the horde. The players stand still, so the numbers are the cost of the scene, not of a busy fight.
- `--uncapped` turns off vsync and the frame cap, so fps shows how much headroom a game has on this machine.
- `--headless` usually means software WebGL (SwiftShader). The report prints the GPU it got and warns when it is software, because 3D numbers then say little about real players.
- `--shots <dir>` saves a screenshot of each game at the end of its run.
- Each game gets a fresh room, deleted afterwards unless you pass `--keep`.

## Arcana

- **Controls:** WASD to move, mouse to aim. LMB Firebolt, RMB Frost Lance (level 2), Space Blink (level 3), Q Arcane Nova (level 4), E Meteor (level 6). Enter chats, M mutes, H shows the controls.
- **Progression:** hits and kills give XP. Each level makes you stronger and lets you pick one of three perks.
- **Netcode:**
  - Each client owns its own wizard. Casts are broadcast once, and every client simulates the projectile path from the synced cast time.
  - A client only tests projectiles against its own wizard and reports the hit. Attackers award themselves XP from those reports.
  - Other wizards are interpolated 100 ms in the past.
- **History:** deaths, level progress and chat are persisted. A player who comes back gets their level restored, and everyone sees the room's hall of fame and recent chat.
- **Debugging:** add `?debug` to the URL to expose the game as `window.arcana`.

## Arcana 3D

Arcana 3D (`client/src/games/arcana3d/`) is Arcana with a different renderer. `Game` takes a view factory (`ArcanaView` in `arcana/game.ts`), so the rules, wire format, netcode, sounds and HTML HUD are shared. The canvas HUD (spell bar, bars, minimap, banner, death screen) lives in `arcana/overlay.ts` and is drawn by both renderers. The two games use different game ids (`arcana`, `arcana-3d`), so their rooms and histories are separate.

The 3D view is plain WebGL2 with no libraries (`gl.ts` has the matrix, shader and mesh helpers):

- The arena's 2D coordinates map to the ground plane: game `(x, y)` is world `(x, 0, y)`, with Y up. A tilted camera follows the player and frames about as much ground as the 2D view.
- The mouse is cast onto the plane at spell height, so bolts pass under the cursor.
- Pillars, walls and wizards are flat-shaded low-poly meshes. The floor tiles and the runes are drawn procedurally in a shader. Shadows from the static scenery are baked once into a floor texture.
- Up to 24 point lights (spells, staffs, the altar crystal, braziers, explosions) light the floor and the meshes. Wizards standing behind scenery show through it as silhouettes.
- Particles and spells are additive instanced sprites. Names, damage numbers and the HUD are drawn on a 2D canvas on top.

## Idea Board

- **Play:** type an idea (up to 280 characters) and press Enter to pin it. Pick a paper colour with the swatches. Everyone in the room sees new notes fly onto the board, and sees who is writing.
- **Look around:** drag to turn the board, shift-drag (or right-drag) to move, scroll or pinch to zoom. Arrow keys turn, `+`/`-` zoom, `F` frames the whole board. A note's **zoom** button brings it close.
- **Copy:** the board is real DOM text under CSS 3D transforms, not a canvas, so you can select text on any note and copy it. Each note has a **copy** button, and **Copy all** puts every idea on the clipboard as a plain-text list with authors and vote counts.
- **Upvote:** each note has a ▲ button in its corner. Click it to agree with an idea instead of pinning it again, and click again to take the vote back. Each browser (`uid`) counts once per idea; hovering shows who voted.
- **Sort:** the toggle in the top bar shows notes in the order they were pinned or most upvoted first (top left, ties in pinning order). When a vote changes the order, the notes glide to their new spots. The choice is remembered in the browser.
- **Download:** **Download .md** saves the whole board as a Markdown file, most upvoted first, with each idea's author, time, vote count and voters.
- **History:** ideas, removals and votes are persisted events, so the board is rebuilt for anyone who joins later. Only an idea's author can remove it. The "is writing…" hints are live-only.
- **Debugging:** add `?debug` to the URL to expose the board as `window.ideas`.

## Pale Horde

Pale Horde (`client/src/games/horde/`) is a co-op first-person shooter for up to 8 players. The horde climbs out of the earth 150 to 175 m away, beyond the ring of standing stones, and walks in through the fog toward the camp. Players can't leave the stones, 80 m out.

The room wins when it has put down **one billion zombies**, counted across every stand. That takes an incremental-game loop: everything grows exponentially with the wave. Zombie health grows ×1.45 per wave, money per kill ×1.36, and how many of the billion each body counts for ×1.4. Upgrades compound on top, but each stand eventually hits a wall. The goal bar at the top is logarithmic, and the room keeps its count, ash, best wave, pool, upgrades and everyone's weapons in shared room state, so nothing is lost when the camp falls or everyone leaves.

- **Controls:** click to capture the mouse. Mouse to look, left button fires. WASD moves, Shift sprints, Space jumps. R (or right button) reloads, 1–9 or the wheel picks a weapon, Q swaps back. E uses the station you stand at (E or Esc closes its panel), and holding E mends a barricade. F uses your role's ability. Enter chats, M mutes, H shows the controls. Esc frees the mouse and opens the pause menu, with Resume and Exit to lobby.
- **The shared pool:** every kill pays into one pool for the whole camp: more for runners and brutes, a little extra for headshots, and a bonus for each wave held. Anyone can spend it at the camp's stations, which stand on the diagonals around the camp fire, with the lanes from the four gaps left open. Coins jump off a station's counter whenever someone buys there.
  - **Armory**, the striped stall: nine weapons, each for the buyer only and kept in the room for good: pistol, SMG, shotgun, rifle, flamethrower, marksman rifle, grenade launcher, minigun and railgun. Its panel also switches between the ones you own (1–9 and the wheel work anywhere).
  - **Upgrade bench**: the team's upgrade tree, kept in the room for good. Its panel draws four branches side by side, each in its own colour, with lines from each node to the ones it opens. A node can be bought once every node above it has at least one level. Pointing at a node shows what its next level does.
    - **Weapons** (orange): Hollow points (endless, ×1.25 damage per level) opens Quick hands (fire, reload and swap faster) and Lucky strikes (up to 48% chance of a 4× crit). Below them, Split shot (up to four extra rounds per trigger pull) and Chain lightning (hits arc on to up to six nearby zombies). Blast rounds, at the bottom, needs both: kills burst and damage their neighbours, so packs can go up in chain reactions.
    - **Economy** (gold): Bounty (endless, ×1.25 money) opens Legion (endless, ×1.3 kill worth toward the billion) and Scavenger (up to four levels: +35% power-up drops per level, more on the field at once, and they wait longer).
    - **Survival** (green): Thick skin (more health and faster healing), then Mending (healing starts sooner after a hit and runs faster), then Rally (during a wave, the downed get back up on their own after 34 s, down to 10 s at the top level. When everyone is down, the stand holds on until the last to fall could have got up).
    - **Machines** (blue): Sentries (up to six turrets around the camp) opens Heavy sentries (endless, ×1.5 sentry damage) and Rapid servos (sentries fire faster).
    - **Base** (tan): Barricades (five levels of toughness) opens the Palisade, which opens Firing steps and the Sniper nest. See *The base* below.

    The tree lives in `UPGRADES` in `data.ts`: each node has a slot in the room's upgrade levels, a branch, its parents, a place in its branch, a max level and a price curve. Rooms saved before the tree had a flat list of ten upgrades. Each of those kept its slot as a node, so their levels carry over, and the save now carries a version (`v: 2`). The host checks the tree too, so nobody can buy a locked node.
  - **Supply tent**, with a medic chest and a field radio: Second wind revives everyone who is down, and Mortar strike shells the horde. Both scale with the wave.
  - **Wave clock**, a tower with a clock on both faces: wind it to call the next wave.
  - **Muster board**, a notice board pinned with coloured cards: pick your role. See *Roles* below.

  Every panel shows how much each player has spent this stand.

  **Interaction:** every station is a *spot* with a position, a reach and a prompt (`Spot` in `game.ts`). Station names float over them nearby. When you are in reach of one (the one you face wins if several are), its name lights up with the key, the ground under it glows, and the HUD prompts what E does there, greyed out when it can't be used right now (the clock during a wave, say). Barricades and the nest's ladder are spots too. A spot can act while E is held (mending a barricade), and spots with nothing to do right now keep their names hidden. Anything new a player can use goes into the same list.
- **The base:** the team builds the camp up from the Base branch.
  - **Barricades** of planks fill the four gaps in the sandbags. Zombies have to break them to get in: a zombie up against a standing barricade with its target on the other side swings at it instead of walking. Players climb over them. Hold E at a barricade to mend it, or to put it back up once broken (about five seconds from nothing). Battered barricades show a health bar to everyone, lose planks as they go, and blink red on the radar once broken. Each level makes them 70% tougher, and they grow with the wave like the horde's swings.
  - **The palisade** walls the camp in with sharpened stakes 22 m out, with a barricaded gate on each road. The stakes stop zombies, players and bullets, and nothing climbs out of the ground inside the palisade. Only the gates can be broken, so the horde funnels to them, and two rings of barricades stand between it and the fire.
  - **Firing steps:** an earth bank with a plank walk inside the palisade, ramped on the camp side. On top, you shoot over the stakes.
  - **The sniper nest:** a railed platform 4.6 m up on the north-west side, with a ladder toward the fire (E climbs up or down). It holds two. Zombies can only reach someone in the nest from the foot of the ladder. Between waves, once there is a nest, a few stragglers wander in from the fog, never attack, and sink back into the earth near the wall. Each one put down pays a quarter of the usual money.
  - **What lasts:** everything built stays through a fallen stand, and the barricades come back whole.

  The base is host state like everything else the horde touches. Barricade health goes out in every snapshot (a byte per gate), and holding E sends REPAIR to the host a few times a second. The stakes and the nest's legs join the obstacle grid when bought (`setBase` in `data.ts`), and the host rebuilds its flow fields to match. A cell under a standing barricade costs 16 m of walking in the flow field, so the horde goes round to an open gap or gate when that is nearer, and otherwise lines up to break the barricade in its way.
- **Roles:** each player picks a role at the muster board, between waves. It is kept per player (`uid`) in the room's shared state, so it comes back after a reload. Witch opens once the room has held wave 5 and Engineer at wave 8 (the room's best wave), so a room unlocks them for everyone. Each role has an ability on F with a cooldown. A round icon by the health bar shows the cooldown, and a glyph for the role goes on each player's nameplate and in the team table.
  - **Weapon specialist** (✦, from the start): +15% damage with every weapon and reloads 20% faster. F is Overdrive (every 45 s): for 8 seconds, fire 50% faster and never reload.
  - **Witch** (☾): teammates within 8 m heal 3 hp a second, and with Rally the downed get back up 25% sooner. F plants a totem (every 30 s) that lasts 20 seconds, picked at the board: Mending (players within 6 m heal 8 hp a second), Binding (zombies within 7 m walk at half speed) or War (players within 6 m deal 35% more damage).
  - **Engineer** (⚙): mends barricades two and a half times faster. F builds a machine (every 40 s) a step ahead that fights for 45 seconds: a turret (shoots the nearest zombie within 30 m five times a second), a flame trap (burns everything within 2.5 m) or a tesla coil (arcs to four zombies within 8 m every second). Machine damage grows with the wave like zombie health.

  Each player has one totem or machine standing at a time: a new one replaces the old. Totems and machines are host state: F sends PLACE to the host, which adds the piece to the snapshot (kind, owner, position and time left). The host runs the machines and the binding totem's slow. Turret shots go out like sentry shots, and tesla arcs as ZAP. Each client works out healing and the war totem's bonus for itself from the snapshot, like the gas clouds. Choosing a role sends ROLE to the host, which saves it, and the role also rides in each player's STATE.
- **Waves:** between waves the camp waits as long as it likes to shop. Anyone can wind the wave clock (walk up to it and press E), and the next wave comes 3 seconds later. Each wave sends more zombies, scaled to the number of players, and their swings hit 10% harder per wave. Shamblers come first, then runners from wave 2 and brutes from wave 4. Downed players get back up when the wave is held. See *The horde* below for the other kinds. Three things keep the horde from just walking into the guns:
  - Packs come from one side, then from two sides from wave 5 and three from wave 11, so someone has to watch your back.
  - From wave 4, burrowers dig out of the ground 14 to 22 m from a random player.
  - From wave 3, the last part of each wave is a surge: "The ground splits", and the zombies held back claw out of the earth in a ring 9 to 15 m around the team.

  Zombies follow flow fields toward the players: a fine one (half-metre cells) over the base out to the palisade, around the crates, sandbags and the stall, and a coarse one (1.5 m cells) over the whole field inside the stones, around the ruins, the ditch bank and the tree line. There is nowhere to hide from them. The sandbag ring has four gaps they funnel through.
- **The horde:** each kind has its own shape, eye colour (also its dot on the radar) and voice, so it can be told apart in the fog. The first time a special kind walks in during a stand, the feed says what it does. From its first wave, every special kind comes in a few times early in that wave, and after that the specials make up a growing share of each wave (up to about a third), mixed by weight.
  - **Shamblers** (orange eyes), **runners** (cyan, from wave 2) and **brutes** (red, big and slow, from wave 4).
  - **Crawlers** (yellow, wave 3): drag themselves along the ground, low and hard to hit. They slip under barricades: their flow field ignores them.
  - **Spitters** (green, wave 5): stop 3 to 13 m from their target and lob acid that splashes 1.8 m where the player stood when it was thrown, so moving dodges it. A spitter with a barricade between it and its target, within 9 m, spits at the barricade instead. The host sends each glob as SPIT, and every client draws its arc.
  - **Bloaters** (pink, wave 7): slow and swollen. They burst into a cloud 3.2 m across that hangs for 4.5 s and chokes anyone inside. Each client works out its own gas damage from the KILL.
  - **Rams** (orange, wave 8): helmeted, head down. They ignore players and go for the nearest standing barricade between them and the fire, which they hit three times as hard. With nothing left standing in their way, they chase players like the rest.
  - **Screamers** (white, wave 10): stop 15 m from the nearest player and call. Every zombie within 11 m of one walks 40% faster until it dies.
  - **Armoured** (blue, wave 12): plated chest and shoulders. Body hits do a quarter of their damage and throw sparks, but head shots count in full. Blasts, sentries and mortars hit the plates too.
- **The field:** the camp is a clearing inside a ring of sandbags 12 m across, with four gaps, one toward each point of the compass. Between the camp and the stones, landmarks tell the directions apart in the fog: the old road leaving through the south gap past a signpost and a broken cart, the farmhouse ruins to the north-east, the ditch and its earth bank to the north-west, the water tower to the west and a line of dead trees behind it. They also show faintly on the radar.
- **Power-ups and streaks:** brutes often, and other zombies now and then, drop a glowing power-up under a pillar of light. It shows on the radar, and whoever walks over it grabs it for the team:
  - Cash bundle
  - Double cash (20 s)
  - Frenzy (15 s): double fire rate and no reloading
  - Insta-kill (12 s)
  - Nuke: everything on the field drops dead

  Kills in quick succession build a personal streak that pays up to +100% per kill.
- **Falling and ash:** when everyone is down, the stand falls. It goes into the room's record board and the horde starts again from wave zero, but the room keeps the pool, every upgrade and every weapon. A stand that reached wave 4 or later also leaves ash (wave² / 15). Each point of ash is +10% damage, money and kill worth in every later stand, so each attempt goes deeper than the one before.
- **Netcode:** the relay still has no game logic. The room's host (the longest-connected player) runs the horde in `sim.ts`: spawning, movement, swings, kills and the pool. It broadcasts a world snapshot 12 times a second, and the others draw the zombies 150 ms in the past, interpolated. Each client hit-tests its own shots against the zombies it sees and sends HITs, which the host applies. The shooter also applies split shot, crits, chain lightning (shown to the others as ARC) and the frenzy and insta-kill power-ups. The host runs blast rounds, sentries, drops, streaks, surges (announced to everyone as SURGE) and the billion count, and saves the room's progress to shared room state every few seconds. Purchases go to the host as BUY and come back to everyone as BOUGHT. Winding the clock is broadcast as NEXT, and the host starts the countdown. When the host leaves, the next host adopts the world from its last snapshot, so the wave carries on. Chat, the end of each stand and the victory are persisted.
- **Look:** a painted dusk sky with three paper-cut mountain layers, mauve fog, toon-banded light and flat-shaded low-poly bodies. The sky keeps its own clock that only runs during a wave: between waves the clouds and stars hold still, and they ease into motion when a wave starts. As a wave is worn down the sun sinks, the sky deepens and the fog darkens, and the light comes back between waves. A post pass grades the colour and adds grain. Zombies burst into ink that stains the ground. Their glowing eyes grow with distance, so they read through the fog before the bodies do.
  - **Detail:** the camp is lived in: bedrolls round the fire, a cooking pot hung over it from a tripod, barrels and sacks against the supply tent, a woodpile and a chopping block with its axe by the armory, and shovels and picks leaning on the crates. Anything solid stands against a station, so it leaves no pocket to hide in. Out on the field the ground shader paints pale patches of bare earth and puddles ringed with mud that reflect the sky, and pebbles and thicker grass round the camp are part of the static scenery. All of it is built once, so it costs no frames.
  - **Zombies** each look a little different, worked out from their id so every client draws the same body with nothing sent (`zombieLook` in `data.ts`): height within 12% either way, hair (none, a tuft, long or cropped, in four colours), their own trousers, and about one in eight has lost an arm or has a hanging jaw. Hit spheres scale with the height, so head shots land where the head is drawn.
  - **Weapons** are built from 10 to 14 parts each: sights, magazines, trigger guards, stocks, scopes, the launcher's drum, the railgun's coils and the minigun's six barrels, which spin up with the trigger and run down after. Firing throws a six-pointed star of flame from the muzzle, a puff of smoke, and a spent case flicked out to the right (a red shell from the shotgun).
- **Sound:** everything is synthesised with WebAudio oscillators and filtered noise, with no sound files. Under the guns, the horde and the camp clock, a wind blows across the field all the time. The fire roars and crackles as you come near it, crickets sing between waves and fall quiet when one starts, during a wave the horde groans far out in the fog, and now and then a crow calls. These sounds come from either side, and the distant ones are muffled.
- **Debugging:** add `?debug` to the URL to expose the game as `window.horde`.
- **The renderer** is split in two (`view.ts`). `Stage` is the renderer without the game: WebGL setup, the passes, the effects and every model that moves (zombies, survivors, weapons, machines, barricades, power-ups). `View` extends it with the player's camera, the game's lights and the HUD marks. Everything that never moves is built by plain functions (`buildProp`, `buildStation`, `buildFirePit`, `buildPalisade`, `buildSteps`, `buildNest`, and `buildScenery` for the whole field), so each can also be built on its own.

### Pale Horde asset lobby

An admin-only page (`gallery.ts`, the `pale-horde-assets` game, `adminOnly` and `solo`) that shows Pale Horde's assets one at a time. It draws with the game's own `Stage` and builders, so a model looks there exactly as it does on the field.

- **What is in it:** 78 models and effects, and the 37 sounds.
  - **Zombies:** each of the nine kinds, with ten looks to step through that between them cover everything `zombieLook` can give (each hair style, a lost arm on either side, a hanging jaw, short and tall). Attack, Hit and Die play the swing, the flash and the ink burst, then the zombie climbs back out of the earth. The spitter spits and the bloater leaves its gas. Two line-ups show every kind side by side and every look side by side.
  - **Survivors** holding each weapon, and the **nine weapons** at their real size, firing with their muzzle flash, tracers, flame, shell or spinning barrels.
  - **Machines** (the sentry, the three totems, the engineer's turret, flame trap and tesla coil), **the base** (both barricades at every stage from whole to broken, the palisade, the firing steps, the nest), **the camp** (the fire pit and the five stations, with coins, the radio light and the clock's hands), **every prop on the field** with its variants, the whole field fully built, the **power-ups** and the **effects** (explosion, mortar strike, blast round, ink, hit splash, dust, acid, gas, chain lightning, flame, tracers, coins, smoke, ground stains, nuke), which replay on their own.
  - **Sounds:** a button for every sound the game makes, and the field's ambience. The list is typed against `Sfx`, so a new sound that is not added fails the type check.
- **Controls:** drag to turn, right-drag or shift-drag to move, wheel to zoom. ←/→ step through the assets, ↑/↓ through the variants, Space plays the first action, T stops the turntable, F frames the asset again, M mutes and `/` searches. The card shows the asset's size, its static triangles and its moving boxes.
- The last asset viewed is remembered in the browser. `?debug` exposes the gallery as `window.hordeGallery`.

## Deployment

The root `Dockerfile` follows the Once container contract (port 80, `GET /up`, data in `/storage`) and carries the `ino` release labels:

```
remote="silenloc/partie"
ino.deploy.server="https://ino.silenlocatelli.ch"
ino.deploy.host="partie.silenlocatelli.ch"
```

Release and deploy with `ino`. For the very first deployment, run `ino once remote create`. Set `ENTRY_CODE` in the app's environment on the deployment server; the container refuses to start without it. Mount a volume at `/storage` to keep the history.

`.twig/mise.toml` defines the CI task that Twig runs on every push.
