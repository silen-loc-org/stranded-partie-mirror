// HTML overlay for Pale Horde: the billion counter, the shared pool, wave
// status, power-ups, streaks, team, weapon, the station panels (armory,
// upgrade bench, supply tent), the E prompt, feed, chat, banners, the victory
// screen and the controls.

import {
  BRANCHES, COMBO_MS, GEAR, GOAL, Item, POWERS, ROLES, STATIONS, roleOpen, SUPPLIES, Station, UPGRADES, Up, type Upgrade, WEAPONS, ashMul, comboMul, damageMul, fmt,
  handsMul, money, unlocked,
} from "./data";
import { esc, type Game } from "./game";
import { PFlag, Phase } from "./wire";

/** Height of a row of nodes in the upgrade tree, in pixels. */
const TREE_ROW = 124;

/** What each station's panel says under its name. */
const PANEL_BLURB: Partial<Record<Station, string>> = {
  [Station.Armory]: "Weapons are for whoever buys them and stay yours in this room. Every kill feeds one pool the whole camp shares, so whatever you buy comes out of everyone's money.",
  [Station.Bench]: "Upgrades are for the whole team and kept for good in this room, through every fallen stand. Talk it over: they come out of everyone's pool.",
  [Station.Supply]: "Supplies are used up at once and priced by the wave. A second wind brings back everyone who is down; a mortar strike shells the horde.",
  [Station.Muster]: "Pick what you do for the camp. Each role has its own perks and an ability on F. Roles change between waves, and more open as the room holds deeper waves.",
};

export class Hud {
  private el: HTMLElement;
  private info: HTMLElement;
  private wave: HTMLElement;
  private pool: HTMLElement;
  private poolNum: HTMLElement;
  private team: HTMLElement;
  private records: HTMLElement;
  private feedEl: HTMLElement;
  private banner: HTMLElement;
  private hpBar: HTMLElement;
  private hpText: HTMLElement;
  private wname: HTMLElement;
  private ammo: HTMLElement;
  private slots: HTMLElement;
  private chatLog: HTMLElement;
  private chatInput: HTMLInputElement;
  private shop: HTMLElement;
  private shopBody: HTMLElement;
  private shopCard: HTMLElement;
  private shopPool: HTMLElement;
  private pause: HTMLElement;
  private help: HTMLElement;
  private lastSlow = 0;
  private shopKey = "";
  private slotKey = "";
  private lastPool = -1;
  private bannerTimer = 0;
  private goalFill: HTMLElement;
  private goalText: HTMLElement;
  private goalSub: HTMLElement;
  private buffs: HTMLElement;
  private comboEl: HTMLElement;
  private win: HTMLElement;
  private buffKey = "";
  // Last text written to each element that changes often; the DOM is touched only on a change.
  private goalKey = "";
  private hpKey = "";
  private abKey = "";
  private abGlyph: HTMLElement;
  private abText: HTMLElement;
  private ammoKey = "";
  private promptKey = "";
  private comboKey = "";
  private comboBar: HTMLElement | null = null;
  private prompt: HTMLElement;

  constructor(
    private game: Game,
    root: HTMLElement,
  ) {
    this.el = document.createElement("div");
    this.el.className = "hz-hud";
    this.el.innerHTML = `
      <div class="hz-top">
        <div class="hz-info"></div>
        <button class="hz-btn hz-help-btn" title="Controls (H)">?</button>
      </div>
      <div class="hz-status">
        <div class="hz-wave"></div>
        <div class="hz-pool"><small>shared pool</small><b>$0</b></div>
        <div class="hz-goal" title="The room wins when it has put down one billion zombies. The bar is logarithmic: each notch is a thousand times more.">
          <div class="hz-goal-bar"><i></i><s style="left:33.33%"></s><s style="left:66.67%"></s></div>
          <div class="hz-goal-text"><b>0</b><span></span></div>
        </div>
        <div class="hz-buffs"></div>
      </div>
      <div class="hz-combo"></div>
      <div class="hz-prompt"></div>
      <div class="hz-victory">
        <div class="hz-victory-card">
          <small>The room has put down</small>
          <h1>One billion</h1>
          <p class="hz-victory-names"></p>
          <p>The horde is not done with you, and the counter keeps going. Every stand from here is for the record.</p>
          <button class="hz-btn hz-victory-close">Keep fighting</button>
        </div>
      </div>
      <div class="hz-right">
        <div class="hz-panel hz-team"></div>
        <div class="hz-panel hz-records"></div>
      </div>
      <div class="hz-feed"></div>
      <div class="hz-banner"><h2></h2><p></p></div>
      <div class="hz-vitals">
        <div class="hz-ability"><span class="hz-ab-glyph"></span><kbd>F</kbd><span class="hz-ab-text"></span></div>
        <div class="hz-hp"><i></i></div>
        <span class="hz-hp-text"></span>
      </div>
      <div class="hz-weapon">
        <div class="hz-wname"></div>
        <div class="hz-ammo"></div>
        <div class="hz-slots"></div>
      </div>
      <div class="hz-chat">
        <div class="hz-chat-log"></div>
        <input class="hz-chat-input" maxlength="200" placeholder="Say something… (Enter to send, Esc to cancel)" />
      </div>
      <div class="hz-shop">
        <div class="hz-shop-card">
          <header>
            <div>
              <h2 class="hz-shop-title"></h2>
              <p class="hz-shop-blurb"></p>
            </div>
            <div class="hz-shop-pool"></div>
            <button class="hz-btn hz-shop-close" title="Close (E or Esc)">Close · E</button>
          </header>
          <div class="hz-shop-body"></div>
        </div>
      </div>
      <div class="hz-pause">
        <div class="hz-pause-card">
          <h2>Pale Horde</h2>
          <p>Click to take aim. The horde walks out of the fog beyond the standing stones. Put down one billion of them, together.</p>
          <label>Mouse sensitivity <input type="range" class="hz-sens" min="0.0006" max="0.006" step="0.0002" /></label>
          <small>E use a station · Enter chat · H controls · Esc frees the mouse</small>
          <div class="hz-pause-actions">
            <button class="hz-btn hz-resume">Resume</button>
            <button class="hz-btn hz-leave" title="Back to the lobby. The room keeps its progress.">Exit to lobby</button>
          </div>
        </div>
      </div>
      <div class="hz-help hz-panel">
        <h3>Controls</h3>
        <dl>
          <dt>Mouse</dt><dd>Look · left button fires</dd>
          <dt>WASD</dt><dd>Move · Shift sprints · Space jumps</dd>
          <dt>R / right button</dt><dd>Reload</dd>
          <dt>1–9 / wheel</dt><dd>Pick a weapon you own · Q swaps back</dd>
          <dt>E</dt><dd>Use the station you stand at · E or Esc closes it again · hold to mend a barricade</dd>
          <dt>F</dt><dd>Your role's ability</dd>
          <dt>Enter</dt><dd>Chat</dd>
          <dt>M</dt><dd>Mute</dd>
        </dl>
        <p>The room wins at one billion kills. Deeper waves are tougher, but every body there counts for more of the billion and pays more.</p>
        <p>The camp has stations round the fire. The <b>armory</b> sells weapons, the <b>upgrade bench</b> team upgrades and the base, and the <b>supply tent</b> second winds and mortar strikes. Pick a role at the <b>muster board</b>. Wind the <b>wave clock</b> to call the next wave.</p>
        <p>Kills pay into one shared pool. Anyone can spend it on weapons for themselves, on upgrades for the whole team, or on supplies. Upgrades like split shot, chain lightning, blast rounds and sentries stack up into chaos.</p>
        <p>Glowing power-ups drop from the horde: walk over them. Quick kills build a streak that pays more.</p>
        <p>When everyone is down the stand falls and the horde starts again from wave zero, but the room keeps the pool, every upgrade and every weapon. Each fall also leaves <b>ash</b>: +10% damage, money and kill worth, forever.</p>
      </div>`;
    root.appendChild(this.el);
    const q = <T extends HTMLElement>(s: string) => this.el.querySelector(s) as T;
    this.info = q(".hz-info");
    this.wave = q(".hz-wave");
    this.pool = q(".hz-pool");
    this.poolNum = q(".hz-pool b");
    this.team = q(".hz-team");
    this.records = q(".hz-records");
    this.feedEl = q(".hz-feed");
    this.banner = q(".hz-banner");
    this.hpBar = q(".hz-hp i");
    this.hpText = q(".hz-hp-text");
    this.abGlyph = q(".hz-ab-glyph");
    this.abText = q(".hz-ab-text");
    this.wname = q(".hz-wname");
    this.ammo = q(".hz-ammo");
    this.slots = q(".hz-slots");
    this.chatLog = q(".hz-chat-log");
    this.chatInput = q<HTMLInputElement>(".hz-chat-input");
    this.shop = q(".hz-shop");
    this.shopBody = q(".hz-shop-body");
    this.shopCard = q(".hz-shop-card");
    this.shopPool = q(".hz-shop-pool");
    this.pause = q(".hz-pause");
    this.help = q(".hz-help");
    this.goalFill = q(".hz-goal-bar i");
    this.goalText = q(".hz-goal-text b");
    this.goalSub = q(".hz-goal-text span");
    this.buffs = q(".hz-buffs");
    this.comboEl = q(".hz-combo");
    this.win = q(".hz-victory");
    this.prompt = q(".hz-prompt");
    q(".hz-victory-close").addEventListener("click", () => {
      this.win.classList.remove("open");
      game.requestLock();
    });

    q(".hz-leave").addEventListener("click", () => game.ctx.exit());
    q(".hz-resume").addEventListener("click", () => {
      game.audio.unlock();
      game.requestLock();
    });
    q(".hz-help-btn").addEventListener("click", () => this.toggleHelp());
    q(".hz-shop-close").addEventListener("click", () => game.openPanel(null));
    this.pause.addEventListener("mousedown", (e) => {
      if ((e.target as HTMLElement).closest("input, button")) return;
      game.audio.unlock();
      game.requestLock();
    });
    const sens = q<HTMLInputElement>(".hz-sens");
    sens.value = String(game.sens);
    sens.addEventListener("input", () => game.setSens(Number(sens.value)));
    this.shopBody.addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>("[data-buy],[data-equip],[data-role]");
      if (!b) return;
      game.audio.unlock();
      if (b.dataset.buy) game.buy(Number(b.dataset.buy));
      else if (b.dataset.role) game.chooseRole(Number(b.dataset.role), b.dataset.gear ? Number(b.dataset.gear) : undefined);
      else game.equip(Number(b.dataset.equip), game.net.now());
    });
    this.shopBody.addEventListener("mouseover", (e) => {
      const n = (e.target as HTMLElement).closest<HTMLElement>("[data-slot]");
      const slot = n ? Number(n.dataset.slot) : -1;
      if (slot === this.treeHover) return;
      this.treeHover = slot;
      const info = this.shopBody.querySelector(".hz-tree-info");
      if (info) info.innerHTML = this.treeInfo(slot);
    });
    this.shop.addEventListener("mousedown", (e) => {
      if (e.target === this.shop) game.openPanel(null);
    });
    let seenHelp = false;
    try {
      seenHelp = localStorage.getItem("horde.help") === "1";
      localStorage.setItem("horde.help", "1");
    } catch {
      // ignore
    }
    this.help.classList.toggle("open", !seenHelp);
    this.chatInput.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") {
        game.sendChat(this.chatInput.value);
        this.closeChat();
      } else if (e.key === "Escape") this.closeChat();
    });
    this.chatInput.addEventListener("blur", () => this.closeChat());
  }

  destroy(): void {
    clearTimeout(this.bannerTimer);
    this.el.remove();
  }

  toggleHelp(): void {
    this.help.classList.toggle("open");
  }

  openChat(): void {
    this.game.typing = true;
    this.game.keys.clear();
    if (document.pointerLockElement) document.exitPointerLock();
    this.el.classList.add("chatting");
    this.chatInput.value = "";
    this.chatInput.focus();
  }

  private closeChat(): void {
    if (!this.game.typing) return;
    this.game.typing = false;
    this.el.classList.remove("chatting");
    this.chatInput.blur();
    if (!this.game.shopOpen) this.game.requestLock();
  }

  /** Open the panel of a station (null closes it). */
  showPanel(id: Station | null): void {
    this.shop.classList.toggle("open", id !== null);
    this.shopKey = "";
    if (id === null) return;
    this.help.classList.remove("open");
    this.shop.querySelector(".hz-shop-title")!.textContent = STATIONS[id].name;
    this.shop.querySelector(".hz-shop-blurb")!.textContent = PANEL_BLURB[id] ?? "";
  }

  announce(title: string, sub: string): void {
    this.banner.querySelector("h2")!.textContent = title;
    this.banner.querySelector("p")!.textContent = sub;
    this.banner.classList.remove("show");
    void this.banner.offsetWidth;
    this.banner.classList.add("show");
    clearTimeout(this.bannerTimer);
    this.bannerTimer = window.setTimeout(() => this.banner.classList.remove("show"), 3600);
  }

  /** The room just reached the billion. */
  victory(total: number, names: string): void {
    this.win.querySelector(".hz-victory-names")!.textContent = `${fmt(total)} zombies · ${names}`;
    this.win.classList.add("open");
    if (document.pointerLockElement) document.exitPointerLock();
  }

  feed(html: string): void {
    const item = document.createElement("div");
    item.className = "hz-feed-item";
    item.innerHTML = html;
    this.feedEl.prepend(item);
    while (this.feedEl.children.length > 7) this.feedEl.lastElementChild!.remove();
    setTimeout(() => item.classList.add("fade"), 7000);
    setTimeout(() => item.remove(), 8000);
  }

  chat(name: string, text: string, color: string, old: boolean, at?: number): void {
    const line = document.createElement("div");
    line.className = old ? "hz-chat-line old" : "hz-chat-line";
    const time = at ? new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
    line.innerHTML = `<span class="t">${time}</span> <b style="color:${color}">${esc(name)}</b> ${esc(text)}`;
    this.chatLog.appendChild(line);
    while (this.chatLog.children.length > 60) this.chatLog.firstElementChild!.remove();
    this.chatLog.scrollTop = this.chatLog.scrollHeight;
  }

  update(now: number): void {
    const game = this.game;
    const w = game.world;
    const me = game.me;

    // Every frame: the pool counter, health and ammo.
    const shown = Math.round(game.shownPool);
    if (shown !== this.lastPool) {
      if (this.lastPool >= 0) {
        this.pool.classList.remove("up", "down");
        void this.pool.offsetWidth;
        this.pool.classList.add(shown > this.lastPool ? "up" : "down");
      }
      this.lastPool = shown;
      this.poolNum.textContent = money(shown);
    }
    // The billion, on a log scale so early progress shows.
    const total = game.shownTotal;
    const frac = Math.min(1, Math.log10(1 + total) / Math.log10(GOAL));
    this.goalFill.style.width = `${(frac * 100).toFixed(2)}%`;
    const goal = `${fmt(total)} / 1B`;
    if (goal !== this.goalKey) {
      this.goalKey = goal;
      this.goalText.textContent = goal;
    }
    this.el.classList.toggle("won", w.won);

    // The streak, next to the crosshair.
    const streak = game.combo.n >= 3 && now - game.combo.t < COMBO_MS;
    this.comboEl.classList.toggle("on", streak);
    if (streak) {
      // Only the bar's width changes frame to frame; rebuild the markup when the streak or its bonus does.
      const bonus = Math.round((comboMul(game.combo.n) - 1) * 100);
      const key = `${game.combo.n}:${bonus}`;
      if (key !== this.comboKey) {
        this.comboKey = key;
        this.comboEl.innerHTML = `<b>${game.combo.n}</b><small>streak · +${bonus}% cash</small><i></i>`;
        this.comboBar = this.comboEl.querySelector("i");
      }
      const left = 1 - (now - game.combo.t) / COMBO_MS;
      if (this.comboBar) this.comboBar.style.width = `${(left * 100).toFixed(0)}%`;
    }

    const max = game.maxHp;
    this.hpBar.style.width = `${Math.max(0, (me.hp / max) * 100)}%`;
    this.hpBar.classList.toggle("low", me.hp < max * 0.35);
    const rally = game.rallyIn(now);
    const hpLabel = me.alive ? `${Math.ceil(me.hp)} / ${max}` : rally ? `down · up in ${rally}s` : "down";
    if (hpLabel !== this.hpKey) {
      this.hpKey = hpLabel;
      this.hpText.textContent = hpLabel;
    }
    // The role's ability on F, with its cooldown.
    const role = ROLES[game.role];
    const left = game.abilityIn(now);
    const od = now < game.overdriveUntil;
    const abLabel = od ? "Overdrive!" : left > 0 ? `${Math.ceil(left)}s` : game.role === 0 ? "Overdrive" : GEAR[game.gearPick[game.role]]?.name ?? "";
    const abKey = `${game.role}|${abLabel}|${Math.round((left / role.cooldown) * 40)}`;
    if (abKey !== this.abKey) {
      this.abKey = abKey;
      this.abGlyph.textContent = role.glyph;
      this.abGlyph.style.setProperty("--c", role.color);
      this.abGlyph.style.setProperty("--p", `${Math.round((1 - left / role.cooldown) * 100)}%`);
      this.abGlyph.classList.toggle("ready", left <= 0);
      this.abText.textContent = abLabel;
    }
    const g = game.gun;
    const wpn = game.weapon;
    const reloading = g.reloadEnd > now;
    const frenzy = game.buff(1) > 0;
    const ammoHtml = reloading
      ? `<span class="hz-reloading">reloading…</span>`
      : frenzy ? `<b class="hz-frenzy">∞</b><small> frenzy</small>` : `<b>${g.ammo[g.id]}</b><small> / ${wpn.mag}</small>`;
    if (ammoHtml !== this.ammoKey) {
      this.ammoKey = ammoHtml;
      this.ammo.innerHTML = ammoHtml;
    }
    // The prompt for the spot in reach: "E  Upgrades", greyed when E would do nothing.
    const spot = game.shopOpen ? null : game.focus;
    const p = spot?.prompt();
    this.prompt.classList.toggle("on", !!p);
    if (p && spot) {
      const promptHtml = `<span class="hz-prompt-where">${esc(spot.name)}</span>${p.ok ? "<kbd>E</kbd>" : ""}${esc(p.text)}`;
      if (promptHtml !== this.promptKey) {
        this.promptKey = promptHtml;
        this.prompt.innerHTML = promptHtml;
        this.prompt.classList.toggle("off", !p.ok);
      }
    }
    this.pause.classList.toggle("open", !game.locked && !game.shopOpen && !game.typing && !this.win.classList.contains("open"));

    const slotKey = `${[...g.owned].join(",")}:${g.id}`;
    if (slotKey !== this.slotKey) {
      this.slotKey = slotKey;
      this.wname.innerHTML = `<b>${esc(wpn.name)}</b> <small>${esc(wpn.kind)}</small>`;
      this.slots.innerHTML = WEAPONS.map((x) => {
        const cls = x.id === g.id ? "on" : g.owned.has(x.id) ? "own" : "";
        return `<span class="${cls}" title="${esc(x.name)}">${x.id + 1}</span>`;
      }).join("");
    }

    if (now - this.lastSlow < 200) return;
    this.lastSlow = now;
    const net = game.net;
    const count = net.peers.size;
    this.info.innerHTML = `<b>Pale Horde</b> · ${esc(game.ctx.room)} · ${count} survivor${count === 1 ? "" : "s"} · <span class="${net.rtt > 120 ? "bad" : ""}">${Math.round(net.rtt)} ms</span>${game.isHost ? ` · <span title="Your browser runs the horde for this room">host</span>` : ""}`;
    const secs = Math.max(0, Math.ceil((w.phaseEnd - now) / 1000));
    if (!game.synced) this.wave.innerHTML = `<b>Joining…</b>`;
    else if (w.phase === Phase.Wave) this.wave.innerHTML = `<b>Wave ${w.wave}</b><span>${w.left} remain</span>`;
    else if (w.phase === Phase.Break && w.phaseEnd) this.wave.innerHTML = `<b>${w.wave ? `Wave ${w.wave + 1}` : "First wave"} in ${secs}s</b><span>The clock has struck</span>`;
    else if (w.phase === Phase.Break) this.wave.innerHTML = `<b>${w.wave ? `Wave ${w.wave} held` : "Getting ready"}</b><span>Spend at the stations · wind the wave clock to start wave ${w.wave + 1}</span>`;
    else this.wave.innerHTML = `<b>The camp has fallen</b><span>Back to wave zero in ${secs}s</span>`;
    const worth = game.worthNow(Math.max(1, w.wave));
    this.goalSub.innerHTML = [
      worth > 1 ? `<span title="How many of the billion each body counts for">☠ ×${fmt(worth)} per kill</span>` : "",
      w.ash ? `<span class="hz-ash" title="Ash from fallen stands: +10% damage, money and kill worth each">✦ ${fmt(w.ash)} ash · ×${fmt(ashMul(w.ash), 1)}</span>` : "",
      w.won ? `<span class="hz-won" title="This room has put down a billion zombies">★ won</span>` : "",
    ].filter(Boolean).join(" · ");

    // Power-ups running.
    const running = ([0, 1, 2] as const).map((i) => ({ i, left: game.buff(i) })).filter((b) => b.left > 0);
    const buffKey = running.map((b) => `${b.i}:${Math.ceil(b.left / 1000)}`).join(",");
    if (buffKey !== this.buffKey) {
      this.buffKey = buffKey;
      this.buffs.innerHTML = running.map((b) => {
        const def = POWERS[[1, 2, 4][b.i]];
        return `<div class="hz-buff" style="--c:${def.color}"><b>${def.name}</b><span>${Math.ceil(b.left / 1000)}s</span></div>`;
      }).join("");
    }

    const rows = [
      { name: game.ctx.name, uid: game.ctx.uid, color: game.color, hp: me.hp, max, alive: me.alive, kills: me.kills, self: true, role: game.role as number },
      ...[...game.survivors.values()].filter((s) => net.peers.has(s.id)).map((s) => ({
        name: s.name, uid: s.uid, color: s.color, hp: s.hp, max: s.maxHp, alive: (s.flags & PFlag.Alive) !== 0, kills: s.kills, self: false, role: s.role,
      })),
    ].sort((a, b) => b.kills - a.kills);
    this.team.innerHTML =
      `<h4>The camp</h4><table>` +
      rows.map((r) => {
        const spent = game.spent.get(r.uid)?.amount ?? 0;
        const hp = r.alive ? `<em><i style="width:${Math.max(0, Math.min(100, (r.hp / Math.max(1, r.max)) * 100))}%"></i></em>` : `<em class="down">down</em>`;
        const rd = ROLES[r.role];
        const glyph = rd ? `<b class="hz-role" style="color:${rd.color}" title="${esc(rd.name)}">${rd.glyph}</b>` : "";
        return `<tr class="${r.self ? "self" : ""}"><td><i style="background:${r.color}"></i>${glyph}${esc(r.name)}</td><td>${hp}</td><td title="zombies put down this stand">${fmt(r.kills)}</td><td title="spent from the pool" class="hz-cash">${spent ? money(spent) : "–"}</td></tr>`;
      }).join("") +
      `</table>`;
    const best = [...game.records].sort((a, b) => b.wave - a.wave || b.kills - a.kills).slice(0, 4);
    this.records.innerHTML = best.length
      ? `<h4>Longest stands</h4><table>${best.map((r) => `<tr><td>Wave ${r.wave}</td><td>${fmt(r.kills)}☠</td><td title="${esc(r.names)}">${esc(r.names)}</td></tr>`).join("")}</table>`
      : `<h4>Longest stands</h4><p class="muted">No stand has fallen here yet. A fall sends the horde back to wave zero, but the room keeps everything and gains ash.</p>`;

    if (game.shopOpen) this.renderShop();
  }

  private treeHover = -1;

  private renderShop(): void {
    const game = this.game;
    const w = game.world;
    const g = game.gun;
    const panel = game.panel;
    const key = [panel, game.role, JSON.stringify(game.gearPick), w.best, Math.round(w.pool), w.wave, w.phase, w.ash, w.upgrades.join(","), [...g.owned].join(","), g.id, [...game.spent.values()].map((s) => s.amount).join(",")].join("|");
    if (key === this.shopKey) return;
    this.shopKey = key;
    this.shopPool.innerHTML = `<small>shared pool</small><b>${money(w.pool)}</b>`;
    const pool = w.pool;
    const mul = damageMul(w.upgrades[Up.Damage]) * ashMul(w.ash);
    const rounds = 1 + w.upgrades[Up.Split];
    const weapons = WEAPONS.map((x) => {
      const owned = g.owned.has(x.id);
      const rpm = Math.round(60000 / (x.interval * handsMul(w.upgrades[Up.Hands])));
      const pellets = x.pellets * rounds;
      const dmg = pellets > 1 ? `${fmt(x.damage * mul)}×${pellets}` : `${fmt(x.damage * mul)}`;
      let action: string;
      if (x.id === g.id) action = `<span class="hz-tag">in hand</span>`;
      else if (owned) action = `<button class="hz-btn ghost" data-equip="${x.id}">Equip · ${x.id + 1}</button>`;
      else action = `<button class="hz-btn" data-buy="${x.id}" ${x.price > pool ? "disabled" : ""}>${money(x.price)}</button>`;
      return `<div class="hz-item ${owned ? "owned" : ""}">
        <div class="hz-item-head"><b>${esc(x.name)}</b><small>${esc(x.kind)}</small></div>
        <p>${esc(x.blurb)}</p>
        <div class="hz-stats"><span>dmg ${dmg}</span><span>${rpm} rpm</span><span>mag ${x.mag}</span></div>
        ${action}
      </div>`;
    }).join("");
    const upgrades = panel === Station.Bench ? this.tree() : "";
    const supplies = SUPPLIES.map((s) => {
      const price = s.price(Math.max(1, w.wave));
      const useless = s.id === Item.Mortar && w.phase !== Phase.Wave;
      return `<div class="hz-item">
        <div class="hz-item-head"><span class="hz-glyph">${esc(s.glyph)}</span><b>${esc(s.name)}</b></div>
        <p>${esc(s.blurb)}</p>
        <button class="hz-btn" data-buy="${s.id}" ${price > pool || useless ? "disabled" : ""}>${money(price)}</button>
      </div>`;
    }).join("");
    const spent = [...game.spent.values()].sort((a, b) => b.amount - a.amount);
    const ledger = spent.length
      ? spent.map((s) => `<li><span>${esc(s.name)}</span><b class="hz-cash">${money(s.amount)}</b></li>`).join("")
      : `<li class="muted">Nobody has spent anything this stand.</li>`;
    const ledgerHtml = `<section class="hz-ledger"><h3>Spent this stand</h3><ul>${ledger}</ul></section>`;
    this.shopCard.classList.toggle("wide", panel === Station.Bench);
    if (panel === Station.Armory) {
      this.shopBody.innerHTML = `
        <section><h3>Weapons <small>for you, kept for good in this room · 1–9 switches anywhere</small></h3><div class="hz-grid">${weapons}</div></section>
        <div class="hz-shop-foot">${ledgerHtml}</div>`;
    } else if (panel === Station.Muster) {
      this.shopBody.innerHTML = `<section><h3>Roles <small>yours is kept in this room · F uses its ability</small></h3><div class="hz-roles">${this.roles()}</div></section>`;
    } else if (panel === Station.Bench) {
      this.shopBody.innerHTML = `
        <section><h3>Team upgrades <small>for everyone, kept for good in this room · a node opens once the ones above it have a level</small></h3>${upgrades}</section>
        <div class="hz-shop-foot">${ledgerHtml}</div>`;
    } else {
      this.shopBody.innerHTML = `
        <div class="hz-shop-foot">
          <section><h3>Supplies <small>priced by the wave</small></h3><div class="hz-grid two">${supplies}</div></section>
          ${ledgerHtml}
        </div>`;
    }
  }

  /** The muster board's role cards. */
  private roles(): string {
    const game = this.game;
    const w = game.world;
    const wave = w.phase === Phase.Wave;
    return ROLES.map((r) => {
      const open = roleOpen(r.id, w.best);
      const mine = game.role === r.id;
      const gear = r.gear.length
        ? `<div class="hz-gear">${r.gear.map((g) => {
          const d = GEAR[g];
          const on = (game.gearPick[r.id] ?? r.gear[0]) === g;
          return `<button class="hz-gear-opt ${on ? "on" : ""}" style="--c:${d.color}" data-role="${r.id}" data-gear="${g}" ${!open || wave ? "disabled" : ""} title="${esc(d.blurb)}"><b>${esc(d.name)}</b><small>${esc(d.blurb)}</small></button>`;
        }).join("")}</div>`
        : "";
      const action = !open
        ? `<span class="hz-tag">opens when the room holds wave ${r.unlock} · best so far ${w.best}</span>`
        : mine ? `<span class="hz-tag">your role</span>`
        : `<button class="hz-btn" data-role="${r.id}" ${wave ? "disabled" : ""}>${wave ? "Between waves" : "Take this role"}</button>`;
      return `<div class="hz-item hz-role-card ${mine ? "mine" : ""} ${open ? "" : "locked"}" style="--c:${r.color}">
        <div class="hz-item-head"><span class="hz-glyph">${r.glyph}</span><b>${esc(r.name)}</b><small>F every ${r.cooldown}s</small></div>
        <p>${esc(r.blurb)}</p>
        <ul>${r.perks.map((p) => `<li>${esc(p)}</li>`).join("")}<li><b>F</b> · ${esc(r.ability)}</li></ul>
        ${gear}
        ${action}
      </div>`;
    }).join("");
  }

  /** The upgrade tree: one column per branch, nodes linked to the ones they need. */
  private tree(): string {
    const w = this.game.world;
    const cols = BRANCHES.map((br, b) => {
      const nodes = UPGRADES.filter((u) => u.branch === b);
      const rows = Math.max(...nodes.map((u) => u.at[1])) + 1;
      const x = (u: Upgrade) => 25 + u.at[0] * 50;
      const y = (u: Upgrade) => u.at[1] * TREE_ROW + TREE_ROW / 2;
      const links = nodes.flatMap((u) => u.parents.map((p) => {
        const from = UPGRADES.find((v) => v.slot === p)!;
        const lit = w.upgrades[p] > 0;
        return `<line x1="${x(from)}" y1="${y(from)}" x2="${x(u)}" y2="${y(u)}" class="${lit ? "lit" : ""}" />`;
      })).join("");
      const html = nodes.map((u) => {
        const lv = w.upgrades[u.slot] ?? 0;
        const open = unlocked(u, w.upgrades);
        const maxed = lv >= u.max;
        const price = maxed ? 0 : u.price(lv);
        const afford = open && !maxed && price <= w.pool;
        const level = u.max <= 6
          ? `<span class="hz-pips">${Array.from({ length: u.max }, (_, i) => `<i class="${i < lv ? "on" : ""}"></i>`).join("")}</span>`
          : `<span class="hz-lv">lv ${lv}${u.max < 255 ? `/${u.max}` : ""}</span>`;
        const state = !open ? "locked" : maxed ? "maxed" : afford ? "afford" : "";
        const action = !open
          ? `<span class="hz-node-need">needs ${u.parents.map((p) => esc(UPGRADES.find((v) => v.slot === p)!.name)).join(" + ")}</span>`
          : maxed ? `<span class="hz-tag">maxed</span>`
          : `<button class="hz-btn" data-buy="${u.id}" ${afford ? "" : "disabled"}>${money(price)}</button>`;
        return `<div class="hz-node ${state} ${lv ? "has" : ""}" data-slot="${u.slot}" style="left:${x(u)}%;top:${y(u)}px">
          <div class="hz-node-head"><span class="hz-glyph">${esc(u.glyph)}</span><b>${esc(u.name)}</b></div>
          ${level}
          <div class="hz-effect">${esc(u.effect(lv))}</div>
          ${action}
        </div>`;
      }).join("");
      return `<div class="hz-branch" style="--c:${br.color}">
        <h4>${esc(br.name)}<small>${esc(br.blurb)}</small></h4>
        <div class="hz-branch-body" style="height:${rows * TREE_ROW}px">
          <svg viewBox="0 0 100 ${rows * TREE_ROW}" preserveAspectRatio="none">${links}</svg>
          ${html}
        </div>
      </div>`;
    }).join("");
    return `<div class="hz-tree">${cols}</div><div class="hz-tree-info">${this.treeInfo(this.treeHover)}</div>`;
  }

  /** What the node under the mouse does, now and at its next level. */
  private treeInfo(slot: number): string {
    const u = UPGRADES.find((v) => v.slot === slot);
    if (!u) return `<span class="muted">Point at a node to read it. Every branch starts at the top.</span>`;
    const w = this.game.world;
    const lv = w.upgrades[u.slot] ?? 0;
    const br = BRANCHES[u.branch];
    const next = lv < u.max ? ` → <b>${esc(u.effect(lv + 1))}</b>` : " · maxed";
    return `<b style="color:${br.color}">${esc(u.name)}</b> · ${esc(u.blurb)} <span class="hz-effect">${esc(u.effect(lv))}${next}</span>`;
  }
}
