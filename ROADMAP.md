# Roadmap

Planned work. Each item has a goal and a list of smaller tasks. Tick them off as they land. When an item is finished, describe it in the README and remove it from here.

## Pale Horde

Code lives in `client/src/games/horde/`. Keep the netcode rules in mind for every item. The relay has no game logic, and the host runs the world in `sim.ts`. Anything the horde can touch (walls, barriers, machines, totems) is host state. It goes out in the snapshot or as its own event in `wire.ts`, and anything that should outlast a stand is saved in shared room state.

Suggested order:

1. [More detail](#more-detail)

### More detail

Broad visual and audio polish. Everything here is built once into the static scenery or drawn from a seed, so it must not cost frames: measure each task with `t_fight`-style benches (4 players, a busy wave).

- [x] **Camp props:** bedrolls round the fire, a cooking pot on a tripod over it, a woodpile with an axe in a chopping block, barrels and sacks by the supply tent, tools leant on the crates. Built into the static scenery, kept off the lanes and the station spots.
- [x] **Zombie variation:** each zombie gets its own look from its id: height within ±12%, hair (bald, tufts or long, in a few colours), trousers in their own colour, and some missing an arm (a stump) or with a hanging jaw. At most three more boxes per zombie.
- [x] **Weapon models and muzzles:** rebuild the nine weapons with more parts (sights, magazines, trigger guards, grips, shrouds, the minigun's barrel cluster). A star-shaped muzzle flash, a puff of smoke, and spent cases flicked out of the guns that have them.
- [x] **Ground detail:** scattered stones, dry dirt patches and dark puddles across the field, and denser grass near the camp, all in the static scenery.
- [ ] **Ambient sound:** crickets between waves, the fire crackling when you're near it, distant groans from the fog during a wave, and the odd crow call. All synthesised.
