# Roadmap

Planned work. Each item has a goal and a list of smaller tasks. Tick them off as they land. When an item is finished, describe it in the README and remove it from here.

## Pale Horde

Code lives in `client/src/games/horde/`. Keep the netcode rules in mind for every item. The relay has no game logic, and the host runs the world in `sim.ts`. Anything the horde can touch (walls, barriers, machines, totems) is host state. It goes out in the snapshot or as its own event in `wire.ts`, and anything that should outlast a stand is saved in shared room state.

Nothing is planned right now. Add the next item here with a goal and a list of tasks.
