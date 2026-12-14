# Roadmap

Planned work. Each item has a goal and a list of smaller tasks. Tick them off as they land. When an item is finished, describe it in the README and remove it from here.

## Pale Horde

Code lives in `client/src/games/horde/`. Keep the netcode rules in mind for every item. The relay has no game logic, and the host runs the world in `sim.ts`. Anything the horde can touch (walls, barriers, machines, totems) is host state. It goes out in the snapshot or as its own event in `wire.ts`, and anything that should outlast a stand is saved in shared room state.

Suggested order. Bigger map and stations first, because the base, the tree and the roles all build on them:

1. [Bigger map](#bigger-map)
2. [Stations and interaction prompts](#stations-and-interaction-prompts)
3. [Sky turns only during a wave](#sky-turns-only-during-a-wave)
4. [Upgrade tree](#upgrade-tree)
5. [Base building](#base-building)
6. [More zombie types](#more-zombie-types)
7. [Roles](#roles)
8. [More detail](#more-detail)

### Bigger map

Today the horde spawns 100 to 120 m out and the camp is a small sandbag ring around the stall. The field should feel much more open, so that a bigger base and long-range play make sense.

- [ ] Grow the play area (standing stones ring, spawn distance, fog distance) and retune walk times so waves don't drag.
- [ ] Make the camp footprint bigger, with room for the base build plots and the separate stations.
- [ ] Add landmarks between the camp and the stones (ruins, tree lines, a ditch, a road) so players can tell directions apart, and so the zombie flow field has terrain to route around.
- [ ] Check that the flow field, radar scale and burrower/surge spawn rings still work at the new size.
- [ ] Measure fps with `--players` before and after, since there is more scenery to draw.

### Stations and interaction prompts

The stall does everything now: weapons, upgrades and the wall clock on its back. Split it up and make every station tell players how to use it.

- [ ] **Armory**: switching and buying weapons.
- [ ] **Upgrade bench**: opens the upgrade tree.
- [ ] **Wave clock**: its own post or tower; wind it to start the next wave.
- [ ] Move supplies (Second wind, Mortar strike) to whichever station fits, or give them their own.
- [ ] Shared interaction system: each station has a position, reach and label. When a player is in reach, show a prompt such as "Press E: Upgrades" on the HUD (or floating over the station) and highlight the station.
- [ ] Use the same system for everything new below: barriers to repair, the sniper nest, totems, machines.
- [ ] Update the controls help (H) and the README.

### Sky turns only during a wave

The clouds and stars drift all the time (`uTime` in the sky shader in `view.ts`). Between waves the sky should hold still and only turn while a wave is on.

- [ ] Drive the sky with a "wave clock" time that only advances while a wave runs, instead of wall time.
- [ ] Ease it in and out when a wave starts or ends, so it doesn't jump.
- [ ] Optional: move the sun lower or deepen the colour as the wave goes on, and reset between waves.

### Upgrade tree

Replace the flat upgrade list with a tree. Each branch has its own colour, and nodes unlock their children.

- [ ] Design the branches and the nodes in each, for example:
  - **Weapons** (one colour): Hollow points, Split shot, Lucky strikes, Quick hands, Chain lightning, Blast rounds.
  - **Economy**: Bounty, Legion, the sniper nest payout.
  - **Survival**: Thick skin, Second wind, healing.
  - **Base**: barriers, walls, gates, firing steps, sniper nest, a bigger base.
  - **Machines**: sentries and later engineer machines.
- [ ] Data model in `data.ts`: node id, branch, parents, cost curve, max level, effect.
- [ ] Migrate rooms that already own flat upgrades: map their levels onto the matching nodes, so nobody loses progress.
- [ ] Tree UI at the upgrade bench: branches in their colours, locked, affordable and owned states, pan or scroll if it gets big.
- [ ] Keep the endless upgrades (Hollow points, Bounty, Legion) working as repeatable nodes.

### Base building

Turn the camp into a base the team builds up between waves.

- [ ] **Barriers**: cheap obstacles on build plots. Zombies attack and break them. They can be repaired (hold E) and rebuilt.
- [ ] **Walls with entry points**: walls can't be broken. Only the gates or entry points in them can, so the horde funnels to known spots.
- [ ] Zombie AI: path to the nearest breakable point when the way is blocked, attack it, then walk through once it is down. Feed this into the flow field.
- [ ] **Firing steps**: an upgrade that adds a walkway behind a wall, so players can stand on it and shoot over the top.
- [ ] **Sniper nest**: a raised platform with room for two players. From it they can hit far-off zombies, also between waves, when a few stragglers keep walking in. Kills between waves pay a little money (well below wave income, so it isn't a farm).
- [ ] **Bigger base**: upgrades that move the wall ring further out and add build plots.
- [ ] Health bars or damage states for barriers and gates, visible to everyone.
- [ ] Decide what survives a fallen stand: probably the unlocked upgrades stay but damaged barriers reset to full.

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

## Idea Board

Code lives in `client/src/games/ideas/`.

### Sort the board by votes

Notes can already be upvoted, but only the Markdown download is sorted by votes. The 3D wall still shows notes in the order they were pinned.

- [ ] Add a sort toggle to the board: newest or most upvoted.
- [ ] Lay the notes out by vote count when sorting by votes, most upvoted first (top left).
- [ ] Animate notes to their new spot when a vote changes the order, so nothing jumps.
- [ ] Remember the chosen sort in the browser.
