# Roadmap

Planned work. Each item has a goal and a list of smaller tasks. Tick them off as they land. When an item is finished, describe it in the README and remove it from here.

## Pale Horde

Code lives in `client/src/games/horde/`. Keep the netcode rules in mind for every item. The relay has no game logic, and the host runs the world in `sim.ts`. Anything the horde can touch (walls, barriers, machines, totems) is host state. It goes out in the snapshot or as its own event in `wire.ts`, and anything that should outlast a stand is saved in shared room state.

Suggested order:

1. [More detail](#more-detail)

### More detail

Broad visual and audio polish. When you pick this up, break it into single tasks here first, for example:

- [ ] Props around the camp (tents, lanterns, fire pit, tools, sacks).
- [ ] Zombie variation (clothes colours, missing limbs, hair, sizes).
- [ ] Better weapon models and muzzle effects.
- [ ] Ground detail (grass tufts, stones, puddles) that stays cheap to draw.
- [ ] Ambient sound (wind, distant groans, crickets between waves).
