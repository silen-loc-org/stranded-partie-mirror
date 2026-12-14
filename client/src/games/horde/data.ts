// Pale Horde's rules as data: weapons, zombie kinds, team upgrades, the map.
// World units are metres. The ground is the XZ plane, Y is up, the camp sits
// on the origin and the horde walks in from the fog beyond the standing stones.

export const EYE = 1.62;
export const PLAYER_R = 0.42;
export const WALK = 5.4;
export const SPRINT = 8.2;
export const GRAVITY = 18;
export const JUMP = 6.2;
export const MAX_HP = 100;
/** Players may not leave this circle (the ring of standing stones). */
export const BOUND_R = 80;
/** The horde rises out of the fog between these radii. */
export const SPAWN_R0 = 150;
export const SPAWN_R1 = 175;
/** Radius of the camp's ring of sandbags. The horde never climbs out of the ground inside it. */
export const CAMP_R = 12;
/** Radius of the palisade, the base's outer wall, once the team builds it. */
export const WALL_R = 22;
/** Fog density: how fast the field fades into the mauve haze. */
export const FOG = 0.0105;
export const START_POOL = 500;
/** Seconds between someone winding the clock and the wave coming out of the fog. */
export const COUNTDOWN_S = 3;
export const OVER_S = 10;

// ---- the camp's stations ---------------------------------------------------------------
//
// Each job has its own place in the camp, on the diagonals between the four
// gaps in the sandbags, facing the fire in the middle. Walk up to one and press
// E. The lanes from the gaps to the fire stay open.

export const enum Station {
  /** Buy weapons and switch between the ones you own. */
  Armory = 0,
  /** Team upgrades. */
  Bench = 1,
  /** Second wind and mortar strikes. */
  Supply = 2,
  /** Wind it to call the next wave. */
  Clock = 3,
  /** Pick a role. */
  Muster = 4,
}

export interface StationDef {
  id: Station;
  name: string;
  /** What E does there, for the prompt. */
  verb: string;
  x: number;
  z: number;
  /** Turn about Y (as `rotateY` takes it), so the front (local +z) faces the fire. */
  rot: number;
  /** How close a player must be to its middle to use it. */
  reach: number;
  /** Height of its floating name. */
  labelY: number;
}

const station = (id: Station, name: string, verb: string, a: number, r: number, reach: number, labelY: number): StationDef => {
  const x = Math.cos(a) * r;
  const z = Math.sin(a) * r;
  return { id, name, verb, x, z, rot: Math.atan2(-x, -z), reach, labelY };
};

const D = Math.PI / 4;
export const STATIONS: StationDef[] = [
  station(Station.Armory, "Armory", "Weapons", -3 * D, 6.4, 3.0, 3.6),
  station(Station.Bench, "Upgrade bench", "Upgrades", -D, 6.4, 2.7, 2.6),
  station(Station.Supply, "Supply tent", "Supplies", 3 * D, 6.4, 2.8, 2.7),
  station(Station.Clock, "Wave clock", "Wind the clock", D, 6.4, 2.4, 5.2),
  station(Station.Muster, "Muster board", "Roles", 1.5 * D, 5.6, 2.2, 2.6),
];

/** A point in a station's own frame (x right, z toward the fire) in the world. */
export function stationPoint(st: StationDef, lx: number, ly: number, lz: number): [number, number, number] {
  const c = Math.cos(st.rot);
  const s = Math.sin(st.rot);
  return [st.x + lx * c + lz * s, ly, st.z - lx * s + lz * c];
}

// ---- roles ---------------------------------------------------------------------
//
// Each player picks a role at the muster board, between waves. The choice is
// kept per player in room state; the roles past the first open for the whole
// room once it has held enough waves. Each role has passives and one ability
// on F with a cooldown. Totems and machines are host state, like barricades.

export const enum Role {
  Specialist = 0,
  Witch = 1,
  Engineer = 2,
}

/** What a witch plants or an engineer builds with F. */
export const enum Gear {
  /** Witch: heals players near it. */
  Mending = 0,
  /** Witch: slows zombies near it. */
  Binding = 1,
  /** Witch: players near it hit harder. */
  War = 2,
  /** Engineer: a gun on a tripod. */
  Turret = 3,
  /** Engineer: burns what walks over it. */
  Flame = 4,
  /** Engineer: arcs to the zombies around it. */
  Tesla = 5,
}

export interface RoleDef {
  id: Role;
  name: string;
  glyph: string;
  color: string;
  blurb: string;
  /** The passives, one line each. */
  perks: string[];
  ability: string;
  /** Seconds between uses of F. */
  cooldown: number;
  /** Waves the room must have held (in its best stand) before anyone can take it. */
  unlock: number;
  /** What F can put down, for roles that choose. */
  gear: Gear[];
}

export const ROLES: RoleDef[] = [
  {
    id: Role.Specialist, name: "Weapon specialist", glyph: "✦", color: "#ff9a5a", unlock: 0, cooldown: 45, gear: [],
    blurb: "Knows every gun in the armory.",
    perks: ["+15% damage with every weapon", "Reloads 20% faster"],
    ability: "Overdrive: for 8 seconds, fire 50% faster and never reload.",
  },
  {
    id: Role.Witch, name: "Witch", glyph: "☾", color: "#c9a0ff", unlock: 5, cooldown: 30, gear: [Gear.Mending, Gear.Binding, Gear.War],
    blurb: "Keeps the living on their feet.",
    perks: ["Teammates within 8 m heal 3 hp a second", "Gets back up 25% sooner with Rally"],
    ability: "Plant a totem for 20 seconds: mending, binding or war.",
  },
  {
    id: Role.Engineer, name: "Engineer", glyph: "⚙", color: "#7ecbff", unlock: 8, cooldown: 40, gear: [Gear.Turret, Gear.Flame, Gear.Tesla],
    blurb: "Builds and mends.",
    perks: ["Mends barricades two and a half times faster", "Machines last 45 seconds"],
    ability: "Build a machine where you stand: a turret, a flame trap or a tesla coil.",
  },
];

export interface GearDef {
  id: Gear;
  name: string;
  blurb: string;
  color: string;
  /** Seconds it stands. */
  life: number;
  /** How far it reaches. */
  r: number;
}

export const GEAR: GearDef[] = [
  { id: Gear.Mending, name: "Mending totem", blurb: "Players within 6 m heal 8 hp a second.", color: "#9fe07a", life: 20, r: 6 },
  { id: Gear.Binding, name: "Binding totem", blurb: "Zombies within 7 m walk at half speed.", color: "#b48cff", life: 20, r: 7 },
  { id: Gear.War, name: "War totem", blurb: "Players within 6 m deal 35% more damage.", color: "#ff7a5a", life: 20, r: 6 },
  { id: Gear.Turret, name: "Turret", blurb: "Shoots the nearest zombie within 30 m, five times a second.", color: "#c9a45c", life: 45, r: 30 },
  { id: Gear.Flame, name: "Flame trap", blurb: "Burns every zombie within 2.5 m.", color: "#ff9a3d", life: 45, r: 2.5 },
  { id: Gear.Tesla, name: "Tesla coil", blurb: "Arcs to four zombies within 8 m every second.", color: "#9fd8ff", life: 45, r: 8 },
];

/** Whether the room has opened a role: its best stand held enough waves. */
export const roleOpen = (role: Role, best: number): boolean => best >= (ROLES[role]?.unlock ?? Infinity);

/** Specialist passives. */
export const SPEC_DAMAGE = 1.15;
export const SPEC_RELOAD = 0.8;
export const OVERDRIVE_MS = 8000;
/** Witch: the aura that heals teammates nearby. */
export const WITCH_AURA = 8;
export const WITCH_HEAL = 3;
/** Machine damage, scaled to the wave so they stay useful: per turret shot, per flame second, per tesla arc. */
export const gearDamage = (g: Gear, wave: number): number =>
  (g === Gear.Turret ? 9 : g === Gear.Flame ? 40 : g === Gear.Tesla ? 30 : 0) * hpScale(Math.max(1, wave));

// ---- weapons -------------------------------------------------------------------

export const enum Kind {
  Hitscan = 0,
  Grenade = 1,
  Flame = 2,
}

export interface Part {
  /** Centre in gun space: x right, y up, z backward (the barrel points to -z). */
  p: [number, number, number];
  s: [number, number, number];
  c: string;
  e?: number;
  /** Turns round the barrel axis while the gun spins (the minigun's barrels). */
  spin?: boolean;
}

export interface Weapon {
  id: number;
  name: string;
  /** What it is, in plain words. */
  kind: string;
  blurb: string;
  price: number;
  damage: number;
  /** Milliseconds between shots. */
  interval: number;
  auto: boolean;
  mag: number;
  reload: number;
  pellets: number;
  spread: number;
  range: number;
  /** Zombies a round passes through. */
  pierce: number;
  fire: Kind;
  recoil: number;
  /** Tracer colour. */
  tracer: string;
  tracerWidth: number;
  /** Walking speed multiplier while held. */
  move: number;
  /** Minigun: ms of holding the trigger before it fires. */
  spin?: number;
  /** Grenade blast radius. */
  blast?: number;
  sound: "pistol" | "smg" | "shotgun" | "rifle" | "flame" | "sniper" | "launcher" | "minigun" | "rail";
  model: Part[];
  /** Muzzle position in gun space. */
  muzzle: [number, number, number];
}

const brass = "#c9a45c";
const walnut = "#6b4128";
const iron = "#3a3d45";
const ink = "#22232b";
const bone = "#e8dcc0";

export const WEAPONS: Weapon[] = [
  {
    id: 0, name: "Thimble", kind: "Pistol", blurb: "Free, faithful, never runs dry.",
    price: 0, damage: 24, interval: 230, auto: false, mag: 12, reload: 1100, pellets: 1, spread: 0.004, range: 140,
    pierce: 1, fire: Kind.Hitscan, recoil: 0.025, tracer: "#ffe2a8", tracerWidth: 0.025, move: 1, sound: "pistol",
    model: [
      { p: [0, 0.015, -0.01], s: [0.05, 0.05, 0.24], c: iron },
      { p: [0, -0.02, 0], s: [0.045, 0.03, 0.2], c: ink },
      { p: [0, -0.08, 0.07], s: [0.046, 0.13, 0.062], c: walnut },
      { p: [0, -0.065, -0.03], s: [0.03, 0.01, 0.06], c: iron },
      { p: [0, -0.045, -0.012], s: [0.01, 0.03, 0.01], c: ink },
      { p: [0, 0.046, -0.11], s: [0.01, 0.016, 0.016], c: brass },
      { p: [0, 0.046, 0.095], s: [0.036, 0.016, 0.016], c: ink },
      { p: [0.026, 0.02, -0.02], s: [0.003, 0.012, 0.16], c: brass },
      { p: [0, 0.03, 0.12], s: [0.016, 0.022, 0.02], c: iron },
      { p: [0, 0.012, -0.128], s: [0.026, 0.026, 0.01], c: ink },
    ],
    muzzle: [0, 0.01, -0.13],
  },
  {
    id: 1, name: "Hornet", kind: "SMG", blurb: "A buzzing stream of small rounds.",
    price: 750, damage: 15, interval: 68, auto: true, mag: 36, reload: 1500, pellets: 1, spread: 0.028, range: 110,
    pierce: 1, fire: Kind.Hitscan, recoil: 0.014, tracer: "#ffd27a", tracerWidth: 0.02, move: 1, sound: "smg",
    model: [
      { p: [0, 0, 0], s: [0.06, 0.09, 0.3], c: "#2f4a52" },
      { p: [0, 0.005, -0.2], s: [0.048, 0.05, 0.12], c: ink },
      { p: [0, 0.005, -0.28], s: [0.026, 0.026, 0.1], c: iron },
      { p: [0, -0.14, -0.06], s: [0.034, 0.18, 0.05], c: ink },
      { p: [0, -0.09, 0.1], s: [0.042, 0.11, 0.052], c: walnut },
      { p: [0, -0.065, 0.025], s: [0.03, 0.01, 0.05], c: iron },
      { p: [0, 0.005, 0.24], s: [0.02, 0.02, 0.16], c: iron },
      { p: [0, -0.035, 0.32], s: [0.03, 0.1, 0.02], c: iron },
      { p: [0, 0.055, 0], s: [0.02, 0.02, 0.2], c: brass },
      { p: [0, 0.07, -0.13], s: [0.01, 0.026, 0.01], c: ink },
      { p: [0, 0.068, 0.12], s: [0.032, 0.02, 0.014], c: ink },
      { p: [0.04, 0.02, -0.05], s: [0.026, 0.012, 0.012], c: brass },
    ],
    muzzle: [0, 0, -0.33],
  },
  {
    id: 2, name: "Thunderclap", kind: "Shotgun", blurb: "Eight pellets. Up close, nothing stands.",
    price: 1100, damage: 17, interval: 720, auto: false, mag: 6, reload: 2300, pellets: 8, spread: 0.085, range: 45,
    pierce: 1, fire: Kind.Hitscan, recoil: 0.09, tracer: "#ffc98a", tracerWidth: 0.018, move: 0.97, sound: "shotgun",
    model: [
      { p: [0, 0, -0.02], s: [0.065, 0.09, 0.2], c: iron },
      { p: [0, 0.025, -0.33], s: [0.045, 0.045, 0.42], c: iron },
      { p: [0, -0.025, -0.29], s: [0.034, 0.034, 0.34], c: ink },
      { p: [0, -0.03, -0.26], s: [0.062, 0.052, 0.18], c: "#8a5a35" },
      { p: [0, -0.03, -0.21], s: [0.064, 0.054, 0.012], c: "#5a3a22" },
      { p: [0, -0.03, -0.31], s: [0.064, 0.054, 0.012], c: "#5a3a22" },
      { p: [0, -0.06, 0.09], s: [0.05, 0.08, 0.07], c: walnut },
      { p: [0, -0.045, 0.22], s: [0.06, 0.1, 0.2], c: walnut },
      { p: [0, -0.055, 0.325], s: [0.062, 0.13, 0.014], c: ink },
      { p: [0, -0.06, 0], s: [0.026, 0.01, 0.06], c: iron },
      { p: [0, -0.04, 0.01], s: [0.01, 0.03, 0.01], c: ink },
      { p: [0, 0.054, -0.52], s: [0.015, 0.015, 0.015], c: brass },
      { p: [0, 0.025, -0.545], s: [0.052, 0.052, 0.012], c: ink },
    ],
    muzzle: [0, 0.02, -0.54],
  },
  {
    id: 3, name: "Longwind", kind: "Rifle", blurb: "Accurate, automatic, hits hard.",
    price: 1800, damage: 32, interval: 102, auto: true, mag: 30, reload: 1900, pellets: 1, spread: 0.011, range: 170,
    pierce: 2, fire: Kind.Hitscan, recoil: 0.022, tracer: "#fff0b8", tracerWidth: 0.026, move: 0.95, sound: "rifle",
    model: [
      { p: [0, 0, 0], s: [0.065, 0.1, 0.36], c: "#5a6450" },
      { p: [0, 0.005, -0.26], s: [0.06, 0.07, 0.16], c: "#4a5240" },
      { p: [0, 0.01, -0.4], s: [0.028, 0.028, 0.2], c: iron },
      { p: [0, 0.01, -0.49], s: [0.04, 0.04, 0.04], c: ink },
      { p: [0, -0.12, -0.06], s: [0.04, 0.13, 0.07], c: ink },
      { p: [0, -0.2, -0.085], s: [0.04, 0.06, 0.066], c: ink },
      { p: [0, -0.1, 0.1], s: [0.045, 0.11, 0.05], c: ink },
      { p: [0, -0.065, 0.035], s: [0.026, 0.01, 0.05], c: iron },
      { p: [0, -0.03, 0.3], s: [0.055, 0.12, 0.22], c: "#4a3a2a" },
      { p: [0, 0.095, -0.02], s: [0.036, 0.04, 0.18], c: ink },
      { p: [0, 0.095, -0.113], s: [0.03, 0.03, 0.006], c: "#8fd3ff", e: 0.5 },
      { p: [0, 0.062, -0.07], s: [0.02, 0.026, 0.02], c: iron },
      { p: [0, 0.062, 0.04], s: [0.02, 0.026, 0.02], c: iron },
    ],
    muzzle: [0, 0.01, -0.5],
  },
  {
    id: 4, name: "Kiln", kind: "Flamethrower", blurb: "A short river of fire that burns through crowds.",
    price: 2400, damage: 7, interval: 55, auto: true, mag: 140, reload: 2600, pellets: 5, spread: 0.13, range: 11,
    pierce: 4, fire: Kind.Flame, recoil: 0.004, tracer: "#ff8a3d", tracerWidth: 0, move: 0.92, sound: "flame",
    model: [
      { p: [0, 0, 0], s: [0.08, 0.1, 0.36], c: "#7a3b2a" },
      { p: [0, 0.01, -0.3], s: [0.045, 0.045, 0.26], c: brass },
      { p: [0, 0.01, -0.33], s: [0.064, 0.064, 0.012], c: iron },
      { p: [0, 0.01, -0.39], s: [0.064, 0.064, 0.012], c: iron },
      { p: [0, 0.01, -0.44], s: [0.056, 0.056, 0.03], c: iron },
      { p: [0, -0.025, -0.45], s: [0.02, 0.02, 0.02], c: "#ff9a4a", e: 1 },
      { p: [0, -0.13, -0.02], s: [0.1, 0.12, 0.14], c: "#a8472f" },
      { p: [0, -0.13, -0.02], s: [0.104, 0.02, 0.144], c: ink },
      { p: [0, -0.065, -0.02], s: [0.04, 0.02, 0.04], c: brass },
      { p: [0, -0.06, -0.17], s: [0.016, 0.016, 0.16], c: brass },
      { p: [0, -0.1, 0.13], s: [0.04, 0.1, 0.05], c: walnut },
      { p: [0, -0.07, -0.22], s: [0.035, 0.08, 0.035], c: ink },
      { p: [0.045, 0.02, 0.05], s: [0.01, 0.036, 0.036], c: "#e8e0c8", e: 0.3 },
    ],
    muzzle: [0, 0.01, -0.46],
  },
  {
    id: 5, name: "Heron", kind: "Marksman", blurb: "One slow, heavy round that pierces a whole line.",
    price: 2800, damage: 170, interval: 760, auto: false, mag: 5, reload: 2400, pellets: 1, spread: 0, range: 240,
    pierce: 5, fire: Kind.Hitscan, recoil: 0.11, tracer: "#f4f1e0", tracerWidth: 0.04, move: 0.93, sound: "sniper",
    model: [
      { p: [0, 0, 0], s: [0.06, 0.09, 0.44], c: walnut },
      { p: [0, 0.03, 0], s: [0.056, 0.05, 0.2], c: iron },
      { p: [0, 0.01, -0.45], s: [0.03, 0.03, 0.42], c: iron },
      { p: [0, 0.01, -0.66], s: [0.046, 0.04, 0.05], c: ink },
      { p: [0, 0.1, -0.03], s: [0.05, 0.05, 0.26], c: ink },
      { p: [0, 0.1, -0.17], s: [0.064, 0.064, 0.03], c: ink },
      { p: [0, 0.1, -0.187], s: [0.05, 0.05, 0.005], c: "#8fd3ff", e: 0.6 },
      { p: [0, 0.1, 0.11], s: [0.056, 0.056, 0.03], c: ink },
      { p: [0, 0.066, -0.08], s: [0.02, 0.03, 0.02], c: iron },
      { p: [0, 0.066, 0.05], s: [0.02, 0.03, 0.02], c: iron },
      { p: [0.055, 0.03, 0.06], s: [0.05, 0.012, 0.012], c: iron },
      { p: [0.08, 0.03, 0.06], s: [0.022, 0.022, 0.022], c: iron },
      { p: [0, -0.05, 0.32], s: [0.056, 0.13, 0.2], c: walnut },
      { p: [0, -0.07, -0.02], s: [0.036, 0.05, 0.06], c: ink },
    ],
    muzzle: [0, 0.01, -0.67],
  },
  {
    id: 6, name: "Bloom", kind: "Grenade launcher", blurb: "Lobs shells that blossom into fire.",
    price: 3400, damage: 160, interval: 640, auto: false, mag: 6, reload: 2800, pellets: 1, spread: 0, range: 0,
    pierce: 1, fire: Kind.Grenade, recoil: 0.07, tracer: "#ff9a3d", tracerWidth: 0, move: 0.94, sound: "launcher", blast: 5.5,
    model: [
      { p: [0, 0.05, 0.02], s: [0.06, 0.04, 0.3], c: "#6a5a3a" },
      { p: [0, -0.02, -0.06], s: [0.13, 0.13, 0.14], c: iron },
      { p: [0.035, 0.015, -0.135], s: [0.03, 0.03, 0.006], c: ink },
      { p: [-0.035, -0.055, -0.135], s: [0.03, 0.03, 0.006], c: ink },
      { p: [0, 0.02, -0.22], s: [0.1, 0.1, 0.24], c: iron },
      { p: [0, 0.02, -0.34], s: [0.11, 0.11, 0.02], c: brass },
      { p: [0, 0.02, -0.351], s: [0.06, 0.06, 0.005], c: ink },
      { p: [0, -0.1, 0.1], s: [0.05, 0.14, 0.06], c: walnut },
      { p: [0, -0.1, -0.22], s: [0.04, 0.1, 0.04], c: walnut },
      { p: [0, -0.01, 0.22], s: [0.04, 0.06, 0.16], c: "#6a5a3a" },
      { p: [0, -0.03, 0.31], s: [0.05, 0.12, 0.03], c: ink },
      { p: [0, 0.09, -0.16], s: [0.04, 0.04, 0.008], c: brass },
    ],
    muzzle: [0, 0.02, -0.36],
  },
  {
    id: 7, name: "Hailstorm", kind: "Minigun", blurb: "Spins up, then never stops. You walk slower.",
    price: 4800, damage: 19, interval: 42, auto: true, mag: 220, reload: 4200, pellets: 1, spread: 0.04, range: 130,
    pierce: 1, fire: Kind.Hitscan, recoil: 0.006, tracer: "#ffcf6b", tracerWidth: 0.022, move: 0.72, sound: "minigun", spin: 450,
    model: [
      { p: [0, -0.02, 0.04], s: [0.16, 0.15, 0.26], c: "#4a4f3a" },
      { p: [0, -0.01, -0.12], s: [0.1, 0.1, 0.06], c: iron },
      { p: [0.04, -0.01, -0.3], s: [0.022, 0.022, 0.4], c: iron, spin: true },
      { p: [0.02, 0.0246, -0.3], s: [0.022, 0.022, 0.4], c: iron, spin: true },
      { p: [-0.02, 0.0246, -0.3], s: [0.022, 0.022, 0.4], c: iron, spin: true },
      { p: [-0.04, -0.01, -0.3], s: [0.022, 0.022, 0.4], c: iron, spin: true },
      { p: [-0.02, -0.0446, -0.3], s: [0.022, 0.022, 0.4], c: iron, spin: true },
      { p: [0.02, -0.0446, -0.3], s: [0.022, 0.022, 0.4], c: iron, spin: true },
      { p: [0, -0.01, -0.24], s: [0.11, 0.11, 0.02], c: ink, spin: true },
      { p: [0, -0.01, -0.46], s: [0.12, 0.12, 0.03], c: brass, spin: true },
      { p: [0, 0.1, 0.05], s: [0.04, 0.05, 0.16], c: ink },
      { p: [0.11, -0.06, 0.06], s: [0.06, 0.12, 0.14], c: "#5a5a3a" },
      { p: [0.07, -0.02, -0.04], s: [0.03, 0.02, 0.08], c: brass },
      { p: [0, -0.12, 0.13], s: [0.04, 0.1, 0.05], c: ink },
    ],
    muzzle: [0, -0.01, -0.5],
  },
  {
    id: 8, name: "Needle", kind: "Railgun", blurb: "A line of light through everything in its way.",
    price: 7200, damage: 520, interval: 1250, auto: false, mag: 4, reload: 3000, pellets: 1, spread: 0, range: 260,
    pierce: 99, fire: Kind.Hitscan, recoil: 0.14, tracer: "#7ef0ff", tracerWidth: 0.09, move: 0.9, sound: "rail",
    model: [
      { p: [0, 0, 0.02], s: [0.08, 0.1, 0.46], c: bone },
      { p: [0, 0.035, -0.38], s: [0.02, 0.02, 0.42], c: "#2b3a4a" },
      { p: [0, -0.035, -0.38], s: [0.02, 0.02, 0.42], c: "#2b3a4a" },
      { p: [0, 0, -0.28], s: [0.012, 0.03, 0.34], c: "#7ef0ff", e: 1 },
      { p: [0, 0, -0.22], s: [0.06, 0.11, 0.016], c: "#3a4a5a" },
      { p: [0, 0, -0.34], s: [0.06, 0.11, 0.016], c: "#3a4a5a" },
      { p: [0, 0, -0.46], s: [0.06, 0.11, 0.016], c: "#3a4a5a" },
      { p: [0, 0, -0.59], s: [0.03, 0.08, 0.02], c: "#7ef0ff", e: 0.6 },
      { p: [0, -0.1, 0.12], s: [0.05, 0.12, 0.07], c: ink },
      { p: [0.06, 0.02, 0], s: [0.02, 0.06, 0.2], c: "#7ef0ff", e: 0.8 },
      { p: [0, 0.066, 0.12], s: [0.05, 0.03, 0.12], c: "#2b3a4a" },
      { p: [0, 0.083, 0.12], s: [0.03, 0.005, 0.08], c: "#7ef0ff", e: 0.8 },
      { p: [0, -0.04, 0.3], s: [0.05, 0.1, 0.12], c: ink },
    ],
    muzzle: [0, 0, -0.6],
  },
];

// ---- the goal and the numbers ---------------------------------------------------------
//
// Pale Horde is an incremental shooter. Zombies count for more the deeper the
// waves go, everything scales exponentially, and the camp wins when the room
// has put down one billion of them. Each fallen stand leaves ash that makes the
// next stand stronger.

/** Zombies the room must put down to win. */
export const GOAL = 1e9;

/** Health of the horde, relative to wave 1. */
export const hpScale = (wave: number) => 1.45 ** Math.max(0, wave - 1);
/** Money per kill, relative to wave 1. Upgrades compound on top, but not quite enough to outrun the horde forever. */
export const cashScale = (wave: number) => 1.36 ** Math.max(0, wave - 1);
/** How many zombies one body on the field stands for. */
export const worthAt = (wave: number) => Math.max(1, Math.floor(1.4 ** Math.max(0, wave - 1)));
/** Ash: every point is +10% damage, money and worth, forever. */
export const ashMul = (ash: number) => 1 + 0.1 * ash;
/** Ash a stand leaves behind when it falls at `wave`. */
export const ashGain = (wave: number) => Math.floor((wave * wave) / 15);

// ---- the upgrade tree (bought from the shared pool) --------------------------------------
//
// Team upgrades form a tree of branches, each with its own colour. A node can
// be bought once every one of its parents has at least one level. Levels live
// in one array, indexed by `slot`, that travels in every snapshot and is saved
// in room state. Slots never move: rooms saved before the tree (when upgrades
// were a flat list, slots 0-9) keep their levels on the matching nodes, and a
// node a room already owns stays buyable even if its new parents are not.

export const enum Item {
  /** 0..8 are weapons, 20..29 the first ten upgrades (20 + slot), 30.. supplies, 40.. later upgrades (30 + slot). */
  Damage = 20,
  Vigor = 21,
  Hands = 22,
  Bounty = 23,
  Legion = 24,
  Split = 25,
  Chain = 26,
  Blast = 27,
  Sentry = 28,
  Crit = 29,
  Revive = 30,
  Mortar = 31,
  Scavenger = 40,
  Mending = 41,
  Rally = 42,
  HeavySentry = 43,
  Servos = 44,
  Barricade = 45,
  Palisade = 46,
  Steps = 47,
  Nest = 48,
}

export const enum Up {
  Damage = 0,
  Vigor = 1,
  Hands = 2,
  Bounty = 3,
  Legion = 4,
  Split = 5,
  Chain = 6,
  Blast = 7,
  Sentry = 8,
  Crit = 9,
  Scavenger = 10,
  Mending = 11,
  Rally = 12,
  HeavySentry = 13,
  Servos = 14,
  Barricade = 15,
  Palisade = 16,
  Steps = 17,
  Nest = 18,
}

export const UPGRADE_SLOTS = 19;

export const enum Branch {
  Weapons = 0,
  Economy = 1,
  Survival = 2,
  Machines = 3,
  Base = 4,
}

export const BRANCHES: { name: string; color: string; blurb: string }[] = [
  { name: "Weapons", color: "#ff8a5a", blurb: "Every gun in the camp" },
  { name: "Economy", color: "#ffd36b", blurb: "Money and the billion" },
  { name: "Survival", color: "#9fe07a", blurb: "Staying on your feet" },
  { name: "Machines", color: "#7ecbff", blurb: "Things that fight for you" },
  { name: "Base", color: "#d9a877", blurb: "Walls, gates and a nest" },
];

export interface Upgrade {
  id: Item;
  slot: Up;
  branch: Branch;
  /** Slots that need at least one level before this one can be bought. */
  parents: Up[];
  /** Where it sits in its branch: column and row. */
  at: [number, number];
  name: string;
  /** A glyph for the node. */
  glyph: string;
  blurb: string;
  /** Highest level (255 is as good as endless). */
  max: number;
  price(level: number): number;
  /** What the upgrade does at `level`, in a few words. */
  effect(level: number): string;
}

const r50 = (n: number) => (n < 1e6 ? Math.round(n / 50) * 50 : Math.round(n / 1e4) * 1e4);
const pct = (x: number) => `${Math.round(x * 100)}%`;

export const UPGRADES: Upgrade[] = [
  // Weapons: hollow points at the root, quick hands and lucky strikes off it,
  // split shot and chain lightning below those, and blast rounds once you have both.
  {
    id: Item.Damage, slot: Up.Damage, branch: Branch.Weapons, parents: [], at: [0.5, 0],
    name: "Hollow points", glyph: "✦", blurb: "Every gun in the camp hits harder.", max: 255,
    price: (l) => r50(250 * 1.75 ** l), effect: (l) => `×${fmt(damageMul(l), 2)} damage`,
  },
  {
    id: Item.Hands, slot: Up.Hands, branch: Branch.Weapons, parents: [Up.Damage], at: [0, 1],
    name: "Quick hands", glyph: "↻", blurb: "Everyone fires and reloads faster.", max: 10,
    price: (l) => r50(500 * 2.6 ** l), effect: (l) => `${pct(1 / handsMul(l) - 1)} faster`,
  },
  {
    id: Item.Crit, slot: Up.Crit, branch: Branch.Weapons, parents: [Up.Damage], at: [1, 1],
    name: "Lucky strikes", glyph: "✧", blurb: "A chance for any hit to deal four times the damage.", max: 6,
    price: (l) => r50(1200 * 5 ** l), effect: (l) => `${pct(critChance(l))} crit chance`,
  },
  {
    id: Item.Split, slot: Up.Split, branch: Branch.Weapons, parents: [Up.Hands], at: [0, 2],
    name: "Split shot", glyph: "⋔", blurb: "Every trigger pull fires extra rounds.", max: 4,
    price: (l) => r50(2500 * 9 ** l), effect: (l) => (l ? `+${l} round${l > 1 ? "s" : ""} per shot` : "one round per shot"),
  },
  {
    id: Item.Chain, slot: Up.Chain, branch: Branch.Weapons, parents: [Up.Crit], at: [1, 2],
    name: "Chain lightning", glyph: "ϟ", blurb: "Hits arc on to nearby zombies for half damage.", max: 6,
    price: (l) => r50(2000 * 5.5 ** l), effect: (l) => (l ? `arcs to ${l} more` : "no arcs"),
  },
  {
    id: Item.Blast, slot: Up.Blast, branch: Branch.Weapons, parents: [Up.Split, Up.Chain], at: [0.5, 3],
    name: "Blast rounds", glyph: "✸", blurb: "Kills burst and tear into the crowd. Chain reactions happen.", max: 6,
    price: (l) => r50(3000 * 5 ** l), effect: (l) => (l ? `${pct(blastFrac(l))} of max health, ${blastRadius(l).toFixed(1)} m` : "no bursts"),
  },
  // Economy.
  {
    id: Item.Bounty, slot: Up.Bounty, branch: Branch.Economy, parents: [], at: [0.5, 0],
    name: "Bounty", glyph: "$", blurb: "Every kill pays more into the pool.", max: 255,
    price: (l) => r50(400 * 2.2 ** l), effect: (l) => `×${fmt(bountyMul(l), 2)} money`,
  },
  {
    id: Item.Legion, slot: Up.Legion, branch: Branch.Economy, parents: [Up.Bounty], at: [0, 1],
    name: "Legion", glyph: "∞", blurb: "Each body you drop counts for more of the billion.", max: 255,
    price: (l) => r50(1500 * 2.6 ** l), effect: (l) => `×${fmt(legionMul(l), 2)} zombies per kill`,
  },
  {
    id: Item.Scavenger, slot: Up.Scavenger, branch: Branch.Economy, parents: [Up.Bounty], at: [1, 1],
    name: "Scavenger", glyph: "◈", blurb: "The horde drops power-ups more often, and they wait longer for you.", max: 4,
    price: (l) => r50(1600 * 4 ** l), effect: (l) => (l ? `×${fmt(scavengerMul(l), 2)} drops` : "normal drops"),
  },
  // Survival.
  {
    id: Item.Vigor, slot: Up.Vigor, branch: Branch.Survival, parents: [], at: [0.5, 0],
    name: "Thick skin", glyph: "♥", blurb: "More health and faster healing for everyone.", max: 10,
    price: (l) => r50(600 * 2.5 ** l), effect: (l) => `${maxHp(l)} health`,
  },
  {
    id: Item.Mending, slot: Up.Mending, branch: Branch.Survival, parents: [Up.Vigor], at: [0.5, 1],
    name: "Mending", glyph: "✚", blurb: "Healing starts sooner after a hit and runs faster.", max: 5,
    price: (l) => r50(1400 * 3.2 ** l), effect: (l) => `heals after ${healDelay(l).toFixed(1)}s, ×${fmt(mendMul(l), 1)}`,
  },
  {
    id: Item.Rally, slot: Up.Rally, branch: Branch.Survival, parents: [Up.Mending], at: [0.5, 2],
    name: "Rally", glyph: "⚑", blurb: "The downed get back up on their own during a wave, and the stand holds on while they do.", max: 5,
    price: (l) => r50(6000 * 3.5 ** l), effect: (l) => (l ? `up again after ${rallyS(l)}s` : "stay down until the wave is held"),
  },
  // Machines.
  {
    id: Item.Sentry, slot: Up.Sentry, branch: Branch.Machines, parents: [], at: [0.5, 0],
    name: "Sentries", glyph: "⌖", blurb: "Turrets around the camp shoot on their own.", max: 6,
    price: (l) => r50(1800 * 5.5 ** l), effect: (l) => (l ? `${l} sentr${l > 1 ? "ies" : "y"}` : "no sentries"),
  },
  {
    id: Item.HeavySentry, slot: Up.HeavySentry, branch: Branch.Machines, parents: [Up.Sentry], at: [0, 1],
    name: "Heavy sentries", glyph: "▣", blurb: "Sentries fire heavier rounds.", max: 255,
    price: (l) => r50(2200 * 2.4 ** l), effect: (l) => `×${fmt(heavyMul(l), 2)} sentry damage`,
  },
  {
    id: Item.Servos, slot: Up.Servos, branch: Branch.Machines, parents: [Up.Sentry], at: [1, 1],
    name: "Rapid servos", glyph: "⟳", blurb: "Sentries turn and fire faster.", max: 5,
    price: (l) => r50(3000 * 4.5 ** l), effect: (l) => `${pct(1 / servoMul(l) - 1)} faster`,
  },
  // Base: barricades in the gaps, then a palisade round the camp, and what stands behind it.
  {
    id: Item.Barricade, slot: Up.Barricade, branch: Branch.Base, parents: [], at: [0.5, 0],
    name: "Barricades", glyph: "▤", blurb: "Plank barricades block the gaps. The horde has to break them to get in; hold E at one to mend it.", max: 5,
    price: (l) => r50(900 * 3.2 ** l), effect: (l) => (l ? `${fmt(gateHp(l, 1))} hp each` : "open gaps"),
  },
  {
    id: Item.Palisade, slot: Up.Palisade, branch: Branch.Base, parents: [Up.Barricade], at: [0.5, 1],
    name: "Palisade", glyph: "⛫", blurb: `A wall of stakes ${WALL_R} m out, with a barricaded gate on each road. Nothing climbs out of the ground inside it, and the stakes stop bullets.`, max: 1,
    price: () => 24000, effect: (l) => (l ? "the camp is walled in" : "no outer wall"),
  },
  {
    id: Item.Steps, slot: Up.Steps, branch: Branch.Base, parents: [Up.Palisade], at: [0, 2],
    name: "Firing steps", glyph: "≡", blurb: "An earth bank inside the palisade, high enough to shoot over the stakes.", max: 1,
    price: () => 30000, effect: (l) => (l ? "steps behind the wall" : "no steps"),
  },
  {
    id: Item.Nest, slot: Up.Nest, branch: Branch.Base, parents: [Up.Palisade], at: [1, 2],
    name: "Sniper nest", glyph: "⌂", blurb: "A platform for two, high over the wall. Stragglers walk in between waves and pay a little each.", max: 1,
    price: () => 45000, effect: (l) => (l ? "the nest stands" : "no nest"),
  },
];

/** The upgrade bought as `item`, if it is one. */
export const upgradeOf = (item: number): Upgrade | undefined => UPGRADES.find((u) => u.id === item);

/** Whether the node can be bought at all: every parent has a level, or the room already owns it. */
export function unlocked(u: Upgrade, levels: readonly number[]): boolean {
  return (levels[u.slot] ?? 0) > 0 || u.parents.every((p) => (levels[p] ?? 0) > 0);
}

export interface Supply {
  id: Item;
  name: string;
  glyph: string;
  blurb: string;
  price(wave: number): number;
}

export const SUPPLIES: Supply[] = [
  { id: Item.Revive, name: "Second wind", glyph: "✚", blurb: "Bring back everyone who is down and heal the whole team.", price: (w) => r50(500 * cashScale(w)) },
  { id: Item.Mortar, name: "Mortar strike", glyph: "☄", blurb: "Twelve shells rain onto the horde.", price: (w) => r50(900 * cashScale(w)) },
];

export const damageMul = (lv: number) => 1.25 ** lv;
export const maxHp = (lv: number) => MAX_HP + 25 * lv;
export const regen = (lv: number) => 7 + 3 * lv;
export const handsMul = (lv: number) => 0.92 ** lv;
export const bountyMul = (lv: number) => 1.25 ** lv;
export const legionMul = (lv: number) => 1.3 ** lv;
export const critChance = (lv: number) => 0.08 * lv;
export const blastFrac = (lv: number) => 0.2 + 0.1 * lv;
export const blastRadius = (lv: number) => 2.4 + 0.4 * lv;
export const scavengerMul = (lv: number) => 1 + 0.35 * lv;
/** Seconds after a hit before healing starts, and how much faster it heals. */
export const healDelay = (lv: number) => 4 * 0.78 ** lv;
export const mendMul = (lv: number) => 1 + 0.25 * lv;
/** Seconds a downed player waits before getting up by themselves (0 = never). */
export const rallyS = (lv: number) => (lv ? 40 - 6 * lv : 0);
export const heavyMul = (lv: number) => 1.5 ** lv;
export const servoMul = (lv: number) => 0.86 ** lv;
/** Hit points of a barricade at Barricades level `lv` during wave `wave`: tougher each level, and growing with the horde's swings. */
export const gateHp = (lv: number, wave: number) => Math.round(500 * 1.7 ** Math.max(0, lv - 1) * (1 + 0.1 * Math.max(0, wave - 1)));
/** Share of the usual pay for a straggler put down between waves. */
export const STRAY_PAY = 0.25;

export const CHAIN_RANGE = 7;
export const SENTRY_MS = 380;
export const SENTRY_RANGE = 55;

/** Where the sentries stand, in order of purchase: the four diagonals behind the stations, then the east and west lanes. */
const SENTRY_A = [45, 225, 135, 315, 0, 180];
export function sentryPos(i: number): [number, number] {
  const a = (SENTRY_A[i % 6] * Math.PI) / 180;
  const r = i < 4 ? 9.2 : 8.2;
  return [Math.cos(a) * r, Math.sin(a) * r];
}

export function itemName(id: number): string {
  if (id < WEAPONS.length) return WEAPONS[id].name;
  return UPGRADES.find((u) => u.id === id)?.name ?? SUPPLIES.find((s) => s.id === id)?.name ?? "something";
}

// ---- power-ups that drop from the horde -------------------------------------------------

export const enum Power {
  Cash = 0,
  Double = 1,
  Frenzy = 2,
  Nuke = 3,
  Insta = 4,
}

export const POWERS = [
  { name: "Cash bundle", text: "A fat bundle for the pool", color: "#cfe8a0", ms: 0 },
  { name: "Double cash", text: "Every kill pays double", color: "#ffd36b", ms: 20000 },
  { name: "Frenzy", text: "Fire twice as fast, never reload", color: "#ff6b5a", ms: 15000 },
  { name: "Nuke", text: "Everything on the field drops dead", color: "#f6f2e4", ms: 0 },
  { name: "Insta-kill", text: "Any hit kills", color: "#c18bff", ms: 12000 },
];

export const PICKUP_LIFE = 30000;

export function rollPower(rnd: number): Power {
  if (rnd < 0.34) return Power.Cash;
  if (rnd < 0.56) return Power.Double;
  if (rnd < 0.78) return Power.Frenzy;
  if (rnd < 0.9) return Power.Insta;
  return Power.Nuke;
}

/** Kills in quick succession build a combo that pays more. */
export const COMBO_MS = 3000;
export const comboMul = (combo: number) => 1 + Math.min(combo, 50) * 0.02;

// ---- zombies ----------------------------------------------------------------------

export const enum ZKind {
  Shambler = 0,
  Runner = 1,
  Brute = 2,
  /** Low and quick; slips under barricades. */
  Crawler = 3,
  /** Stops at range and lobs acid at players and barricades. */
  Spitter = 4,
  /** Slow and swollen; bursts into a choking cloud. */
  Bloater = 5,
  /** Ignores players and batters the barricades. */
  Ram = 6,
  /** Hangs back and hurries the horde around it. */
  Screamer = 7,
  /** Plated: shrugs off body hits, not head shots. */
  Armoured = 8,
}

export interface ZombieDef {
  name: string;
  hp(wave: number): number;
  speed: number;
  damage: number;
  reward: number;
  /** Body scale: 1 is a person. */
  size: number;
  /** Collision radius. */
  r: number;
  /** Forward lean of the torso, radians. */
  lean: number;
  /** Hip height, as a share of `size` (0.95 stands up; crawlers are low). */
  hip?: number;
  /** Share of body-hit damage that gets through (head shots always count in full). */
  armour?: number;
  /** First wave it walks in. */
  from: number;
  /** One line for the feed the first time it shows up in a stand. */
  intro: string;
  skin: string[];
  cloth: string[];
  eyes: string;
}

export const ZOMBIES: ZombieDef[] = [
  {
    name: "shambler", hp: (w) => 70 * hpScale(w), speed: 2.3, damage: 12, reward: 40, size: 1, r: 0.45, lean: 0.22, from: 1, intro: "",
    skin: ["#d8d0bb", "#b9c2a4", "#c7b9a8", "#a8b59c"], cloth: ["#7c4434", "#394866", "#8a7440", "#4b5a4a", "#5e3d5a"], eyes: "#ff9248",
  },
  {
    name: "runner", hp: (w) => 45 * hpScale(w), speed: 5.2, damage: 8, reward: 60, size: 0.9, r: 0.4, lean: 0.55, from: 2, intro: "",
    skin: ["#c9d4cf", "#b4c4c6"], cloth: ["#2d3f4c", "#3c2f45"], eyes: "#7ef0ff",
  },
  {
    name: "brute", hp: (w) => 520 * hpScale(w), speed: 1.8, damage: 32, reward: 320, size: 1.65, r: 0.8, lean: 0.3, from: 4, intro: "",
    skin: ["#a99a8a", "#9aa18a"], cloth: ["#5a2a24", "#3a3424"], eyes: "#ff3b3b",
  },
  {
    name: "crawler", hp: (w) => 35 * hpScale(w), speed: 3.4, damage: 7, reward: 55, size: 0.85, r: 0.32, lean: 1.35, hip: 0.34, from: 3,
    intro: "drag themselves along the ground, hard to hit, and slip under barricades.",
    skin: ["#cfc6a6", "#b8ad8c"], cloth: ["#3a332a", "#4a3a2e"], eyes: "#ffe14a",
  },
  {
    name: "spitter", hp: (w) => 55 * hpScale(w), speed: 2.1, damage: 14, reward: 90, size: 1, r: 0.42, lean: 0.45, from: 5,
    intro: "stop at range and lob acid. Keep moving, or close in.",
    skin: ["#b6c98e", "#a8bf86"], cloth: ["#3e4a2a", "#4b4a2e"], eyes: "#9dff4a",
  },
  {
    name: "bloater", hp: (w) => 200 * hpScale(w), speed: 1.5, damage: 16, reward: 150, size: 1.3, r: 0.7, lean: 0.08, from: 7,
    intro: "burst into a choking cloud when they die. Shoot them far off.",
    skin: ["#c9b0b8", "#bca3b4"], cloth: ["#5a3a4e", "#4e3a52"], eyes: "#ff6ad5",
  },
  {
    name: "ram", hp: (w) => 380 * hpScale(w), speed: 2.4, damage: 28, reward: 260, size: 1.45, r: 0.75, lean: 0.75, from: 8,
    intro: "ignore you and go straight for the barricades. Stop them at the gates.",
    skin: ["#9c9184", "#8f8a7c"], cloth: ["#3b2c22", "#2e2a26"], eyes: "#ff7a2a",
  },
  {
    name: "screamer", hp: (w) => 60 * hpScale(w), speed: 2.8, damage: 6, reward: 160, size: 1.0, r: 0.4, lean: 0.02, from: 10,
    intro: "hang back and hurry every zombie near them. Kill them first.",
    skin: ["#e4ddd4", "#d8d4cc"], cloth: ["#2a2430", "#3a2c3a"], eyes: "#ffffff",
  },
  {
    name: "armoured", hp: (w) => 260 * hpScale(w), speed: 2.0, damage: 20, reward: 220, size: 1.12, r: 0.5, lean: 0.2, armour: 0.25, from: 12,
    intro: "wear plates that stop three quarters of a body hit. Aim for the head.",
    skin: ["#b7b0a6", "#aaa79c"], cloth: ["#4a4e56", "#3e434a"], eyes: "#6aa8ff",
  },
];

/** How far a spitter stands off, how far its acid splashes, and how far a screamer's call carries. */
export const SPIT_RANGE = 13;
export const SPLASH_R = 1.8;
export const SCREAM_R = 11;
/** How much faster zombies near a screamer walk. */
export const SCREAM_MUL = 1.4;
/** A bloater's cloud: radius, how long it hangs, damage per second (grows with the wave). */
export const GAS_R = 3.2;
export const GAS_MS = 4500;
export const gasDps = (wave: number) => 12 * (1 + 0.1 * Math.max(0, wave - 1));
/** Rams hit barricades this much harder than other zombies. */
export const RAM_GATE = 3;
/** Damage a hit on a zombie does, after armour. */
export const armoured = (kind: ZKind, damage: number, head: boolean): number => (head ? damage : damage * (ZOMBIES[kind]?.armour ?? 1));

/** Far from any player the horde lopes across the field faster than it fights. */
export const FAR_SPEED = 4;
export const FAR_DIST = 40;
export const REACH = 1.05;
export const ATTACK_WINDUP = 420;
export const ATTACK_CD = 1150;

/** How many zombies a wave sends, given the number of players. */
export function waveSize(wave: number, players: number): number {
  return Math.round(Math.min(7 + 4 * wave + 0.25 * wave * wave, 30 + 5 * wave) * (0.65 + 0.35 * Math.max(1, players)));
}

/** Most zombies on the field at once. */
export function maxAlive(players: number): number {
  return Math.min(70, 26 + 8 * Math.max(1, players));
}

/** How often each special kind turns up among the specials. */
const SPECIAL_WEIGHT: [ZKind, number][] = [
  [ZKind.Crawler, 3], [ZKind.Spitter, 2], [ZKind.Bloater, 2], [ZKind.Ram, 1], [ZKind.Screamer, 1], [ZKind.Armoured, 2],
];

/** The kind of the `n`th zombie of a wave. `rnd` and `rnd2` are uniform in [0, 1). */
export function pickKind(wave: number, n: number, rnd: number, rnd2 = rnd): ZKind {
  if (wave >= 4 && n % Math.max(6, 14 - wave) === 5) return ZKind.Brute;
  // A kind's first wave always brings a few of it early on.
  for (const [k] of SPECIAL_WEIGHT) if (ZOMBIES[k].from === wave && (n === 3 || n === 9 || n === 15)) return k;
  const open = SPECIAL_WEIGHT.filter(([k]) => ZOMBIES[k].from <= wave);
  if (open.length && rnd2 < Math.min(0.36, 0.06 + 0.02 * wave)) {
    const total = open.reduce((a, [, w]) => a + w, 0);
    let x = rnd * total;
    for (const [k, w] of open) {
      if ((x -= w) < 0) return k;
    }
    return open[open.length - 1][0];
  }
  if (wave >= 2 && rnd < Math.min(0.45, 0.12 + 0.05 * wave)) return ZKind.Runner;
  return ZKind.Shambler;
}

export const waveBonus = (wave: number) => Math.round((200 + 60 * wave) * cashScale(wave));

// ---- the map ---------------------------------------------------------------------

export interface Obstacle {
  x: number;
  z: number;
  r: number;
  /** Height: shots above it pass over. */
  h: number;
}

export type PropKind =
  | "tree" | "rock" | "stone" | "lantern" | "sandbag" | "crate" | "tuft" | "post"
  | "ruin" | "bank" | "tower" | "cart" | "sign" | "barrel" | "sacks" | "woodpile" | "bedroll" | "pebble";

export interface Prop {
  kind: PropKind;
  x: number;
  z: number;
  rot: number;
  s: number;
  /** Walls and banks: length along their local x axis, and height. */
  len?: number;
  h?: number;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const LANTERNS: [number, number][] = [];
for (let i = 0; i < 8; i++) {
  const a = (i / 8) * Math.PI * 2 + Math.PI / 8;
  LANTERNS.push([Math.cos(a) * 10, Math.sin(a) * 10]);
}

// ---- landmarks between the camp and the stones ----------------------------------------
//
// They tell the directions apart in the fog, and the long ones (the ruins, the
// ditch, the tree line) are terrain the horde has to route around. The ground
// shader draws the road and the ditch from the same numbers.

/** The old road leaves the camp through the south gap (+z) and winds out past the stones. */
export const roadX = (z: number) => 3.5 * Math.sin(z * 0.035);
export const ROAD_W = 2.2;
/** The ditch north-west of the camp: a straight trench with an earth bank on the camp side. */
export const DITCH = { x0: -42, x1: 6, z: -44 };
/** The farmhouse ruins north-east of the camp. */
export const RUINS = { x: 36, z: -30, rot: 0.5 };
/** The water tower west of the camp, the tallest thing on the field. */
export const TOWER = { x: -44, z: 30 };

/** The camp and the field around it. Every client builds the same map from the same seed. */
function buildMap(): { props: Prop[]; obstacles: Obstacle[] } {
  const rnd = mulberry32(0x5eed);
  const props: Prop[] = [];
  const obstacles: Obstacle[] = [];
  const free = (x: number, z: number, r: number) => obstacles.every((o) => Math.hypot(o.x - x, o.z - z) > o.r + r);
  /** A straight wall of circles from (ax, az) to (bx, bz), for anything long. */
  const wall = (ax: number, az: number, bx: number, bz: number, r: number, h: number) => {
    const len = Math.hypot(bx - ax, bz - az);
    const n = Math.max(1, Math.ceil(len / (r * 1.5)));
    for (let k = 0; k <= n; k++) obstacles.push({ x: ax + ((bx - ax) * k) / n, z: az + ((bz - az) * k) / n, r, h });
  };
  const offRoad = (x: number, z: number, margin: number) => z < CAMP_R || Math.abs(x - roadX(z)) > ROAD_W + margin;

  // The fire pit in the middle of the camp: low enough to shoot over.
  obstacles.push({ x: 0, z: 0, r: 0.85, h: 0.45 });
  // The stations around it.
  for (const st of STATIONS) {
    const at = (lx: number, lz: number) => stationPoint(st, lx, 0, lz);
    if (st.id === Station.Armory) obstacles.push({ x: st.x, z: st.z, r: 1.5, h: 2.6 });
    else if (st.id === Station.Bench) for (const lx of [-0.6, 0.6]) {
      const [x, , z] = at(lx, -0.1);
      obstacles.push({ x, z, r: 0.65, h: 1.1 });
    }
    else if (st.id === Station.Supply) obstacles.push({ x: st.x, z: st.z, r: 1.35, h: 2.0 });
    else if (st.id === Station.Muster) obstacles.push({ x: st.x, z: st.z, r: 0.45, h: 2.4 });
    else obstacles.push({ x: st.x, z: st.z, r: 0.95, h: 5.5 });
  }
  // A broken ring of sandbags with four gaps, one toward each point of the compass.
  const BAGS = 28;
  for (let i = 0; i < BAGS; i++) {
    if (i % 7 === 0) continue;
    const a = (i / BAGS) * Math.PI * 2;
    const x = Math.cos(a) * CAMP_R;
    const z = Math.sin(a) * CAMP_R;
    props.push({ kind: "sandbag", x, z, rot: -a, s: 1 });
    obstacles.push({ x, z, r: 0.95, h: 0.9 });
  }
  for (const [x, z] of LANTERNS) {
    props.push({ kind: "lantern", x, z, rot: 0, s: 1 });
    obstacles.push({ x, z, r: 0.2, h: 2.6 });
  }
  // Crates of supplies beside the stations, with room to walk all the way round
  // them: a pocket against the sandbags would be a hiding spot.
  const crates: [number, number, number][] = [[-7.4, -2.6, 0.3], [2.6, -7.4, 1.1], [7.4, 2.6, 0.7], [-2.6, 7.4, 2.2]];
  for (const [x, z, rot] of crates) {
    props.push({ kind: "crate", x, z, rot, s: 1 });
    obstacles.push({ x, z, r: 0.75, h: 1 });
  }

  // Camp clutter. Anything solid stands against a station so it leaves no pocket to hide in,
  // and the bedrolls round the fire lie flat. Fixed values, so the map's random sequence is untouched.
  {
    const near = (st: StationDef, lx: number, lz: number) => stationPoint(st, lx, 0, lz);
    const sup = STATIONS[Station.Supply];
    for (const [lx, lz, rot] of [[1.78, -0.25, 0.3], [2.02, 0.5, 1.9], [1.45, 0.8, 4.1]]) {
      const [x, , z] = near(sup, lx, lz);
      props.push({ kind: "barrel", x, z, rot, s: 1 });
      obstacles.push({ x, z, r: 0.36, h: 1.0 });
    }
    {
      const [x, , z] = near(sup, -1.75, 0.15);
      props.push({ kind: "sacks", x, z, rot: sup.rot + 0.4, s: 1 });
      obstacles.push({ x, z, r: 0.5, h: 0.7 });
    }
    const arm = STATIONS[Station.Armory];
    {
      const [x, , z] = near(arm, -2.1, 0.1);
      props.push({ kind: "woodpile", x, z, rot: arm.rot + Math.PI / 2, s: 1 });
      for (const k of [-0.55, 0.55]) {
        const [ox, , oz] = near(arm, -2.1, 0.1 + k);
        obstacles.push({ x: ox, z: oz, r: 0.45, h: 0.9 });
      }
      // The chopping block at the end toward the fire.
      const [bx, , bz] = near(arm, -2.1, 1.35);
      obstacles.push({ x: bx, z: bz, r: 0.3, h: 0.5 });
    }
    for (const a of [1.45, 3.45, 5.4]) {
      props.push({ kind: "bedroll", x: Math.cos(a) * 3.3, z: Math.sin(a) * 3.3, rot: -a + Math.PI / 2, s: 1 });
    }
  }

  // The road: a signpost by the south gap and a broken cart further out.
  props.push({ kind: "sign", x: roadX(16) + 3.4, z: 16, rot: 0.2, s: 1 });
  obstacles.push({ x: roadX(16) + 3.4, z: 16, r: 0.2, h: 2.4 });
  {
    const cz = 47;
    const cx = roadX(cz) + 1.2;
    props.push({ kind: "cart", x: cx, z: cz, rot: 0.35, s: 1 });
    obstacles.push({ x: cx - 0.5, z: cz - 0.9, r: 1.0, h: 1.2 }, { x: cx + 0.5, z: cz + 0.9, r: 1.0, h: 1.2 });
  }

  // The farmhouse ruins: four broken stone walls, open on two sides.
  {
    const { x: rx, z: rz, rot } = RUINS;
    const c = Math.cos(rot);
    const sn = Math.sin(rot);
    const to = (lx: number, lz: number): [number, number] => [rx + lx * c - lz * sn, rz + lx * sn + lz * c];
    // [from, to, height] in the ruin's own frame; the gaps are the doorway and the fallen corner.
    // Every gap is at least 3.5 m wide, so the coarse flow field sees it as open.
    const walls: [number, number, number, number, number][] = [
      [-6, -4, 0, -4, 2.6], [4, -4, 6, -4, 1.4],
      [6, -4, 6, 0.5, 2.2],
      [2.5, 4, -6, 4, 1.1],
      [-6, 4, -6, -0.5, 1.8],
    ];
    for (const [ax, az, bx, bz, h] of walls) {
      const [x0, z0] = to(ax, az);
      const [x1, z1] = to(bx, bz);
      wall(x0, z0, x1, z1, 0.5, h);
      props.push({ kind: "ruin", x: (x0 + x1) / 2, z: (z0 + z1) / 2, rot: -Math.atan2(z1 - z0, x1 - x0), s: 1, len: Math.hypot(x1 - x0, z1 - z0) + 0.6, h });
    }
    // Rubble where the walls came down.
    for (const [lx, lz] of [[2.0, -5.4], [7.2, 3.4], [-3.2, 5.0], [-7.0, -2.2], [0.5, 0.5]]) {
      const [x, z] = to(lx, lz);
      const s = 0.45 + rnd() * 0.3;
      props.push({ kind: "rock", x, z, rot: rnd() * 6, s });
      obstacles.push({ x, z, r: 1.1 * s, h: 1.3 * s });
    }
  }

  // The ditch, with an earth bank on the camp side and two crossings.
  {
    const { x0, x1, z } = DITCH;
    const bz = z + 2.2;
    const gaps = [-24, -4];
    let from = x0;
    for (const g of [...gaps, x1 + 3]) {
      const to = Math.min(x1, g - 2.5);
      if (to > from + 1) {
        wall(from, bz, to, bz, 0.7, 0.8);
        props.push({ kind: "bank", x: (from + to) / 2, z: bz, rot: 0, s: 1, len: to - from + 1, h: 0.8 });
      }
      from = g + 2.5;
    }
  }

  // The water tower: four legs and a tank, seen from anywhere on the field.
  props.push({ kind: "tower", x: TOWER.x, z: TOWER.z, rot: 0.3, s: 1 });
  for (let k = 0; k < 4; k++) {
    // The prop is turned by rot 0.3, which rotateY applies as -0.3 in map angles.
    const a = -0.3 + Math.PI / 4 + (k * Math.PI) / 2;
    obstacles.push({ x: TOWER.x + Math.cos(a) * 2.3, z: TOWER.z + Math.sin(a) * 2.3, r: 0.3, h: 9 });
  }

  // A tree line to the west, with gaps the horde squeezes through.
  for (let a = 2.55; a < 3.95; a += 0.062) {
    if (Math.abs(a - 2.95) < 0.07 || Math.abs(a - 3.55) < 0.07) continue;
    const d = 57 + (rnd() - 0.5) * 3;
    const x = Math.cos(a) * d;
    const z = Math.sin(a) * d;
    if (!free(x, z, 1)) continue;
    const s = 0.9 + rnd() * 0.6;
    props.push({ kind: "tree", x, z, rot: rnd() * Math.PI * 2, s });
    obstacles.push({ x, z, r: 0.35 * s, h: 7 * s });
  }

  // Standing stones mark the edge of the field you may walk. The road passes between two of them.
  for (let i = 0; i < 30; i++) {
    const a = (i / 30) * Math.PI * 2 + rnd() * 0.05;
    const x = Math.cos(a) * (BOUND_R + 2);
    const z = Math.sin(a) * (BOUND_R + 2);
    const s = 0.8 + rnd() * 0.7;
    if (!offRoad(x, z, 1.5)) continue;
    props.push({ kind: "stone", x, z, rot: rnd() * Math.PI, s });
    obstacles.push({ x, z, r: 0.75 * s, h: 3 * s });
  }
  // Dead trees and rocks scattered across the field and out into the fog.
  for (let tries = 0, n = 0; n < 110 && tries < 3000; tries++) {
    const a = rnd() * Math.PI * 2;
    const d = CAMP_R + 7 + rnd() ** 0.8 * 175;
    const x = Math.cos(a) * d;
    const z = Math.sin(a) * d;
    if (!free(x, z, 3) || !offRoad(x, z, 2) || d < WALL_R + 4) continue;
    const s = 0.8 + rnd() * 0.8;
    const tree = rnd() < 0.55;
    props.push({ kind: tree ? "tree" : "rock", x, z, rot: rnd() * Math.PI * 2, s });
    obstacles.push({ x, z, r: tree ? 0.35 * s : 1.1 * s, h: tree ? 7 * s : 1.3 * s });
    n++;
  }
  for (let i = 0; i < 40; i++) {
    const a = rnd() * Math.PI * 2;
    const d = CAMP_R + 4 + rnd() * 55;
    const x = Math.cos(a) * d;
    const z = Math.sin(a) * d;
    if (!free(x, z, 0.6) || !offRoad(x, z, 0.5) || d < WALL_R + 4) continue;
    props.push({ kind: "post", x, z, rot: rnd() * 0.6 - 0.3, s: 0.8 + rnd() * 0.5 });
    obstacles.push({ x, z, r: 0.18, h: 1.4 });
  }
  for (let i = 0; i < 640; i++) {
    const a = rnd() * Math.PI * 2;
    const d = 3 + rnd() ** 0.7 * 180;
    const x = Math.cos(a) * d;
    const z = Math.sin(a) * d;
    if (!offRoad(x, z, -0.5) || Math.abs(d - WALL_R + 1.5) < 2.6) continue;
    props.push({ kind: "tuft", x, z, rot: rnd() * Math.PI, s: 0.6 + rnd() * 0.9 });
  }
  // Ground detail, added last so everything above keeps its place: thicker grass round the
  // camp out to the palisade, and stones scattered over the field, small enough to walk over.
  for (let i = 0; i < 900; i++) {
    const a = rnd() * Math.PI * 2;
    const d = CAMP_R + 0.8 + rnd() * 22;
    const x = Math.cos(a) * d;
    const z = Math.sin(a) * d;
    if (!offRoad(x, z, -0.5) || Math.abs(d - WALL_R + 1.5) < 2.6 || !free(x, z, 0.2)) continue;
    props.push({ kind: "tuft", x, z, rot: rnd() * Math.PI, s: 0.5 + rnd() * 0.8 });
  }
  for (let i = 0; i < 380; i++) {
    const a = rnd() * Math.PI * 2;
    const d = CAMP_R + 1 + rnd() ** 0.8 * 160;
    const x = Math.cos(a) * d;
    const z = Math.sin(a) * d;
    if (!free(x, z, 0.3)) continue;
    const n = rnd() < 0.3 ? 3 : 1;
    for (let k = 0; k < n; k++) props.push({ kind: "pebble", x: x + (k ? rnd() - 0.5 : 0), z: z + (k ? rnd() - 0.5 : 0), rot: rnd() * 6, s: 0.12 + rnd() * 0.22 });
  }
  return { props, obstacles };
}

export const MAP = buildMap();

// The obstacles are bucketed into a grid so a walker only checks the few near it.
// Each cell lists every obstacle within GRID_PAD of it, which covers the widest walker.
const GRID_CELL = 4;
const GRID_R = 200;
const GRID_N = (GRID_R * 2) / GRID_CELL;
const GRID_PAD = 1.2;
function buildGrid(list: Obstacle[]): Obstacle[][] {
  const g: Obstacle[][] = Array.from({ length: GRID_N * GRID_N }, () => []);
  for (const o of list) {
    const r = o.r + GRID_PAD;
    const i0 = Math.max(0, Math.floor((o.x - r + GRID_R) / GRID_CELL));
    const i1 = Math.min(GRID_N - 1, Math.floor((o.x + r + GRID_R) / GRID_CELL));
    const j0 = Math.max(0, Math.floor((o.z - r + GRID_R) / GRID_CELL));
    const j1 = Math.min(GRID_N - 1, Math.floor((o.z + r + GRID_R) / GRID_CELL));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) g[j * GRID_N + i].push(o);
  }
  return g;
}
let GRID = buildGrid(MAP.obstacles);
/** Every obstacle on the field: the map's and whatever the team has built. */
let ALL: Obstacle[] = MAP.obstacles;
const NONE: Obstacle[] = [];

/** Obstacles that may touch a circle of radius up to GRID_PAD at (x, z). */
export function obstaclesAt(x: number, z: number): Obstacle[] {
  const i = Math.floor((x + GRID_R) / GRID_CELL);
  const j = Math.floor((z + GRID_R) / GRID_CELL);
  if (i < 0 || j < 0 || i >= GRID_N || j >= GRID_N) return NONE;
  return GRID[j * GRID_N + i];
}

/** Push a circle out of the obstacles. Something standing at height `y` clears the ones lower than that. */
export function resolve(p: { x: number; z: number }, r: number, y = 0): void {
  for (const o of obstaclesAt(p.x, p.z)) {
    if (y >= o.h) continue;
    const dx = p.x - o.x;
    const dz = p.z - o.z;
    const min = o.r + r;
    const d2 = dx * dx + dz * dz;
    if (d2 >= min * min) continue;
    const d = Math.sqrt(d2) || 1e-4;
    p.x = o.x + (dx / d) * min;
    p.z = o.z + (dz / d) * min;
  }
}

/** Whether a point is inside an obstacle (grenades stop there). */
export function insideObstacle(x: number, y: number, z: number): boolean {
  for (const o of obstaclesAt(x, z)) {
    if (y < o.h && (x - o.x) ** 2 + (z - o.z) ** 2 < o.r * o.r) return true;
  }
  return false;
}

/** Distance along a ray (origin o, unit dir d) to the first obstacle it hits, or Infinity. */
export function rayObstacles(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, max: number): number {
  let best = max;
  const a = dx * dx + dz * dz;
  if (a < 1e-8) return best;
  // Cheap reject: obstacles behind the shooter or further than the ray reaches.
  const reach = max + 2;
  for (const o of ALL) {
    const fx = ox - o.x;
    const fz = oz - o.z;
    if (Math.abs(fx) > reach || Math.abs(fz) > reach) continue;
    const b = fx * dx + fz * dz;
    if (b > o.r) continue;
    const c = fx * fx + fz * fz - o.r * o.r;
    const disc = b * b - a * c;
    if (disc < 0) continue;
    const t = (-b - Math.sqrt(disc)) / a;
    if (t < 0 || t >= best) continue;
    const y = oy + dy * t;
    if (y < 0 || y > o.h) continue;
    best = t;
  }
  // The ground.
  if (dy < -1e-4) {
    const t = -oy / dy;
    if (t < best) best = t;
  }
  return best;
}

// ---- the base ----------------------------------------------------------------------------
//
// What the team builds from the Base branch. Barricades fill the four gaps in
// the sandbags and, once there is a palisade, its four gates. The horde breaks
// them (the host keeps their hit points); players climb over them. The
// palisade, the firing steps and the sniper nest are fixed obstacles and floors
// that appear when bought: `setBase` adds them to the obstacle grid.

export interface Gate {
  id: number;
  x: number;
  z: number;
  /** Unit vector along the barricade. */
  tx: number;
  tz: number;
  /** Half its length. */
  half: number;
  /** In the palisade (true) or in the sandbags. */
  outer: boolean;
}

/** Height of the firing steps' walkway. */
export const STEP_H = 1.35;
/** The firing steps run from this far inside the palisade (foot of the ramp) up to it. */
const STEP_IN = 3.6;
const STEP_TOP = 2.2;
/** How tall the palisade's stakes are. */
export const STAKE_H = 2.2;

export const GATES: Gate[] = (() => {
  const gates: Gate[] = [];
  for (const outer of [false, true]) {
    for (let k = 0; k < 4; k++) {
      const R = outer ? WALL_R : CAMP_R;
      let a = (k * Math.PI) / 2;
      // The south gate of the palisade sits on the road.
      if (outer && k === 1) a = Math.atan2(R, roadX(R));
      gates.push({ id: gates.length, x: Math.cos(a) * R, z: Math.sin(a) * R, tx: -Math.sin(a), tz: Math.cos(a), half: outer ? 2.2 : 2.0, outer });
    }
  }
  return gates;
})();

/** The sniper nest: a platform on four legs, its ladder facing the fire. */
export const NEST = (() => {
  const a = (-3 * Math.PI) / 4;
  const x = Math.cos(a) * 16.5;
  const z = Math.sin(a) * 16.5;
  const rot = Math.atan2(-x, -z);
  const h = 4.6;
  const half = 1.4;
  /** A point in the nest's own frame (+z toward the fire). */
  const local = (lx: number, lz: number): [number, number] => [x + lx * Math.cos(rot) + lz * Math.sin(rot), z - lx * Math.sin(rot) + lz * Math.cos(rot)];
  return { x, z, rot, h, half, local, foot: local(0, half + 1.0), top: local(0, half - 0.5) };
})();

/** Is (x, z) on the nest's platform (within `pad` of its edge)? */
function overNest(x: number, z: number, pad: number): boolean {
  const dx = x - NEST.x;
  const dz = z - NEST.z;
  const c = Math.cos(NEST.rot);
  const sn = Math.sin(NEST.rot);
  const lx = dx * c - dz * sn;
  const lz = dx * sn + dz * c;
  return Math.abs(lx) < NEST.half + pad && Math.abs(lz) < NEST.half + pad;
}

/** The palisade's stakes, with gaps for the four gates. */
export const STAKES: Obstacle[] = (() => {
  const list: Obstacle[] = [];
  const outer = GATES.filter((g) => g.outer);
  const step = 0.55 / WALL_R;
  for (let a = 0; a < Math.PI * 2; a += step) {
    const x = Math.cos(a) * WALL_R;
    const z = Math.sin(a) * WALL_R;
    const lane = Math.min(...outer.map((g) => Math.hypot(x - g.x, z - g.z)));
    if (lane < outer[0].half) continue;
    list.push({ x, z, r: lane < outer[0].half + 0.6 ? 0.42 : 0.3, h: lane < outer[0].half + 0.6 ? STAKE_H + 0.6 : STAKE_H });
  }
  return list;
})();

const NEST_LEGS: Obstacle[] = [-1, 1].flatMap((sx) => [-1, 1].map((sz) => {
  const [x, z] = NEST.local(sx * (NEST.half - 0.2), sz * (NEST.half - 0.2));
  return { x, z, r: 0.22, h: NEST.h };
}));

/** What the team has built, as `setBase` last saw it. */
export const BASE = { barricades: 0, palisade: false, steps: false, nest: false };

/** Bring the obstacle grid in line with the room's upgrades. Returns whether anything changed. */
export function setBase(levels: readonly number[]): boolean {
  const palisade = (levels[Up.Palisade] ?? 0) > 0;
  const steps = palisade && (levels[Up.Steps] ?? 0) > 0;
  const nest = (levels[Up.Nest] ?? 0) > 0;
  const barricades = levels[Up.Barricade] ?? 0;
  const walls = palisade !== BASE.palisade || nest !== BASE.nest;
  const changed = walls || steps !== BASE.steps || barricades !== BASE.barricades;
  Object.assign(BASE, { barricades, palisade, steps, nest });
  if (walls) {
    ALL = [...MAP.obstacles, ...(palisade ? STAKES : []), ...(nest ? NEST_LEGS : [])];
    GRID = buildGrid(ALL);
  }
  return changed;
}

/** Whether a gate's barricade has been built (it may still be broken). */
export const gateBuilt = (g: Gate, levels: readonly number[]): boolean =>
  (levels[Up.Barricade] ?? 0) > 0 && (!g.outer || (levels[Up.Palisade] ?? 0) > 0);

/** Distance from (x, z) to a gate's barricade, and which side of it the point is on (+1 outside, -1 inside). */
export function gateDist(g: Gate, x: number, z: number): { d: number; side: number; along: number } {
  const dx = x - g.x;
  const dz = z - g.z;
  const along = dx * g.tx + dz * g.tz;
  const across = dx * g.tz - dz * g.tx;
  const t = Math.max(-g.half, Math.min(g.half, along));
  const ex = dx - g.tx * t;
  const ez = dz - g.tz * t;
  // The normal (tz, -tx) points away from the camp's middle.
  return { d: Math.hypot(ex, ez), side: across >= 0 ? 1 : -1, along };
}

/** Is (x, z) in the lane through one of the palisade's gates? */
function inGateLane(x: number, z: number): boolean {
  for (let k = 4; k < 8; k++) {
    const g = GATES[k];
    const dx = x - g.x;
    const dz = z - g.z;
    if (Math.abs(dx * g.tx + dz * g.tz) < g.half + 0.5 && Math.abs(dx * g.tz - dz * g.tx) < STEP_IN + 0.5) return true;
  }
  return false;
}

/** Height of the ground under (x, z) for someone at height `y`: the firing steps, the nest's floor, or 0. */
export function floorAt(x: number, z: number, y: number): number {
  let f = 0;
  if (BASE.steps) {
    const r = Math.hypot(x, z);
    if (r > WALL_R - STEP_IN && r < WALL_R + 0.5 && !inGateLane(x, z)) {
      f = STEP_H * Math.min(1, (r - (WALL_R - STEP_IN)) / (STEP_IN - STEP_TOP));
    }
  }
  if (BASE.nest && y >= NEST.h - 0.45 && overNest(x, z, 0)) f = NEST.h;
  return f;
}

/** Is someone at (x, z), feet at `y`, up on the nest? */
export const onNest = (x: number, z: number, y: number): boolean => BASE.nest && y >= NEST.h - 0.45 && overNest(x, z, 0.1);

/** Keep someone on the nest's platform inside its railing. Returns whether they are up there. */
export function keepOnNest(p: { x: number; z: number; y: number }, r: number): boolean {
  if (!BASE.nest || p.y < NEST.h - 0.45 || !overNest(p.x, p.z, 0.6)) return false;
  const c = Math.cos(NEST.rot);
  const sn = Math.sin(NEST.rot);
  const dx = p.x - NEST.x;
  const dz = p.z - NEST.z;
  const e = NEST.half - r;
  const lx = Math.max(-e, Math.min(e, dx * c - dz * sn));
  const lz = Math.max(-e, Math.min(e, dx * sn + dz * c));
  [p.x, p.z] = NEST.local(lx, lz);
  return true;
}

export function colorFor(uid: string): string {
  let h = 0;
  for (let i = 0; i < uid.length; i++) h = (h * 31 + uid.charCodeAt(i)) >>> 0;
  return `hsl(${h % 360}, 62%, 64%)`;
}

const SUFFIX = ["", "K", "M", "B", "T", "Qa", "Qi", "Sx", "Sp", "Oc", "No", "Dc"];

/** A big number in three significant digits: 950, 12.4K, 3.05M, 1.00B. Small non-integers keep `digits` decimals. */
export function fmt(n: number, digits = 0): string {
  if (!Number.isFinite(n)) return "∞";
  const a = Math.abs(n);
  if (a < 1000) return digits && n % 1 ? n.toFixed(digits) : String(Math.floor(n));
  const e = Math.min(SUFFIX.length - 1, Math.floor(Math.log10(a) / 3));
  // Round down, so a counter never shows a milestone before it is reached.
  const v = Math.abs(n) / 1000 ** e;
  const t = v >= 100 ? Math.floor(v).toFixed(0) : v >= 10 ? (Math.floor(v * 10) / 10).toFixed(1) : (Math.floor(v * 100) / 100).toFixed(2);
  return (n < 0 ? "-" : "") + t + SUFFIX[e];
}

export function money(n: number): string {
  return `$${fmt(n)}`;
}

/** Hit spheres of a zombie standing at (x, z) facing `yaw`: hips, chest and head. */
/**
 * How one zombie looks apart from its kind, worked out from its id so every client draws
 * the same body with nothing sent: height, hair, its own trousers, maybe a lost arm or a hanging jaw.
 */
export interface ZombieLook {
  /** Height, as a multiple of its kind's size (0.88 to 1.12). */
  h: number;
  /** 0 bald, 1 tufts, 2 long, 3 cropped. */
  hair: number;
  hairC: string;
  /** The side of a lost arm (-1 or 1), or 0. */
  arm: number;
  jaw: boolean;
  pants: string;
}

const HAIR = ["#2a2420", "#5a4232", "#8a8478", "#7a3e26"];
const PANTS = ["#3a3a46", "#4a4234", "#2e3a40", "#54463c", "#3c3030", "#4a4a3a"];

function lookHash(id: number): number {
  let h = Math.imul(id + 1, 0x9e3779b1) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x85ebca77) >>> 0;
  return (h ^ (h >>> 13)) >>> 0;
}

export const zombieHeight = (id: number): number => 0.88 + ((lookHash(id) & 255) / 255) * 0.24;

export function zombieLook(id: number): ZombieLook {
  const h = lookHash(id);
  return {
    h: zombieHeight(id),
    hair: (h >>> 8) & 3,
    hairC: HAIR[(h >>> 10) & 3],
    arm: ((h >>> 12) & 7) === 0 ? ((h >>> 15) & 1 ? 1 : -1) : 0,
    jaw: ((h >>> 16) & 7) === 0,
    pants: PANTS[(h >>> 19) % PANTS.length],
  };
}

/** Where a zombie can be hit. `k` is its own height (see `zombieHeight`). */
export function hitSpheres(kind: ZKind, x: number, z: number, yaw: number, k = 1): { x: number; y: number; z: number; r: number; head: boolean }[] {
  const d = ZOMBIES[kind];
  const s = d.size * k;
  const fx = Math.sin(yaw);
  const fz = -Math.cos(yaw);
  const hip = (d.hip ?? 0.95) * s;
  const at = (len: number) => ({ y: hip + Math.cos(d.lean) * len * s, f: Math.sin(d.lean) * len * s });
  const chest = at(0.38);
  const head = at(0.82);
  return [
    { x, y: hip - 0.15 * s, z, r: 0.3 * s, head: false },
    { x: x + fx * chest.f, y: chest.y, z: z + fz * chest.f, r: 0.36 * s, head: false },
    { x: x + fx * head.f, y: head.y, z: z + fz * head.f, r: 0.2 * s, head: true },
  ];
}
