// The host's director. The relay has no game logic, so the room's host (the
// longest-connected player) runs the horde: waves, spawning, movement, attacks,
// the shared money pool, kill counting toward the billion, combos, power-up
// drops, exploding kills, the sentries and ash. It broadcasts the world as SNAP
// messages; the others interpolate those. When the host leaves, the next host
// adopts the world from its last snapshot and carries on. The room's lasting
// progress (kills, ash, best wave, victory) is kept in shared room state.

import {
  ATTACK_CD, ATTACK_WINDUP, BASE, Branch, GEAR, Gear, gearDamage, RAM_GATE, SCREAM_MUL, SCREAM_R, SPIT_RANGE, SPLASH_R, armoured, BOUND_R, CAMP_R, GATES, NEST, STRAY_PAY, WALL_R, gateBuilt, gateDist, gateHp, setBase, type Obstacle, COMBO_MS, COUNTDOWN_S, FAR_DIST, FAR_SPEED, GOAL, Item, OVER_S, PICKUP_LIFE,
  PLAYER_R, POWERS, Power, REACH, SENTRY_MS, SENTRY_RANGE, SPAWN_R0, SPAWN_R1, START_POOL, SUPPLIES,
  UPGRADE_SLOTS, Up, WEAPONS, heavyMul, rallyS, scavengerMul, servoMul, unlocked, upgradeOf, ZKind, ZOMBIES, ashGain, ashMul, blastFrac, blastRadius, bountyMul, cashScale,
  comboMul, damageMul, handsMul, hpScale, legionMul, maxAlive, obstaclesAt, pickKind, resolve, rollPower, sentryPos, waveBonus,
  waveSize, worthAt,
} from "./data";
import {
  NOBODY, Phase, type GearSnap, type PlaceMsg, type RepairMsg, type RoleMsg, encodeAttack, encodeSpit, encodeZap, encodeSurge, encodeBlast, encodeBought, encodeKill, encodeMortar, encodePicked, encodeSentry,
  encodeSnap, encodeWin, encodeWipe, type BuyMsg, type SnapMsg,
} from "./wire";

export interface Zombie {
  id: number;
  kind: ZKind;
  x: number;
  z: number;
  yaw: number;
  hp: number;
  maxHp: number;
  /** When the current swing lands (0 = not swinging). */
  swingAt: number;
  /** Next time it may start a swing. */
  readyAt: number;
  lastSwing: number;
  target: number;
  /** A small per-zombie wobble so the horde does not march in lockstep. */
  wobble: number;
  /** Which way it is walking around an obstacle (0 = not), when it last was, and its progress check. */
  side: number;
  blocked: number;
  checkAt: number;
  checkDist: number;
  /** The barricade it is swinging at, or -1. */
  gate: number;
  /** A straggler between waves: walks in, never attacks, pays a little. */
  stray: boolean;
}

export interface Target {
  id: number;
  x: number;
  z: number;
  alive: boolean;
  name: string;
  /** Feet above the ground: on the firing steps or up in the nest. */
  y: number;
}

/** The room's progress, kept in shared state. A fallen stand only sends the horde back to wave zero. */
export interface Saved {
  total: number;
  ash: number;
  best: number;
  won: boolean;
  pool?: number;
  /** Upgrade levels by slot. */
  upgrades?: number[];
  /** Save format: missing = the flat upgrade list of ten slots, 2 = the upgrade tree. */
  v?: number;
  /** Weapons each player has bought, by uid. */
  arms?: Record<string, number[]>;
  /** Each player's role and chosen totem or machine, by uid. */
  roles?: Record<string, [number, number]>;
}

export interface HostIO {
  now(): number;
  /** Every player in the room, alive or down. */
  targets(): Target[];
  /** Event to everyone, by default including ourselves. */
  broadcast(data: Uint8Array, persist?: boolean, self?: boolean): void;
  load(): Saved | null;
  save(s: Saved): void;
}

interface Pickup {
  id: number;
  kind: Power;
  x: number;
  z: number;
  until: number;
}

interface Blast {
  x: number;
  z: number;
  r: number;
  damage: number;
  killer: number;
}

/** The obstacle in the way of a walker at (x, z) heading along (dx, dz), `dist` from its goal. */
function blocker(x: number, z: number, dx: number, dz: number, dist: number, r: number): Obstacle | null {
  const ux = dx / (dist || 1);
  const uz = dz / (dist || 1);
  const look = Math.min(dist, 3);
  let best: Obstacle | null = null;
  let bt = Infinity;
  // Look at the obstacles around the walker and around the point it is heading for.
  for (const list of [obstaclesAt(x, z), obstaclesAt(x + ux * look, z + uz * look)]) {
    for (const o of list) {
      const ox = o.x - x;
      const oz = o.z - z;
      const t = ox * ux + oz * uz;
      if (t <= 0 || t > look + o.r) continue;
      const px = ox - ux * t;
      const pz = oz - uz * t;
      const clear = o.r + r + 0.15;
      if (px * px + pz * pz < clear * clear && t < bt) {
        bt = t;
        best = o;
      }
    }
  }
  return best;
}

// ---- finding the way ------------------------------------------------------------------
//
// The camp is cluttered (a broken ring of sandbags, crates, the shop stall), and
// the field has long walls (the ruins, the ditch's bank, the tree line). Greedy
// steering gets stuck on concave walls, so zombies follow flow fields: a
// breadth-first search from each player's cell, refreshed twice a second. A
// fine grid covers the camp, where the gaps are narrow, and a coarse one covers
// the whole field inside the stones. Beyond it the obstacles are single trees
// and rocks, and steering around them is enough.

/** For crawlers: every barricade open. */
const NO_GATES: boolean[] = GATES.map(() => false);

/** Metres of walking a standing barricade is worth: the horde goes round to an open gap unless that is further. */
const GATE_M = 16;

class NavGrid {
  readonly n: number;
  readonly blocked: Uint8Array;
  /** The barricade over each cell, or -1. */
  readonly gate: Int8Array;
  private queue: Int32Array;
  private slow: Int32Array;

  /** A square grid of `cell`-sized cells out to `r` from the middle. A cell is blocked within `pad` (at most GRID_PAD) of an obstacle. */
  constructor(readonly r: number, readonly cell: number, pad: number) {
    const n = (this.n = Math.round((r * 2) / cell));
    this.blocked = new Uint8Array(n * n);
    this.gate = new Int8Array(n * n).fill(-1);
    this.queue = new Int32Array(n * n);
    this.slow = new Int32Array(n * n);
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const x = -r + (i + 0.5) * cell;
        const z = -r + (j + 0.5) * cell;
        for (const o of obstaclesAt(x, z)) {
          if (Math.hypot(o.x - x, o.z - z) < o.r + pad) {
            this.blocked[j * n + i] = 1;
            break;
          }
        }
        if (this.blocked[j * n + i]) continue;
        for (const g of GATES) {
          if (gateDist(g, x, z).d < cell * 0.71 + 0.35) this.gate[j * n + i] = g.id;
        }
      }
    }
  }

  /** Whether (x, z) is at least `margin` inside the grid. */
  covers(x: number, z: number, margin: number): boolean {
    const e = this.r - margin;
    return Math.abs(x) < e && Math.abs(z) < e;
  }

  cellAt(x: number, z: number): number {
    const i = Math.floor((x + this.r) / this.cell);
    const j = Math.floor((z + this.r) / this.cell);
    if (i < 0 || j < 0 || i >= this.n || j >= this.n) return -1;
    return j * this.n + i;
  }

  /**
   * Steps from every cell to the cell at (x, z), walking around blocked cells
   * (-1 = no way). A cell under a standing barricade costs GATE_M of walking.
   * Every way into a cell costs the same, so each cell is settled the first time
   * it is reached, as long as cells are taken in order: a plain queue for one-step
   * moves and a second, also in order, for the dear barricade cells.
   */
  field(x: number, z: number, standing: readonly boolean[]): Int16Array {
    const { n, cell, r, blocked, gate } = this;
    const dear = Math.max(2, Math.round(GATE_M / cell));
    const dist = new Int16Array(n * n).fill(-1);
    // A player outside the grid pulls its zombies toward the nearest edge.
    const edge = r - cell / 2;
    x = Math.max(-edge, Math.min(edge, x));
    z = Math.max(-edge, Math.min(edge, z));
    const start = this.cellAt(x, z);
    if (start < 0) return dist;
    const queue = this.queue;
    let head = 0;
    let tail = 0;
    dist[start] = 0;
    queue[tail++] = start;
    // A player pressed against a wall may stand in a blocked cell: every open
    // cell within reach of them is a goal too.
    const reach = Math.max(1.3, cell * 1.5);
    const si = start % n;
    const sj = (start - si) / n;
    const k = Math.ceil(reach / cell);
    for (let j = Math.max(0, sj - k); j <= Math.min(n - 1, sj + k); j++) {
      for (let i = Math.max(0, si - k); i <= Math.min(n - 1, si + k); i++) {
        const c = j * n + i;
        if (dist[c] >= 0 || blocked[c]) continue;
        if (Math.hypot(-r + (i + 0.5) * cell - x, -r + (j + 0.5) * cell - z) > reach) continue;
        dist[c] = 0;
        queue[tail++] = c;
      }
    }
    const slow = this.slow;
    let sHead = 0;
    let sTail = 0;
    const visit = (c: number, d: number) => {
      if (dist[c] >= 0 || blocked[c]) return;
      const g = gate[c];
      if (g >= 0 && standing[g]) {
        dist[c] = Math.min(32000, d - 1 + dear);
        slow[sTail++] = c;
      } else {
        dist[c] = d;
        queue[tail++] = c;
      }
    };
    while (head < tail || sHead < sTail) {
      const c = sHead < sTail && (head >= tail || dist[slow[sHead]] < dist[queue[head]]) ? slow[sHead++] : queue[head++];
      const i = c % n;
      const j = (c - i) / n;
      const d = dist[c] + 1;
      if (i > 0) visit(c - 1, d);
      if (i < n - 1) visit(c + 1, d);
      if (j > 0) visit(c - n, d);
      if (j < n - 1) visit(c + n, d);
    }
    return dist;
  }

  /** Direction (as an angle) down the flow field from (x, z), or null when the field cannot help. */
  step(field: Int16Array, x: number, z: number): number | null {
    const { n, cell, r, blocked } = this;
    const c = this.cellAt(x, z);
    if (c < 0) return null;
    const i = c % n;
    const j = (c - i) / n;
    let best = field[c] >= 0 ? field[c] : 32767;
    let bx = 0;
    let bz = 0;
    let found = false;
    for (let dj = -1; dj <= 1; dj++) {
      for (let di = -1; di <= 1; di++) {
        if (!di && !dj) continue;
        const ni = i + di;
        const nj = j + dj;
        if (ni < 0 || nj < 0 || ni >= n || nj >= n) continue;
        const d = field[nj * n + ni];
        // Diagonals only when both sides are open, so nobody cuts a corner into a wall.
        if (d < 0 || (di && dj && (blocked[j * n + ni] || blocked[nj * n + i]))) continue;
        if (d < best) {
          best = d;
          bx = -r + (ni + 0.5) * cell;
          bz = -r + (nj + 0.5) * cell;
          found = true;
        }
      }
    }
    if (!found) return null;
    return Math.atan2(bx - x, -(bz - z));
  }
}

/** The base at half-metre cells, and the whole field inside the stones at metre-and-a-half cells. Built when a client first hosts, and again when the base gets walls. */
let FINE: NavGrid;
let COARSE: NavGrid;
let navWalls = -1;

/** Rebuild the flow-field grids if the base's walls have changed. Returns whether they were. */
function syncNav(): boolean {
  const walls = (BASE.palisade ? 1 : 0) + (BASE.nest ? 2 : 0);
  if (walls === navWalls && FINE) return false;
  navWalls = walls;
  FINE = new NavGrid(WALL_R + 6, 0.5, 0.5);
  COARSE = new NavGrid(BOUND_R + 12, 1.5, 0.9);
  return true;
}

const SNAP_MS = 80;

// Zombies are pushed apart so they never overlap. They are bucketed into a grid
// this wide (two of the widest radii), so each one is only compared with the
// zombies in its own and the eight neighbouring cells.
const SEP_CELL = 2 * Math.max(...ZOMBIES.map((d) => d.r));

/** Pushes overlapping zombies apart. Positions move as pairs are resolved; a zombie
 *  that has crossed into another cell this pass may be checked one step late. */
function separate(zs: Zombie[]): void {
  const key = (cx: number, cy: number) => (cx + 32768) * 65536 + (cy + 32768);
  const cells = new Map<number, number[]>();
  for (let i = 0; i < zs.length; i++) {
    const k = key(Math.floor(zs[i].x / SEP_CELL), Math.floor(zs[i].z / SEP_CELL));
    const list = cells.get(k);
    if (list) list.push(i);
    else cells.set(k, [i]);
  }
  for (let i = 0; i < zs.length; i++) {
    const a = zs[i];
    const ra = ZOMBIES[a.kind].r;
    const cx = Math.floor(a.x / SEP_CELL);
    const cy = Math.floor(a.z / SEP_CELL);
    for (let gx = cx - 1; gx <= cx + 1; gx++) {
      for (let gy = cy - 1; gy <= cy + 1; gy++) {
        const list = cells.get(key(gx, gy));
        if (!list) continue;
        for (const j of list) {
          if (j <= i) continue;
          const b = zs[j];
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          const min = ra + ZOMBIES[b.kind].r;
          if (Math.abs(dx) > min || Math.abs(dz) > min) continue;
          const d2 = dx * dx + dz * dz;
          if (d2 >= min * min) continue;
          const d = Math.sqrt(d2) || 0.01;
          const push = (min - d) / 2;
          const nx = dx / d;
          const nz = dz / d;
          a.x -= nx * push;
          a.z -= nz * push;
          b.x += nx * push;
          b.z += nz * push;
        }
      }
    }
  }
}
const SAVE_MS = 4000;

/**
 * Upgrade levels from a saved room, in the tree's slots. Before the tree (no
 * `v`), upgrades were a flat list in slots 0-9, and each kept its slot as a
 * node, so the levels carry over one to one; the new nodes start at zero.
 */
export function migrateUpgrades(saved: unknown[], v?: number): number[] {
  const n = !v ? Math.min(10, saved.length) : saved.length;
  return Array.from({ length: UPGRADE_SLOTS }, (_, i) => (i < n ? Math.max(0, Math.min(255, Math.floor(Number(saved[i]) || 0))) : 0));
}
/** Weapon ids for kills that did not come from a gun. */
export const W_MORTAR = 255;
export const W_BLAST = 254;
export const W_SENTRY = 253;
export const W_NUKE = 252;

export class Director {
  run = 1;
  phase = Phase.Break;
  wave = 0;
  phaseEnd = 0;
  pool = START_POOL;
  upgrades: number[] = new Array(UPGRADE_SLOTS).fill(0);
  zombies: Zombie[] = [];
  toSpawn = 0;
  /** Zombies counted this stand. */
  runKills = 0;
  total = 0;
  ash = 0;
  best = 0;
  won = false;
  buffs: [number, number, number] = [0, 0, 0];
  pickups: Pickup[] = [];
  /** Weapons each player has bought, by uid. */
  arms: Record<string, number[]> = {};
  private spawnedThisWave = 0;
  /** Zombies held back for the wave's surge (0 = none, or it has happened). */
  private surge = 0;
  private nextSpawn = 0;
  private nextId = 1;
  private nextPickup = 1;
  private lastSnap = 0;
  private lastSave = 0;
  /** When everyone went down this wave, or 0. */
  private allDownAt = 0;
  private dirty = false;
  private mortars: { x: number; z: number; t: number; owner: number }[] = [];
  private blasts: Blast[] = [];
  private combos = new Map<number, { n: number; last: number }>();
  private sentryAt: number[] = [0, 0, 0, 0, 0, 0];
  private nuking = false;
  /** Flow fields toward each player, per grid. */
  private fields = [new Map<number, { at: number; x: number; z: number; f: Int16Array }>(), new Map<number, { at: number; x: number; z: number; f: Int16Array }>()];

  constructor(private io: HostIO) {
    const s = io.load();
    if (s) {
      this.total = s.total || 0;
      this.ash = s.ash || 0;
      this.best = s.best || 0;
      this.won = !!s.won;
      if (typeof s.pool === "number" && s.pool >= 0) this.pool = s.pool;
      if (Array.isArray(s.upgrades)) this.upgrades = migrateUpgrades(s.upgrades, s.v);
      if (s.arms && typeof s.arms === "object") this.arms = { ...s.arms };
      if (s.roles && typeof s.roles === "object") this.roles = { ...s.roles };
    }
    this.syncBase();
  }

  /** Each player's role and gear, by uid. */
  roles: Record<string, [number, number]> = {};
  /** Totems and machines standing. */
  gear: { id: number; kind: Gear; owner: number; x: number; z: number; until: number; next: number }[] = [];
  private nextGear = 0;

  /** Someone took a role at the muster board. Roles only change between waves. */
  setRole(m: RoleMsg): void {
    if (!m.uid || this.phase === Phase.Wave || m.role > 2 || m.gear > 5) return;
    this.roles[m.uid] = [m.role, m.gear];
    this.dirty = true;
  }

  /** A witch planted a totem or an engineer built a machine. Each player has one standing at a time. */
  place(m: PlaceMsg, from: number): void {
    const def = GEAR[m.kind];
    if (!def || this.phase === Phase.Over || Math.hypot(m.x, m.z) > BOUND_R) return;
    const now = this.io.now();
    this.gear = this.gear.filter((g) => g.owner !== from);
    this.nextGear = (this.nextGear + 1) % 150;
    this.gear.push({ id: this.nextGear, kind: m.kind as Gear, owner: from, x: m.x, z: m.z, until: now + def.life * 1000, next: now });
  }

  /** Turrets shoot, flame traps burn, tesla coils arc. Totems only matter to movement and to the clients. */
  private runGear(now: number, dt: number): void {
    if (!this.gear.length) return;
    this.gear = this.gear.filter((g) => g.until > now);
    for (const g of this.gear) {
      const def = GEAR[g.kind];
      if (g.kind === Gear.Flame) {
        const dmg = gearDamage(Gear.Flame, this.wave) * dt;
        for (const z of [...this.zombies]) {
          if (Math.abs(z.x - g.x) < def.r && Math.abs(z.z - g.z) < def.r && Math.hypot(z.x - g.x, z.z - g.z) < def.r) this.hit(z.id, dmg, false, g.owner, W_SENTRY);
        }
        continue;
      }
      if ((g.kind !== Gear.Turret && g.kind !== Gear.Tesla) || now < g.next) continue;
      const near = this.zombies
        .map((z) => ({ z, d: Math.hypot(z.x - g.x, z.z - g.z) }))
        .filter((e) => e.d < def.r && !e.z.stray)
        .sort((a, b) => a.d - b.d);
      if (!near.length) continue;
      if (g.kind === Gear.Turret) {
        g.next = now + 200;
        const z = near[0].z;
        this.io.broadcast(encodeSentry({ i: 100 + g.id, x: z.x, y: 1.2 * ZOMBIES[z.kind].size, z: z.z }));
        this.hit(z.id, gearDamage(Gear.Turret, this.wave), false, g.owner, W_SENTRY);
      } else {
        g.next = now + 1000;
        const segs: number[][] = [];
        for (const { z } of near.slice(0, 4)) {
          segs.push([g.x, 2.1, g.z, z.x, 1.2 * ZOMBIES[z.kind].size, z.z]);
          this.hit(z.id, gearDamage(Gear.Tesla, this.wave), false, g.owner, W_SENTRY);
        }
        this.io.broadcast(encodeZap({ segs }));
      }
    }
  }

  /** Barricade health, 0..1, per gate. Unbuilt gates stay at 1 so they are whole when built. */
  gates: number[] = GATES.map(() => 1);
  /** Next straggler between waves. */
  private nextStray = 0;

  /** Whether a gate's barricade is up and blocking. */
  standing(i: number): boolean {
    return gateBuilt(GATES[i], this.upgrades) && this.gates[i] > 0;
  }

  /** Bring the map, the flow fields and the barricades in line with the upgrades. */
  private syncBase(): void {
    setBase(this.upgrades);
    if (syncNav()) this.fields.forEach((f) => f.clear());
  }

  /** Someone held E at a barricade: mend it a little. */
  repair(m: RepairMsg): void {
    const g = GATES[m.gate];
    if (!g || !gateBuilt(g, this.upgrades) || this.phase === Phase.Over) return;
    const was = this.gates[m.gate];
    if (was >= 1) return;
    this.gates[m.gate] = Math.min(1, was + 0.07);
    if (was <= 0) this.fields.forEach((f) => f.clear());
  }

  /** Take over from the previous host's last snapshot. */
  adopt(s: SnapMsg): void {
    const now = this.io.now();
    this.run = s.run;
    this.phase = s.phase;
    this.wave = s.wave;
    // A break with no end is waiting for someone to wind the clock.
    this.phaseEnd = s.phase === Phase.Break && !s.phaseEnd ? 0 : Math.max(s.phaseEnd, now + 3000);
    this.pool = s.pool;
    this.upgrades = Array.from({ length: UPGRADE_SLOTS }, (_, i) => s.upgrades[i] ?? 0);
    this.gates = GATES.map((_, i) => s.gates[i] ?? 1);
    this.best = Math.max(this.best, s.best);
    this.gear = s.gear.map((g) => ({ id: g.id, kind: g.kind as Gear, owner: g.owner, x: g.x, z: g.z, until: now + g.left * 1000, next: now }));
    this.syncBase();
    this.total = Math.max(this.total, s.total);
    this.ash = Math.max(this.ash, s.ash);
    this.won ||= s.won;
    this.buffs = [...s.buffs];
    this.pickups = s.pickups.map((p) => ({ ...p, kind: p.kind as Power, until: now + PICKUP_LIFE / 2 }));
    this.nextPickup = Math.max(1, ...s.pickups.map((p) => p.id + 1));
    this.zombies = s.zombies.map((z) => {
      const max = ZOMBIES[z.kind]?.hp(Math.max(1, s.wave)) ?? 100;
      return {
        id: z.id, kind: z.kind as ZKind, x: z.x, z: z.z, yaw: z.yaw, hp: Math.max(1, z.hp * max), maxHp: max,
        swingAt: 0, readyAt: now + 500, lastSwing: 0, target: 0, wobble: Math.random() * 6.28, side: 0, blocked: 0, checkAt: 0, checkDist: Infinity,
        gate: -1, stray: s.phase === Phase.Break,
      };
    });
    this.toSpawn = Math.max(0, s.left - s.zombies.length);
    this.nextId = (Math.max(0, ...s.zombies.map((z) => z.id)) + 1) & 0xffff || 1;
  }

  zombie(id: number): Zombie | undefined {
    return this.zombies.find((z) => z.id === id);
  }

  /** How many zombies one kill counts for right now. */
  worth(): number {
    return Math.floor(worthAt(Math.max(1, this.wave)) * legionMul(this.upgrades[Up.Legion]) * ashMul(this.ash));
  }

  // ---- input from the players ----------------------------------------------------

  /** A shot (or a blast, a sentry, a shell) landed. */
  hit(zid: number, damage: number, head: boolean, from: number, weapon: number): void {
    const z = this.zombie(zid);
    if (!z || z.hp <= 0 || !(damage > 0)) return;
    z.hp -= armoured(z.kind, damage, head);
    if (z.hp <= 0) this.kill(z, from, head, weapon);
  }

  private kill(z: Zombie, killer: number, head: boolean, weapon: number): void {
    const now = this.io.now();
    z.hp = 0;
    this.zombies.splice(this.zombies.indexOf(z), 1);
    const worth = this.worth();
    this.total += worth;
    this.runKills += worth;
    this.dirty = true;
    let combo = 0;
    if (killer !== NOBODY) {
      const c = this.combos.get(killer) ?? { n: 0, last: 0 };
      c.n = now - c.last < COMBO_MS ? c.n + 1 : 1;
      c.last = now;
      this.combos.set(killer, c);
      combo = c.n;
    }
    const double = now < this.buffs[0] ? 2 : 1;
    const reward = Math.round(
      ZOMBIES[z.kind].reward * cashScale(this.wave) * bountyMul(this.upgrades[Up.Bounty]) * ashMul(this.ash) * (head ? 1.25 : 1) * comboMul(combo) * double *
        (z.stray ? STRAY_PAY : 1),
    );
    this.pool += reward;
    this.io.broadcast(encodeKill({ zid: z.id, killer, reward, worth, head, weapon, combo, x: z.x, z: z.z }));

    // Power-ups: brutes are generous, the rest now and then.
    const scav = this.upgrades[Up.Scavenger];
    const chance = (z.kind === ZKind.Brute ? 0.3 : 1 / 45) * scavengerMul(scav);
    if (!this.nuking && this.pickups.length < 4 + scav && Math.random() < chance && Math.hypot(z.x, z.z) < BOUND_R - 2) {
      this.pickups.push({ id: this.nextPickup, kind: rollPower(Math.random()), x: z.x, z: z.z, until: now + PICKUP_LIFE * (1 + 0.25 * scav) });
      this.nextPickup = (this.nextPickup + 1) & 0xffff || 1;
    }
    // Blast rounds: the body bursts and hurts its neighbours.
    const bl = this.upgrades[Up.Blast];
    if (bl > 0 && !this.nuking && this.blasts.length < 120) {
      this.blasts.push({ x: z.x, z: z.z, r: blastRadius(bl), damage: z.maxHp * blastFrac(bl), killer });
    }
    if (!this.won && this.total >= GOAL) {
      this.won = true;
      const names = this.io.targets().map((t) => t.name).join(", ").slice(0, 200);
      this.io.broadcast(encodeWin({ total: this.total, names }), true);
      this.save(now);
    }
  }

  /** Someone walked over a power-up. */
  pick(id: number, by: number, name: string): void {
    const i = this.pickups.findIndex((p) => p.id === id);
    if (i < 0) return;
    const p = this.pickups[i];
    this.pickups.splice(i, 1);
    const now = this.io.now();
    let amount = 0;
    switch (p.kind) {
      case Power.Cash:
        amount = Math.round(800 * cashScale(Math.max(1, this.wave)) * bountyMul(this.upgrades[Up.Bounty]) * ashMul(this.ash));
        this.pool += amount;
        this.dirty = true;
        break;
      case Power.Double:
        this.buffs[0] = Math.max(now, this.buffs[0]) + POWERS[Power.Double].ms;
        break;
      case Power.Frenzy:
        this.buffs[1] = Math.max(now, this.buffs[1]) + POWERS[Power.Frenzy].ms;
        break;
      case Power.Insta:
        this.buffs[2] = Math.max(now, this.buffs[2]) + POWERS[Power.Insta].ms;
        break;
      case Power.Nuke:
        amount = this.zombies.length;
        break;
    }
    this.io.broadcast(encodePicked({ kind: p.kind, by, amount, name, x: p.x, z: p.z }));
    if (p.kind === Power.Nuke) {
      this.nuking = true;
      for (const z of [...this.zombies]) this.kill(z, by, false, W_NUKE);
      this.nuking = false;
    }
    this.snapshot(now);
  }

  /** Someone wound the clock: the next wave comes after a short countdown. */
  next(): void {
    if (this.phase !== Phase.Break || this.phaseEnd) return;
    const now = this.io.now();
    this.phaseEnd = now + COUNTDOWN_S * 1000;
    this.snapshot(now);
  }

  /** Someone asked to spend from the shared pool. */
  buy(b: BuyMsg, buyer: number): void {
    const now = this.io.now();
    let cost = 0;
    let level = 0;
    const up = upgradeOf(b.item);
    if (b.item < WEAPONS.length) {
      cost = WEAPONS[b.item].price;
    } else if (up) {
      if (this.upgrades[up.slot] >= up.max || !unlocked(up, this.upgrades)) return;
      cost = up.price(this.upgrades[up.slot]);
      level = this.upgrades[up.slot] + 1;
    } else {
      const sup = SUPPLIES.find((s) => s.id === b.item);
      if (!sup) return;
      cost = sup.price(Math.max(1, this.wave));
      if (sup.id === Item.Mortar && !this.zombies.length) return;
    }
    if (cost > this.pool || this.phase === Phase.Over) return;
    this.pool -= cost;
    if (up) this.upgrades[up.slot] = level;
    // New or stronger barricades go up whole.
    if (b.item === Item.Barricade || b.item === Item.Palisade) this.gates = GATES.map(() => 1);
    if (up && up.branch === Branch.Base) {
      this.syncBase();
      this.fields.forEach((f) => f.clear());
    }
    if (b.item < WEAPONS.length && b.uid) {
      const owned = this.arms[b.uid] ?? [];
      if (!owned.includes(b.item)) this.arms[b.uid] = [...owned, b.item];
    }
    if (b.item === Item.Mortar) this.callMortar(buyer, now);
    this.io.broadcast(encodeBought({ item: b.item, buyer, cost, pool: this.pool, level, name: b.name, uid: b.uid }));
    this.snapshot(now);
    this.save(now);
  }

  private callMortar(owner: number, now: number): void {
    // Aim at the zombies closest to the camp first.
    const sorted = [...this.zombies].sort((a, b) => Math.hypot(a.x, a.z) - Math.hypot(b.x, b.z));
    for (let i = 0; i < 12; i++) {
      const z = sorted[i % Math.max(1, sorted.length)];
      const x = (z?.x ?? 0) + (Math.random() - 0.5) * 5;
      const zz = (z?.z ?? 0) + (Math.random() - 0.5) * 5;
      const m = { x, z: zz, t: now + 1400 + i * 240, owner };
      this.mortars.push(m);
      this.io.broadcast(encodeMortar(m));
    }
  }

  // ---- the simulation ------------------------------------------------------------

  tick(now: number, dt: number): void {
    const targets = this.io.targets();
    const players = Math.max(1, targets.length);
    const alive = targets.filter((t) => t.alive);
    for (let i = 0; i < GATES.length; i++) {
      const st = this.standing(i);
      if (st !== this.standingNow[i]) this.fields.forEach((f) => f.clear());
      this.standingNow[i] = st;
    }

    switch (this.phase) {
      case Phase.Break:
        if (this.phaseEnd && now >= this.phaseEnd) this.startWave(now, players);
        else this.strays(now);
        break;
      case Phase.Wave:
        if (targets.length && !alive.length) {
          // With Rally the stand holds on until the last to fall could have got back up.
          this.allDownAt ||= now;
          const rally = rallyS(this.upgrades[Up.Rally]);
          if (!rally || now - this.allDownAt > (rally + 1.5) * 1000) {
            this.allDownAt = 0;
            this.wipe(now, targets);
          }
          break;
        }
        this.allDownAt = 0;
        this.spawn(now, players, alive);
        if (this.toSpawn <= 0 && !this.zombies.length) {
          this.pool += waveBonus(this.wave) * bountyMul(this.upgrades[Up.Bounty]) * ashMul(this.ash);
          this.phase = Phase.Break;
          this.phaseEnd = 0;
          this.dirty = true;
          if (this.wave > this.best) this.best = this.wave;
        }
        break;
      case Phase.Over:
        if (now >= this.phaseEnd) this.reset(now);
        break;
    }

    this.move(now, dt, alive);
    this.landSpits(now, alive);
    this.runGear(now, dt);

    for (let i = this.mortars.length - 1; i >= 0; i--) {
      const m = this.mortars[i];
      if (now < m.t) continue;
      this.mortars.splice(i, 1);
      const dmg = 560 * hpScale(Math.max(1, this.wave)) * ashMul(this.ash);
      for (const z of [...this.zombies]) {
        const d = Math.hypot(z.x - m.x, z.z - m.z);
        if (d < 6.5) this.hit(z.id, dmg * (1 - (0.6 * d) / 6.5), false, m.owner, W_MORTAR);
      }
    }

    // Blast rounds, a few per tick so chain reactions ripple outward.
    for (let n = 0; n < 24 && this.blasts.length; n++) {
      const b = this.blasts.shift()!;
      this.io.broadcast(encodeBlast({ x: b.x, z: b.z, r: b.r }));
      for (const z of [...this.zombies]) {
        const d = Math.hypot(z.x - b.x, z.z - b.z);
        if (d < b.r + ZOMBIES[z.kind].r) this.hit(z.id, b.damage * (1 - (0.5 * d) / b.r), false, b.killer, W_BLAST);
      }
    }

    this.sentries(now);

    for (let i = this.pickups.length - 1; i >= 0; i--) if (now > this.pickups[i].until) this.pickups.splice(i, 1);
    for (const [k, c] of this.combos) if (now - c.last > COMBO_MS * 2) this.combos.delete(k);

    if (now - this.lastSnap >= SNAP_MS) this.snapshot(now);
    if (this.dirty && now - this.lastSave >= SAVE_MS) this.save(now);
  }

  /** The flow field toward a player on grid `g` (0 fine, 1 coarse), refreshed when it is old and they have moved. */
  /** Acid in the air. */
  private spits: { zid: number; x: number; z: number; t: number; gate: number; dmg: number }[] = [];

  /** Which barricades are standing, refreshed every tick. */
  private standingNow: boolean[] = GATES.map(() => false);

  /** Flow field toward (x, z), cached per goal. `slip` ignores the barricades (crawlers go under them). */
  private field(g: 0 | 1, id: number, x: number, z: number, now: number, slip = false): Int16Array {
    const grid = g ? COARSE : FINE;
    const cache = this.fields[g];
    const key = slip ? -id - 1 : id;
    let f = cache.get(key);
    if (!f || (now - f.at > 500 && Math.hypot(f.x - x, f.z - z) > grid.cell * 0.5)) {
      f = { at: now, x, z, f: grid.field(x, z, slip ? NO_GATES : this.standingNow) };
      cache.set(key, f);
    }
    return f.f;
  }

  /** The standing barricade a ram goes for: the nearest one still between it and the fire, or -1. */
  private ramGate(z: Zombie): number {
    const r = Math.hypot(z.x, z.z);
    let best = -1;
    let bd = Infinity;
    for (let i = 0; i < GATES.length; i++) {
      if (!this.standingNow[i]) continue;
      const g = GATES[i];
      if (Math.hypot(g.x, g.z) > r - 0.5) continue;
      const d = Math.hypot(g.x - z.x, g.z - z.z);
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    return best;
  }

  /** A standing barricade within `range` of the zombie with (tx, tz) on its other side, or -1. */
  private gateBetween(z: Zombie, tx: number, tz: number, range: number): number {
    for (let i = 0; i < GATES.length; i++) {
      if (!this.standingNow[i]) continue;
      const g = GATES[i];
      const at = gateDist(g, z.x, z.z);
      if (at.d < range && gateDist(g, tx, tz).side !== at.side) return i;
    }
    return -1;
  }

  /** Lob acid from a spitter at (x, z), or at a barricade. */
  private spit(z: Zombie, x: number, zz: number, gate: number, now: number): void {
    const ms = 600 + Math.hypot(x - z.x, zz - z.z) * 45;
    const dmg = Math.round(ZOMBIES[z.kind].damage * (1 + 0.1 * (this.wave - 1)));
    this.spits.push({ zid: z.id, x, z: zz, t: now + ms, gate, dmg });
    this.io.broadcast(encodeSpit({ zid: z.id, x0: z.x, z0: z.z, x1: x, z1: zz, ms }));
    z.readyAt = now + 2600;
    z.lastSwing = now;
    z.yaw = Math.atan2(x - z.x, -(zz - z.z));
  }

  /** Acid lands: it burns whoever stands in the splash, or eats into the barricade. */
  private landSpits(now: number, alive: Target[]): void {
    if (!this.spits.length) return;
    this.spits = this.spits.filter((s) => {
      if (now < s.t) return true;
      if (s.gate >= 0) {
        if (this.standingNow[s.gate]) {
          this.gates[s.gate] = Math.max(0, this.gates[s.gate] - (s.dmg * 1.5) / gateHp(this.upgrades[Up.Barricade], this.wave));
        }
        return false;
      }
      for (const t of alive) {
        if (t.y < 2.5 && Math.hypot(t.x - s.x, t.z - s.z) < SPLASH_R) this.io.broadcast(encodeAttack({ zid: s.zid, target: t.id, damage: Math.min(255, s.dmg) }));
      }
      return false;
    });
  }

  /** Push a zombie out of the standing barricades. */
  private offGates(z: Zombie, r: number): void {
    for (let i = 0; i < GATES.length; i++) {
      if (!this.standingNow[i]) continue;
      const g = GATES[i];
      const dx = z.x - g.x;
      const dz = z.z - g.z;
      if (Math.abs(dx) > g.half + 2 || Math.abs(dz) > g.half + 2) continue;
      const t = Math.max(-g.half, Math.min(g.half, dx * g.tx + dz * g.tz));
      let ex = dx - g.tx * t;
      let ez = dz - g.tz * t;
      const d = Math.hypot(ex, ez);
      const min = r + 0.3;
      if (d >= min) continue;
      if (d < 1e-3) {
        // Dead on the line: back out the way it came, to the outside.
        ex = g.tz;
        ez = -g.tx;
      } else {
        ex /= d;
        ez /= d;
      }
      z.x = g.x + g.tx * t + ex * min;
      z.z = g.z + g.tz * t + ez * min;
    }
  }

  /** Where a zombie has to stand to reach a player: under the nest's ladder for whoever is up in it. */
  private reachPoint(t: Target): [number, number] {
    return t.y > NEST.h - 1 ? NEST.foot : [t.x, t.z];
  }

  private sentries(now: number): void {
    const n = Math.min(6, this.upgrades[Up.Sentry]);
    if (!n || !this.zombies.length) return;
    const interval = SENTRY_MS * handsMul(this.upgrades[Up.Hands]) * servoMul(this.upgrades[Up.Servos]) * (now < this.buffs[1] ? 0.5 : 1);
    const damage = 35 * damageMul(this.upgrades[Up.Damage]) * heavyMul(this.upgrades[Up.HeavySentry]) * ashMul(this.ash);
    for (let i = 0; i < n; i++) {
      if (now < this.sentryAt[i]) continue;
      const [sx, sz] = sentryPos(i);
      let best: Zombie | null = null;
      let bd = SENTRY_RANGE;
      for (const z of this.zombies) {
        const d = Math.hypot(z.x - sx, z.z - sz);
        if (d < bd) {
          bd = d;
          best = z;
        }
      }
      if (!best) continue;
      this.sentryAt[i] = now + interval * (0.85 + Math.random() * 0.3);
      const s = ZOMBIES[best.kind].size;
      this.io.broadcast(encodeSentry({ i, x: best.x, y: 1.2 * s, z: best.z }));
      this.hit(best.id, now < this.buffs[2] ? best.hp + 1 : damage, false, NOBODY, W_SENTRY);
    }
  }

  /** Between waves, with a sniper nest, a few stragglers wander in out of the fog. */
  private strays(now: number): void {
    if (!BASE.nest || this.wave < 1 || now < this.nextStray) return;
    this.nextStray = now + 4000 + Math.random() * 5000;
    if (this.zombies.length >= 3) return;
    const a = Math.random() * Math.PI * 2;
    const r = 100 + Math.random() * 40;
    const def = ZOMBIES[ZKind.Shambler];
    const z: Zombie = {
      id: this.nextId, kind: ZKind.Shambler, x: Math.cos(a) * r, z: Math.sin(a) * r, yaw: 0, hp: def.hp(this.wave), maxHp: def.hp(this.wave),
      swingAt: 0, readyAt: now, lastSwing: 0, target: 0, wobble: Math.random() * 6.28, side: 0, blocked: 0, checkAt: 0, checkDist: Infinity,
      gate: -1, stray: true,
    };
    this.nextId = (this.nextId + 1) & 0xffff || 1;
    resolve(z, def.r);
    this.zombies.push(z);
  }

  private startWave(now: number, players: number): void {
    this.zombies = this.zombies.filter((z) => !z.stray);
    this.wave++;
    this.phase = Phase.Wave;
    this.toSpawn = waveSize(this.wave, players);
    // The last stretch of every wave from the third on bursts out of the ground all at once.
    this.surge = this.wave >= 3 ? Math.max(4, Math.round(this.toSpawn * 0.15)) : 0;
    this.spawnedThisWave = 0;
    this.nextSpawn = now;
  }

  private spawn(now: number, players: number, alive: Target[]): void {
    if (this.toSpawn <= 0 || now < this.nextSpawn) return;
    // The surge: once the rest of the wave is out and mostly dealt with, the
    // held-back zombies claw out of the earth in a ring around everyone.
    if (this.surge && this.toSpawn <= this.surge) {
      if (this.zombies.length > Math.max(6, this.surge / 2) || !alive.length) return;
      const n = this.toSpawn;
      this.surge = 0;
      this.io.broadcast(encodeSurge(n));
      for (let i = 0; i < n; i++) {
        const t = alive[i % alive.length];
        const a = (i / n) * Math.PI * 2 * Math.max(1, alive.length) + Math.random() * 0.4;
        const r = 9 + Math.random() * 6;
        this.spawnPack(a, now, t.x + Math.cos(a) * r, t.z + Math.sin(a) * r, 1, 0.4);
      }
      return;
    }
    if (this.zombies.length >= maxAlive(players)) return;
    // Zombies come in packs out of the fog. Later waves send packs from two,
    // then three sides at once, so nobody can hold just one line.
    const sides = 1 + (this.wave >= 5 ? 1 : 0) + (this.wave >= 11 ? 1 : 0);
    const a0 = Math.random() * Math.PI * 2;
    for (let s = 0; s < sides; s++) this.spawnPack(a0 + (s * Math.PI * 2) / sides + (Math.random() - 0.5) * 0.8, now);
    // From wave 4, some packs claw their way out of the earth close to someone.
    if (this.wave >= 4 && alive.length && this.toSpawn > 0 && Math.random() < Math.min(0.45, 0.15 + this.wave * 0.012)) {
      const t = alive[Math.floor(Math.random() * alive.length)];
      const a = Math.random() * Math.PI * 2;
      const r = 14 + Math.random() * 8;
      this.spawnPack(a, now, t.x + Math.cos(a) * r, t.z + Math.sin(a) * r, 2 + Math.floor(Math.random() * 2));
    }
    this.nextSpawn = now + Math.max(300, 1400 - this.wave * 60) * (0.6 + Math.random() * 0.8) * (sides > 1 ? 1.4 : 1);
  }

  /** A pack out of the fog in direction `a`, or (with `at`) one that bursts out of the ground there. */
  private spawnPack(a: number, now: number, atX?: number, atZ?: number, size?: number, spread = 3): void {
    // Never dip into the zombies held back for the surge (it zeroes `surge` before spawning them).
    const pack = Math.min(this.toSpawn - this.surge, size ?? 2 + Math.floor(Math.random() * (2 + this.wave / 3)));
    for (let i = 0; i < pack; i++) {
      const kind = pickKind(this.wave, this.spawnedThisWave++, Math.random(), Math.random());
      const def = ZOMBIES[kind];
      const r = SPAWN_R0 + Math.random() * (SPAWN_R1 - SPAWN_R0);
      const aa = a + (Math.random() - 0.5) * 0.25;
      let x = Math.cos(aa) * r;
      let zz = Math.sin(aa) * r;
      if (atX !== undefined && atZ !== undefined) {
        x = atX + (Math.random() - 0.5) * spread;
        zz = atZ + (Math.random() - 0.5) * spread;
        // Never inside the sandbags, or the palisade once there is one.
        const d = Math.hypot(x, zz);
        const out = (BASE.palisade ? WALL_R : CAMP_R) + 2.5;
        if (d < out) {
          x *= out / (d || 1);
          zz *= out / (d || 1);
        }
      }
      const z: Zombie = {
        id: this.nextId, kind, x, z: zz, yaw: 0, hp: def.hp(this.wave), maxHp: def.hp(this.wave),
        swingAt: 0, readyAt: now, lastSwing: 0, target: 0, wobble: Math.random() * 6.28, side: 0, blocked: 0, checkAt: 0, checkDist: Infinity,
        gate: -1, stray: false,
      };
      this.nextId = (this.nextId + 1) & 0xffff || 1;
      resolve(z, def.r);
      this.zombies.push(z);
      this.toSpawn--;
    }
  }

  private move(now: number, dt: number, alive: Target[]): void {
    const speedScale = Math.min(1.35, 1 + 0.02 * (this.wave - 1));
    const zs = this.zombies;
    const screamers = zs.filter((z) => z.kind === ZKind.Screamer);
    const binding = this.gear.filter((g) => g.kind === Gear.Binding);
    for (const z of zs) {
      const def = ZOMBIES[z.kind];
      const kind = z.kind;
      // Chase the nearest living player, or wander to the camp. Rams go for the barricades instead.
      let tx = 0;
      let tz = 0;
      let best = Infinity;
      let target: Target | null = null;
      let goal = 0;
      const ram = kind === ZKind.Ram ? this.ramGate(z) : -1;
      if (ram >= 0) {
        const g = GATES[ram];
        const side = gateDist(g, z.x, z.z).side;
        tx = g.x + g.tz * side * (def.r + 0.4);
        tz = g.z - g.tx * side * (def.r + 0.4);
        best = Math.hypot(tx - z.x, tz - z.z);
        goal = 100000 + ram;
        z.target = 0;
      } else if (!z.stray) {
        for (const t of alive) {
          const [px, pz] = this.reachPoint(t);
          const d = Math.hypot(px - z.x, pz - z.z);
          if (d < best) {
            best = d;
            target = t;
            tx = px;
            tz = pz;
          }
        }
      }
      if (target) {
        z.target = target.id;
        goal = target.id;
      } else if (ram < 0) {
        best = Math.hypot(z.x, z.z);
        z.target = 0;
        // Stragglers lose heart at the wall and sink back into the earth.
        if (z.stray && best < WALL_R + 8) {
          z.hp = 0;
          continue;
        }
      }
      const dx = tx - z.x;
      const dz = tz - z.z;
      const reach = REACH + def.r * 0.6 + PLAYER_R;

      if (z.swingAt) {
        if (now >= z.swingAt) {
          z.swingAt = 0;
          z.lastSwing = now;
          z.readyAt = now + ATTACK_CD;
          const dmg = Math.min(255, Math.round(def.damage * (1 + 0.1 * (this.wave - 1))));
          if (z.gate >= 0) {
            if (this.standingNow[z.gate]) {
              const g = z.gate;
              const hit = dmg * (kind === ZKind.Ram ? RAM_GATE : 1);
              this.gates[g] = Math.max(0, this.gates[g] - hit / gateHp(this.upgrades[Up.Barricade], this.wave));
            }
            z.gate = -1;
          } else if (target && best < reach * 1.35) {
            this.io.broadcast(encodeAttack({ zid: z.id, target: target.id, damage: dmg }));
          }
        }
        continue;
      }
      if (target && best < reach && now >= z.readyAt) {
        z.swingAt = now + ATTACK_WINDUP;
        z.yaw = Math.atan2(dx, -dz);
        continue;
      }
      // A ram at its barricade batters it.
      if (ram >= 0) {
        const at = gateDist(GATES[ram], z.x, z.z);
        if (at.d < def.r + 0.8) {
          if (now >= z.readyAt) {
            z.swingAt = now + ATTACK_WINDUP;
            z.gate = ram;
            z.yaw = Math.atan2(-at.side * GATES[ram].tz, at.side * GATES[ram].tx);
          }
          continue;
        }
      }
      // Spitters stand off and lob acid: at a barricade in their way, or at the player.
      if (kind === ZKind.Spitter && target) {
        const g = this.gateBetween(z, tx, tz, 9);
        if (g >= 0 || (best < SPIT_RANGE && best > 3)) {
          if (now >= z.readyAt) this.spit(z, g >= 0 ? GATES[g].x : tx, g >= 0 ? GATES[g].z : tz, g, now);
          continue;
        }
      }
      // Screamers hang back once they are in sight of someone.
      if (kind === ZKind.Screamer && target && best < 15) {
        z.yaw = Math.atan2(dx, -dz);
        continue;
      }
      // Up against a barricade with the target beyond it: break it down. Crawlers slip under.
      if (!z.stray && kind !== ZKind.Crawler && ram < 0 && now >= z.readyAt && this.attackGate(z, def.r, tx, tz, now)) continue;
      if (best > (target ? reach * 0.8 : ram >= 0 ? 0.2 : 3)) {
        // Lurch in fast from the fog, but walk once in the camp: a long stride
        // there would overshoot the flow field into a wall.
        const fine = FINE.covers(z.x, z.z, 1);
        const far = best > FAR_DIST && !fine && !z.stray ? FAR_SPEED : 1;
        let hurry = 1;
        if (kind !== ZKind.Screamer) {
          for (const s of screamers) {
            if (Math.abs(s.x - z.x) < SCREAM_R && Math.abs(s.z - z.z) < SCREAM_R && Math.hypot(s.x - z.x, s.z - z.z) < SCREAM_R) hurry = SCREAM_MUL;
          }
        }
        for (const b of binding) if (Math.hypot(b.x - z.x, b.z - z.z) < GEAR[Gear.Binding].r) hurry *= 0.5;
        const sp = Math.min(fine ? FINE.cell * 0.6 : COARSE.cell * 0.6, def.speed * speedScale * far * hurry * dt);
        // Weave a little so packs spread out on the way in.
        const weave = Math.sin(now / 900 + z.wobble) * (best > 12 ? 0.45 : 0.1);
        let dirA = Math.atan2(dx, -dz) + weave;
        // Inside the stones, follow a flow field toward the target (the fine one
        // in the camp); beyond them, walk around the trees and rocks.
        let step: number | null = null;
        const slip = kind === ZKind.Crawler;
        if (goal && best > 1.5) {
          if (fine) step = FINE.step(this.field(0, goal, tx, tz, now, slip), z.x, z.z);
          else if (COARSE.covers(z.x, z.z, 1.5)) step = COARSE.step(this.field(1, goal, tx, tz, now, slip), z.x, z.z);
        }
        // The coarse field only knows the way to within a cell or two; close in,
        // walk straight at them unless something is in the way.
        if (step !== null && !fine && best < 4 && !blocker(z.x, z.z, dx, dz, best, def.r)) step = null;
        const o = step === null ? blocker(z.x, z.z, dx, dz, best, def.r) : null;
        if (step !== null) dirA = step;
        if (o) {
          const oa = Math.atan2(o.x - z.x, -(o.z - z.z));
          if (!z.side) {
            const off = Math.atan2(Math.sin(dirA - oa), Math.cos(dirA - oa));
            z.side = off >= 0 ? 1 : -1;
          }
          dirA = oa + z.side * Math.PI * 0.5;
          z.blocked = now;
        } else if (now - z.blocked > 1500) z.side = 0;
        // Still not getting closer after a while: try the other way round.
        if (now >= z.checkAt) {
          if (z.side && best > z.checkDist - 0.6) z.side = -z.side;
          z.checkAt = now + 3000;
          z.checkDist = best;
        }
        z.x += Math.sin(dirA) * sp;
        z.z -= Math.cos(dirA) * sp;
        let da = dirA - z.yaw;
        da = Math.atan2(Math.sin(da), Math.cos(da));
        z.yaw += da * Math.min(1, dt * 6);
      }
    }
    if (zs.some((z) => z.hp <= 0)) this.zombies = zs.filter((z) => z.hp > 0);
    separate(this.zombies);
    for (const z of this.zombies) {
      resolve(z, ZOMBIES[z.kind].r);
      if (z.kind !== ZKind.Crawler) this.offGates(z, ZOMBIES[z.kind].r);
    }
  }

  /** Start a swing at a standing barricade the zombie is touching, if its target is on the other side. */
  private attackGate(z: Zombie, r: number, tx: number, tz: number, now: number): boolean {
    for (let i = 0; i < GATES.length; i++) {
      if (!this.standingNow[i]) continue;
      const g = GATES[i];
      if (Math.abs(z.x - g.x) > g.half + 2 || Math.abs(z.z - g.z) > g.half + 2) continue;
      const at = gateDist(g, z.x, z.z);
      if (at.d > r + 0.6 || Math.abs(at.along) > g.half) continue;
      if (gateDist(g, tx, tz).side === at.side) continue;
      z.swingAt = now + ATTACK_WINDUP;
      z.gate = i;
      // Face the barricade: against its outward normal (tz, -tx) from outside.
      z.yaw = Math.atan2(-at.side * g.tz, at.side * g.tx);
      return true;
    }
    return false;
  }

  private wipe(now: number, targets: Target[]): void {
    this.phase = Phase.Over;
    this.phaseEnd = now + OVER_S * 1000;
    const gain = ashGain(this.wave);
    this.ash += gain;
    this.best = Math.max(this.best, this.wave - 1);
    const names = targets.map((t) => t.name).join(", ").slice(0, 200);
    this.io.broadcast(encodeWipe({ wave: this.wave, kills: this.runKills, ash: gain, names }), true);
    this.save(now);
  }

  /** Back to wave zero. The pool, upgrades, weapons and the count all carry over. */
  private reset(now: number): void {
    this.run = (this.run + 1) & 0xffff || 1;
    this.wave = 0;
    this.zombies = [];
    this.mortars = [];
    this.blasts = [];
    this.pickups = [];
    this.buffs = [0, 0, 0];
    this.gear = [];
    this.toSpawn = 0;
    this.runKills = 0;
    this.phase = Phase.Break;
    this.phaseEnd = 0;
    // A fallen stand keeps what was built, mended.
    this.gates = GATES.map(() => 1);
    this.save(now);
  }

  private save(now: number): void {
    this.lastSave = now;
    this.dirty = false;
    this.io.save({
      total: this.total, ash: this.ash, best: this.best, won: this.won,
      pool: Math.floor(this.pool), upgrades: [...this.upgrades], arms: this.arms, roles: this.roles, v: 2,
    });
  }

  snapshot(now: number): void {
    this.lastSnap = now;
    this.io.broadcast(encodeSnap(this.snap(now)), false, false);
  }

  snap(now: number): SnapMsg {
    return {
      t: now, run: this.run, phase: this.phase, wave: this.wave, phaseEnd: this.phaseEnd, pool: this.pool,
      left: this.toSpawn + this.zombies.length, total: this.total, ash: this.ash, won: this.won, buffs: this.buffs,
      upgrades: this.upgrades, gates: this.gates, best: this.best,
      gear: this.gear.map((g): GearSnap => ({ id: g.id, kind: g.kind, owner: g.owner, x: g.x, z: g.z, left: (g.until - now) / 1000 })),
      pickups: this.pickups.map((p) => ({ id: p.id, kind: p.kind, x: p.x, z: p.z })),
      zombies: this.zombies.map((z) => ({
        id: z.id, kind: z.kind, x: z.x, z: z.z, yaw: z.yaw, hp: z.hp / z.maxHp, attacking: z.swingAt > 0 || now - z.lastSwing < 250,
      })),
    };
  }
}
