// Pale Horde game logic. Everything runs on the clients; the relay only forwards.
//
// Authority model:
// * Each client owns its own survivor: movement, health, weapons, ammo.
// * The room's host runs the horde (see sim.ts) and owns the shared money pool.
//   Its world snapshots go out at 12 Hz; the others interpolate them.
// * A shooter hit-tests its own rounds against the zombies it sees and reports
//   HITs. The host applies them, decides kills and pays the pool.
// * Spending goes through the host: BUY asks, BOUGHT confirms to everyone.
// * Zombie swings are decided by the host and applied by the victim's client.
// * The shooter's client applies the team upgrades that change a shot (split
//   shot, crits, chain lightning) and the power-ups (frenzy, insta-kill). The
//   host applies the rest (bounty, legion, blasts, sentries, drops, combos).
// * Chat, the end of each stand (WIPE) and the victory (WIN) are persisted in
//   the room history; the room's lasting progress lives in shared room state.

import type { GameContext } from "../types";
import { Audio, type Sfx } from "./audio";
import {
  BOUND_R, CHAIN_RANGE, COUNTDOWN_S, EYE, GRAVITY, Item, JUMP, Kind, PLAYER_R, POWERS, Power, SPRINT, STATIONS, SUPPLIES, Station,
  UPGRADE_SLOTS, Up, WALK, WEAPONS, ZKind, ZOMBIES, ashMul, colorFor, comboMul, critChance, damageMul, fmt, handsMul, healDelay,
  hitSpheres, zombieHeight, insideObstacle, itemName, legionMul, maxHp, mendMul, money, rallyS, rayObstacles, regen, resolve, sentryPos, unlocked,
  upgradeOf, worthAt, BASE, Branch, GAS_MS, GAS_R, armoured, gasDps, GEAR, Gear, OVERDRIVE_MS, ROLES, Role, SPEC_DAMAGE, SPEC_RELOAD,
  WITCH_AURA, WITCH_HEAL, roleOpen, GATES, NEST, floorAt, gateBuilt, keepOnNest, onNest, setBase,
  type Gate, type StationDef, type Weapon,
} from "./data";
import { Hud } from "./hud";
import { Director, type Saved, type Target } from "./sim";
import { View } from "./view";
import {
  HFlag, Msg, NOBODY, PFlag, Phase, decode, encodeArc, encodeBuy, encodeChat, encodeDown, encodeHit, encodeNext, encodePick, encodePlace, encodeRepair, encodeRole, type GearSnap,
  encodeShot, encodeState, type BoughtMsg, type KillMsg, type PickedMsg, type PickupSnap, type SnapMsg, type StateMsg,
  type ZSnap,
} from "./wire";

const SEND_INTERVAL = 1000 / 20;
const INTERP_DELAY = 110;
const ZOMBIE_DELAY = 150;

export interface ZView {
  id: number;
  kind: number;
  x: number;
  z: number;
  yaw: number;
  hp: number;
  attacking: boolean;
  /** Smoothed swing pose, 0..1. */
  attack: number;
  /** Walk cycle, radians. */
  phase: number;
  seen: number;
  /** When it died (0 = alive). */
  dying: number;
  flash: number;
}

export interface Survivor {
  id: number;
  name: string;
  uid: string;
  color: string;
  buf: StateMsg[];
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  hp: number;
  maxHp: number;
  weapon: number;
  flags: number;
  kills: number;
  role: number;
  phase: number;
  muzzle: number;
}

export interface Me {
  x: number;
  y: number;
  z: number;
  vx: number;
  vz: number;
  vy: number;
  yaw: number;
  pitch: number;
  hp: number;
  alive: boolean;
  grounded: boolean;
  kills: number;
  lastHurt: number;
  downAt: number;
  bob: number;
  speed: number;
}

export interface Gun {
  id: number;
  owned: Set<number>;
  ammo: number[];
  next: number;
  reloadStart: number;
  reloadEnd: number;
  swapEnd: number;
  /** Minigun spin-up held so far (ms). */
  spin: number;
  kick: number;
  flash: number;
  latch: boolean;
  last: number;
}

export interface Grenade {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  t: number;
  mine: boolean;
  weapon: number;
}

export interface Shell {
  x: number;
  z: number;
  t: number;
  whistled: boolean;
}

export interface World {
  run: number;
  phase: Phase;
  wave: number;
  phaseEnd: number;
  pool: number;
  left: number;
  total: number;
  ash: number;
  won: boolean;
  buffs: [number, number, number];
  upgrades: number[];
  /** Barricade health per gate, 0..1. */
  gates: number[];
  /** Waves held in the room's best stand. */
  best: number;
  /** Totems and machines standing. */
  gear: GearSnap[];
  pickups: PickupSnap[];
}

export interface RunRecord {
  wave: number;
  kills: number;
  ash: number;
  names: string;
  at: number;
}

/** Sentry turrets as drawn: where they last aimed and fired. */
interface Strike {
  zv: ZView;
  damage: number;
  flags: number;
  x: number;
  y: number;
  z: number;
}

export interface SentryView {
  aim: number;
  fired: number;
}

/**
 * Something in the world a player can use with E: a station, and later
 * barriers to repair, the sniper nest, totems and machines. When a player is
 * in reach of one, the HUD prompts "E: <text>" and the view highlights it.
 */
export interface Spot {
  /** Shown floating over it. */
  name: string;
  x: number;
  /** Height of the floating name. */
  y: number;
  z: number;
  reach: number;
  /** The prompt right now, and whether E does anything; null hides it. */
  prompt(): { text: string; ok: boolean } | null;
  act(): void;
  station?: StationDef;
  /** Keep acting while E is held (a few times a second). */
  hold?: boolean;
}

const COMPASS = ["east", "south", "west", "north"];
/** What each kind sounds like when it is the one you hear. */
const VOICE: Partial<Record<number, Sfx>> = {
  [ZKind.Crawler]: "skitter", [ZKind.Spitter]: "gurgle", [ZKind.Bloater]: "bloat", [ZKind.Ram]: "bellow", [ZKind.Screamer]: "scream",
};
/** "north gap" for the sandbags, "north gate" for the palisade. */
export const gateName = (g: Gate): string => `${COMPASS[g.id % 4]} ${g.outer ? "gate" : "gap"}`;

export class Game {
  readonly ctx: GameContext;
  readonly net: GameContext["net"];
  readonly audio = new Audio();
  readonly color: string;
  readonly view: View;
  readonly hud: Hud;
  me: Me;
  gun: Gun;
  world: World = {
    run: 0, phase: Phase.Break, wave: 0, phaseEnd: 0, pool: 0, left: 0, total: 0, ash: 0, won: false, buffs: [0, 0, 0],
    upgrades: new Array(UPGRADE_SLOTS).fill(0), gates: GATES.map(() => 1), best: 0, gear: [], pickups: [],
  };
  /** Smoothed pool and kill count for the counters. */
  shownPool = 0;
  shownTotal = 0;
  /** Your current kill streak (from the host's combo count). */
  combo = { n: 0, t: 0 };
  sentries: SentryView[] = Array.from({ length: 6 }, () => ({ aim: 0, fired: 0 }));
  /** When the room put down its billionth zombie (0 = not yet), and who was there. */
  victory = { at: 0, names: "", seen: false };
  private picking = new Map<number, number>();
  private sfxAt = { kill: 0, blast: 0, sentry: 0, burrow: 0, clank: 0, zap: 0 };
  /** My role, the totem or machine I put down for each role, and when F is ready again. */
  role: Role = Role.Specialist;
  gearPick: Record<number, Gear> = { [Role.Witch]: Gear.Mending, [Role.Engineer]: Gear.Turret };
  abilityAt = 0;
  overdriveUntil = 0;
  /** Where each turret last aimed. */
  turretAim = new Map<number, number>();
  private syncedAt = 0;
  private bruteFeedWave = -1;
  zviews = new Map<number, ZView>();
  survivors = new Map<number, Survivor>();
  grenades: Grenade[] = [];
  shells: Shell[] = [];
  /** Money each player spent from the pool this run, by uid. */
  spent = new Map<string, { name: string; amount: number }>();
  records: RunRecord[] = [];
  director: Director | null = null;
  synced = false;
  shake = 0;
  hurt = 0;
  /** Last confirmed hit: time, headshot, kill. */
  hitMark = { t: 0, head: false, kill: false };
  /** When someone last bought something, for the armory's lamp. */
  boughtAt = 0;

  // Input
  keys = new Set<string>();
  trigger = false;
  locked = false;
  typing = false;
  /** The station whose panel is open (null = none). */
  panel: Station | null = null;
  sens = 0.0022;
  /** Everything a player can walk up to and use. */
  spots: Spot[] = [];
  /** The spot in reach that E would use. */
  focus: Spot | null = null;

  private snaps: (SnapMsg & { map: Map<number, ZSnap> })[] = [];
  private lastSnap: SnapMsg | null = null;
  private recentlyDead = new Map<number, number>();
  private lastSend = 0;
  private lastFrame = 0;
  private raf = 0;
  private stopped = false;
  private unsubs: (() => void)[] = [];
  private groanAt = 0;
  private bgTimer = 0;
  private lastBg = 0;

  constructor(ctx: GameContext) {
    this.ctx = ctx;
    this.net = ctx.net;
    this.color = colorFor(ctx.uid);
    try {
      const s = Number(localStorage.getItem("horde.sens"));
      if (s > 0) this.sens = s;
    } catch {
      // ignore
    }
    this.me = {
      x: 0, y: 0, z: 3, vx: 0, vz: 0, vy: 0, yaw: Math.random() * Math.PI * 2, pitch: 0, hp: 100, alive: true, grounded: true,
      kills: 0, lastHurt: 0, downAt: 0, bob: 0, speed: 0,
    };
    this.gun = {
      id: 0, owned: new Set([0]), ammo: WEAPONS.map((w) => w.mag), next: 0, reloadStart: 0, reloadEnd: 0, swapEnd: 0,
      spin: 0, kick: 0, flash: 0, latch: false, last: 0,
    };
    this.spots = [...STATIONS.map((st) => this.stationSpot(st)), ...GATES.map((g) => this.gateSpot(g)), ...this.nestSpots()];
    this.view = new View(this, ctx.root);
    this.hud = new Hud(this, ctx.root);
    this.spawnMe();
    this.listen();
    this.bindInput();
    this.raf = requestAnimationFrame(this.frame);
    // A hidden tab gets no animation frames, but the host must keep the horde going for everyone.
    this.bgTimer = window.setInterval(() => this.backgroundTick(), 200);
  }

  destroy(): void {
    this.stopped = true;
    cancelAnimationFrame(this.raf);
    clearInterval(this.bgTimer);
    this.unsubs.forEach((u) => u());
    if (document.pointerLockElement) document.exitPointerLock();
    this.view.destroy();
    this.hud.destroy();
  }

  get isHost(): boolean {
    return this.director !== null;
  }

  /** A station's panel is open (movement and shooting pause). */
  get shopOpen(): boolean {
    return this.panel !== null;
  }

  /** The station in reach, for the view's highlight. */
  get focusStation(): StationDef | undefined {
    return this.focus?.station;
  }

  get weapon(): Weapon {
    return WEAPONS[this.gun.id];
  }

  get maxHp(): number {
    return maxHp(this.world.upgrades[Up.Vigor]);
  }

  buff(i: 0 | 1 | 2): number {
    return Math.max(0, this.world.buffs[i] - this.net.now());
  }

  // ---- networking ---------------------------------------------------------------

  private listen(): void {
    const net = this.net;
    this.unsubs.push(
      net.on("joined", () => {
        this.synced = false;
        this.director = null;
        this.survivors.clear();
        this.zviews.clear();
        this.snaps = [];
        this.lastSnap = null;
        this.records = [];
        this.victory = { at: 0, names: "", seen: false };
      }),
      net.on("synced", () => {
        this.synced = true;
        this.restoreArms();
        this.syncedAt = this.net.now();
        this.checkHost();
        this.sendState(net.now());
      }),
      net.on("host", () => this.checkHost()),
      net.on("peer_left", ({ id }) => {
        this.survivors.delete(id);
      }),
      net.on("event", (e) => this.handle(e.from, e.data, e.replay, e.at)),
    );
  }

  /** Take back the weapons this player bought earlier in this room, and their role. */
  private restoreArms(): void {
    const mine = (this.net.state.horde as Saved | undefined)?.roles?.[this.ctx.uid];
    if (Array.isArray(mine)) {
      const [role, gear] = mine;
      if (ROLES[role]) this.role = role;
      if (GEAR[gear]) this.gearPick[role] = gear;
    }
    const saved = (this.net.state.horde as Saved | undefined)?.arms?.[this.ctx.uid];
    if (!Array.isArray(saved)) return;
    for (const id of saved) if (Number.isInteger(id) && id >= 0 && id < WEAPONS.length) this.gun.owned.add(id);
  }

  /** Become the director when the relay names us host. */
  private checkHost(): void {
    if (!this.synced) return;
    const host = this.net.host === this.net.id;
    if (host && !this.director) {
      this.director = new Director({
        now: () => this.net.now(),
        targets: () => this.targets(),
        broadcast: (data, persist, self = true) => this.broadcast(data, persist ?? false, self),
        load: () => (this.net.state.horde as Saved | undefined) ?? null,
        save: (s) => this.net.setState("horde", s),
      });
      if (this.lastSnap) this.director.adopt(this.lastSnap);
      this.snaps = [];
    } else if (!host && this.director) {
      this.director = null;
    }
  }

  private targets(): Target[] {
    const list: Target[] = [{ id: this.net.id, x: this.me.x, z: this.me.z, y: this.me.y, alive: this.me.alive, name: this.ctx.name }];
    for (const s of this.survivors.values()) {
      if (!this.net.peers.has(s.id)) continue;
      list.push({ id: s.id, x: s.x, z: s.z, y: s.y, alive: (s.flags & PFlag.Alive) !== 0, name: s.name });
    }
    return list;
  }

  /** Send to the others and, when `self`, handle it here right away. */
  broadcast(data: Uint8Array, persist: boolean, self: boolean): void {
    this.net.send(data, persist ? { persist: true } : {});
    if (self) this.handle(this.net.id, data, false);
  }

  private handle(from: number, data: Uint8Array, replay: boolean, at?: number): void {
    const msg = decode(data);
    if (!msg) return;
    const now = this.net.now();
    switch (msg.type) {
      case Msg.State:
        this.onState(from, msg.m);
        break;
      case Msg.Shot:
        if (!replay && from !== this.net.id) this.onRemoteShot(from, msg.m);
        break;
      case Msg.Hit: {
        if (replay) break;
        const h = msg.m;
        if (this.director && from !== this.net.id) this.director.hit(h.zid, h.damage, (h.flags & HFlag.Head) !== 0, from, h.weapon);
        const z = this.zviews.get(h.zid);
        if (z) z.flash = 1;
        if (from !== this.net.id) this.view.splash(h.x, h.y, h.z, h.flags & HFlag.Crit ? 10 : 5);
        break;
      }
      case Msg.Snap:
        if (!replay && !this.director) this.onSnap(msg.m);
        break;
      case Msg.Kill:
        if (!replay) this.onKill(msg.m, now);
        break;
      case Msg.Attack: {
        if (replay) break;
        const a = msg.m;
        const z = this.zviews.get(a.zid);
        if (z && z.kind !== ZKind.Spitter) this.audio.play("swipe", this.volumeAt(z.x, z.z) * 0.8);
        if (a.target === this.net.id) this.takeHit(a.damage, now);
        break;
      }
      case Msg.Spit:
        if (!replay) {
          const sp = msg.m;
          this.view.spitAcid(sp.x0, sp.z0, sp.x1, sp.z1, sp.ms);
          this.audio.play("spit", this.volumeAt(sp.x0, sp.z0));
        }
        break;
      case Msg.Buy:
        if (!replay && this.director) this.director.buy(msg.m, from);
        break;
      case Msg.Repair:
        if (!replay && this.director) this.director.repair(msg.m);
        break;
      case Msg.Next:
        if (replay || !this.canWind) break;
        this.hud.feed(`<b style="color:${colorFor(msg.m.uid)}">${msg.m.uid === this.ctx.uid ? "You" : esc(msg.m.name)}</b> wound the clock · wave ${this.world.wave + 1} in ${COUNTDOWN_S}s`);
        this.audio.play("chime", 0.8);
        if (this.director) this.director.next();
        break;
      case Msg.Bought:
        if (!replay) this.onBought(msg.m, now);
        break;
      case Msg.Chat:
        this.hud.chat(msg.m.name, msg.m.text, colorFor(msg.m.uid), replay, at);
        break;
      case Msg.Wipe: {
        const w = msg.m;
        this.records.push({ ...w, at: at ?? Date.now() });
        if (!replay) {
          this.hud.feed(`The horde took the camp at <b>wave ${w.wave}</b> after <b>${fmt(w.kills)}</b> kills · <span class="hz-ash">+${w.ash} ash</span>`);
          this.hud.announce(
            "The camp has fallen",
            w.ash ? `+${w.ash} ash. Back to wave zero with everything kept.` : `You held out until wave ${w.wave}. Back to wave zero with everything kept.`,
          );
        }
        break;
      }
      case Msg.Down:
        if (!replay && msg.m.uid !== this.ctx.uid) {
          this.hud.feed(`<b style="color:${colorFor(msg.m.uid)}">${esc(msg.m.name)}</b> is down`);
          this.audio.play("down", 0.5);
        }
        break;
      case Msg.Mortar:
        if (!replay) this.shells.push({ x: msg.m.x, z: msg.m.z, t: msg.m.t, whistled: false });
        break;
      case Msg.Arc:
        if (!replay && from !== this.net.id) this.view.arcs(msg.m.segs);
        break;
      case Msg.Blast: {
        if (replay) break;
        const b = msg.m;
        this.view.blast(b.x, b.z, b.r);
        if (now - this.sfxAt.blast > 90) {
          this.sfxAt.blast = now;
          this.audio.play("boom", this.volumeAt(b.x, b.z) * 0.45);
        }
        break;
      }
      case Msg.Sentry: {
        if (replay) break;
        const s = msg.m;
        if (s.i >= 100) {
          // An engineer's turret.
          const g = this.world.gear.find((x) => x.id === s.i - 100);
          if (g) {
            this.turretAim.set(g.id, Math.atan2(s.x - g.x, -(s.z - g.z)));
            this.view.tracer([g.x, 1.15, g.z], [s.x, s.y, s.z], WEAPONS[1]);
            if (now - this.sfxAt.sentry > 70) {
              this.sfxAt.sentry = now;
              this.audio.play("smg", this.volumeAt(g.x, g.z) * 0.35);
            }
          }
          break;
        }
        const [sx, sz] = sentryPos(s.i);
        const v = this.sentries[s.i];
        if (v) {
          v.aim = Math.atan2(s.x - sx, -(s.z - sz));
          v.fired = now;
        }
        this.view.tracer([sx, 1.55, sz], [s.x, s.y, s.z], WEAPONS[3]);
        this.view.splash(s.x, s.y, s.z, 3);
        if (now - this.sfxAt.sentry > 70) {
          this.sfxAt.sentry = now;
          this.audio.play("rifle", this.volumeAt(sx, sz) * 0.35);
        }
        break;
      }
      case Msg.Pick:
        if (!replay && this.director) this.director.pick(msg.m.id, from, this.nameOf(from));
        break;
      case Msg.Role:
        if (!replay && this.director) this.director.setRole(msg.m);
        break;
      case Msg.Place:
        if (!replay && this.director) this.director.place(msg.m, from);
        break;
      case Msg.Zap:
        if (!replay) {
          this.view.arcs(msg.m.segs);
          const sg = msg.m.segs[0];
          if (sg && now - this.sfxAt.zap > 120) {
            this.sfxAt.zap = now;
            this.audio.play("rail", this.volumeAt(sg[0], sg[2]) * 0.3);
          }
        }
        break;
      case Msg.Picked:
        if (!replay) this.onPicked(msg.m);
        break;
      case Msg.Surge:
        if (!replay) {
          this.hud.announce("The ground splits", `${msg.m.n} of them claw out of the earth around you`);
          this.audio.play("wave");
          this.audio.play("groan", 1);
          this.shake = Math.min(1, this.shake + 0.6);
        }
        break;
      case Msg.Win: {
        this.victory = { at: at ?? Date.now(), names: msg.m.names, seen: replay };
        this.world.won = true;
        if (!replay) {
          this.audio.play("clear");
          this.audio.play("wave");
          this.hud.victory(msg.m.total, msg.m.names);
        }
        break;
      }
    }
  }

  private onKill(k: KillMsg, now: number): void {
    const z = this.zviews.get(k.zid);
    this.recentlyDead.set(k.zid, now);
    if (z && !z.dying) {
      z.dying = now;
      z.hp = 0;
      this.view.burstInk(z.x, z.z, ZOMBIES[z.kind]?.size ?? 1);
      // A bloater bursts into a cloud that chokes anyone inside it.
      if (z.kind === ZKind.Bloater) {
        this.gases.push({ x: k.x, z: k.z, until: now + GAS_MS });
        this.view.gas(k.x, k.z, now + GAS_MS);
        this.audio.play("pop", this.volumeAt(k.x, k.z));
        if (Math.hypot(k.x - this.me.x, k.z - this.me.z) < 12) this.shake = Math.min(1, this.shake + 0.3);
      }
    }
    this.view.decal(k.x, k.z, 1, 0.9 + Math.random() * 0.8);
    // The billion counter on every screen jumps at once, not at the next snapshot.
    this.world.total += k.worth;
    const gun = k.weapon < WEAPONS.length;
    if (k.killer === this.net.id) {
      this.me.kills += k.worth;
      this.combo = { n: k.combo, t: now };
      if (gun) this.hitMark = { t: now, head: k.head, kill: true };
      if (now - this.sfxAt.kill > 45) {
        this.sfxAt.kill = now;
        this.audio.play("kill", gun ? 0.8 : 0.35);
      }
      if (gun || Math.random() < 0.3) {
        const text = k.worth > 1 ? `+${money(k.reward)} · ${fmt(k.worth)}☠` : `+${money(k.reward)}`;
        this.view.floater(k.x, 2.2, k.z, text, "#cfe8a0", gun);
      }
      if (k.combo > 0 && k.combo % 25 === 0) this.hud.feed(`<b>${k.combo} kill streak!</b> The pool pays +${Math.round((comboMul(k.combo) - 1) * 100)}% per kill`);
    }
    // The first brute of each wave makes the feed; after that they are routine.
    if (z?.kind === ZKind.Brute && gun && k.killer !== NOBODY && this.bruteFeedWave !== this.world.wave) {
      this.bruteFeedWave = this.world.wave;
      const who = k.killer === this.net.id ? "You" : esc(this.nameOf(k.killer));
      this.hud.feed(`<b>${who}</b> felled the first <b>brute</b> of the wave · <span class="hz-cash">+${money(k.reward)}</span>`);
    }
  }

  private onPicked(p: PickedMsg): void {
    const def = POWERS[p.kind];
    if (!def) return;
    this.world.pickups = this.world.pickups.filter((x) => Math.hypot(x.x - p.x, x.z - p.z) > 0.1);
    const mine = p.by === this.net.id;
    const who = mine ? "You" : esc(p.name);
    this.view.light(p.x, 1.5, p.z, def.color, 16, 500);
    this.view.burstInk(p.x, p.z, 0.6);
    let sub: string = def.text;
    if (p.kind === Power.Cash) sub = `+${money(p.amount)} for the pool`;
    if (p.kind === Power.Nuke) {
      sub = `${fmt(p.amount)} zombies gone`;
      this.view.nuke();
      this.shake = 1;
      this.audio.play("boom", 1);
    } else this.audio.play("revive", 0.8);
    this.hud.announce(def.name, `${who} grabbed it · ${sub}`);
    this.hud.feed(`<b style="color:${def.color}">${def.name}</b> · ${who} · ${sub}`);
  }

  private nameOf(id: number): string {
    if (id === this.net.id) return this.ctx.name;
    return this.net.peers.get(id)?.name ?? this.survivors.get(id)?.name ?? "someone";
  }

  private onState(from: number, s: StateMsg): void {
    let r = this.survivors.get(from);
    if (!r) {
      const peer = this.net.peers.get(from);
      if (!peer) return;
      r = {
        id: from, name: peer.name, uid: peer.uid, color: colorFor(peer.uid), buf: [], x: s.x, y: s.y, z: s.z, yaw: s.yaw,
        pitch: s.pitch, hp: s.hp, maxHp: s.maxHp, weapon: s.weapon, flags: s.flags, kills: s.kills, role: s.role, phase: 0, muzzle: 0,
      };
      this.survivors.set(from, r);
    }
    const last = r.buf[r.buf.length - 1];
    if (last && s.t <= last.t) return;
    r.buf.push(s);
    if (r.buf.length > 30) r.buf.splice(0, r.buf.length - 30);
    if (!(r.flags & PFlag.Alive) && s.flags & PFlag.Alive && this.world.phase === Phase.Wave) {
      this.hud.feed(`<b style="color:${r.color}">${esc(r.name)}</b> is back on their feet`);
    }
    r.hp = s.hp;
    r.maxHp = s.maxHp;
    r.weapon = s.weapon;
    r.flags = s.flags;
    r.kills = s.kills;
    r.role = s.role;
  }

  private onSnap(s: SnapMsg): void {
    const last = this.snaps[this.snaps.length - 1];
    if (last && s.t <= last.t) return;
    this.snaps.push({ ...s, map: new Map(s.zombies.map((z) => [z.id, z])) });
    if (this.snaps.length > 12) this.snaps.shift();
    this.lastSnap = s;
    this.applyWorld(s);
  }

  /** Take in the world state (from a snapshot or our own director) and react to changes. */
  private applyWorld(s: World): void {
    const { run, phase, wave, phaseEnd, pool, left, upgrades } = s;
    const w = this.world;
    const first = w.run === 0;
    if (!first && run !== w.run) {
      // A new stand: back to wave zero, everyone up, with every weapon, upgrade and the pool kept.
      this.gun.ammo = WEAPONS.map((x) => x.mag);
      this.gun.reloadEnd = 0;
      this.spent.clear();
      this.seenKinds.clear();
      this.gases = [];
      this.abilityAt = 0;
      this.overdriveUntil = 0;
      this.me.kills = 0;
      this.spawnMe();
      this.hud.announce(
        "Back to wave zero",
        s.ash ? `Weapons, upgrades and the pool are kept · ${s.ash} ash: ×${fmt(ashMul(s.ash), 1)}` : "Weapons, upgrades and the pool are kept.",
      );
    } else if (!first && phase !== w.phase) {
      if (phase === Phase.Wave) {
        const worth = this.worthNow(wave, s.ash, upgrades);
        this.hud.announce(`Wave ${wave}`, worth > 1 ? `Every body counts as ${fmt(worth)} of the billion` : "They are coming out of the fog");
        this.audio.play("wave");
      } else if (phase === Phase.Break && w.phase === Phase.Wave) {
        this.hud.announce(`Wave ${w.wave} held`, "The pool gets a bonus. Spend it at the stations round the fire.");
        this.audio.play("clear");
        if (!this.me.alive) this.spawnMe();
      } else if (phase === Phase.Over) {
        this.audio.play("down");
      }
    }
    if (first) {
      this.shownPool = pool;
      this.shownTotal = s.total;
    }
    // A player who joins while everyone is down or between waves stands up.
    if (first && !this.me.alive && phase !== Phase.Wave) this.spawnMe();
    const vigorBefore = w.upgrades[Up.Vigor];
    const gates = GATES.map((_, i) => s.gates[i] ?? 1);
    if (!first) {
      for (const g of GATES) {
        if (!gateBuilt(g, w.upgrades)) continue;
        const was = w.gates[g.id];
        const name = gateName(g);
        if (was > 0 && gates[g.id] <= 0) {
          this.hud.feed(`<b class="hz-warn">The ${name} is broken</b> · hold E there to rebuild it`);
          this.audio.play("boom", 0.5);
          this.view.burstInk(g.x, g.z, 0.4);
        } else if (was < 1 && gates[g.id] >= 1 && phase !== Phase.Over && run === w.run) {
          this.hud.feed(`The ${name} is mended`);
        }
      }
    }
    Object.assign(w, {
      run, phase, wave, phaseEnd, pool, left, total: s.total, ash: s.ash, won: s.won || w.won, buffs: [...s.buffs],
      upgrades: Array.from({ length: UPGRADE_SLOTS }, (_, i) => upgrades[i] ?? 0), gates, best: s.best, gear: s.gear, pickups: s.pickups,
    });
    setBase(w.upgrades);
    if (upgrades[Up.Vigor] > vigorBefore && this.me.alive) this.me.hp = Math.min(this.maxHp, this.me.hp + 25 * (upgrades[Up.Vigor] - vigorBefore));
  }

  /** How many of the billion one body counts for at `wave`, as the host reckons it. */
  worthNow(wave = this.world.wave, ash = this.world.ash, up = this.world.upgrades): number {
    return Math.floor(worthAt(Math.max(1, wave)) * legionMul(up[Up.Legion]) * ashMul(ash));
  }

  private onBought(b: BoughtMsg, now: number): void {
    this.world.pool = b.pool;
    const s = this.spent.get(b.uid) ?? { name: b.name, amount: 0 };
    s.name = b.name;
    s.amount += b.cost;
    this.spent.set(b.uid, s);
    this.boughtAt = now;
    this.view.purchase(b.cost, STATIONS[stationOf(b.item)]);
    this.audio.play("till", 0.7);
    const up = upgradeOf(b.item);
    if (up) this.world.upgrades[up.slot] = Math.max(this.world.upgrades[up.slot], b.level);
    if (up?.branch === Branch.Base) {
      setBase(this.world.upgrades);
      this.world.gates = GATES.map(() => 1);
    }
    const mine = b.uid === this.ctx.uid;
    const what = up ? `${up.name} ${roman(b.level)}` : itemName(b.item);
    this.hud.feed(`<b style="color:${colorFor(b.uid)}">${mine ? "You" : esc(b.name)}</b> spent <span class="hz-cash">${money(b.cost)}</span> on <b>${esc(what)}</b>`);
    if (b.item < WEAPONS.length && mine) {
      this.gun.owned.add(b.item);
      this.gun.ammo[b.item] = WEAPONS[b.item].mag;
      this.equip(b.item, now);
    }
    if (b.item === Item.Revive) {
      if (!this.me.alive) this.spawnMe();
      this.me.hp = this.maxHp;
      this.audio.play("revive");
    }
    if (b.item === Item.Vigor) this.me.hp = Math.min(this.maxHp, this.me.hp + 25);
  }

  /** Whole seconds until Rally gets me up, or 0 when it won't. */
  rallyIn(now: number): number {
    const rally = rallyS(this.world.upgrades[Up.Rally]) * (this.role === Role.Witch ? 0.75 : 1);
    if (this.me.alive || !rally || this.world.phase !== Phase.Wave || !this.me.downAt) return 0;
    return Math.max(1, Math.ceil(rally - (now - this.me.downAt) / 1000));
  }

  /** The camp is between waves and nobody has wound the clock yet. */
  get canWind(): boolean {
    return this.synced && this.world.phase === Phase.Break && !this.world.phaseEnd;
  }

  private stationSpot(st: StationDef): Spot {
    const spot: Spot = { name: st.name, x: st.x, y: st.labelY, z: st.z, reach: st.reach, station: st, prompt: () => ({ text: st.verb, ok: true }), act: () => this.openPanel(st.id) };
    if (st.id === Station.Clock) {
      spot.prompt = () => {
        const w = this.world;
        if (!this.synced) return null;
        if (this.canWind) return { text: `Wind the clock · start wave ${w.wave + 1}`, ok: true };
        if (w.phase === Phase.Wave) return { text: `Wave ${w.wave} is under way`, ok: false };
        if (w.phase === Phase.Break) return { text: "The clock is wound", ok: false };
        return { text: "The camp has fallen", ok: false };
      };
      spot.act = () => this.broadcast(encodeNext({ uid: this.ctx.uid, name: this.ctx.name }), false, true);
    }
    return spot;
  }

  /** A barricade: hold E to mend it, or to put it back up once broken. */
  private gateSpot(g: Gate): Spot {
    return {
      name: `Barricade · ${gateName(g)}`, x: g.x, y: 1.9, z: g.z, reach: 2.4, hold: true,
      prompt: () => {
        if (!this.synced || !gateBuilt(g, this.world.upgrades)) return null;
        const hp = this.world.gates[g.id] ?? 1;
        if (hp >= 1) return null;
        if (this.world.phase === Phase.Over) return { text: "The camp has fallen", ok: false };
        return hp <= 0 ? { text: "Hold to rebuild the barricade", ok: true } : { text: `Hold to mend the barricade · ${Math.round(hp * 100)}%`, ok: true };
      },
      act: () => {
        const msg = { gate: g.id };
        if (this.director) this.director.repair(msg);
        else this.net.send(encodeRepair(msg), { to: this.net.host });
        this.repairAt = this.net.now();
        this.view.dust(g.x + (Math.random() - 0.5) * g.half * g.tx * 2, 0.8, g.z + (Math.random() - 0.5) * g.half * g.tz * 2);
        this.audio.play("reload", 0.35);
      },
    };
  }

  /** The sniper nest's ladder, at its foot and at the top. */
  private nestSpots(): Spot[] {
    const up = (x: number, z: number, y: number) => onNest(x, z, y);
    const foot: Spot = {
      name: "Sniper nest", x: NEST.foot[0], y: 2.4, z: NEST.foot[1], reach: 1.9,
      prompt: () => {
        if (!BASE.nest || up(this.me.x, this.me.z, this.me.y)) return null;
        let n = 0;
        for (const s of this.survivors.values()) if (this.net.peers.has(s.id) && up(s.x, s.z, s.y)) n++;
        return n >= 2 ? { text: "The nest is full: it holds two", ok: false } : { text: "Climb up", ok: true };
      },
      act: () => {
        const m = this.me;
        [m.x, m.z] = NEST.top;
        m.y = NEST.h;
        m.vx = m.vz = m.vy = 0;
        this.audio.play("swap", 0.6);
      },
    };
    const top: Spot = {
      name: "Ladder", x: NEST.top[0], y: NEST.h + 1.2, z: NEST.top[1], reach: 1.4,
      prompt: () => (BASE.nest && up(this.me.x, this.me.z, this.me.y) ? { text: "Climb down", ok: true } : null),
      act: () => {
        const m = this.me;
        [m.x, m.z] = NEST.foot;
        m.y = 0;
        m.vx = m.vz = m.vy = 0;
        this.audio.play("swap", 0.6);
      },
    };
    return [foot, top];
  }

  /** Damage multiplier from my role and any war totem I stand by. */
  private roleDamage(): number {
    let k = this.role === Role.Specialist ? SPEC_DAMAGE : 1;
    if (this.world.gear.some((g) => g.kind === Gear.War && Math.hypot(g.x - this.me.x, g.z - this.me.z) < GEAR[Gear.War].r)) k *= 1.35;
    return k;
  }

  /** Healing per second at (x, z) from witches nearby (not yourself) and mending totems. */
  private healAround(x: number, z: number): number {
    let h = 0;
    for (const s of this.survivors.values()) {
      if (s.role === Role.Witch && s.flags & PFlag.Alive && this.net.peers.has(s.id) && Math.hypot(s.x - x, s.z - z) < WITCH_AURA) {
        h += WITCH_HEAL;
        break;
      }
    }
    for (const g of this.world.gear) if (g.kind === Gear.Mending && Math.hypot(g.x - x, g.z - z) < GEAR[Gear.Mending].r) h += 8;
    return h;
  }

  /** Seconds until F is ready (0 = ready). */
  abilityIn(now: number): number {
    return Math.max(0, (this.abilityAt - now) / 1000);
  }

  /** F: my role's ability. */
  useAbility(now: number): void {
    const m = this.me;
    if (!this.synced || !m.alive || this.shopOpen || now < this.abilityAt) {
      this.audio.play("deny");
      return;
    }
    const def = ROLES[this.role];
    this.abilityAt = now + def.cooldown * 1000;
    if (this.role === Role.Specialist) {
      this.overdriveUntil = now + OVERDRIVE_MS;
      this.gun.reloadEnd = 0;
      this.gun.ammo[this.gun.id] = this.weapon.mag;
      this.hud.announce("Overdrive", "Fire faster, never reload, for 8 seconds");
      this.audio.play("spin", 1);
      return;
    }
    // Put it down a step ahead, on the ground.
    const kind = this.gearPick[this.role] ?? def.gear[0];
    const [fx, , fz] = this.forward();
    const len = Math.hypot(fx, fz) || 1;
    const at = { x: m.x + (fx / len) * 1.4, z: m.z + (fz / len) * 1.4 };
    resolve(at, 0.4);
    const msg = { kind, x: at.x, z: at.z };
    if (this.director) this.director.place(msg, this.net.id);
    else this.net.send(encodePlace(msg), { to: this.net.host });
    this.view.dust(at.x, 0.3, at.z);
    this.audio.play(this.role === Role.Witch ? "chime" : "reload", 0.7);
    this.hud.feed(`You put down a <b style="color:${GEAR[kind].color}">${GEAR[kind].name}</b>`);
  }

  /** Take a role (and what F puts down) at the muster board. */
  chooseRole(role: Role, gear?: Gear): void {
    const def = ROLES[role];
    if (!def || !this.synced) return;
    if (this.world.phase === Phase.Wave || !roleOpen(role, this.world.best)) {
      this.audio.play("deny");
      return;
    }
    if (gear !== undefined && def.gear.includes(gear)) this.gearPick[role] = gear;
    if (role !== this.role) {
      this.role = role;
      this.abilityAt = 0;
      this.hud.feed(`You are now a <b style="color:${def.color}">${def.name}</b>`);
    }
    this.audio.play("till", 0.5);
    const msg = { uid: this.ctx.uid, role, gear: this.gearPick[role] ?? 0 };
    if (this.director) this.director.setRole(msg);
    else this.net.send(encodeRole(msg), { to: this.net.host });
    this.sendState(this.net.now());
  }

  /** When E last mended a barricade. */
  private repairAt = 0;
  /** Bloater clouds still hanging, and the gas damage owed but not yet taken. */
  private gases: { x: number; z: number; until: number }[] = [];
  private gasOwed = 0;
  /** Special kinds already introduced in the feed this stand. */
  private seenKinds = new Set<number>();
  private screamAt = 0;

  /** Choke in any bloater cloud you stand in. */
  private breathe(now: number, dt: number): void {
    if (!this.gases.length) return;
    this.gases = this.gases.filter((g) => g.until > now);
    const m = this.me;
    if (!m.alive || m.y > 2.5) return;
    if (this.gases.some((g) => Math.hypot(g.x - m.x, g.z - m.z) < GAS_R)) {
      this.gasOwed += gasDps(this.world.wave) * dt;
      if (this.gasOwed >= 4) {
        this.takeHit(this.gasOwed, now);
        this.gasOwed = 0;
      }
    } else this.gasOwed = 0;
  }

  /** The first time a special kind walks in each stand, the feed says what it does. */
  private introduce(kind: number): void {
    if (kind < ZKind.Crawler || this.seenKinds.has(kind)) return;
    this.seenKinds.add(kind);
    const def = ZOMBIES[kind];
    if (!def) return;
    const name = def.name[0].toUpperCase() + def.name.slice(1) + (def.name.endsWith("ed") ? " zombies" : "s");
    this.hud.feed(`<b style="color:${def.eyes}">${name}</b> ${esc(def.intro)}`);
  }

  /** Pick the spot E would use: the nearest one in reach, favouring the one you look at. */
  private updateFocus(): void {
    if (this.panel !== null) return;
    const m = this.me;
    let best: Spot | null = null;
    let score = Infinity;
    if (m.alive) {
      const fx = Math.sin(m.yaw);
      const fz = -Math.cos(m.yaw);
      for (const s of this.spots) {
        const dx = s.x - m.x;
        const dz = s.z - m.z;
        const d = Math.hypot(dx, dz);
        if (d > s.reach + PLAYER_R || !s.prompt()) continue;
        const facing = (dx * fx + dz * fz) / (d || 1);
        const k = d * (1.6 - facing);
        if (k < score) {
          score = k;
          best = s;
        }
      }
    }
    this.focus = best;
  }

  /** E: use the spot in reach, or close the open panel. */
  interact(): void {
    if (this.panel !== null) {
      this.openPanel(null);
      return;
    }
    const f = this.focus;
    const p = f?.prompt();
    if (!f || !p) return;
    if (p.ok) f.act();
    else this.audio.play("deny");
  }

  /** Ask the host to spend from the pool. */
  buy(item: number): void {
    if (!this.synced) return;
    const price = this.priceOf(item);
    if (price === null || price > this.world.pool) {
      this.audio.play("deny");
      return;
    }
    if (item < WEAPONS.length && this.gun.owned.has(item)) return;
    const msg = { item, uid: this.ctx.uid, name: this.ctx.name };
    if (this.director) this.director.buy(msg, this.net.id);
    else this.net.send(encodeBuy(msg), { to: this.net.host });
  }

  /** Current price of a shop item, or null when it cannot be bought now. */
  priceOf(item: number): number | null {
    if (item < WEAPONS.length) return WEAPONS[item].price;
    const up = upgradeOf(item);
    if (up) return this.world.upgrades[up.slot] >= up.max || !unlocked(up, this.world.upgrades) ? null : up.price(this.world.upgrades[up.slot]);
    const sup = SUPPLIES.find((s) => s.id === item);
    if (sup) return sup.price(Math.max(1, this.world.wave));
    return null;
  }

  sendChat(text: string): void {
    const clean = text.trim().slice(0, 200);
    if (!clean) return;
    this.net.send(encodeChat({ uid: this.ctx.uid, name: this.ctx.name, text: clean }), { persist: true, echo: true });
  }

  private sendState(now: number): void {
    this.lastSend = now;
    const m = this.me;
    let flags = 0;
    if (m.alive) flags |= PFlag.Alive;
    if (this.trigger && this.canShoot()) flags |= PFlag.Firing;
    if (this.gun.reloadEnd > now) flags |= PFlag.Reloading;
    this.net.send(encodeState({
      t: now, x: m.x, y: m.y, z: m.z, yaw: m.yaw, pitch: m.pitch, hp: m.hp, maxHp: this.maxHp, weapon: this.gun.id, flags, kills: m.kills,
      role: this.role,
    }));
  }

  // ---- the local survivor ---------------------------------------------------------

  private spawnMe(): void {
    // Around the camp fire.
    const a = Math.random() * Math.PI * 2;
    const r = 1.8 + Math.random() * 2;
    Object.assign(this.me, { x: Math.cos(a) * r, z: Math.sin(a) * r, y: 0, vy: 0, vx: 0, vz: 0, alive: true, hp: this.maxHp, downAt: 0 });
    resolve(this.me, PLAYER_R);
    // Face outward, toward the fog.
    this.me.yaw = Math.atan2(this.me.x, -this.me.z);
    this.me.pitch = 0;
  }

  private takeHit(damage: number, now: number): void {
    const m = this.me;
    if (!m.alive) return;
    m.hp -= damage;
    m.lastHurt = now;
    this.hurt = Math.min(1, this.hurt + 0.45 + damage / 60);
    this.shake = Math.min(1, this.shake + 0.35 + damage / 50);
    this.audio.play("hurt");
    if (m.hp <= 0) {
      m.hp = 0;
      m.alive = false;
      m.downAt = now;
      this.trigger = false;
      this.net.send(encodeDown({ uid: this.ctx.uid, name: this.ctx.name }));
      this.hud.announce("You are down", rallyS(this.world.upgrades[Up.Rally])
        ? `Rally gets you up in ${rallyS(this.world.upgrades[Up.Rally])}s, or when the wave is held`
        : "You stand up again when the wave is held, or when the team buys a Second wind");
      this.audio.play("down");
      this.sendState(now);
    }
  }

  forward(): [number, number, number] {
    const { yaw, pitch } = this.me;
    return [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)];
  }

  eye(): [number, number, number] {
    const m = this.me;
    const h = m.alive ? EYE : 0.35;
    return [m.x, m.y + h + (m.alive ? Math.sin(m.bob * 2) * 0.035 * Math.min(1, m.speed / WALK) : 0), m.z];
  }

  canShoot(): boolean {
    return this.me.alive && this.locked && !this.shopOpen && !this.typing;
  }

  equip(id: number, now: number): void {
    if (!this.gun.owned.has(id) || id === this.gun.id) return;
    this.gun.last = this.gun.id;
    this.gun.id = id;
    this.gun.reloadEnd = 0;
    this.gun.spin = 0;
    this.gun.swapEnd = now + 380 * handsMul(this.world.upgrades[Up.Hands]);
    this.audio.play("swap");
  }

  cycle(dir: number, now: number): void {
    const owned = [...this.gun.owned].sort((a, b) => a - b);
    const i = owned.indexOf(this.gun.id);
    this.equip(owned[(i + dir + owned.length) % owned.length], now);
  }

  reload(now: number): void {
    const g = this.gun;
    const w = this.weapon;
    if (g.reloadEnd > now || g.ammo[g.id] >= w.mag || !this.me.alive || this.buff(1) > 0 || now < this.overdriveUntil) return;
    g.reloadStart = now;
    g.reloadEnd = now + w.reload * handsMul(this.world.upgrades[Up.Hands]) * (this.role === Role.Specialist ? SPEC_RELOAD : 1);
    g.spin = 0;
    this.audio.play("reload", 0.8);
  }

  private updateMe(dt: number, now: number): void {
    const m = this.me;
    const g = this.gun;
    if (g.reloadEnd && now >= g.reloadEnd) {
      g.reloadEnd = 0;
      g.ammo[g.id] = this.weapon.mag;
    }
    if (!m.alive) {
      m.speed = 0;
      // Rally: during a wave, the downed get back up by themselves after a while.
      const rally = rallyS(this.world.upgrades[Up.Rally]) * (this.role === Role.Witch ? 0.75 : 1);
      if (rally && this.world.phase === Phase.Wave && m.downAt && now - m.downAt > rally * 1000) {
        m.alive = true;
        m.hp = this.maxHp * 0.4;
        m.downAt = 0;
        m.lastHurt = now;
        this.hud.announce("Back on your feet", "Rally got you up. Keep fighting.");
        this.audio.play("revive", 0.8);
        this.sendState(now);
      }
      return;
    }
    let fx = 0;
    let fz = 0;
    if (!this.typing && !this.shopOpen) {
      if (this.keys.has("KeyW") || this.keys.has("ArrowUp")) fz += 1;
      if (this.keys.has("KeyS") || this.keys.has("ArrowDown")) fz -= 1;
      if (this.keys.has("KeyA") || this.keys.has("ArrowLeft")) fx -= 1;
      if (this.keys.has("KeyD") || this.keys.has("ArrowRight")) fx += 1;
    }
    const sprint = this.keys.has("ShiftLeft") && fz > 0 && !this.trigger;
    let speed = (sprint ? SPRINT : WALK) * this.weapon.move;
    if (this.weapon.spin && g.spin > 0) speed *= 0.75;
    const len = Math.hypot(fx, fz) || 1;
    const sx = Math.sin(m.yaw);
    const cz = -Math.cos(m.yaw);
    // Forward is (sin yaw, -cos yaw); right is (cos yaw, sin yaw).
    const wx = ((fz * sx + fx * Math.cos(m.yaw)) / len) * speed;
    const wz = ((fz * cz + fx * Math.sin(m.yaw)) / len) * speed;
    const accel = m.grounded ? 14 : 3;
    m.vx += (wx - m.vx) * Math.min(1, accel * dt);
    m.vz += (wz - m.vz) * Math.min(1, accel * dt);
    m.x += m.vx * dt;
    m.z += m.vz * dt;
    if (this.keys.has("Space") && m.grounded && !this.typing && !this.shopOpen) {
      m.vy = JUMP;
      m.grounded = false;
    }
    m.vy -= GRAVITY * dt;
    m.y += m.vy * dt;
    // Zombies are solid.
    for (const z of this.zviews.values()) {
      if (z.dying) continue;
      const r = PLAYER_R + (ZOMBIES[z.kind]?.r ?? 0.45);
      const dx = m.x - z.x;
      const dz = m.z - z.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < r * r) {
        const d = Math.sqrt(d2) || 0.01;
        m.x = z.x + (dx / d) * r;
        m.z = z.z + (dz / d) * r;
      }
    }
    resolve(m, PLAYER_R, m.y);
    const d = Math.hypot(m.x, m.z);
    if (d > BOUND_R) {
      m.x *= BOUND_R / d;
      m.z *= BOUND_R / d;
    }
    // The ground, the firing steps or the nest's floor. Walking down a slope keeps your feet on it.
    keepOnNest(m, PLAYER_R);
    const floor = floorAt(m.x, m.z, m.y);
    if (m.y <= floor) {
      m.y = floor;
      m.vy = 0;
      m.grounded = true;
    } else if (m.grounded && m.vy <= 0 && m.y - floor < 0.45) {
      m.y = floor;
      m.vy = 0;
    } else m.grounded = false;
    m.speed = Math.hypot(m.vx, m.vz);
    if (m.grounded) m.bob += m.speed * dt * 1.35;
    const mend = this.world.upgrades[Up.Mending];
    if (now - m.lastHurt > healDelay(mend) * 1000) m.hp = Math.min(this.maxHp, m.hp + regen(this.world.upgrades[Up.Vigor]) * mendMul(mend) * dt);
    // A witch nearby and mending totems heal even in the thick of it.
    const extra = this.healAround(m.x, m.z);
    if (extra) m.hp = Math.min(this.maxHp, m.hp + extra * dt);
    this.grabPickups(now);
    m.hp = Math.min(m.hp, this.maxHp);

    // The trigger.
    const w = this.weapon;
    const held = this.trigger && this.canShoot();
    if (w.spin) {
      if (held && g.reloadEnd <= now && g.swapEnd <= now) {
        if (g.spin === 0) this.audio.play("spin", 0.8);
        g.spin += dt * 1000;
      } else g.spin = Math.max(0, g.spin - dt * 1500);
    }
    if (!this.trigger) g.latch = false;
    if (!held || g.reloadEnd > now || g.swapEnd > now) return;
    if (w.spin && g.spin < w.spin) return;
    if (!w.auto && g.latch) return;
    const frenzy = this.buff(1) > 0;
    const overdrive = now < this.overdriveUntil;
    const interval = w.interval * handsMul(this.world.upgrades[Up.Hands]) * (frenzy ? 0.5 : overdrive ? 0.67 : 1);
    if (g.next < now - interval) g.next = now - interval;
    let shots = 0;
    while (g.next <= now && shots < 4) {
      if (g.ammo[g.id] <= 0) {
        this.audio.play("empty");
        g.latch = true;
        this.reload(now);
        return;
      }
      if (!frenzy && !overdrive) g.ammo[g.id]--;
      g.next += interval;
      g.latch = true;
      this.shoot(w, now);
      shots++;
      if (!w.auto) break;
    }
    if (g.ammo[g.id] <= 0) this.reload(now);
  }

  /** Fire one round (or one load of pellets) of `w`, plus the extra rounds of split shot. */
  private shoot(w: Weapon, now: number): void {
    const m = this.me;
    const g = this.gun;
    const eye = this.eye();
    const f = this.forward();
    const moving = m.speed > 1 ? 1.6 : 1;
    const air = m.grounded ? 1 : 2.2;
    const spread = w.spread * moving * air;
    const muzzle = this.view.muzzle();
    const dirs: { x: number; y: number; z: number; len: number }[] = [];
    const hits = new Map<number, Strike>();
    const rounds = 1 + this.world.upgrades[Up.Split];

    for (let r = 0; r < rounds; r++) {
      // Extra rounds fan out to the sides: right, left, further right, further left.
      const fan = r === 0 ? 0 : Math.ceil(r / 2) * (r % 2 ? 1 : -1) * 0.055;
      const fr = fan ? turn(f, fan) : f;
      for (let p = 0; p < w.pellets; p++) {
        const d = jitter(fr, spread);
        if (w.fire === Kind.Grenade) {
          dirs.push({ ...d, len: 0 });
          this.grenades.push({ x: eye[0] + d.x * 0.7, y: eye[1] + d.y * 0.7 - 0.1, z: eye[2] + d.z * 0.7, vx: d.x * 30, vy: d.y * 30 + 1.5, vz: d.z * 30, t: now, mine: true, weapon: w.id });
          continue;
        }
        const wall = rayObstacles(eye[0], eye[1], eye[2], d.x, d.y, d.z, w.range);
        const struck = this.rayZombies(eye, d, wall);
        let len = wall;
        let pierced = 0;
        for (const s of struck) {
          const falloff = s.t > w.range * 0.5 ? 1 - 0.5 * ((s.t - w.range * 0.5) / (w.range * 0.5)) : 1;
          const head = s.head && w.fire !== Kind.Flame;
          this.strike(hits, s.z, w.damage * (head ? 2 : 1) * falloff, head ? HFlag.Head : 0, eye[0] + d.x * s.t, eye[1] + d.y * s.t, eye[2] + d.z * s.t);
          if (++pierced >= w.pierce) {
            len = s.t;
            break;
          }
        }
        dirs.push({ ...d, len });
        if (w.fire === Kind.Flame) continue;
        this.view.tracer(muzzle, [eye[0] + d.x * len, eye[1] + d.y * len, eye[2] + d.z * len], w);
        if (len === wall && wall < w.range) this.view.dust(eye[0] + d.x * wall, eye[1] + d.y * wall, eye[2] + d.z * wall);
      }
      if (w.fire === Kind.Flame) this.view.flame(muzzle, fr, w.range, true);
    }

    this.view.shotFx(w);
    // Chain lightning jumps on from everything the shot struck (flames only now and then).
    if (this.world.upgrades[Up.Chain] && hits.size && (w.fire !== Kind.Flame || Math.random() < 0.2)) this.chain(hits);

    this.net.send(encodeShot({ weapon: w.id, t0: now, ox: eye[0], oy: eye[1], oz: eye[2], dirs: dirs.slice(0, 24) }));
    this.report(hits, w, now);
    g.kick = Math.min(1.4, g.kick + 0.4 + w.recoil * 6);
    g.flash = 1;
    m.pitch = Math.min(1.45, m.pitch + w.recoil * (0.6 + Math.random() * 0.4));
    m.yaw += (Math.random() - 0.5) * w.recoil * 0.5;
    this.shake = Math.min(1, this.shake + w.recoil * 1.5);
    this.audio.play(w.sound as Sfx, 0.9);
  }

  /**
   * Add `base` damage (before team upgrades) to zombie `z` in `hits`, rolling
   * for a crit. Insta-kill turns any hit into a killing one.
   */
  private strike(hits: Map<number, Strike>, z: ZView, base: number, flags: number, x: number, y: number, zz: number): void {
    const up = this.world.upgrades;
    let dmg = base * damageMul(up[Up.Damage]) * ashMul(this.world.ash) * this.roleDamage();
    if (Math.random() < critChance(up[Up.Crit])) {
      dmg *= 4;
      flags |= HFlag.Crit;
    }
    if (this.buff(2) > 0) dmg = Math.max(dmg, (ZOMBIES[z.kind]?.hp(Math.max(1, this.world.wave)) ?? 1e9) * 4);
    const prev = hits.get(z.id);
    if (prev) {
      prev.damage += dmg;
      prev.flags |= flags;
    } else hits.set(z.id, { zv: z, damage: dmg, flags, x, y, z: zz });
  }

  /** Chain lightning: each struck zombie arcs on to its nearest neighbours, one hop at a time. */
  private chain(hits: Map<number, Strike>): void {
    const hops = this.world.upgrades[Up.Chain];
    const segs: number[][] = [];
    const struck = new Set(hits.keys());
    for (const h of [...hits.values()].slice(0, 6)) {
      let from = h.zv;
      let fy = h.y;
      let dmg = h.damage * 0.5;
      for (let i = 0; i < hops; i++) {
        let best: ZView | null = null;
        let bd = CHAIN_RANGE;
        for (const z of this.zviews.values()) {
          if (z.dying || struck.has(z.id)) continue;
          const d = Math.hypot(z.x - from.x, z.z - from.z);
          if (d < bd) {
            bd = d;
            best = z;
          }
        }
        if (!best) break;
        struck.add(best.id);
        const by = 1.25 * (ZOMBIES[best.kind]?.size ?? 1);
        segs.push([from.x, fy, from.z, best.x, by, best.z]);
        // Chained damage is scaled already; strike() would scale it again.
        const prev = hits.get(best.id);
        if (prev) prev.damage += dmg;
        else hits.set(best.id, { zv: best, damage: dmg, flags: HFlag.Chain, x: best.x, y: by, z: best.z });
        from = best;
        fy = by;
        dmg *= 0.85;
      }
    }
    if (!segs.length) return;
    this.view.arcs(segs);
    this.net.send(encodeArc({ segs: segs.slice(0, 40) }));
    this.audio.play("rail", 0.35);
  }

  /** Report a shot's hits to the host and show them here. */
  private report(hits: Map<number, Strike>, w: Weapon, now: number): void {
    let anyHead = false;
    let anyCrit = false;
    const insta = this.buff(2) > 0;
    for (const [zid, h] of hits) {
      const hit = { zid, weapon: w.id, damage: Math.round(h.damage), flags: h.flags, x: h.x, y: h.y, z: h.z };
      this.net.send(encodeHit(hit));
      if (this.director) this.director.hit(zid, hit.damage, (h.flags & HFlag.Head) !== 0, this.net.id, w.id);
      h.zv.flash = 1;
      const crit = (h.flags & HFlag.Crit) !== 0;
      const head = (h.flags & HFlag.Head) !== 0;
      // Plates turn body hits into sparks.
      const plated = !head && (ZOMBIES[h.zv.kind]?.armour ?? 1) < 1;
      const dealt = armoured(h.zv.kind, hit.damage, head);
      if (plated) {
        this.view.splash(h.x, h.y, h.z, 2);
        this.view.light(h.x, h.y, h.z, "#ffd27a", 3, 80);
        if (now - this.sfxAt.clank > 60) {
          this.sfxAt.clank = now;
          this.audio.play("clank", 0.5);
        }
      } else this.view.splash(h.x, h.y, h.z, w.fire === Kind.Flame ? 2 : crit ? 14 : 8);
      if (w.fire !== Kind.Flame || crit || Math.random() < 0.25) {
        const text = insta ? "✕" : crit ? `${fmt(dealt)}!` : fmt(dealt);
        const color = insta ? POWERS[Power.Insta].color : plated ? "#9aa3b0" : crit ? "#ff6b5a" : head ? "#ffd36b" : h.flags & HFlag.Chain ? "#9fd8ff" : "#f4ead8";
        this.view.floater(h.x, h.y + 0.3, h.z, text, color, crit);
      }
      anyHead ||= head;
      anyCrit ||= crit;
    }
    if (hits.size) {
      if (now - this.hitMark.t > 60 || !this.hitMark.kill) this.hitMark = { t: now, head: anyHead || anyCrit, kill: false };
      this.audio.play(anyHead || anyCrit ? "head" : "hit", w.fire === Kind.Flame ? 0.3 : 0.9);
    }
  }

  /** Walk over a power-up to grab it for the team. The host decides who got it. */
  private grabPickups(now: number): void {
    for (const p of this.world.pickups) {
      if (Math.hypot(p.x - this.me.x, p.z - this.me.z) > 1.5) continue;
      if (now - (this.picking.get(p.id) ?? 0) < 800) continue;
      this.picking.set(p.id, now);
      if (this.director) this.director.pick(p.id, this.net.id, this.ctx.name);
      else this.net.send(encodePick(p.id), { to: this.net.host });
    }
    if (this.picking.size > 20) this.picking.clear();
  }

  /** Zombies along a ray, nearest first, up to distance `max`. */
  rayZombies(o: [number, number, number], d: { x: number; y: number; z: number }, max: number): { z: ZView; t: number; head: boolean }[] {
    const out: { z: ZView; t: number; head: boolean }[] = [];
    for (const z of this.zviews.values()) {
      if (z.dying) continue;
      const def = ZOMBIES[z.kind];
      if (!def) continue;
      // Cheap reject: distance from the ray to the zombie's middle.
      const cx = z.x - o[0];
      const cy = def.size - o[1];
      const cz = z.z - o[2];
      const along = cx * d.x + cy * d.y + cz * d.z;
      if (along < 0 || along > max + 3) continue;
      const px = cx - d.x * along;
      const py = cy - d.y * along;
      const pz = cz - d.z * along;
      if (px * px + py * py + pz * pz > 5 * def.size * def.size) continue;
      let best = Infinity;
      let head = false;
      for (const s of hitSpheres(z.kind, z.x, z.z, z.yaw, zombieHeight(z.id))) {
        const t = raySphere(o, d, s.x, s.y + this.riseOffset(z), s.z, s.r * 1.08);
        if (t < best) {
          best = t;
          head = s.head;
        }
      }
      if (best < max) out.push({ z, t: best, head });
    }
    return out.sort((a, b) => a.t - b.t);
  }

  /** Zombies climb out of the earth when they appear. */
  riseOffset(z: ZView): number {
    const age = this.net.now() - z.seen;
    if (age >= 1300) return 0;
    return -1.9 * (ZOMBIES[z.kind]?.size ?? 1) * (1 - age / 1300) ** 2;
  }

  private onRemoteShot(from: number, s: { weapon: number; t0: number; ox: number; oy: number; oz: number; dirs: { x: number; y: number; z: number; len: number }[] }): void {
    const w = WEAPONS[s.weapon];
    if (!w) return;
    const r = this.survivors.get(from);
    if (r) r.muzzle = 1;
    const vol = this.volumeAt(s.ox, s.oz);
    this.audio.play(w.sound as Sfx, vol * 0.7);
    if (!s.dirs.length) return;
    const d0 = s.dirs[0];
    // Tracers start at the remote gun, a little right of and below the eye.
    const rx = -d0.z;
    const rz = d0.x;
    const rl = Math.hypot(rx, rz) || 1;
    const start: [number, number, number] = [s.ox + (rx / rl) * 0.25 + d0.x * 0.6, s.oy - 0.25 + d0.y * 0.6, s.oz + (rz / rl) * 0.25 + d0.z * 0.6];
    this.view.light(start[0], start[1], start[2], w.tracer, 6, 70);
    if (w.fire === Kind.Flame) {
      this.view.flame(start, [d0.x, d0.y, d0.z], w.range, false);
      return;
    }
    if (w.fire === Kind.Grenade) {
      for (const d of s.dirs) {
        this.grenades.push({ x: s.ox + d.x * 0.7, y: s.oy + d.y * 0.7 - 0.1, z: s.oz + d.z * 0.7, vx: d.x * 30, vy: d.y * 30 + 1.5, vz: d.z * 30, t: s.t0, mine: false, weapon: w.id });
      }
      return;
    }
    for (const d of s.dirs) this.view.tracer(start, [s.ox + d.x * d.len, s.oy + d.y * d.len, s.oz + d.z * d.len], w);
  }

  private updateGrenades(dt: number, now: number): void {
    for (let i = this.grenades.length - 1; i >= 0; i--) {
      const g = this.grenades[i];
      let boom = now - g.t > 5000;
      const steps = 3;
      for (let s = 0; s < steps && !boom; s++) {
        const h = dt / steps;
        g.vy -= 12 * h;
        g.x += g.vx * h;
        g.y += g.vy * h;
        g.z += g.vz * h;
        if (g.y <= 0.05 || insideObstacle(g.x, g.y, g.z)) boom = true;
        else {
          for (const z of this.zviews.values()) {
            if (z.dying) continue;
            const def = ZOMBIES[z.kind];
            const dx = g.x - z.x;
            const dz = g.z - z.z;
            if (dx * dx + dz * dz < (def.r + 0.25) ** 2 && g.y < 2 * def.size) {
              boom = true;
              break;
            }
          }
        }
      }
      this.view.smoke(g.x, g.y, g.z);
      if (!boom) continue;
      this.grenades.splice(i, 1);
      this.explode(g.x, Math.max(0.1, g.y), g.z, this.volumeAt(g.x, g.z));
      if (!g.mine) continue;
      const w = WEAPONS[g.weapon];
      const blast = w.blast ?? 5;
      const hits = new Map<number, Strike>();
      for (const z of this.zviews.values()) {
        if (z.dying) continue;
        const d = Math.hypot(z.x - g.x, z.z - g.z);
        if (d > blast + ZOMBIES[z.kind].r) continue;
        this.strike(hits, z, w.damage * (1 - (0.6 * Math.min(d, blast)) / blast), 0, z.x, 1, z.z);
      }
      if (this.world.upgrades[Up.Chain] && hits.size) this.chain(hits);
      this.report(hits, w, now);
    }
  }

  explode(x: number, y: number, z: number, vol: number): void {
    this.view.explosion(x, y, z);
    this.audio.play("boom", vol);
    const d = Math.hypot(x - this.me.x, z - this.me.z);
    this.shake = Math.min(1, this.shake + Math.max(0, 1 - d / 30) * 0.8);
  }

  private updateShells(now: number): void {
    for (let i = this.shells.length - 1; i >= 0; i--) {
      const s = this.shells[i];
      if (!s.whistled && now > s.t - 1100) {
        s.whistled = true;
        this.audio.play("whistle", Math.max(0.3, this.volumeAt(s.x, s.z)));
      }
      if (now >= s.t) {
        this.shells.splice(i, 1);
        this.explode(s.x, 0.2, s.z, this.volumeAt(s.x, s.z));
        this.view.decal(s.x, s.z, 2, 3.2);
      }
    }
  }

  // ---- zombies as seen here -----------------------------------------------------------

  private syncFromDirector(now: number): void {
    const d = this.director!;
    const live = new Set<number>();
    for (const z of d.zombies) {
      live.add(z.id);
      this.upsertZombie(z.id, z.kind, z.x, z.z, z.yaw, z.hp / z.maxHp, z.swingAt > 0 || now - z.lastSwing < 250, now);
    }
    this.pruneZombies(live, now);
    this.applyWorld({
      run: d.run, phase: d.phase, wave: d.wave, phaseEnd: d.phaseEnd, pool: d.pool, left: d.toSpawn + d.zombies.length,
      total: d.total, ash: d.ash, won: d.won, buffs: d.buffs, upgrades: d.upgrades, gates: d.gates, best: d.best,
      gear: d.gear.map((g) => ({ id: g.id, kind: g.kind, owner: g.owner, x: g.x, z: g.z, left: (g.until - now) / 1000 })), pickups: d.pickups,
    });
  }

  private interpolate(now: number): void {
    const snaps = this.snaps;
    if (!snaps.length) return;
    const t = now - ZOMBIE_DELAY;
    let i = snaps.length - 1;
    while (i > 0 && snaps[i].t > t) i--;
    const a = snaps[i];
    const b = snaps[Math.min(i + 1, snaps.length - 1)];
    const k = b.t > a.t ? Math.max(0, Math.min(1, (t - a.t) / (b.t - a.t))) : 1;
    const live = new Set<number>();
    for (const zb of b.zombies) {
      const za = a.map.get(zb.id) ?? zb;
      live.add(zb.id);
      let dy = zb.yaw - za.yaw;
      dy = Math.atan2(Math.sin(dy), Math.cos(dy));
      this.upsertZombie(zb.id, zb.kind, za.x + (zb.x - za.x) * k, za.z + (zb.z - za.z) * k, za.yaw + dy * k, zb.hp, zb.attacking, now);
    }
    // Zombies still alive in the older snapshot also stay until the newer one is reached.
    if (a !== b) for (const za of a.zombies) live.add(za.id);
    this.pruneZombies(live, now);
  }

  private upsertZombie(id: number, kind: number, x: number, z: number, yaw: number, hp: number, attacking: boolean, now: number): void {
    let v = this.zviews.get(id);
    if (!v) {
      if (this.recentlyDead.has(id)) return;
      v = { id, kind, x, z, yaw, hp, attacking, attack: 0, phase: Math.random() * 6, seen: now, dying: 0, flash: 0 };
      if (now - this.syncedAt < 2500) {
        // Already up when we arrived.
        v.seen = now - 5000;
      } else if (Math.hypot(x - this.me.x, z - this.me.z) < 60) {
        // A burrower breaking out of the ground nearby.
        this.view.dust(x, 0.2, z);
        this.view.burstInk(x, z, 0.5);
        this.view.decal(x, z, 2, 1.6);
        if (now - this.sfxAt.burrow > 400) {
          this.sfxAt.burrow = now;
          this.audio.play("groan", 0.5 + 0.5 * this.volumeAt(x, z));
        }
      }
      this.zviews.set(id, v);
      this.introduce(kind);
    }
    if (v.dying) return;
    const moved = Math.hypot(x - v.x, z - v.z);
    v.phase += moved * (kind === ZKind.Runner ? 2.3 : kind === ZKind.Crawler ? 3.2 : 1.9) / (ZOMBIES[kind]?.size ?? 1);
    v.x = x;
    v.z = z;
    v.yaw = yaw;
    v.hp = hp;
    v.kind = kind;
    v.attacking = attacking;
  }

  private pruneZombies(live: Set<number>, now: number): void {
    for (const [id, v] of this.zviews) {
      if (v.dying) {
        if (now - v.dying > 2600) this.zviews.delete(id);
      } else if (!live.has(id)) this.zviews.delete(id);
    }
    for (const [id, t] of this.recentlyDead) if (now - t > 4000) this.recentlyDead.delete(id);
  }

  private updateSurvivors(now: number, dt: number): void {
    const t = now - INTERP_DELAY;
    for (const r of this.survivors.values()) {
      r.muzzle = Math.max(0, r.muzzle - dt * 12);
      const b = r.buf;
      if (!b.length) continue;
      let i = b.length - 1;
      while (i > 0 && b[i - 1].t > t) i--;
      let s: StateMsg;
      const px = r.x;
      const pz = r.z;
      if (t >= b[b.length - 1].t || i === 0) {
        s = t >= b[b.length - 1].t ? b[b.length - 1] : b[0];
        Object.assign(r, { x: s.x, y: s.y, z: s.z, yaw: s.yaw, pitch: s.pitch });
      } else {
        const s0 = b[i - 1];
        const s1 = b[i];
        const k = (t - s0.t) / (s1.t - s0.t);
        let dy = s1.yaw - s0.yaw;
        dy = Math.atan2(Math.sin(dy), Math.cos(dy));
        const jump = Math.hypot(s1.x - s0.x, s1.z - s0.z) > 8;
        r.x = jump ? s1.x : s0.x + (s1.x - s0.x) * k;
        r.y = s0.y + (s1.y - s0.y) * k;
        r.z = jump ? s1.z : s0.z + (s1.z - s0.z) * k;
        r.yaw = s0.yaw + dy * k;
        r.pitch = s0.pitch + (s1.pitch - s0.pitch) * k;
      }
      r.phase += Math.hypot(r.x - px, r.z - pz) * 1.7;
      while (b.length > 2 && b[1].t < t - 500) b.shift();
    }
  }

  volumeAt(x: number, z: number): number {
    const d = Math.hypot(x - this.me.x, z - this.me.z);
    return Math.max(0, 1 - d / 90);
  }

  // ---- frame ------------------------------------------------------------------------

  private frame = (ts: number): void => {
    if (this.stopped) return;
    this.raf = requestAnimationFrame(this.frame);
    const perf = this.ctx.perf;
    perf.begin();
    const dt = Math.min(0.05, this.lastFrame ? (ts - this.lastFrame) / 1000 : 0.016);
    this.lastFrame = ts;
    const now = this.net.now();
    if (this.director) {
      this.director.tick(now, dt);
      this.syncFromDirector(now);
    } else this.interpolate(now);
    // The host runs the whole horde, so this phase is what separates host from guest.
    perf.mark(this.director ? "horde" : "interp");
    this.updateMe(dt, now);
    this.updateFocus();
    if (this.focus?.hold && this.keys.has("KeyE") && !this.typing && now - this.repairAt > (this.role === Role.Engineer ? 128 : 320) && this.focus.prompt()?.ok) this.focus.act();
    this.updateSurvivors(now, dt);
    this.updateGrenades(dt, now);
    this.updateShells(now);
    this.audio.ambient(dt, this.world.phase === Phase.Wave, Math.hypot(this.me.x, this.me.z));
    for (const z of this.zviews.values()) {
      z.flash = Math.max(0, z.flash - dt * 7);
      z.attack += ((z.attacking ? 1 : 0) - z.attack) * Math.min(1, dt * 10);
    }
    if (now > this.groanAt) {
      this.groanAt = now + 900 + Math.random() * 2200;
      let near: ZView | null = null;
      let best = 30;
      for (const z of this.zviews.values()) {
        const d = Math.hypot(z.x - this.me.x, z.z - this.me.z);
        if (!z.dying && d < best && Math.random() < 0.5) {
          best = d;
          near = z;
        }
      }
      if (near) this.audio.play(VOICE[near.kind] ?? "groan", 0.25 + 0.75 * (1 - best / 30));
    }
    // Screamers are heard from far off.
    if (now > this.screamAt) {
      this.screamAt = now + 2200 + Math.random() * 1600;
      let best = 70;
      let loud: ZView | null = null;
      for (const z of this.zviews.values()) {
        if (z.kind !== ZKind.Screamer || z.dying) continue;
        const d = Math.hypot(z.x - this.me.x, z.z - this.me.z);
        if (d < best) {
          best = d;
          loud = z;
        }
      }
      if (loud) this.audio.play("scream", 0.3 + 0.7 * (1 - best / 70));
    }
    this.breathe(now, dt);
    if (this.synced && now - this.lastSend >= SEND_INTERVAL) this.sendState(now);
    this.shownPool += (this.world.pool - this.shownPool) * Math.min(1, dt * 8);
    if (Math.abs(this.world.pool - this.shownPool) < 1) this.shownPool = this.world.pool;
    this.shownTotal += (this.world.total - this.shownTotal) * Math.min(1, dt * 6);
    if (Math.abs(this.world.total - this.shownTotal) < 1) this.shownTotal = this.world.total;
    this.gun.kick *= Math.pow(0.0008, dt);
    this.gun.flash = Math.max(0, this.gun.flash - dt * 14);
    this.shake *= Math.pow(0.02, dt);
    this.hurt = Math.max(0, this.hurt - dt * 1.4);
    perf.mark("update");
    this.view.draw(now, dt);
    perf.mark("render");
    this.hud.update(now);
    perf.mark("hud");
  };

  private backgroundTick(): void {
    const now = this.net.now();
    if (!document.hidden) {
      this.lastBg = now;
      return;
    }
    if (!this.director) return;
    this.ctx.perf.begin();
    let left = Math.min(2, (now - (this.lastBg || now)) / 1000);
    this.lastBg = now;
    while (left > 0) {
      const dt = Math.min(0.05, left);
      left -= dt;
      this.director.tick(now, dt);
    }
    this.syncFromDirector(now);
    if (now - this.lastSend >= SEND_INTERVAL) this.sendState(now);
    this.ctx.perf.mark("background");
  }

  // ---- input ----------------------------------------------------------------------

  requestLock(): void {
    const c = this.view.canvas;
    try {
      const p = c.requestPointerLock() as unknown;
      if (p instanceof Promise) p.catch(() => undefined);
    } catch {
      // Not allowed right now (no user gesture).
    }
  }

  /** Open a station's panel, or close it with null. */
  openPanel(id: Station | null): void {
    this.panel = id;
    this.trigger = false;
    this.hud.showPanel(id);
    if (id !== null && document.pointerLockElement) document.exitPointerLock();
    if (id === null) this.requestLock();
  }

  setSens(v: number): void {
    this.sens = v;
    try {
      localStorage.setItem("horde.sens", String(v));
    } catch {
      // ignore
    }
  }

  private bindInput(): void {
    const canvas = this.view.canvas;
    const onKey = (e: KeyboardEvent, down: boolean) => {
      if (this.typing || e.target instanceof HTMLInputElement) return;
      if (!down) {
        this.keys.delete(e.code);
        return;
      }
      this.audio.unlock();
      if (e.code === "Enter") {
        e.preventDefault();
        this.trigger = false;
        this.hud.openChat();
        return;
      }
      if (e.repeat) return;
      const now = this.net.now();
      if (e.code === "KeyE") this.interact();
      else if (e.code === "KeyF") this.useAbility(now);
      else if (e.code === "Escape" && this.shopOpen) this.openPanel(null);
      else if (e.code === "KeyR") this.reload(now);
      else if (e.code === "KeyQ") this.equip(this.gun.last, now);
      else if (e.code === "KeyM") this.audio.toggle();
      else if (e.code === "KeyH") this.hud.toggleHelp();
      else if (/^Digit[1-9]$/.test(e.code)) {
        this.equip(Number(e.code.slice(5)) - 1, now);
      }
      if (e.code === "Space") e.preventDefault();
      this.keys.add(e.code);
    };
    const kd = (e: KeyboardEvent) => onKey(e, true);
    const ku = (e: KeyboardEvent) => onKey(e, false);
    const mm = (e: MouseEvent) => {
      if (!this.locked || !this.me.alive) return;
      this.me.yaw += e.movementX * this.sens;
      this.me.pitch = Math.max(-1.45, Math.min(1.45, this.me.pitch - e.movementY * this.sens));
    };
    const md = (e: MouseEvent) => {
      this.audio.unlock();
      if (!this.locked) {
        if (!this.shopOpen && !this.typing) this.requestLock();
        return;
      }
      if (e.button === 0) this.trigger = true;
      if (e.button === 2) this.reload(this.net.now());
    };
    const mu = (e: MouseEvent) => {
      if (e.button === 0) this.trigger = false;
    };
    const wheel = (e: WheelEvent) => {
      if (!this.locked) return;
      this.cycle(e.deltaY > 0 ? 1 : -1, this.net.now());
    };
    const lockChange = () => {
      this.locked = document.pointerLockElement === canvas;
      if (!this.locked) {
        this.trigger = false;
        this.keys.clear();
      }
    };
    const blur = () => {
      this.keys.clear();
      this.trigger = false;
    };
    const ctxMenu = (e: Event) => e.preventDefault();
    window.addEventListener("keydown", kd);
    window.addEventListener("keyup", ku);
    window.addEventListener("mousemove", mm);
    canvas.addEventListener("mousedown", md);
    window.addEventListener("mouseup", mu);
    canvas.addEventListener("wheel", wheel, { passive: true });
    document.addEventListener("pointerlockchange", lockChange);
    window.addEventListener("blur", blur);
    canvas.addEventListener("contextmenu", ctxMenu);
    this.unsubs.push(() => {
      window.removeEventListener("keydown", kd);
      window.removeEventListener("keyup", ku);
      window.removeEventListener("mousemove", mm);
      canvas.removeEventListener("mousedown", md);
      window.removeEventListener("mouseup", mu);
      canvas.removeEventListener("wheel", wheel);
      document.removeEventListener("pointerlockchange", lockChange);
      window.removeEventListener("blur", blur);
      canvas.removeEventListener("contextmenu", ctxMenu);
    });
  }
}

/** A direction near `f`, spread by up to `s` radians. */
function jitter(f: [number, number, number], s: number): { x: number; y: number; z: number } {
  if (!s) return { x: f[0], y: f[1], z: f[2] };
  // Two axes perpendicular to f.
  let ux = -f[2];
  let uz = f[0];
  const ul = Math.hypot(ux, uz) || 1;
  ux /= ul;
  uz /= ul;
  const vx = f[1] * uz;
  const vy = f[2] * ux - f[0] * uz;
  const vz = -f[1] * ux;
  const a = Math.random() * Math.PI * 2;
  const r = Math.sqrt(Math.random()) * s;
  const x = f[0] + (ux * Math.cos(a) + vx * Math.sin(a)) * r;
  const y = f[1] + vy * Math.sin(a) * r;
  const z = f[2] + (uz * Math.cos(a) + vz * Math.sin(a)) * r;
  const l = Math.hypot(x, y, z);
  return { x: x / l, y: y / l, z: z / l };
}

/** `f` turned by `a` radians about the vertical axis. */
function turn(f: [number, number, number], a: number): [number, number, number] {
  const c = Math.cos(a);
  const s = Math.sin(a);
  return [f[0] * c - f[2] * s, f[1], f[0] * s + f[2] * c];
}

function raySphere(o: [number, number, number], d: { x: number; y: number; z: number }, cx: number, cy: number, cz: number, r: number): number {
  const ox = o[0] - cx;
  const oy = o[1] - cy;
  const oz = o[2] - cz;
  const b = ox * d.x + oy * d.y + oz * d.z;
  const c = ox * ox + oy * oy + oz * oz - r * r;
  const disc = b * b - c;
  if (disc < 0) return Infinity;
  const t = -b - Math.sqrt(disc);
  return t >= 0 ? t : Infinity;
}

/** The station that sells an item. */
function stationOf(item: number): Station {
  if (item < WEAPONS.length) return Station.Armory;
  if (SUPPLIES.some((s) => s.id === item)) return Station.Supply;
  return Station.Bench;
}

function roman(n: number): string {
  return ["", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X"][n] ?? String(n);
}

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
