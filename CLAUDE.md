# partie

Read [README.md](README.md) for how the project fits together: the relay server, the dashboard and each game.

Planned work is in [ROADMAP.md](ROADMAP.md). When you finish a roadmap task, tick it there. When a whole item is done, describe it in the README and remove it from the roadmap.

## Principles

- **Game logic belongs in the client.** The Rust server is a generic relay: rooms, fan-out, clock sync, shared room state, history and auth. Keep game rules out of it. A game's logic runs in the browser, and when one player has to be the authority (like the Pale Horde host in `sim.ts`), that is a client too. Only add something to the server when every game can use it.
- **Always above 60 fps.** Every game should hold more than 60 fps, even in a busy fight with a full room. Measure before and after changes that add scenery, entities or effects (see "Measuring performance" in the README).
- **Small packages.** Keep the bundle and the network messages small. Don't add runtime dependencies to the client, prefer generating assets in code over shipping big files, and send compact events and snapshots.

`mise run verify` runs the same checks as CI.
