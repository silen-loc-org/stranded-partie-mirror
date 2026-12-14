// Pale Horde's message formats on top of the relay. The first payload byte is the type.
//
// Live only: player STATE (20 Hz), SHOT, HIT, ARC, the host's world SNAP (12 Hz),
// KILL, ATTACK, BUY, BOUGHT, DOWN, MORTAR, BLAST, SENTRY, PICK, PICKED and SURGE.
// Persisted (room history): CHAT, WIPE (the end of a stand) and WIN.
// Money and kill counts grow exponentially, so they travel as f64.

import { Reader, Writer } from "../../bin";

export const enum Msg {
  State = 1,
  Shot = 2,
  Hit = 3,
  Snap = 4,
  Kill = 5,
  Attack = 6,
  Buy = 7,
  Bought = 8,
  Chat = 9,
  Wipe = 10,
  Down = 11,
  Mortar = 12,
  Arc = 13,
  Blast = 14,
  Sentry = 15,
  Pick = 16,
  Picked = 17,
  Win = 18,
  Surge = 19,
  /** Someone wound the clock: start the next wave. */
  Next = 20,
  Repair = 21,
  Spit = 22,
  Role = 23,
  Place = 24,
  Zap = 25,
}

export const enum PFlag {
  Alive = 1,
  Firing = 2,
  Reloading = 4,
}

export const enum HFlag {
  Head = 1,
  Crit = 2,
  Chain = 4,
}

export const enum Phase {
  Break = 0,
  Wave = 1,
  Over = 2,
}

/** Killer id for kills nobody pulled a trigger for (sentries, blasts). */
export const NOBODY = 0;

export interface StateMsg {
  t: number;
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
  /** The player's role (see `Role` in data.ts). */
  role: number;
}

export interface ShotMsg {
  weapon: number;
  t0: number;
  ox: number;
  oy: number;
  oz: number;
  /** One direction and travelled length per pellet. */
  dirs: { x: number; y: number; z: number; len: number }[];
}

export interface HitMsg {
  zid: number;
  weapon: number;
  damage: number;
  flags: number;
  x: number;
  y: number;
  z: number;
}

export interface ZSnap {
  id: number;
  kind: number;
  x: number;
  z: number;
  yaw: number;
  hp: number;
  attacking: boolean;
}

export interface PickupSnap {
  id: number;
  kind: number;
  x: number;
  z: number;
}

export interface GearSnap {
  id: number;
  kind: number;
  owner: number;
  x: number;
  z: number;
  /** Seconds it has left. */
  left: number;
}

export interface SnapMsg {
  t: number;
  run: number;
  phase: Phase;
  wave: number;
  phaseEnd: number;
  pool: number;
  left: number;
  /** Zombies the room has put down, all stands together. */
  total: number;
  ash: number;
  won: boolean;
  /** Power-up end times: double cash, frenzy, insta-kill. */
  buffs: [number, number, number];
  upgrades: number[];
  /** Barricade health per gate, 0..1. */
  gates: number[];
  /** Waves held in the room's best stand (opens roles). */
  best: number;
  /** Totems and machines standing. */
  gear: GearSnap[];
  pickups: PickupSnap[];
  zombies: ZSnap[];
}

export interface KillMsg {
  zid: number;
  killer: number;
  reward: number;
  /** How many zombies this body counted for. */
  worth: number;
  head: boolean;
  weapon: number;
  combo: number;
  x: number;
  z: number;
}

export interface AttackMsg {
  zid: number;
  target: number;
  damage: number;
}

export interface BuyMsg {
  item: number;
  uid: string;
  name: string;
}

export interface BoughtMsg {
  item: number;
  buyer: number;
  cost: number;
  pool: number;
  level: number;
  name: string;
  uid: string;
}

export interface ChatMsg {
  uid: string;
  name: string;
  text: string;
}

export interface WipeMsg {
  wave: number;
  kills: number;
  ash: number;
  names: string;
}

export interface DownMsg {
  uid: string;
  name: string;
}

export interface MortarMsg {
  x: number;
  z: number;
  t: number;
  owner: number;
}

export interface ArcMsg {
  /** Segments as [ax, ay, az, bx, by, bz]. */
  segs: number[][];
}

export interface BlastMsg {
  x: number;
  z: number;
  r: number;
}

export interface SentryMsg {
  i: number;
  x: number;
  y: number;
  z: number;
}

export interface PickedMsg {
  kind: number;
  by: number;
  amount: number;
  name: string;
  x: number;
  z: number;
}

export interface WinMsg {
  total: number;
  names: string;
}

export type Decoded =
  | { type: Msg.State; m: StateMsg }
  | { type: Msg.Shot; m: ShotMsg }
  | { type: Msg.Hit; m: HitMsg }
  | { type: Msg.Snap; m: SnapMsg }
  | { type: Msg.Kill; m: KillMsg }
  | { type: Msg.Attack; m: AttackMsg }
  | { type: Msg.Buy; m: BuyMsg }
  | { type: Msg.Bought; m: BoughtMsg }
  | { type: Msg.Chat; m: ChatMsg }
  | { type: Msg.Wipe; m: WipeMsg }
  | { type: Msg.Down; m: DownMsg }
  | { type: Msg.Mortar; m: MortarMsg }
  | { type: Msg.Arc; m: ArcMsg }
  | { type: Msg.Blast; m: BlastMsg }
  | { type: Msg.Sentry; m: SentryMsg }
  | { type: Msg.Pick; m: { id: number } }
  | { type: Msg.Picked; m: PickedMsg }
  | { type: Msg.Win; m: WinMsg }
  | { type: Msg.Surge; m: { n: number } }
  | { type: Msg.Next; m: NextMsg }
  | { type: Msg.Repair; m: RepairMsg }
  | { type: Msg.Spit; m: SpitMsg }
  | { type: Msg.Role; m: RoleMsg }
  | { type: Msg.Place; m: PlaceMsg }
  | { type: Msg.Zap; m: ArcMsg };

const TAU = Math.PI * 2;
const q16 = (v: number) => Math.max(-32767, Math.min(32767, Math.round(v * 40))) & 0xffff;
const s16 = (v: number) => (v > 32767 ? v - 65536 : v) / 40;

export function encodeState(s: StateMsg): Uint8Array {
  return new Writer(52).u8(Msg.State).f64(s.t).f32(s.x).f32(s.y).f32(s.z).f32(s.yaw).f32(s.pitch)
    .u16(Math.max(0, Math.ceil(s.hp))).u16(s.maxHp).u8(s.weapon).u8(s.flags).f64(s.kills).u8(s.role).bytes();
}

export function encodeShot(s: ShotMsg): Uint8Array {
  const w = new Writer(32 + s.dirs.length * 16).u8(Msg.Shot).u8(s.weapon).f64(s.t0).f32(s.ox).f32(s.oy).f32(s.oz).u8(s.dirs.length);
  for (const d of s.dirs) w.f32(d.x).f32(d.y).f32(d.z).f32(d.len);
  return w.bytes();
}

export function encodeHit(h: HitMsg): Uint8Array {
  return new Writer(28).u8(Msg.Hit).u16(h.zid).u8(h.weapon).f64(h.damage).u8(h.flags).f32(h.x).f32(h.y).f32(h.z).bytes();
}

export function encodeSnap(s: SnapMsg): Uint8Array {
  const w = new Writer(128 + s.zombies.length * 10 + s.pickups.length * 7)
    .u8(Msg.Snap).f64(s.t).u16(s.run).u8(s.phase).u16(s.wave).f64(s.phaseEnd).f64(Math.max(0, s.pool)).u16(s.left)
    .f64(s.total).u16(s.ash).u8(s.won ? 1 : 0).f64(s.buffs[0]).f64(s.buffs[1]).f64(s.buffs[2])
    .u8(s.upgrades.length);
  s.upgrades.forEach((u) => w.u8(u));
  w.u8(s.gates.length);
  // A barricade with any health left never rounds down to broken.
  s.gates.forEach((g) => w.u8(g <= 0 ? 0 : Math.max(1, Math.round(Math.min(1, g) * 255))));
  w.u16(s.best).u8(s.gear.length);
  for (const g of s.gear) w.u8(g.id).u8(g.kind).u16(g.owner).u16(q16(g.x)).u16(q16(g.z)).u8(Math.max(0, Math.min(255, Math.ceil(g.left))));
  w.u8(s.pickups.length);
  for (const p of s.pickups) w.u16(p.id).u8(p.kind).u16(q16(p.x)).u16(q16(p.z));
  w.u16(s.zombies.length);
  for (const z of s.zombies) {
    const yaw = Math.round((((z.yaw % TAU) + TAU) % TAU) / TAU * 256) & 255;
    w.u16(z.id).u8(z.kind).u16(q16(z.x)).u16(q16(z.z)).u8(yaw).u8(Math.round(Math.max(0, Math.min(1, z.hp)) * 255)).u8(z.attacking ? 1 : 0);
  }
  return w.bytes();
}

export function encodeKill(k: KillMsg): Uint8Array {
  return new Writer(40).u8(Msg.Kill).u16(k.zid).u16(k.killer).f64(k.reward).f64(k.worth).u8(k.head ? 1 : 0).u8(k.weapon).u16(Math.min(65535, k.combo)).f32(k.x).f32(k.z).bytes();
}

export function encodeAttack(a: AttackMsg): Uint8Array {
  return new Writer(8).u8(Msg.Attack).u16(a.zid).u16(a.target).u8(a.damage).bytes();
}

export function encodeBuy(b: BuyMsg): Uint8Array {
  return new Writer(48).u8(Msg.Buy).u8(b.item).str(b.uid).str(b.name).bytes();
}

export function encodeBought(b: BoughtMsg): Uint8Array {
  return new Writer(72).u8(Msg.Bought).u8(b.item).u16(b.buyer).f64(b.cost).f64(Math.max(0, b.pool)).u8(b.level).str(b.name).str(b.uid).bytes();
}

export function encodeChat(c: ChatMsg): Uint8Array {
  return new Writer(64).u8(Msg.Chat).str(c.uid).str(c.name).str(c.text).bytes();
}

export function encodeWipe(w: WipeMsg): Uint8Array {
  return new Writer(64).u8(Msg.Wipe).u16(w.wave).f64(w.kills).u16(w.ash).str(w.names).bytes();
}

export function encodeDown(d: DownMsg): Uint8Array {
  return new Writer(48).u8(Msg.Down).str(d.uid).str(d.name).bytes();
}

export function encodeMortar(m: MortarMsg): Uint8Array {
  return new Writer(24).u8(Msg.Mortar).f32(m.x).f32(m.z).f64(m.t).u16(m.owner).bytes();
}

export function encodeArc(a: ArcMsg): Uint8Array {
  const w = new Writer(2 + a.segs.length * 24).u8(Msg.Arc).u8(Math.min(32, a.segs.length));
  for (const s of a.segs.slice(0, 32)) s.forEach((v) => w.f32(v));
  return w.bytes();
}

export function encodeBlast(b: BlastMsg): Uint8Array {
  return new Writer(16).u8(Msg.Blast).f32(b.x).f32(b.z).f32(b.r).bytes();
}

export function encodeSentry(s: SentryMsg): Uint8Array {
  return new Writer(16).u8(Msg.Sentry).u8(s.i).f32(s.x).f32(s.y).f32(s.z).bytes();
}

export function encodePick(id: number): Uint8Array {
  return new Writer(4).u8(Msg.Pick).u16(id).bytes();
}

export function encodePicked(p: PickedMsg): Uint8Array {
  return new Writer(48).u8(Msg.Picked).u8(p.kind).u16(p.by).f64(p.amount).str(p.name).f32(p.x).f32(p.z).bytes();
}

export function encodeWin(w: WinMsg): Uint8Array {
  return new Writer(64).u8(Msg.Win).f64(w.total).str(w.names).bytes();
}

export interface NextMsg {
  uid: string;
  name: string;
}

/** A player takes a role (and the totem or machine F puts down); the host keeps it in room state. */
export interface RoleMsg {
  uid: string;
  role: number;
  gear: number;
}

export function encodeRole(m: RoleMsg): Uint8Array {
  return new Writer(40).u8(Msg.Role).str(m.uid).u8(m.role).u8(m.gear).bytes();
}

/** A witch plants a totem or an engineer builds a machine at (x, z). */
export interface PlaceMsg {
  kind: number;
  x: number;
  z: number;
}

export function encodePlace(m: PlaceMsg): Uint8Array {
  return new Writer(8).u8(Msg.Place).u8(m.kind).u16(q16(m.x)).u16(q16(m.z)).bytes();
}

/** A tesla coil's arcs, drawn by everyone (the host's own too). */
export function encodeZap(m: ArcMsg): Uint8Array {
  const w = new Writer(4 + m.segs.length * 24).u8(Msg.Zap).u8(m.segs.length);
  for (const s of m.segs) for (let i = 0; i < 6; i++) w.f32(s[i]);
  return w.bytes();
}

/** A spitter lobs acid from (x0, z0); it lands at (x1, z1) after `ms`. */
export interface SpitMsg {
  zid: number;
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  ms: number;
}

export function encodeSpit(m: SpitMsg): Uint8Array {
  return new Writer(16).u8(Msg.Spit).u16(m.zid).u16(q16(m.x0)).u16(q16(m.z0)).u16(q16(m.x1)).u16(q16(m.z1)).u16(Math.min(65535, Math.round(m.ms))).bytes();
}

/** Someone is holding E at a barricade: sent to the host a few times a second. */
export interface RepairMsg {
  gate: number;
}

export function encodeRepair(m: RepairMsg): Uint8Array {
  return new Writer(2).u8(Msg.Repair).u8(m.gate).bytes();
}

export function encodeNext(n: NextMsg): Uint8Array {
  return new Writer(48).u8(Msg.Next).str(n.uid).str(n.name).bytes();
}

export function encodeSurge(n: number): Uint8Array {
  return new Writer(4).u8(Msg.Surge).u16(n).bytes();
}

export function decode(data: Uint8Array): Decoded | null {
  try {
    const r = new Reader(data);
    switch (r.u8()) {
      case Msg.State:
        return { type: Msg.State, m: { t: r.f64(), x: r.f32(), y: r.f32(), z: r.f32(), yaw: r.f32(), pitch: r.f32(), hp: r.u16(), maxHp: r.u16(), weapon: r.u8(), flags: r.u8(), kills: r.f64(), role: r.u8() } };
      case Msg.Shot: {
        const weapon = r.u8();
        const t0 = r.f64();
        const ox = r.f32(), oy = r.f32(), oz = r.f32();
        const n = Math.min(24, r.u8());
        const dirs = Array.from({ length: n }, () => ({ x: r.f32(), y: r.f32(), z: r.f32(), len: r.f32() }));
        return { type: Msg.Shot, m: { weapon, t0, ox, oy, oz, dirs } };
      }
      case Msg.Hit:
        return { type: Msg.Hit, m: { zid: r.u16(), weapon: r.u8(), damage: r.f64(), flags: r.u8(), x: r.f32(), y: r.f32(), z: r.f32() } };
      case Msg.Snap: {
        const t = r.f64();
        const run = r.u16();
        const phase = r.u8() as Phase;
        const wave = r.u16();
        const phaseEnd = r.f64();
        const pool = r.f64();
        const left = r.u16();
        const total = r.f64();
        const ash = r.u16();
        const won = r.u8() === 1;
        const buffs: [number, number, number] = [r.f64(), r.f64(), r.f64()];
        const nu = r.u8();
        const upgrades = Array.from({ length: nu }, () => r.u8());
        const ng = r.u8();
        const gates = Array.from({ length: ng }, () => r.u8() / 255);
        const best = r.u16();
        const nGear = r.u8();
        const gear = Array.from({ length: nGear }, () => ({ id: r.u8(), kind: r.u8(), owner: r.u16(), x: s16(r.u16()), z: s16(r.u16()), left: r.u8() }));
        const np = r.u8();
        const pickups = Array.from({ length: np }, () => ({ id: r.u16(), kind: r.u8(), x: s16(r.u16()), z: s16(r.u16()) }));
        const n = r.u16();
        const zombies: ZSnap[] = [];
        for (let i = 0; i < n; i++) {
          const id = r.u16();
          const kind = r.u8();
          const x = s16(r.u16());
          const z = s16(r.u16());
          const yaw = (r.u8() / 256) * TAU;
          const hp = r.u8() / 255;
          const attacking = (r.u8() & 1) === 1;
          zombies.push({ id, kind, x, z, yaw, hp, attacking });
        }
        return { type: Msg.Snap, m: { t, run, phase, wave, phaseEnd, pool, left, total, ash, won, buffs, upgrades, gates, best, gear, pickups, zombies } };
      }
      case Msg.Kill:
        return { type: Msg.Kill, m: { zid: r.u16(), killer: r.u16(), reward: r.f64(), worth: r.f64(), head: r.u8() === 1, weapon: r.u8(), combo: r.u16(), x: r.f32(), z: r.f32() } };
      case Msg.Attack:
        return { type: Msg.Attack, m: { zid: r.u16(), target: r.u16(), damage: r.u8() } };
      case Msg.Buy:
        return { type: Msg.Buy, m: { item: r.u8(), uid: r.str(), name: r.str() } };
      case Msg.Bought:
        return { type: Msg.Bought, m: { item: r.u8(), buyer: r.u16(), cost: r.f64(), pool: r.f64(), level: r.u8(), name: r.str(), uid: r.str() } };
      case Msg.Chat:
        return { type: Msg.Chat, m: { uid: r.str(), name: r.str(), text: r.str() } };
      case Msg.Wipe:
        return { type: Msg.Wipe, m: { wave: r.u16(), kills: r.f64(), ash: r.u16(), names: r.str() } };
      case Msg.Down:
        return { type: Msg.Down, m: { uid: r.str(), name: r.str() } };
      case Msg.Mortar:
        return { type: Msg.Mortar, m: { x: r.f32(), z: r.f32(), t: r.f64(), owner: r.u16() } };
      case Msg.Arc: {
        const n = r.u8();
        const segs = Array.from({ length: n }, () => [r.f32(), r.f32(), r.f32(), r.f32(), r.f32(), r.f32()]);
        return { type: Msg.Arc, m: { segs } };
      }
      case Msg.Blast:
        return { type: Msg.Blast, m: { x: r.f32(), z: r.f32(), r: r.f32() } };
      case Msg.Sentry:
        return { type: Msg.Sentry, m: { i: r.u8(), x: r.f32(), y: r.f32(), z: r.f32() } };
      case Msg.Pick:
        return { type: Msg.Pick, m: { id: r.u16() } };
      case Msg.Picked:
        return { type: Msg.Picked, m: { kind: r.u8(), by: r.u16(), amount: r.f64(), name: r.str(), x: r.f32(), z: r.f32() } };
      case Msg.Win:
        return { type: Msg.Win, m: { total: r.f64(), names: r.str() } };
      case Msg.Surge:
        return { type: Msg.Surge, m: { n: r.u16() } };
      case Msg.Next:
        return { type: Msg.Next, m: { uid: r.str(), name: r.str() } };
      case Msg.Repair:
        return { type: Msg.Repair, m: { gate: r.u8() } };
      case Msg.Role:
        return { type: Msg.Role, m: { uid: r.str(), role: r.u8(), gear: r.u8() } };
      case Msg.Place:
        return { type: Msg.Place, m: { kind: r.u8(), x: s16(r.u16()), z: s16(r.u16()) } };
      case Msg.Zap: {
        const n = Math.min(40, r.u8());
        const segs = Array.from({ length: n }, () => [r.f32(), r.f32(), r.f32(), r.f32(), r.f32(), r.f32()]);
        return { type: Msg.Zap, m: { segs } };
      }
      case Msg.Spit:
        return { type: Msg.Spit, m: { zid: r.u16(), x0: s16(r.u16()), z0: s16(r.u16()), x1: s16(r.u16()), z1: s16(r.u16()), ms: r.u16() } };
    }
  } catch {
    // Malformed payload: ignore.
  }
  return null;
}
