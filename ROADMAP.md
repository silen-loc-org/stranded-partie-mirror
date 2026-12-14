# Roadmap

Planned work. Each item has a goal and a list of smaller tasks. Tick them off as they land. When an item is finished, describe it in the README and remove it from here.

## Pale Horde

Code lives in `client/src/games/horde/`. Keep the netcode rules in mind for every item. The relay has no game logic, and the host runs the world in `sim.ts`. Anything the horde can touch (walls, barriers, machines, totems) is host state. It goes out in the snapshot or as its own event in `wire.ts`, and anything that should outlast a stand is saved in shared room state.

Suggested order:

1. [More zombie types](#more-zombie-types)
2. [Roles](#roles)
3. [More detail](#more-detail)

### More zombie types

Today there are shamblers, runners, brutes and burrowers.

- [ ] Pick a set and the wave each one starts at. Ideas:
  - **Spitter**: stops at range and lobs acid at players or barriers.
  - **Crawler**: low and small, harder to hit, slips through gaps.
  - **Bloater**: slow, bursts into a cloud that hurts when killed up close.
  - **Wall-breaker**: ignores players and goes straight for barriers and gates.
  - **Screamer**: speeds up the zombies near it until it dies.
  - **Armoured**: takes reduced damage unless hit in the head.
- [ ] Give each one its own silhouette, colour and sound, so players recognise it in the fog.
- [ ] Add each one to the snapshot and to the wave mix in `sim.ts`.

### Roles

Each player picks a role. Roles are unlocked over time.

- [ ] Role system: role chosen at a station or before the stand, saved per player (`uid`) in room state, and unlocks shared by the room.
- [ ] **Weapon specialist** (available from the start): bonuses to weapon damage, reload or ammo.
- [ ] **Witch** (unlock later): heals teammates, places totems with area effects (slow zombies, heal nearby players, boost damage).
- [ ] **Engineer** (unlock later): repairs barriers and gates faster, builds machines that fight zombies (turrets, flame traps, tesla coils).
- [ ] Unlock conditions (best wave, ash, total kills, or bought in the tree).
- [ ] Role abilities on a key with a cooldown, with HUD icons.
- [ ] Show each player's role on their nameplate and on the scoreboard.

### More detail

Broad visual and audio polish. When you pick this up, break it into single tasks here first, for example:

- [ ] Props around the camp (tents, lanterns, fire pit, tools, sacks).
- [ ] Zombie variation (clothes colours, missing limbs, hair, sizes).
- [ ] Better weapon models and muzzle effects.
- [ ] Ground detail (grass tufts, stones, puddles) that stays cheap to draw.
- [ ] Ambient sound (wind, distant groans, crickets between waves).
