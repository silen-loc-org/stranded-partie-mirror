// Pale Horde's asset gallery, for admins: every model, effect and sound of the game on its own,
// to turn round and look at closely. It draws with the game's renderer (`Stage` in view.ts) and
// the same builders, so a model looks here exactly as it does on the field.

import { apply, identity, rgb, rotateX, rotateY, translate, type Mat4, type Vec3 } from "../arcana3d/gl";
import type { GameContext } from "../types";
import { Audio, type Sfx } from "./audio";
import {
  GAS_MS, GATES, GEAR, Gear, Kind, MAP, POWERS, STATIONS, Station, WEAPONS, ZKind, ZOMBIES, colorFor, mulberry32, zombieLook,
  type Gate, type Prop, type PropKind, type StationDef, type Weapon, type ZombieLook,
} from "./data";
import type { Survivor, ZView } from "./game";
import { CLOCK_Y, FOV, Geo, Stage, buildFirePit, buildNest, buildPalisade, buildProp, buildScenery, buildStation, buildSteps, type FrameLight, type Mesh } from "./view";
import { PFlag } from "./wire";

// ---- the stage ------------------------------------------------------------------------------

/** What an asset draws with each frame. */
interface Frame {
  /** Milliseconds, on the stage's clock. */
  now: number;
  /** Seconds since the last frame. */
  dt: number;
  /** Seconds since the asset was shown. */
  t: number;
  /** The variant picked. */
  v: number;
  /** Whether things move: walk cycles, spinning tokens, turning turrets. */
  live: boolean;
  /** Milliseconds since an action was last played (Infinity if never). */
  since(label: string): number;
  play(sfx: Sfx, volume?: number): void;
  /** Scratch values kept while this asset is shown. */
  mem: Record<string, number>;
}

/** The game's stage with an orbiting camera, showing one asset at a time. */
class Showroom extends Stage {
  private mesh: Mesh | null = null;
  private frameLights: FrameLight[] = [];
  /** Played when acid lands. */
  splat: () => void = () => {};

  constructor(root: HTMLElement) {
    super(root, () => performance.now());
    // Thin fog, so even the whole palisade reads, but the dusk air is still there.
    this.fog = 0.004;
  }

  /** Swap the static mesh for `geo` (or none) and clear what the last asset left behind. */
  setStatic(geo: Geo | null): void {
    if (this.mesh) this.drop(this.mesh);
    this.mesh = geo && geo.data.length ? this.upload(geo) : null;
    this.clearEffects();
  }

  glow(x: number, y: number, z: number, s: number, c: Vec3, a: number): void {
    this.glows.push({ x, y, z, s, c, a });
  }

  shadow(x: number, z: number, size: number, c: Vec3 = [0.1, 0.07, 0.12], a = 0.35): void {
    this.frameDecals.push({ x, z, size, rot: 0, c, a, kind: 0, born: 0 });
  }

  /** A light for this frame only. */
  lamp(x: number, y: number, z: number, r: number, c: Vec3): void {
    this.frameLights.push({ x, y, z, r, c });
  }

  /** A falling mortar shell's streak. */
  streak(x: number, y: number, z: number): void {
    this.beams.push({ a: [x, y + 6, z], b: [x, y, z], w: 0.12, c: rgb("#ffd27a"), age: 0, life: 0.02 });
  }

  protected override onSplat(): void {
    this.splat();
  }

  /** Fill one frame without drawing it, and measure what was drawn with `geo`: [min, max]. */
  measure(geo: Geo | null, fill: () => void): [Vec3, Vec3] {
    this.begin(identity());
    fill();
    const lo: Vec3 = [Infinity, Infinity, Infinity];
    const hi: Vec3 = [-Infinity, -Infinity, -Infinity];
    const add = (x: number, y: number, z: number) => {
      lo[0] = Math.min(lo[0], x); lo[1] = Math.min(lo[1], y); lo[2] = Math.min(lo[2], z);
      hi[0] = Math.max(hi[0], x); hi[1] = Math.max(hi[1], y); hi[2] = Math.max(hi[2], z);
    };
    if (geo) for (let i = 0; i < geo.data.length; i += 10) add(geo.data[i], geo.data[i + 1], geo.data[i + 2]);
    for (let i = 0; i < this.nInst; i++) {
      const m = this.inst.subarray(i * 20, i * 20 + 16) as unknown as Mat4;
      for (const cx of [-0.5, 0.5]) for (const cy of [-0.5, 0.5]) for (const cz of [-0.5, 0.5]) {
        const p = apply(m, cx, cy, cz);
        add(p[0], p[1], p[2]);
      }
    }
    this.clearEffects();
    return [lo, hi];
  }

  /** How many boxes the last frame drew. */
  get boxes(): number {
    return this.nInst;
  }

  /** Draw a frame seen from `cam`, with a soft lamp at the eye (reaching `lamp` metres) so the side you look at reads. */
  frame(now: number, dt: number, cam: Mat4, lamp: number, fill: () => void): void {
    if (!this.ready) return;
    this.begin(cam);
    this.updateEffects(now, dt);
    this.skyT = (this.skyT + dt * 250) % 1e6;
    this.frameLights = [{ x: cam[12], y: cam[13], z: cam[14], r: lamp, c: [0.42, 0.36, 0.32] }];
    fill();
    this.drawHazards(now, dt);
    this.render(now, this.frameLights, { hurt: 0, low: 0, dead: 0, tint: [0, 0, 0], tintK: 0 });
  }
}

// ---- the catalogue ------------------------------------------------------------------------

interface Action {
  label: string;
  run?: (s: Showroom, f: Frame) => void;
  /** Play again every so many ms while the asset is shown (effects loop on their own). */
  auto?: number;
}

interface Asset {
  id: string;
  group: string;
  name: string;
  about: string;
  /** Static triangles for variant `v`, built when the asset is shown. */
  geo?: (v: number) => Geo;
  /** Moving parts, glows and lights, every frame. */
  draw?: (s: Showroom, f: Frame) => void;
  variants?: string[];
  actions?: Action[];
  /** Where the camera starts round it: 0 looks at its +z side, the front of stations. */
  yaw?: number;
  pitch?: number;
  /** Framing for assets with nothing solid to measure (effects): centre and radius. */
  frame?: [number, number, number, number];
}

const ASSETS: Asset[] = [];
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
function add(a: Omit<Asset, "id">): void {
  ASSETS.push({ ...a, id: `${slug(a.group)}/${slug(a.name)}` });
}

const BACK = Math.PI + 0.55;
const FRONT = 0.55;
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);

// -- zombies --

/** Words for a zombie's own look. */
function describe(id: number, l: ZombieLook): string {
  const hair = ["bald", "tufts of hair", "long hair", "cropped hair"][l.hair];
  const bits = [`#${id}`, `×${l.h.toFixed(2)} tall`, hair];
  if (l.arm) bits.push(`lost ${l.arm < 0 ? "left" : "right"} arm`);
  if (l.jaw) bits.push("hanging jaw");
  return bits.join(" · ");
}

/** Ids that between them show every look a zombie can have: each hair, a lost arm either side, a jaw, short and tall. */
const LOOKS: number[] = (() => {
  const want: ((l: ZombieLook) => boolean)[] = [
    (l) => l.hair === 0 && !l.arm && !l.jaw,
    (l) => l.hair === 1 && !l.arm && !l.jaw,
    (l) => l.hair === 2 && !l.arm && !l.jaw,
    (l) => l.hair === 3 && !l.arm && !l.jaw,
    (l) => l.arm === -1 && !l.jaw,
    (l) => l.arm === 1 && !l.jaw,
    (l) => l.jaw && !l.arm,
    (l) => l.arm !== 0 && l.jaw,
    (l) => l.h < 0.9 && !l.arm && !l.jaw,
    (l) => l.h > 1.1 && !l.arm && !l.jaw,
  ];
  const ids: number[] = [];
  for (const ok of want) {
    for (let id = 1; id < 20000; id++) {
      if (!ids.includes(id) && ok(zombieLook(id))) {
        ids.push(id);
        break;
      }
    }
  }
  return ids;
})();

const ZOMBIE_ABOUT: Record<number, string> = {
  [ZKind.Shambler]: "The common dead: slow, steady, orange-eyed. Every wave starts with them.",
  [ZKind.Runner]: "Lean and fast, arms swung back. Cyan eyes. From wave 2.",
  [ZKind.Brute]: "Big, slow and wide, red-eyed, hits hard. From wave 4.",
  [ZKind.Crawler]: "Drags itself along the ground, low and hard to hit, and slips under barricades. Yellow eyes. From wave 3.",
  [ZKind.Spitter]: "Stops at range and lobs acid from the sack on its throat. Green eyes. From wave 5.",
  [ZKind.Bloater]: "Slow and swollen, with boils on its belly. Bursts into a choking cloud. Pink eyes. From wave 7.",
  [ZKind.Ram]: "Helmeted and shouldered in iron, head down for the barricades. From wave 8.",
  [ZKind.Screamer]: "Hangs back, head thrown back, and calls: the horde round it walks faster. White eyes. From wave 10.",
  [ZKind.Armoured]: "Plated chest and shoulders that stop most body hits. Blue eyes. From wave 12.",
};

/** A zombie of `kind` with look `id` standing at (x, z), walking, swinging or dying as the frame says. */
function zombieAt(s: Showroom, f: Frame, kind: ZKind, id: number, x: number, z: number, yaw: number): void {
  const def = ZOMBIES[kind];
  const key = `phase${id}`;
  if (f.live) f.mem[key] = (f.mem[key] ?? id) + f.dt * def.speed * (kind === ZKind.Runner ? 2.3 : kind === ZKind.Crawler ? 3.2 : 1.9) / def.size;
  const swing = f.since("Attack");
  const attack = swing < 900 ? Math.sin((swing / 900) * Math.PI) : 0;
  const died = f.since("Die");
  const dying = died < 3200 ? f.now - died : 0;
  // After dying it climbs back out of the earth, as the horde does.
  const up = died - 3200;
  const rise = up >= 0 && up < 1300 ? -1.9 * def.size * (1 - up / 1300) ** 2 : 0;
  const zv: ZView = { id, kind, x, z, yaw, hp: 1, attacking: false, attack, phase: f.mem[key] ?? id, seen: 0, dying, flash: Math.max(0, 1 - f.since("Hit") / 140) };
  s.drawZombie(zv, f.now, rise);
}

for (let k = 0; k < ZOMBIES.length; k++) {
  const kind = k as ZKind;
  const def = ZOMBIES[k];
  const actions: Action[] = [
    { label: "Attack", run: (_s, f) => f.play(kind === ZKind.Spitter ? "spit" : "swipe") },
    { label: "Hit", run: (s, f) => { s.splash(0, 1.3 * def.size, -0.2, 8); f.play(kind === ZKind.Armoured ? "clank" : "hit"); } },
    {
      label: "Die",
      run: (s, f) => {
        s.burstInk(0, 0, def.size);
        s.decal(0, 0, 1, 0.9 + Math.random() * 0.8);
        f.play("kill");
        if (kind === ZKind.Bloater) {
          s.gas(0, 0, f.now + GAS_MS);
          f.play("pop");
        }
      },
    },
  ];
  if (kind === ZKind.Spitter) actions.splice(1, 0, { label: "Spit", run: (s, f) => { s.spitAcid(0, -0.6, 0, -9, 950); f.play("spit"); } });
  add({
    group: "Zombies",
    name: cap(def.name),
    about: ZOMBIE_ABOUT[k] ?? "",
    variants: LOOKS.map((id) => describe(id, zombieLook(id))),
    yaw: BACK,
    draw: (s, f) => zombieAt(s, f, kind, LOOKS[f.v], 0, 0, 0),
    actions,
  });
}

add({
  group: "Zombies",
  name: "The horde, side by side",
  about: "Every kind in a row, in the order they first walk in: shambler, runner, crawler, brute, spitter, bloater, ram, screamer, armoured.",
  yaw: BACK,
  pitch: -0.22,
  draw: (s, f) => {
    const order = [ZKind.Shambler, ZKind.Runner, ZKind.Crawler, ZKind.Brute, ZKind.Spitter, ZKind.Bloater, ZKind.Ram, ZKind.Screamer, ZKind.Armoured];
    order.forEach((kind, i) => zombieAt(s, f, kind, LOOKS[i % LOOKS.length], (i - (order.length - 1) / 2) * 1.9, 0, 0));
  },
  actions: [{ label: "Attack" }, { label: "Die", run: (s, f) => { for (let i = 0; i < 9; i++) s.burstInk((i - 4) * 1.9, 0, 1); f.play("kill"); } }],
});

add({
  group: "Zombies",
  name: "Every look",
  about: "One shambler for each look a zombie can have, worked out from its id: hair, height, a lost arm, a hanging jaw, trousers.",
  yaw: BACK,
  pitch: -0.22,
  draw: (s, f) => LOOKS.forEach((id, i) => zombieAt(s, f, ZKind.Shambler, id, (i - (LOOKS.length - 1) / 2) * 1.2, 0, 0)),
  actions: [{ label: "Attack" }],
});

// -- survivors and weapons --

const survivor = (weapon: number): Survivor => ({
  id: 1, name: "Survivor", uid: "gallery", color: colorFor("gallery"), buf: [], x: 0, y: 0, z: 0, yaw: 0, pitch: 0,
  hp: 100, maxHp: 100, weapon, flags: PFlag.Alive, kills: 0, role: 0, phase: 0, muzzle: 0,
});

add({
  group: "Survivors",
  name: "Survivor",
  about: "How the other players see you: coat in your colour, hat, and the weapon you hold. The coat colour comes from each player's id.",
  variants: WEAPONS.map((w) => `holding the ${w.name} (${w.kind.toLowerCase()})`),
  yaw: BACK,
  draw: (s, f) => {
    const r = survivor(f.v);
    if (f.live) f.mem.phase = (f.mem.phase ?? 0) + f.dt * 5.4 * 1.7;
    r.phase = f.mem.phase ?? 0;
    r.muzzle = Math.max(0, 1 - f.since("Fire") / 90);
    const down = f.since("Down") < 4000;
    if (down) r.flags = 0;
    s.drawSurvivor(r);
  },
  actions: [{ label: "Fire", run: (_s, f) => f.play(WEAPONS[f.v].sound) }, { label: "Down", run: (_s, f) => f.play("down") }],
});

for (const w of WEAPONS) {
  add({
    group: "Weapons",
    name: `${w.name}`,
    about: `${w.kind}. ${w.blurb} Held small and close in first person; this is its real size in gun space.`,
    yaw: -Math.PI / 2 + 0.35,
    pitch: -0.18,
    draw: (s, f) => weaponAt(s, f, w),
    actions: [{
      label: "Fire",
      run: (_s, f) => {
        f.mem.trigger = f.now;
        f.mem.left = w.auto ? Math.max(3, Math.round(1200 / w.interval)) : 1;
        if (w.spin) f.play("spin");
      },
    }],
  });
}

/** A weapon floating at chest height. "Fire" pulls the trigger: one shot, or a short burst from the automatics. */
function weaponAt(s: Showroom, f: Frame, w: Weapon): void {
  const m = translate(identity(), 0, 1.3, 0);
  const pulled = f.now - (f.mem.trigger ?? -1e9);
  // The minigun's barrels spin up with the trigger and run down after, as in your hands.
  const target = w.spin && pulled < w.spin + 1400 ? 38 : 0;
  const rate = f.mem.rate ?? 0;
  f.mem.rate = rate + (target - rate) * Math.min(1, f.dt * (target > rate ? 6 : 1.5));
  f.mem.spin = ((f.mem.spin ?? 0) + f.mem.rate * f.dt) % (Math.PI * 2);
  if ((f.mem.left ?? 0) > 0 && pulled >= (w.spin ?? 0) && f.now - (f.mem.shot ?? -1e9) >= w.interval) {
    f.mem.left = (f.mem.left ?? 1) - 1;
    f.mem.shot = f.now;
    f.mem.rot = Math.random() * Math.PI;
    f.play(w.sound, 0.6);
    const mz = apply(m, w.muzzle[0], w.muzzle[1], w.muzzle[2]);
    if (w.fire === Kind.Flame) s.flame([mz[0], mz[1], mz[2]], [0, 0, -1], w.range, true);
    else if (w.fire === Kind.Grenade) f.mem.grenade = f.now;
    else {
      for (let p = 0; p < Math.min(w.pellets, 8); p++) {
        const sx = (Math.random() - 0.5) * w.spread * 2;
        const sy = (Math.random() - 0.5) * w.spread * 2;
        s.tracer([mz[0], mz[1], mz[2]], [mz[0] + sx * 30, mz[1] + sy * 30, mz[2] - 30], w);
      }
    }
  }
  // The launcher's shell arcs out and blossoms.
  const g = f.now - (f.mem.grenade ?? -1e9);
  if (g < 700) {
    const u = g / 700;
    s.glow(0, 1.3 + 3 * u * (1 - u), -0.5 - 11 * u, 0.35, rgb("#ffb36b"), 1);
    f.mem.burst = 0;
  } else if (g < 1000 && !f.mem.burst) {
    f.mem.burst = 1;
    s.explosion(0, 0.4, -11.5);
    f.play("boom", 0.8);
  }
  s.drawWeapon(m, w, f.mem.spin);
  const flash = Math.max(0, 1 - (f.now - (f.mem.shot ?? -1e9)) / 70);
  if (flash > 0 && w.fire !== Kind.Flame) s.drawMuzzleFlash(m, w, flash, f.mem.rot ?? 0);
}

// -- machines and gear --

add({
  group: "Machines",
  name: "Sentry",
  about: "The team's turret from the Machines branch. Up to six stand round the camp and fire at the nearest zombie.",
  yaw: BACK,
  draw: (s, f) => {
    const aim = f.live ? Math.sin(f.t * 0.7) * 0.9 : 0;
    s.drawSentry(0, 0, aim, f.mem.fired ?? -1e9, f.now);
  },
  actions: [{
    label: "Fire",
    run: (s, f) => {
      f.mem.fired = f.now;
      const aim = f.live ? Math.sin(f.t * 0.7) * 0.9 : 0;
      const head = rotateY(translate(identity(), 0, 1.3, 0), -aim);
      const mz = apply(head, 0, 0.02, -0.85);
      const far = apply(head, 0, 0.02, -30);
      s.tracer([mz[0], mz[1], mz[2]], [far[0], far[1], far[2]], WEAPONS[3]);
      f.play("rifle", 0.5);
    },
  }],
});

for (const def of GEAR) {
  const kind = def.id;
  const actions: Action[] = [];
  if (kind === Gear.Turret) {
    actions.push({
      label: "Fire",
      run: (s, f) => {
        const aim = f.live ? Math.sin(f.t * 0.9) * 1.2 : 0;
        const head = rotateY(translate(identity(), 0, 1.0, 0), -aim);
        const mz = apply(head, 0, 0.02, -0.67);
        const far = apply(head, 0, 0.02, -30);
        s.tracer([mz[0], mz[1], mz[2]], [far[0], far[1], far[2]], WEAPONS[1]);
        f.play("smg", 0.5);
      },
    });
  } else if (kind === Gear.Tesla) {
    actions.push({
      label: "Zap",
      run: (s, f) => {
        const segs: number[][] = [];
        for (let i = 0; i < 4; i++) {
          const a = (i / 4) * Math.PI * 2 + Math.random();
          segs.push([0, 2.05, 0, Math.cos(a) * 5, 1.2, Math.sin(a) * 5]);
        }
        s.arcs(segs);
        f.play("rail", 0.4);
      },
    });
  }
  add({
    group: "Machines",
    name: def.name,
    about: `${kind <= Gear.War ? "A witch's totem" : "An engineer's machine"}. ${def.blurb} Stands ${def.life} seconds.`,
    yaw: BACK,
    draw: (s, f) => {
      const aim = f.live ? Math.sin(f.t * (kind === Gear.Turret ? 0.9 : 0.7)) * 1.2 : 0;
      s.drawGearPiece({ kind, x: 0, z: 0, left: 30 }, f.now, f.dt, aim);
      s.lamp(0, 1.4, 0, 5, rgb(def.color));
    },
    actions,
  });
}

// -- the base --

/** A gate moved to the origin, so its barricade stands there. */
const gateAt = (g: Gate): Gate => ({ ...g, x: 0, z: 0, tx: 1, tz: 0 });
const PLANKS = ["whole", "5 of 6 planks", "4 of 6 planks", "3 of 6 planks", "2 of 6 planks", "1 plank left", "broken"];

for (const [g, where] of [[GATES[0], "sandbag gap"], [GATES[4], "palisade gate"]] as [Gate, string][]) {
  add({
    group: "Base",
    name: `Barricade, ${where}`,
    about: `Planks across a ${where}. They fall away as zombies batter it, leaving splintered stubs when it breaks. Hold E to mend it.`,
    variants: PLANKS,
    yaw: FRONT,
    draw: (s, f) => s.drawBarricade(gateAt(g), 1 - f.v / 6),
  });
}

add({
  group: "Base",
  name: "Palisade",
  about: "Sharpened stakes 22 m out, lashed with two rails, a frame over each of the four gates.",
  geo: () => buildPalisade(),
  pitch: -0.55,
});
add({
  group: "Base",
  name: "Firing steps",
  about: "An earth bank with a plank walk inside the palisade, ramped on the camp side, open at the gates.",
  geo: () => buildSteps(),
  pitch: -0.6,
});
add({
  group: "Base",
  name: "Sniper nest",
  about: "A railed, roofed platform 4.6 m up, its ladder toward the fire. Holds two.",
  geo: () => buildNest(identity()),
  yaw: FRONT,
});

// -- the camp --

/** A station moved to the origin, for effects placed in its frame. */
const stationAt = (id: Station): StationDef => ({ ...STATIONS[id], x: 0, z: 0, rot: 0 });

add({
  group: "Camp",
  name: "Fire pit",
  about: "The camp fire in a ring of stones, a cooking pot hung from a tripod, and logs to sit on.",
  geo: () => {
    const g = new Geo();
    buildFirePit(g);
    return g;
  },
  draw: (s, f) => {
    s.drawFire(f.now, f.dt);
    const fire = 0.85 + 0.15 * Math.sin(f.now * 0.017) * Math.sin(f.now * 0.0071 + 1);
    s.lamp(0, 0.9, 0, 9, [1.4 * fire, 0.84 * fire, 0.4 * fire]);
  },
  yaw: FRONT,
});

const stationAssets: [Station, string, Action[], ((s: Showroom, f: Frame) => void) | undefined][] = [
  [Station.Armory, "The striped stall where each player buys weapons: rifles on the back wall, rounds on the shelf, the till on the counter.",
    [{ label: "Buy", run: (s, f) => { s.purchase(1500, stationAt(Station.Armory)); f.play("till"); } }],
    (s, f) => s.lamp(0, 2.0, 1.3, 6, [0.6 + (f.since("Buy") < 1500 ? 0.8 : 0), 0.49, 0.32])],
  [Station.Bench, "The team's upgrade tree is bought here: a workbench, tools on a pegboard, a glowing blueprint under a lamp.",
    [{ label: "Buy", run: (s, f) => { s.purchase(4000, stationAt(Station.Bench)); f.play("till"); } }],
    (s) => s.lamp(0.35, 1.4, 0.1, 4, [0.7, 0.62, 0.44])],
  [Station.Supply, "Second wind and mortar strikes: an A-frame tent, a medic chest and a field radio whose light blinks.",
    [{ label: "Buy", run: (s, f) => { s.purchase(800, stationAt(Station.Supply)); f.play("till"); } }],
    (s, f) => s.drawRadioLight(identity(), f.now)],
  [Station.Clock, "Wind it to call the next wave: a wooden tower with a clock on both faces, a bell and a winch.",
    [{ label: "Wind", run: (_s, f) => f.play("chime", 0.8) }],
    (s, f) => {
      const winding = f.since("Wind") < 3000;
      f.mem.hand = (f.mem.hand ?? 0) + f.dt * (winding ? 14 : f.live ? 0.25 : 0);
      s.drawClockHands(identity(), f.mem.hand);
      s.glow(0, CLOCK_Y, 0.8, 1.3, rgb("#ffe3a0"), 0.16 + 0.08 * Math.sin(f.now / 250));
      s.lamp(0, CLOCK_Y, 1.2, 6, [0.5, 0.45, 0.32]);
    }],
  [Station.Muster, "Pick a role here: a notice board pinned with the roles' coloured cards, under a little roof.", [], undefined],
];
for (const [id, about, actions, draw] of stationAssets) {
  add({
    group: "Camp",
    name: STATIONS[id].name,
    about,
    geo: () => {
      const g = new Geo();
      buildStation(g, id, identity());
      return g;
    },
    draw,
    actions,
    yaw: FRONT,
  });
}

// -- the field's props --

const PROPS: [PropKind, string, string, number][] = [
  ["tree", "Dead tree", "Bare branches, some with a few red and gold leaves left, in the line behind the water tower and round the field.", 8],
  ["rock", "Rock", "A lumpy boulder.", 4],
  ["stone", "Standing stone", "The ring of stones 80 m out that players cannot pass, each with a faint glowing rune.", 4],
  ["lantern", "Lantern post", "A lantern on a bent post. Eight of them light the camp.", 1],
  ["sandbag", "Sandbags", "One stretch of the sandbag ring round the camp.", 4],
  ["crate", "Crate", "Crates of cash round the camp, some with a shovel or a pick leaning on them.", 3],
  ["barrel", "Barrel", "Barrels against the supply tent.", 3],
  ["sacks", "Sacks", "A heap of grain sacks by the supply tent.", 3],
  ["woodpile", "Woodpile", "Split logs between stakes by the armory, a chopping block with its axe in it.", 2],
  ["bedroll", "Bedroll", "A bedroll by the fire, its corner turned back.", 4],
  ["post", "Fence post", "A leaning post out on the field.", 1],
  ["ruin", "Ruined wall", "A stretch of the farmhouse ruins to the north-east.", 3],
  ["bank", "Ditch bank", "Earth heaped up beside the ditch to the north-west.", 3],
  ["tower", "Water tower", "The water tower to the west: splayed legs, braces, a tank and a ladder.", 1],
  ["cart", "Broken cart", "A broken cart off the old road, one wheel in the grass.", 1],
  ["sign", "Signpost", "By the south gap, pointing down the road and back to camp.", 1],
  ["pebble", "Pebble", "Pebbles strewn round the camp.", 4],
  ["tuft", "Grass tuft", "Thicker grass round the camp.", 4],
];
/** Kinds whose look is seeded by where they stand rather than by the scenery's stream. */
const PLACED = new Set<PropKind>(["barrel", "sacks", "woodpile", "bedroll"]);
const CRATES = [["with a shovel", 1.5], ["with a pick", 0.2], ["bare", 0.7]] as const;

for (const [kind, name, about, n] of PROPS) {
  const tpl: Prop = MAP.props.find((p) => p.kind === kind) ?? { kind, x: 0, z: 0, rot: 0, s: 1 };
  add({
    group: "Field",
    name,
    about,
    variants: kind === "crate" ? CRATES.map((c) => c[0]) : n > 1 ? Array.from({ length: n }, (_, i) => `variant ${i + 1}`) : undefined,
    geo: (v) => {
      const g = new Geo();
      const p: Prop = { ...tpl, x: PLACED.has(kind) ? v * 1.37 : 0, z: 0, rot: kind === "crate" ? CRATES[v][1] : 0, s: kind === "tree" ? 1 + v * 0.06 : tpl.s };
      buildProp(g, p, mulberry32(1000 + v * 7919));
      return g;
    },
    draw: kind === "lantern"
      ? (s, f) => {
          const k = 0.8 + 0.2 * Math.sin(f.now * 0.013) * Math.sin(f.now * 0.007);
          s.glow(0.52, 2.12, 0, 0.9, rgb("#ffb46a"), 0.55 * k);
          s.lamp(0.52, 2.1, 0, 11, [1.1, 0.78, 0.46]);
        }
      : undefined,
    yaw: FRONT,
  });
}

add({
  group: "Field",
  name: "The whole field",
  about: "Everything together as the camp stands fully built: props, stations, the palisade, steps and nest, barricades and six sentries.",
  geo: () => {
    const g = new Geo();
    g.data = buildScenery().data.concat(buildPalisade().data, buildSteps().data, buildNest().data);
    return g;
  },
  draw: (s, f) => {
    s.drawFire(f.now, f.dt);
    s.lamp(0, 0.9, 0, 9, [1.3, 0.8, 0.4]);
    for (const g of GATES) s.drawBarricade(g, 1);
    for (let i = 0; i < 6; i++) {
      const a = ([45, 225, 135, 315, 0, 180][i] * Math.PI) / 180;
      const r = i < 4 ? 9.2 : 8.2;
      s.drawSentry(Math.cos(a) * r, Math.sin(a) * r, f.live ? Math.sin(f.t * 0.5 + i) : 0, -1e9, f.now);
    }
    const clock = STATIONS[Station.Clock];
    f.mem.hand = (f.mem.hand ?? 0) + f.dt * 0.25;
    s.drawClockHands(rotateY(translate(identity(), clock.x, 0, clock.z), clock.rot), f.mem.hand);
  },
  // The camp and its walls; zoom out for the ruins, the tower and the stones.
  frame: [0, 0, 0, 30],
  pitch: -0.55,
});

// -- power-ups --

POWERS.forEach((p, kind) => {
  add({
    group: "Power-ups",
    name: p.name,
    about: `${p.text}${p.ms ? ` (${p.ms / 1000} s)` : ""}. Dropped by the horde, it waits under a pillar of light for anyone to walk over it.`,
    draw: (s, f) => {
      if (f.since("Grab") < 1600) return;
      s.drawPickup({ kind, x: 0, z: 0, id: 0 }, f.live ? f.now : 0);
      s.lamp(0, 1.4, 0, 7, rgb(p.color).map((c) => c * 1.3) as Vec3);
    },
    actions: [{
      label: "Grab",
      run: (s, f) => {
        s.light(0, 1.5, 0, p.color, 16, 500);
        s.burstInk(0, 0, 0.6);
        if (kind === 3) s.nuke();
        f.play("chime");
      },
    }],
    yaw: FRONT,
    pitch: -0.25,
    frame: [0, 1.1, 0, 1.4],
  });
});

// -- effects --

const SPOT: [number, number, number, number] = [0, 1, 0, 4];

add({ group: "Effects", name: "Explosion", about: "A grenade or mortar shell going off: fire, smoke, sparks, a flash of light and a scorch mark.", frame: SPOT,
  actions: [{ label: "Play", auto: 2600, run: (s, f) => { s.explosion(0, 0.4, 0); f.play("boom"); } }] });
add({
  group: "Effects", name: "Mortar strike", about: "Called from the supply tent: shells whistle down out of the sky in streaks of light and burst.", frame: [0, 2, 0, 6],
  draw: (s, f) => {
    const t = f.since("Play");
    if (t < 1100) {
      const left = (1100 - t) / 1000;
      if (left < 0.7) s.streak(0, left * 60, 0);
    } else if (t < 1500 && !f.mem.burst) {
      f.mem.burst = 1;
      s.explosion(0, 0.2, 0);
      s.decal(0, 0, 2, 3.2);
      f.play("boom");
    }
  },
  actions: [{ label: "Play", auto: 3000, run: (_s, f) => { f.mem.burst = 0; f.play("whistle"); } }],
});
add({ group: "Effects", name: "Blast round", about: "The Blast rounds upgrade: a kill bursts in a ring of fire that hurts the zombies round it.", frame: SPOT,
  actions: [{ label: "Play", auto: 2000, run: (s, f) => { s.blast(0, 0, 2.8); f.play("boom", 0.5); } }] });
add({ group: "Effects", name: "Ink burst", about: "A zombie falls apart into ink and ash and leaves a stain on the ground.", frame: SPOT,
  actions: [{ label: "Play", auto: 2000, run: (s, f) => { s.burstInk(0, 0, 1); s.decal(0, 0, 1, 1.2); f.play("kill"); } }] });
add({ group: "Effects", name: "Hit splash", about: "Ink spatter where a round lands in a zombie. Crits throw more.", frame: [0, 1.4, 0, 2],
  variants: ["body hit", "crit"],
  actions: [{ label: "Play", auto: 900, run: (s, f) => { s.splash(0, 1.4, 0, f.v ? 14 : 8); f.play(f.v ? "head" : "hit"); } }] });
add({ group: "Effects", name: "Dust", about: "A round strikes the ground or a wall.", frame: [0, 0.6, 0, 1.6],
  actions: [{ label: "Play", auto: 700, run: (s) => s.dust(0, 0.3, 0) }] });
add({ group: "Effects", name: "Acid spit", about: "A spitter's glob arcs through the air and splashes green where it lands.", frame: [0, 2, 0, 7],
  actions: [{ label: "Play", auto: 2200, run: (s, f) => { s.spitAcid(-6, 0, 6, 0, 1000); f.play("spit"); } }] });
add({ group: "Effects", name: "Gas cloud", about: "What a bloater leaves when it bursts: a choking cloud 3.2 m across for 4.5 seconds.", frame: [0, 1, 0, 5],
  actions: [{ label: "Play", auto: 5200, run: (s, f) => { s.gas(0, 0, f.now + GAS_MS); f.play("pop"); } }] });
add({ group: "Effects", name: "Chain lightning", about: "Hits arc on to the zombies nearby, in jagged bolts.", frame: [0, 1.3, 0, 6],
  actions: [{
    label: "Play", auto: 900,
    run: (s, f) => {
      const pts = [[-6, 1.3, 0], [-2, 1.5, 2], [2, 1.2, -1.5], [6, 1.4, 1]];
      s.arcs(pts.slice(1).map((b, i) => [...pts[i], ...b]));
      f.play("rail", 0.3);
    },
  }] });
add({
  group: "Effects", name: "Flame jet", about: "The flamethrower's short river of fire.", frame: [0, 1.3, 0, 4],
  draw: (s, f) => {
    if (f.since("Play") < 1500) s.flame([-3, 1.3, 0], [1, 0, 0], WEAPONS[4].range, true);
  },
  actions: [{ label: "Play", auto: 2400, run: (_s, f) => f.play("flame") }],
});
add({
  group: "Effects", name: "Tracers", about: "Each weapon's tracer: colour, width and how long it lingers. The railgun's leaves sparks along its line.", frame: [0, 1.3, 0, 7],
  variants: WEAPONS.map((w) => w.name),
  actions: [{ label: "Play", auto: 700, run: (s, f) => { s.tracer([-7, 1.3, 0], [7, 1.3, 0], WEAPONS[f.v]); f.play(WEAPONS[f.v].sound, 0.4); } }],
});
add({ group: "Effects", name: "Coins", about: "Coins jump off a station's counter whenever someone buys there. The burst grows with the price.", frame: [0, 1.2, 0, 3],
  variants: ["$100", "$10K", "$10M"],
  actions: [{ label: "Play", auto: 2400, run: (s, f) => { s.purchase([100, 1e4, 1e7][f.v], { ...stationAt(Station.Bench) }); f.play("till"); } }] });
add({ group: "Effects", name: "Smoke puff", about: "The puff a grenade leaves along its arc.", frame: [0, 1, 0, 1.5],
  actions: [{ label: "Play", auto: 400, run: (s) => s.smoke(0, 1, 0) }] });
add({ group: "Effects", name: "Ground stains", about: "What stays on the ground: ink where a zombie fell, scorch where something blew up. They fade over a minute and a half.", frame: [0, 0, 0, 4],
  actions: [{ label: "Play", auto: 4000, run: (s) => { s.decal(-1.6, 0, 1, 1.4); s.decal(1.6, 0, 2, 2.4); s.decal(0, 1.8, 1, 0.9); } }] });
add({ group: "Effects", name: "Nuke", about: "The Nuke power-up: everything on the field drops dead and the screen whites out.", frame: SPOT,
  actions: [{ label: "Play", auto: 3000, run: (s, f) => { s.nuke(); f.play("boom"); } }] });

// -- sounds --

/** Every sound the game makes, by what it is for. A missing one fails the type check. */
const SOUNDS: Record<Sfx, string> = {
  pistol: "Pistol shot", smg: "SMG shot", shotgun: "Shotgun blast", rifle: "Rifle shot", flame: "Flamethrower",
  sniper: "Marksman rifle", launcher: "Grenade launcher", minigun: "Minigun", rail: "Railgun", spin: "Minigun spinning up",
  boom: "Explosion", whistle: "Mortar shell falling", hit: "Hit", head: "Head shot or crit", kill: "Kill", hurt: "You are hit",
  reload: "Reload", empty: "Empty magazine", swap: "Weapon swap", groan: "Zombie groan", swipe: "Zombie swipe",
  skitter: "Crawler skitter", gurgle: "Spitter gurgle", spit: "Acid spit", splat: "Acid splash", bloat: "Bloater",
  pop: "Bloater bursts", bellow: "Ram bellow", scream: "Screamer's call", clank: "Round off armour", till: "Till (bought)",
  deny: "Can't afford", chime: "Chime (clock wound, totem)", wave: "Wave begins", clear: "Wave held", down: "Player down", revive: "Revive",
};

// ---- the gallery UI --------------------------------------------------------------------------

const KEY = "horde.gallery";

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text) el.textContent = text;
  return el;
}

/** Mount the gallery in `ctx.root`. Returns the cleanup. */
export function mountGallery(ctx: GameContext): () => void {
  const root = ctx.root;
  root.classList.add("hz", "hza");
  const stageEl = h("div", "hza-stage");
  const side = h("aside", "hza-side");
  const card = h("section", "hza-card");
  const help = h("p", "hza-help", "Drag to turn · right-drag or shift-drag to move · wheel to zoom · ←/→ asset · ↑/↓ variant · Space plays · T turntable · F frames · M mutes");
  stageEl.append(card, help);
  root.append(side, stageEl);

  const show = new Showroom(stageEl);
  const audio = new Audio();
  show.splat = () => audio.play("splat", 0.8);

  // -- sidebar --
  const head = h("header", "hza-head");
  const back = h("button", "hza-btn ghost", "← Lobby");
  back.addEventListener("click", ctx.exit);
  const title = h("div", "hza-title");
  title.append(h("b", "", "Pale Horde"), h("span", "", "Asset lobby · admins only"));
  head.append(back, title);
  const search = h("input", "hza-search");
  search.type = "search";
  search.placeholder = `Search ${ASSETS.length + Object.keys(SOUNDS).length} assets`;
  search.setAttribute("aria-label", "Search assets");
  const nav = h("nav", "hza-list");
  side.append(head, search, nav);

  const items = new Map<string, HTMLButtonElement>();
  const groups = [...new Set(ASSETS.map((a) => a.group))];
  let visible: Asset[] = ASSETS;
  const renderList = () => {
    const q = search.value.trim().toLowerCase();
    const hit = (s: string) => q.split(/\s+/).every((w) => s.toLowerCase().includes(w));
    visible = ASSETS.filter((a) => !q || hit(`${a.group} ${a.name} ${a.about}`));
    items.clear();
    nav.replaceChildren();
    for (const g of groups) {
      const list = visible.filter((a) => a.group === g);
      if (!list.length) continue;
      const sec = h("section");
      const hd = h("h2", "", g);
      hd.append(h("span", "", String(list.length)));
      sec.append(hd);
      for (const a of list) {
        const b = h("button", "hza-item", a.name);
        b.addEventListener("click", () => select(a));
        if (a === current) b.setAttribute("aria-current", "true");
        items.set(a.id, b);
        sec.append(b);
      }
      nav.append(sec);
    }
    const sounds = (Object.keys(SOUNDS) as Sfx[]).filter((k) => !q || hit(`sounds ${k} ${SOUNDS[k]}`));
    if (sounds.length) {
      const sec = h("section");
      const hd = h("h2", "", "Sounds");
      hd.append(h("span", "", String(sounds.length)));
      sec.append(hd);
      const amb = h("button", "hza-item hza-sound", ambience ? "♪ Ambience: on" : "♪ Ambience: off");
      amb.title = "The field's own sounds: the fire, crickets, the horde far off, crows (the wind is always on).";
      amb.addEventListener("click", () => {
        ambience = !ambience;
        amb.textContent = ambience ? "♪ Ambience: on" : "♪ Ambience: off";
      });
      sec.append(amb);
      for (const k of sounds) {
        const b = h("button", "hza-item hza-sound", `♪ ${SOUNDS[k]}`);
        b.title = `"${k}"`;
        b.addEventListener("click", () => {
          wake();
          audio.play(k);
        });
        sec.append(b);
      }
      nav.append(sec);
    }
    if (!nav.childElementCount) nav.append(h("p", "hza-empty", "Nothing matches."));
  };
  let ambience = false;

  // -- the card --
  const kicker = h("div", "hza-kicker");
  const name = h("h1");
  const about = h("p", "hza-about");
  const varRow = h("div", "hza-row");
  const actRow = h("div", "hza-row");
  const stats = h("p", "hza-stats");
  card.append(kicker, name, about, varRow, actRow, stats);

  // -- state --
  let current: Asset = ASSETS[0];
  let variant = 0;
  let geo: Geo | null = null;
  let shownAt = 0;
  let acted: Record<string, number> = {};
  let autoAt: Record<string, number> = {};
  let mem: Record<string, number> = {};
  let live = true;
  let turn = true;
  const cam = { yaw: 0, pitch: -0.3, dist: 5, target: [0, 1, 0] as Vec3, r: 1 };
  let dims = "";

  const frameOf = (now: number, dt: number): Frame => ({
    now, dt, t: (now - shownAt) / 1000, v: variant, live, mem,
    since: (label) => (label in acted ? now - acted[label] : Infinity),
    play: (sfx, volume = 1) => audio.play(sfx, volume),
  });

  const toggle = (label: string, on: () => boolean, flip: () => void) => {
    const b = h("button", "hza-btn ghost", label);
    const sync = () => b.setAttribute("aria-pressed", String(on()));
    b.addEventListener("click", () => (flip(), sync()));
    sync();
    return b;
  };

  const act = (a: Action) => {
    wake();
    const now = performance.now();
    acted[a.label] = now;
    autoAt[a.label] = now;
    a.run?.(show, frameOf(now, 0));
  };

  const renderCard = () => {
    const list = visible.includes(current) ? visible : ASSETS;
    kicker.textContent = `${current.group} · ${list.indexOf(current) + 1} of ${list.length}`;
    name.textContent = current.name;
    about.textContent = current.about;
    varRow.replaceChildren();
    if (current.variants && current.variants.length > 1) {
      const prev = h("button", "hza-btn ghost", "‹");
      prev.title = "Previous variant (↑)";
      prev.addEventListener("click", () => setVariant(variant - 1));
      const next = h("button", "hza-btn ghost", "›");
      next.title = "Next variant (↓)";
      next.addEventListener("click", () => setVariant(variant + 1));
      const label = h("span", "hza-variant", `${variant + 1}/${current.variants.length} · ${current.variants[variant]}`);
      varRow.append(prev, label, next);
    }
    actRow.replaceChildren();
    for (const a of current.actions ?? []) {
      const b = h("button", "hza-btn", a.label);
      b.addEventListener("click", () => act(a));
      actRow.append(b);
    }
    actRow.append(
      toggle("Turntable", () => turn, () => (turn = !turn)),
      toggle("Motion", () => live, () => (live = !live)),
      toggle("Sound", () => !audio.muted, () => (wake(), audio.toggle())),
    );
    stats.textContent = dims;
  };

  /** Point the camera at what is shown, from the asset's own side. */
  const reframe = (lo: Vec3, hi: Vec3) => {
    const empty = !Number.isFinite(lo[0]);
    const fr = current.frame;
    if (fr || empty) {
      const [x, y, z, r] = fr ?? [0, 1, 0, 3];
      cam.target = [x, y, z];
      cam.r = r;
    } else {
      cam.r = Math.max(0.15, Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2);
      // Aim a little below the middle, so the model sits above the card.
      cam.target = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2 - cam.r * 0.2, (lo[2] + hi[2]) / 2];
    }
    cam.dist = (cam.r / Math.tan(FOV / 2)) * 1.45 + 0.2;
    cam.yaw = current.yaw ?? 0.55;
    cam.pitch = current.pitch ?? -0.3;
  };

  const build = (refit: boolean) => {
    geo = current.geo?.(variant) ?? null;
    show.setStatic(geo);
    mem = {};
    acted = {};
    autoAt = {};
    shownAt = performance.now();
    const f = frameOf(shownAt, 0);
    const [lo, hi] = show.measure(geo, () => current.draw?.(show, f));
    mem = {};
    const tris = geo ? geo.data.length / 30 : 0;
    const boxes = show.boxes;
    dims = Number.isFinite(lo[0])
      ? `${(hi[0] - lo[0]).toFixed(2)} × ${(hi[1] - lo[1]).toFixed(2)} × ${(hi[2] - lo[2]).toFixed(2)} m · ${tris ? `${tris.toLocaleString()} static triangles` : "no static mesh"}${boxes ? ` · ${boxes} moving boxes` : ""}`
      : "An effect: particles, light and decals, played on the field.";
    if (refit) reframe(lo, hi);
    renderCard();
  };

  const setVariant = (v: number) => {
    const n = current.variants?.length ?? 1;
    variant = ((v % n) + n) % n;
    build(false);
  };

  const select = (a: Asset) => {
    items.get(current.id)?.removeAttribute("aria-current");
    current = a;
    variant = 0;
    items.get(a.id)?.setAttribute("aria-current", "true");
    items.get(a.id)?.scrollIntoView({ block: "nearest" });
    try {
      localStorage.setItem(KEY, a.id);
    } catch {
      // storage unavailable
    }
    build(true);
  };

  const step = (d: number) => {
    const list = visible.length ? visible : ASSETS;
    const i = list.indexOf(current);
    select(list[(i + d + list.length) % list.length]);
  };

  search.addEventListener("input", () => {
    renderList();
    renderCard();
  });

  // -- input --
  const wake = () => audio.unlock();
  let drag: { x: number; y: number; pan: boolean; id: number } | null = null;
  const canvas = show.canvas;
  const onDown = (e: PointerEvent) => {
    wake();
    drag = { x: e.clientX, y: e.clientY, pan: e.button === 2 || e.shiftKey, id: e.pointerId };
    canvas.setPointerCapture(e.pointerId);
  };
  const onMove = (e: PointerEvent) => {
    if (!drag || drag.id !== e.pointerId) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    drag.x = e.clientX;
    drag.y = e.clientY;
    if (drag.pan) {
      const r = rotateY(identity(), -cam.yaw);
      const k = cam.dist * 0.0016;
      const right = apply(r, 1, 0, 0);
      cam.target = [cam.target[0] - right[0] * dx * k, Math.max(-0.5, cam.target[1] + dy * k), cam.target[2] - right[2] * dx * k];
    } else {
      cam.yaw -= dx * 0.008;
      cam.pitch = Math.max(-1.5, Math.min(0.35, cam.pitch - dy * 0.006));
    }
  };
  const onUp = (e: PointerEvent) => {
    if (drag?.id === e.pointerId) drag = null;
  };
  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    cam.dist = Math.max(0.25, Math.min(400, cam.dist * Math.exp(e.deltaY * 0.0012)));
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.target instanceof HTMLInputElement) {
      if (e.key === "Escape" || e.key === "Enter") search.blur();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key;
    if (k === "ArrowRight" || k === "ArrowLeft") step(k === "ArrowRight" ? 1 : -1);
    else if (k === "ArrowDown" || k === "ArrowUp") setVariant(variant + (k === "ArrowDown" ? 1 : -1));
    else if (k === " ") {
      const a = current.actions?.[0];
      if (a) act(a);
    } else if (k === "t" || k === "T") (turn = !turn), renderCard();
    else if (k === "f" || k === "F") build(true);
    else if (k === "m" || k === "M") (audio.toggle(), renderCard());
    else if (k === "/") search.focus();
    else return;
    e.preventDefault();
  };
  canvas.addEventListener("pointerdown", onDown);
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerup", onUp);
  canvas.addEventListener("pointercancel", onUp);
  canvas.addEventListener("wheel", onWheel, { passive: false });
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  window.addEventListener("keydown", onKey);

  // -- the loop --
  let raf = 0;
  let last = performance.now();
  const loop = () => {
    raf = requestAnimationFrame(loop);
    ctx.perf.begin();
    const now = performance.now();
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    if (turn && !drag) cam.yaw += dt * 0.3;
    for (const a of current.actions ?? []) {
      if (a.auto && now - (autoAt[a.label] ?? -Infinity) >= a.auto) act(a);
    }
    if (ambience) audio.ambient(dt, false, 3);
    const r = rotateX(rotateY(identity(), -cam.yaw), cam.pitch);
    const fwd = apply(r, 0, 0, -1);
    const eye: Vec3 = [cam.target[0] - fwd[0] * cam.dist, cam.target[1] - fwd[1] * cam.dist, cam.target[2] - fwd[2] * cam.dist];
    // Never under the ground.
    eye[1] = Math.max(0.15, eye[1]);
    const m = rotateX(rotateY(translate(identity(), eye[0], eye[1], eye[2]), -cam.yaw), cam.pitch);
    ctx.perf.mark("update");
    const f = frameOf(now, dt);
    show.frame(now, dt, m, Math.max(6, cam.dist * 1.8), () => current.draw?.(show, f));
    ctx.perf.mark("render");
  };

  // Start where the last visit left off.
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(KEY);
  } catch {
    // storage unavailable
  }
  current = ASSETS.find((a) => a.id === saved) ?? ASSETS[0];
  renderList();
  select(current);
  raf = requestAnimationFrame(loop);
  // `?debug` exposes the gallery for automated screenshots and tinkering.
  if (new URLSearchParams(location.search).has("debug")) {
    (window as unknown as { hordeGallery?: unknown }).hordeGallery = { assets: ASSETS, select: (id: string) => select(ASSETS.find((a) => a.id === id) ?? current), cam };
  }

  return () => {
    cancelAnimationFrame(raf);
    window.removeEventListener("keydown", onKey);
    show.destroy();
    root.classList.remove("hz", "hza");
  };
}
