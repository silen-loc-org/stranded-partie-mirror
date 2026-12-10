// Arcana game logic. Everything runs on the clients; the relay only forwards.
//
// Authority model:
// * Each client owns its own wizard: movement, mana, health, level.
// * Casts are broadcast once; every client simulates the projectile path
//   deterministically from the cast time (clock-synced via the relay).
// * Each client only checks projectiles against its *own* wizard, applies the
//   damage and reports HIT/DEATH. Attackers award themselves XP from those.
// * Deaths, level progress and chat are persisted in the room history, so a
//   rejoining player restores their level and everyone sees the hall of fame.

import type { GameContext } from "../types";
import { Audio, type Sfx } from "./audio";
import {
  BLINK_RANGE, FROST_SLOW_MS, MAX_LEVEL, METEOR_RANGE, NOVA_SHARDS, PERKS, PLAYER_R, RESPAWN_MS,
  SPAWN_SHIELD_MS, SPAWNS, SPELLS, SpellId, blocked, colorFor, resolveCircle, segDist2, stats,
  xpToNext, type Perk, type Stats,
} from "./data";
import { Hud } from "./hud";
import {
  Flag, Msg, decode, encodeCast, encodeChat, encodeDeath, encodeHit, encodeProgress, encodeState,
  type CastMsg, type StateMsg,
} from "./wire";

const SEND_INTERVAL = 1000 / 30;
/** Shortest gap between sends, so key mashing can't flood the relay. */
const MIN_SEND_GAP = 1000 / 120;
const INTERP_DELAY = 100;

export interface Me {
  x: number;
  y: number;
  aim: number;
  hp: number;
  mana: number;
  level: number;
  xp: number;
  perks: number[];
  kills: number;
  deaths: number;
  alive: boolean;
  respawnAt: number;
  shieldUntil: number;
  slowUntil: number;
  lastHurt: number;
  cds: Record<number, number>;
  killedBy: string;
}

export interface Remote {
  id: number;
  name: string;
  uid: string;
  color: string;
  buf: StateMsg[];
  x: number;
  y: number;
  aim: number;
  hp: number;
  maxHp: number;
  level: number;
  flags: number;
  kills: number;
  deaths: number;
  flash: number;
}

export interface Projectile {
  key: number;
  owner: number;
  spell: SpellId;
  x0: number;
  y0: number;
  dx: number;
  dy: number;
  speed: number;
  t0: number;
  life: number;
  r: number;
  damage: number;
  x: number;
  y: number;
  px: number;
  py: number;
  dead: boolean;
}

export interface Meteor {
  key: number;
  owner: number;
  x: number;
  y: number;
  t0: number;
  impact: number;
  damage: number;
  r: number;
  done: boolean;
}

export interface FeedItem {
  html: string;
  at: number;
}

/** What the game logic needs from a renderer. Arcana draws in 2D, Arcana 3D in WebGL. */
export interface ArcanaView {
  /** The element that receives mouse input. */
  readonly canvas: HTMLCanvasElement;
  /** Screen (CSS px) to arena coordinates. */
  toWorld(sx: number, sy: number): { x: number; y: number };
  burst(x: number, y: number, color: string, n: number, speed: number): void;
  ring(x: number, y: number, color: string, r: number): void;
  floater(x: number, y: number, text: string, color: string): void;
  announce(text: string): void;
  trail(p: Projectile): void;
  draw(now: number, dt: number): void;
  destroy(): void;
}

export interface GameOptions {
  /** Shown in the top bar. */
  title: string;
  view(game: Game, root: HTMLElement): ArcanaView;
}

const keyOf = (owner: number, seq: number) => owner * 65536 + (seq & 0xffff);

export class Game {
  readonly net: GameContext["net"];
  readonly ctx: GameContext;
  readonly title: string;
  readonly audio = new Audio();
  readonly color: string;
  me: Me;
  st: Stats;
  remotes = new Map<number, Remote>();
  projectiles: Projectile[] = [];
  meteors: Meteor[] = [];
  /** All-time kills/deaths in this room, rebuilt from the persisted history. */
  fame = new Map<string, { name: string; kills: number; deaths: number }>();
  perkOffer: Perk[] = [];
  pendingPerks = 0;
  synced = false;
  shake = 0;
  hurtFlash = 0;

  // Input
  keys = new Set<string>();
  mouse = { x: 0, y: 0, left: false, right: false };
  typing = false;

  private view: ArcanaView;
  private hud: Hud;
  private seq = 0;
  private lastSend = 0;
  /** Movement input last frame (-1..1 per axis), to send right away when it changes. */
  private lastDir = 4;
  private dirChanged = false;
  private lastFrame = 0;
  private raf = 0;
  private stopped = false;
  private restored: { level: number; xp: number; perks: number[] } | null = null;
  private levels = new Map<string, number>();
  private unsubs: (() => void)[] = [];

  constructor(ctx: GameContext, opts: GameOptions) {
    this.ctx = ctx;
    this.title = opts.title;
    this.net = ctx.net;
    this.color = colorFor(ctx.uid);
    this.me = {
      x: 0, y: 0, aim: 0, hp: 100, mana: 100, level: 1, xp: 0, perks: [], kills: 0, deaths: 0,
      alive: true, respawnAt: 0, shieldUntil: 0, slowUntil: 0, lastHurt: 0, cds: {}, killedBy: "",
    };
    this.st = stats(1, []);
    this.view = opts.view(this, ctx.root);
    this.hud = new Hud(this, ctx.root);
    this.respawn();
    this.listen();
    this.bindInput();
    this.raf = requestAnimationFrame(this.frame);
  }

  destroy(): void {
    this.stopped = true;
    cancelAnimationFrame(this.raf);
    this.unsubs.forEach((u) => u());
    this.view.destroy();
    this.hud.destroy();
  }

  // ---- networking -------------------------------------------------------

  private listen(): void {
    const net = this.net;
    this.unsubs.push(
      net.on("joined", () => {
        this.remotes.clear();
        this.synced = false;
      }),
      net.on("synced", () => {
        this.synced = true;
        if (this.restored) {
          const r = this.restored;
          this.restored = null;
          if (r.level > this.me.level || (r.level === this.me.level && r.xp > this.me.xp)) {
            this.me.level = r.level;
            this.me.xp = r.xp;
            this.me.perks = r.perks;
            this.recompute();
            this.me.hp = this.st.maxHp;
            this.feed(`<b>Welcome back.</b> Restored level ${r.level} from the room history.`);
          }
        }
        this.sendState(net.now());
      }),
      net.on("peer_left", ({ id }) => {
        this.remotes.delete(id);
      }),
      net.on("event", (e) => {
        const msg = decode(e.data);
        if (!msg) return;
        switch (msg.type) {
          case Msg.State:
            this.onState(e.from, msg.m);
            break;
          case Msg.Cast:
            if (!e.replay) this.onCast(e.from, msg.m, false);
            break;
          case Msg.Hit:
            if (!e.replay) this.onHit(e.from, msg.m.owner, msg.m.seq, msg.m.damage, msg.m.spell, msg.m.x, msg.m.y);
            break;
          case Msg.Death: {
            const d = msg.m;
            this.recordDeath(d.killerUid, d.killerName, d.victimUid, d.victimName, d.spell, e.replay);
            if (e.replay) break;
            this.view.burst(d.x, d.y, colorFor(d.victimUid), 60, 320);
            this.audio.play("death", this.volumeAt(d.x, d.y));
            if (d.killerUid === this.ctx.uid) {
              this.me.kills++;
              this.audio.play("kill");
              this.view.announce(`You vanquished ${d.victimName}`);
              this.gainXp(50 + 15 * d.victimLevel);
            }
            break;
          }
          case Msg.Progress: {
            const p = msg.m;
            if (p.uid === this.ctx.uid) {
              if (e.replay) this.restored = { level: p.level, xp: p.xp, perks: p.perks };
              break;
            }
            const before = this.levels.get(p.uid) ?? 0;
            this.levels.set(p.uid, p.level);
            if (!e.replay && p.level > before && before > 0) this.feed(`<b>${esc(p.name)}</b> reached level ${p.level}`);
            break;
          }
          case Msg.Chat:
            this.hud.chat(msg.m.name, msg.m.text, colorFor(msg.m.uid), e.replay, e.at);
            break;
        }
      }),
    );
  }

  private onState(from: number, s: StateMsg): void {
    let r = this.remotes.get(from);
    if (!r) {
      const peer = this.net.peers.get(from);
      if (!peer) return;
      r = {
        id: from, name: peer.name, uid: peer.uid, color: colorFor(peer.uid), buf: [],
        x: s.x, y: s.y, aim: s.aim, hp: s.hp, maxHp: s.maxHp, level: s.level, flags: s.flags,
        kills: s.kills, deaths: s.deaths, flash: 0,
      };
      this.remotes.set(from, r);
    }
    const last = r.buf[r.buf.length - 1];
    if (last && s.t <= last.t) return;
    r.buf.push(s);
    if (r.buf.length > 40) r.buf.splice(0, r.buf.length - 40);
    r.hp = s.hp;
    r.maxHp = s.maxHp;
    r.level = s.level;
    r.flags = s.flags;
    r.kills = s.kills;
    r.deaths = s.deaths;
  }

  private onCast(owner: number, c: CastMsg, mine: boolean): void {
    const spell = SPELLS[c.spell as SpellId];
    if (!spell) return;
    const vol = mine ? 1 : this.volumeAt(c.x, c.y);
    switch (c.spell) {
      case SpellId.Firebolt:
      case SpellId.Frost:
        this.addProjectile(owner, c.seq, c.spell, c, c.angle);
        this.audio.play(c.spell === SpellId.Firebolt ? "fire" : "frost", vol * 0.8);
        break;
      case SpellId.Nova:
        for (let i = 0; i < NOVA_SHARDS; i++) {
          this.addProjectile(owner, c.seq + i, c.spell, c, c.angle + (i * Math.PI * 2) / NOVA_SHARDS);
        }
        this.view.ring(c.x, c.y, spell.glow, 90);
        this.audio.play("nova", vol);
        break;
      case SpellId.Blink:
        this.view.burst(c.x, c.y, spell.glow, 24, 160);
        this.view.burst(c.tx, c.ty, spell.glow, 24, 160);
        this.audio.play("blink", vol);
        break;
      case SpellId.Meteor:
        this.meteors.push({
          key: keyOf(owner, c.seq), owner, x: c.tx, y: c.ty, t0: c.t0, impact: c.t0 + spell.life,
          damage: c.damage, r: spell.radius, done: false,
        });
        this.audio.play("meteor", this.volumeAt(c.tx, c.ty));
        break;
    }
  }

  private addProjectile(owner: number, seq: number, spell: SpellId, c: CastMsg, angle: number): void {
    const def = SPELLS[spell];
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    const now = this.net.now();
    const age = Math.max(0, now - c.t0);
    const speed = def.speed * c.speedMul;
    const x = c.x + (dx * speed * age) / 1000;
    const y = c.y + (dy * speed * age) / 1000;
    this.projectiles.push({
      key: keyOf(owner, seq), owner, spell, x0: c.x, y0: c.y, dx, dy, speed, t0: c.t0, life: def.life,
      r: def.radius, damage: c.damage, x, y, px: x, py: y, dead: false,
    });
  }

  private onHit(victim: number, owner: number, seq: number, damage: number, spell: number, x: number, y: number): void {
    const key = keyOf(owner, seq);
    const p = this.projectiles.find((p) => p.key === key);
    if (p) p.dead = true;
    const r = this.remotes.get(victim);
    if (r) r.flash = 1;
    const def = SPELLS[spell as SpellId];
    this.view.burst(x, y, def?.glow ?? "#fff", 14, 180);
    this.view.floater(x, y - 26, `${damage}`, owner === this.net.id ? "#ffe066" : "#ff8a8a");
    if (owner === this.net.id) {
      this.audio.play("hit");
      this.gainXp(damage);
      if (this.st.siphon > 0 && this.me.alive) this.me.hp = Math.min(this.st.maxHp, this.me.hp + damage * this.st.siphon);
    }
  }

  private recordDeath(killerUid: string, killerName: string, victimUid: string, victimName: string, spell: number, replay: boolean): void {
    const v = this.fame.get(victimUid) ?? { name: victimName, kills: 0, deaths: 0 };
    v.name = victimName;
    v.deaths++;
    this.fame.set(victimUid, v);
    if (killerUid) {
      const k = this.fame.get(killerUid) ?? { name: killerName, kills: 0, deaths: 0 };
      k.name = killerName;
      k.kills++;
      this.fame.set(killerUid, k);
    }
    if (!replay) {
      const def = SPELLS[spell as SpellId];
      const how = def ? `<i style="color:${def.glow}">${def.name}</i>` : "the void";
      this.feed(killerUid
        ? `<b style="color:${colorFor(killerUid)}">${esc(killerName)}</b> ${how} <b style="color:${colorFor(victimUid)}">${esc(victimName)}</b>`
        : `<b style="color:${colorFor(victimUid)}">${esc(victimName)}</b> perished`);
    }
  }

  feed(html: string): void {
    this.hud.feed(html);
  }

  sendChat(text: string): void {
    const clean = text.trim().slice(0, 200);
    if (!clean) return;
    // Echo so our own line appears in the same order as everyone else's.
    this.net.send(encodeChat({ uid: this.ctx.uid, name: this.ctx.name, text: clean }), { persist: true, echo: true });
  }

  private sendProgress(): void {
    this.net.send(
      encodeProgress({ uid: this.ctx.uid, name: this.ctx.name, level: this.me.level, xp: Math.floor(this.me.xp), perks: this.me.perks }),
      { persist: true },
    );
  }

  private sendState(now: number): void {
    this.lastSend = now;
    const m = this.me;
    let flags = 0;
    if (m.alive) flags |= Flag.Alive;
    if (now < m.shieldUntil) flags |= Flag.Shielded;
    if (now < m.slowUntil) flags |= Flag.Slowed;
    this.net.send(encodeState({
      t: now, x: m.x, y: m.y, aim: m.aim, hp: Math.max(0, Math.ceil(m.hp)), maxHp: this.st.maxHp,
      level: m.level, flags, kills: m.kills, deaths: m.deaths,
    }));
  }

  // ---- local player -----------------------------------------------------

  private recompute(): void {
    this.st = stats(this.me.level, this.me.perks);
    this.me.hp = Math.min(this.me.hp, this.st.maxHp);
    this.me.mana = Math.min(this.me.mana, this.st.maxMana);
  }

  private respawn(): void {
    const now = this.net.now();
    const others = [...this.remotes.values()];
    // Pick the spawn point farthest from everyone else.
    let best = SPAWNS[Math.floor(Math.random() * SPAWNS.length)];
    let bestScore = -1;
    for (const s of SPAWNS) {
      const d = others.length ? Math.min(...others.map((o) => Math.hypot(o.x - s[0], o.y - s[1]))) : Math.random() * 1000;
      if (d > bestScore) {
        bestScore = d;
        best = s;
      }
    }
    Object.assign(this.me, {
      x: best[0], y: best[1], alive: true, shieldUntil: now + SPAWN_SHIELD_MS, slowUntil: 0, killedBy: "",
    });
    this.me.hp = this.st.maxHp;
    this.me.mana = this.st.maxMana;
    this.view.burst(this.me.x, this.me.y, this.color, 30, 200);
  }

  private gainXp(n: number): void {
    const m = this.me;
    if (m.level >= MAX_LEVEL) return;
    m.xp += n;
    let leveled = false;
    while (m.level < MAX_LEVEL && m.xp >= xpToNext(m.level)) {
      m.xp -= xpToNext(m.level);
      m.level++;
      this.pendingPerks++;
      leveled = true;
    }
    if (m.level >= MAX_LEVEL) m.xp = 0;
    if (!leveled) return;
    this.recompute();
    if (m.alive) m.hp = Math.min(this.st.maxHp, m.hp + this.st.maxHp * 0.35);
    this.audio.play("level");
    this.view.ring(m.x, m.y, "#ffe48a", 140);
    const unlocked = Object.values(SPELLS).find((s) => s.unlock === m.level);
    this.view.announce(unlocked ? `Level ${m.level} · ${unlocked.name} unlocked (${unlocked.key})` : `Level ${m.level}`);
    if (!this.perkOffer.length) this.offerPerks();
    this.sendProgress();
  }

  private offerPerks(): void {
    const pool = [...PERKS];
    this.perkOffer = [];
    for (let i = 0; i < 3 && pool.length; i++) this.perkOffer.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
  }

  pickPerk(i: number): void {
    const perk = this.perkOffer[i];
    if (!perk || this.pendingPerks <= 0) return;
    this.pendingPerks--;
    this.me.perks.push(perk.id);
    const hpBefore = this.st.maxHp;
    this.recompute();
    this.me.hp += Math.max(0, this.st.maxHp - hpBefore);
    this.perkOffer = [];
    if (this.pendingPerks > 0) this.offerPerks();
    this.audio.play("blink", 0.6);
    this.sendProgress();
  }

  private nextSeq(n = 1): number {
    const s = this.seq;
    this.seq = (this.seq + n) & 0xffff;
    return s;
  }

  mouseWorld(): { x: number; y: number } {
    return this.view.toWorld(this.mouse.x, this.mouse.y);
  }

  cooldownLeft(id: SpellId, now: number): number {
    return Math.max(0, (this.me.cds[id] ?? 0) - now);
  }

  private cast(id: SpellId, now: number): void {
    const m = this.me;
    const spell = SPELLS[id];
    if (!m.alive || !this.synced) return;
    if (m.level < spell.unlock || now < (m.cds[id] ?? 0)) return;
    if (m.mana < spell.mana) {
      if (now - (m.cds[-id] ?? 0) > 400) {
        m.cds[-id] = now;
        this.audio.play("deny");
      }
      return;
    }
    m.mana -= spell.mana;
    m.cds[id] = now + spell.cooldown * this.st.cooldownMul;
    m.shieldUntil = 0;
    const target = this.mouseWorld();
    const angle = Math.atan2(target.y - m.y, target.x - m.x);
    const damage = Math.round(spell.damage * this.st.damageMul);
    const c: CastMsg = {
      spell: id, seq: 0, t0: now, x: m.x, y: m.y, angle, tx: 0, ty: 0, damage, speedMul: this.st.projSpeedMul,
    };
    switch (id) {
      case SpellId.Firebolt:
      case SpellId.Frost:
        c.seq = this.nextSeq();
        c.x = m.x + Math.cos(angle) * (PLAYER_R + 6);
        c.y = m.y + Math.sin(angle) * (PLAYER_R + 6);
        break;
      case SpellId.Nova:
        c.seq = this.nextSeq(NOVA_SHARDS);
        break;
      case SpellId.Blink: {
        const dist = Math.min(BLINK_RANGE, Math.hypot(target.x - m.x, target.y - m.y));
        let d = dist;
        let tx = m.x;
        let ty = m.y;
        while (d > 0) {
          tx = m.x + Math.cos(angle) * d;
          ty = m.y + Math.sin(angle) * d;
          if (!blocked(tx, ty, PLAYER_R)) break;
          d -= 8;
        }
        if (d <= 0) {
          tx = m.x;
          ty = m.y;
        }
        c.tx = tx;
        c.ty = ty;
        m.x = tx;
        m.y = ty;
        resolveCircle(m, PLAYER_R);
        break;
      }
      case SpellId.Meteor: {
        const dist = Math.min(METEOR_RANGE, Math.hypot(target.x - m.x, target.y - m.y));
        c.seq = this.nextSeq();
        c.tx = m.x + Math.cos(angle) * dist;
        c.ty = m.y + Math.sin(angle) * dist;
        break;
      }
    }
    this.net.send(encodeCast(c));
    this.onCast(this.net.id, c, true);
    if (id === SpellId.Blink) this.sendState(now);
  }

  private hurt(damage: number, owner: number, seq: number, spell: SpellId, now: number): void {
    const m = this.me;
    m.hp -= damage;
    m.lastHurt = now;
    this.hurtFlash = 1;
    this.shake = Math.min(14, this.shake + 4 + damage / 6);
    if (spell === SpellId.Frost) m.slowUntil = now + FROST_SLOW_MS;
    this.net.send(encodeHit({ owner, seq, damage, spell, x: m.x, y: m.y }));
    this.view.burst(m.x, m.y, SPELLS[spell].glow, 14, 180);
    this.view.floater(m.x, m.y - 26, `-${damage}`, "#ff6b6b");
    this.audio.play("hurt");
    if (m.hp <= 0) this.die(owner, spell, now);
  }

  private die(killer: number, spell: SpellId, now: number): void {
    const m = this.me;
    m.hp = 0;
    m.alive = false;
    m.deaths++;
    m.respawnAt = now + RESPAWN_MS;
    const k = this.net.peers.get(killer);
    m.killedBy = k?.name ?? "";
    const death = {
      killer, spell, victimLevel: m.level, x: m.x, y: m.y,
      killerUid: k?.uid ?? "", killerName: k?.name ?? "", victimUid: this.ctx.uid, victimName: this.ctx.name,
    };
    this.net.send(encodeDeath(death), { persist: true });
    this.recordDeath(death.killerUid, death.killerName, death.victimUid, death.victimName, spell, false);
    this.view.burst(m.x, m.y, this.color, 70, 340);
    this.audio.play("death");
    this.sendState(now);
  }

  // ---- frame ------------------------------------------------------------

  private frame = (ts: number): void => {
    if (this.stopped) return;
    this.raf = requestAnimationFrame(this.frame);
    const perf = this.ctx.perf;
    perf.begin();
    const dt = Math.min(0.05, this.lastFrame ? (ts - this.lastFrame) / 1000 : 0.016);
    this.lastFrame = ts;
    const now = this.net.now();
    this.updateMe(dt, now);
    this.updateProjectiles(now);
    this.updateMeteors(now);
    this.updateRemotes(now);
    if (this.dirChanged || now - this.lastSend >= SEND_INTERVAL) {
      this.dirChanged = false;
      this.sendState(now);
    }
    this.shake *= Math.pow(0.002, dt);
    this.hurtFlash = Math.max(0, this.hurtFlash - dt * 2.5);
    perf.mark("update");
    this.view.draw(now, dt);
    perf.mark("render");
    this.hud.update(now);
    perf.mark("hud");
  };

  private updateMe(dt: number, now: number): void {
    const m = this.me;
    const target = this.mouseWorld();
    m.aim = Math.atan2(target.y - m.y, target.x - m.x);
    if (!m.alive) {
      if (now >= m.respawnAt) this.respawn();
      return;
    }
    let mx = 0;
    let my = 0;
    if (!this.typing) {
      if (this.keys.has("KeyW") || this.keys.has("ArrowUp")) my -= 1;
      if (this.keys.has("KeyS") || this.keys.has("ArrowDown")) my += 1;
      if (this.keys.has("KeyA") || this.keys.has("ArrowLeft")) mx -= 1;
      if (this.keys.has("KeyD") || this.keys.has("ArrowRight")) mx += 1;
    }
    // A new direction (start, stop, turn) goes out right away instead of
    // waiting up to one send interval, so the others see it sooner.
    const dir = (mx + 1) * 3 + (my + 1);
    if (dir !== this.lastDir) {
      this.lastDir = dir;
      if (now - this.lastSend >= MIN_SEND_GAP) this.dirChanged = true;
    }
    if (mx || my) {
      const len = Math.hypot(mx, my);
      const speed = this.st.speed * (now < m.slowUntil ? 0.55 : 1);
      m.x += (mx / len) * speed * dt;
      m.y += (my / len) * speed * dt;
      resolveCircle(m, PLAYER_R);
    }
    m.mana = Math.min(this.st.maxMana, m.mana + this.st.manaRegen * dt);
    if (now - m.lastHurt > 4000) m.hp = Math.min(this.st.maxHp, m.hp + 5 * dt);
    if (this.mouse.left) this.cast(SpellId.Firebolt, now);
    if (this.mouse.right) this.cast(SpellId.Frost, now);
  }

  private updateProjectiles(now: number): void {
    const m = this.me;
    const vulnerable = m.alive && now >= m.shieldUntil;
    const list = this.projectiles;
    for (let i = list.length - 1; i >= 0; i--) {
      const p = list[i];
      const age = now - p.t0;
      if (!p.dead) {
        p.px = p.x;
        p.py = p.y;
        p.x = p.x0 + (p.dx * p.speed * Math.max(0, age)) / 1000;
        p.y = p.y0 + (p.dy * p.speed * Math.max(0, age)) / 1000;
        if (age > p.life) {
          p.dead = true;
          this.view.burst(p.x, p.y, SPELLS[p.spell].glow, 5, 60);
        } else if (blocked(p.x, p.y, p.r * 0.5)) {
          p.dead = true;
          this.view.burst(p.x, p.y, SPELLS[p.spell].glow, 10, 140);
        } else if (p.owner !== this.net.id && vulnerable) {
          const reach = PLAYER_R + p.r;
          if (segDist2(m.x, m.y, p.px, p.py, p.x, p.y) < reach * reach) {
            p.dead = true;
            this.hurt(p.damage, p.owner, p.key & 0xffff, p.spell, now);
          }
        }
        if (!p.dead) {
          // Cosmetic: vanish on visible contact with another wizard; that wizard's client decides the damage.
          for (const r of this.remotes.values()) {
            if (r.id === p.owner || !(r.flags & Flag.Alive) || r.flags & Flag.Shielded) continue;
            const reach = PLAYER_R + p.r - 2;
            if (segDist2(r.x, r.y, p.px, p.py, p.x, p.y) < reach * reach) {
              p.dead = true;
              this.view.burst(p.x, p.y, SPELLS[p.spell].glow, 10, 160);
              break;
            }
          }
        }
        if (!p.dead) this.view.trail(p);
      }
      if (p.dead) {
        list[i] = list[list.length - 1];
        list.pop();
      }
    }
  }

  private updateMeteors(now: number): void {
    const m = this.me;
    for (let i = this.meteors.length - 1; i >= 0; i--) {
      const mt = this.meteors[i];
      if (!mt.done && now >= mt.impact) {
        mt.done = true;
        this.view.burst(mt.x, mt.y, "#ff7a1a", 70, 420);
        this.view.burst(mt.x, mt.y, "#ffd27a", 30, 220);
        this.view.ring(mt.x, mt.y, "#ff9a3d", mt.r * 1.4);
        const vol = this.volumeAt(mt.x, mt.y);
        this.audio.play("boom", vol);
        this.shake = Math.min(18, this.shake + 10 * vol);
        if (mt.owner !== this.net.id && m.alive && now >= m.shieldUntil && Math.hypot(m.x - mt.x, m.y - mt.y) < mt.r + PLAYER_R) {
          this.hurt(mt.damage, mt.owner, mt.key & 0xffff, SpellId.Meteor, now);
        }
      }
      if (now > mt.impact + 700) this.meteors.splice(i, 1);
    }
  }

  private updateRemotes(now: number): void {
    const t = now - INTERP_DELAY;
    for (const r of this.remotes.values()) {
      r.flash = Math.max(0, r.flash - 0.08);
      const b = r.buf;
      if (!b.length) continue;
      let i = b.length - 1;
      while (i > 0 && b[i - 1].t > t) i--;
      if (t >= b[b.length - 1].t) {
        // Past the newest sample: extrapolate briefly from the last two.
        const s1 = b[b.length - 1];
        const s0 = b[b.length - 2];
        const ahead = Math.min(120, t - s1.t);
        if (s0 && s1.t > s0.t && Math.hypot(s1.x - s0.x, s1.y - s0.y) < 120) {
          const k = ahead / (s1.t - s0.t);
          r.x = s1.x + (s1.x - s0.x) * k;
          r.y = s1.y + (s1.y - s0.y) * k;
        } else {
          r.x = s1.x;
          r.y = s1.y;
        }
        r.aim = s1.aim;
      } else if (i === 0 || t <= b[0].t) {
        r.x = b[0].x;
        r.y = b[0].y;
        r.aim = b[0].aim;
      } else {
        const s0 = b[i - 1];
        const s1 = b[i];
        const k = (t - s0.t) / (s1.t - s0.t);
        // Teleports (blink, respawn) snap instead of sliding across the map.
        if (Math.hypot(s1.x - s0.x, s1.y - s0.y) > 120) {
          r.x = s1.x;
          r.y = s1.y;
        } else {
          r.x = s0.x + (s1.x - s0.x) * k;
          r.y = s0.y + (s1.y - s0.y) * k;
        }
        let da = s1.aim - s0.aim;
        if (da > Math.PI) da -= Math.PI * 2;
        if (da < -Math.PI) da += Math.PI * 2;
        r.aim = s0.aim + da * k;
      }
      while (b.length > 2 && b[1].t < t - 500) b.shift();
    }
  }

  volumeAt(x: number, y: number): number {
    const d = Math.hypot(x - this.me.x, y - this.me.y);
    return Math.max(0, 1 - d / 1400);
  }

  // ---- input ------------------------------------------------------------

  private bindInput(): void {
    const canvas = this.view.canvas;
    const onKey = (e: KeyboardEvent, down: boolean) => {
      if (this.typing) return;
      if (e.target instanceof HTMLInputElement) return;
      if (down) {
        this.audio.unlock();
        if (e.code === "Enter") {
          e.preventDefault();
          this.hud.openChat();
          return;
        }
        if (e.repeat) return;
        if (e.code !== "KeyH") this.hud.hideHelp();
        const now = this.net.now();
        if (e.code === "Space" || e.code === "ShiftLeft") {
          e.preventDefault();
          this.cast(SpellId.Blink, now);
        } else if (e.code === "KeyQ") this.cast(SpellId.Nova, now);
        else if (e.code === "KeyE") this.cast(SpellId.Meteor, now);
        else if (e.code === "Digit1" || e.code === "Digit2" || e.code === "Digit3") this.pickPerk(Number(e.code.slice(5)) - 1);
        else if (e.code === "KeyM") this.audio.toggle();
        else if (e.code === "KeyH") this.hud.toggleHelp();
        this.keys.add(e.code);
      } else {
        this.keys.delete(e.code);
      }
    };
    const kd = (e: KeyboardEvent) => onKey(e, true);
    const ku = (e: KeyboardEvent) => onKey(e, false);
    const mm = (e: PointerEvent) => {
      this.mouse.x = e.clientX;
      this.mouse.y = e.clientY;
    };
    const md = (e: PointerEvent) => {
      this.audio.unlock();
      this.hud.hideHelp();
      if (e.button === 0) this.mouse.left = true;
      if (e.button === 2) this.mouse.right = true;
    };
    const mu = (e: PointerEvent) => {
      if (e.button === 0) this.mouse.left = false;
      if (e.button === 2) this.mouse.right = false;
    };
    const blur = () => {
      this.keys.clear();
      this.mouse.left = this.mouse.right = false;
    };
    const ctxMenu = (e: Event) => e.preventDefault();
    window.addEventListener("keydown", kd);
    window.addEventListener("keyup", ku);
    window.addEventListener("pointermove", mm);
    canvas.addEventListener("pointerdown", md);
    window.addEventListener("pointerup", mu);
    window.addEventListener("blur", blur);
    canvas.addEventListener("contextmenu", ctxMenu);
    this.unsubs.push(() => {
      window.removeEventListener("keydown", kd);
      window.removeEventListener("keyup", ku);
      window.removeEventListener("pointermove", mm);
      canvas.removeEventListener("pointerdown", md);
      window.removeEventListener("pointerup", mu);
      window.removeEventListener("blur", blur);
      canvas.removeEventListener("contextmenu", ctxMenu);
    });
  }

  play(sfx: Sfx): void {
    this.audio.play(sfx);
  }
}

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
