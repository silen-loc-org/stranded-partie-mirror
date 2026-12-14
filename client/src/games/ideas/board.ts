// Idea Board: everyone pins short ideas to one big shared board in 3D.
//
// * Ideas and removals are persisted events, so the board is rebuilt from the
//   room history for anyone who joins later. They are sent with `echo`, and a
//   note appears only when its event comes back, so every client shows the
//   same board in the same order.
// * The board is plain DOM under CSS 3D transforms, not a canvas: the text of
//   every note stays real text that can be selected and copied. Each note also
//   has a copy button, and "Copy all" puts the whole board on the clipboard.
// * Only an idea's author can take it down (checked by uid on every client).
// * Anyone can upvote a note instead of pinning the same idea again. Votes are
//   persisted toggles keyed by uid, so each browser counts once per idea.
// * "Download" saves the whole board, with votes, as a Markdown file.
// * The board can show notes in pinning order or most upvoted first. The
//   choice is per browser; notes glide to their new spot when votes reorder them.

import type { GameContext } from "../types";
import { Camera, REST_PITCH, REST_YAW } from "./camera";
import { MAX_IDEA, Msg, PAPERS, decode, encodeIdea, encodeRemove, encodeTyping, encodeVote } from "./wire";

/** Grid cell for one note, in board pixels. Notes are a bit smaller than this. */
const CELL_W = 300;
const CELL_H = 290;
const NOTE_W = 256;
/** Board padding around the notes, and the frame's depth. */
const PAD = 90;
const DEPTH = 36;
const TYPING_SHOW_MS = 3500;
const TYPING_SEND_GAP = 1500;
/** localStorage key for the chosen sort. */
const SORT_KEY = "partie.ideas.sort";

/** How notes are laid out: in the order they were pinned, or most upvoted first. */
type Sort = "pinned" | "votes";

function loadSort(): Sort {
  try {
    return localStorage.getItem(SORT_KEY) === "votes" ? "votes" : "pinned";
  } catch {
    return "pinned";
  }
}

interface Idea {
  id: string;
  uid: string;
  name: string;
  text: string;
  paper: number;
  /** Server time it was pinned (Unix ms), when known. */
  at?: number;
  el: HTMLElement;
  voteBtn: HTMLButtonElement;
  /** Small, stable per-idea offsets so the grid looks hand-pinned. */
  jx: number;
  jy: number;
  tilt: number;
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}

/** Deterministic hash → [0, 1) so every client tilts a note the same way. */
function hash01(s: string, salt: number): number {
  let x = 2166136261 ^ salt;
  for (let i = 0; i < s.length; i++) x = Math.imul(x ^ s.charCodeAt(i), 16777619);
  x ^= x >>> 15;
  x = Math.imul(x, 2246822507);
  x ^= x >>> 13;
  return (x >>> 0) / 4294967296;
}

function randomId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
}

function clock(ms: number): string {
  const d = new Date(ms);
  const today = new Date().toDateString() === d.toDateString();
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return today ? time : `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
}

/** Copy text, falling back to a hidden textarea where the async clipboard is unavailable (plain http). */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
    document.body.append(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }
}

export class Board {
  private ideas = new Map<string, Idea>();
  /** Pinning order (the order events arrived in the room history). */
  private order: string[] = [];
  /** Upvotes per idea id: voter uid → voter name. Kept apart from `ideas` so a vote is never lost to ordering. */
  private votes = new Map<string, Map<string, string>>();
  private typing = new Map<string, { name: string; until: number }>();
  private lastTypingSent = 0;
  private paper: number;
  private synced = false;
  /** The board has been framed once with real content in it. */
  private everFit = false;
  /** 0..1, how much idle sway is applied (eased so it never jumps). */
  private swayAmt = 0;
  private cols = 4;
  private rows = 3;
  private sort: Sort = loadSort();
  /** Ids in the order they are laid out on the board (see `sorted`). */
  private shown: string[] = [];
  private offs: (() => void)[] = [];
  private timers: number[] = [];

  private stage = h("div", "ib-stage");
  private world = h("div", "ib-world");
  private board = h("div", "ib-board");
  private face = h("div", "ib-face");
  private notes = h("div", "ib-notes");
  private floor = h("div", "ib-floor");
  private shadow = h("div", "ib-shadow");
  private edges = ["top", "bottom", "left", "right"].map((side) => h("div", `ib-edge ib-edge-${side}`));
  private back = h("div", "ib-back");
  private empty = h("div", "ib-empty");
  private count = h("span", "ib-count");
  private people = h("span", "ib-people");
  private typingLine = h("div", "ib-typing");
  private input = h("textarea", "ib-input");
  private left = h("span", "ib-left");
  private post = h("button", "ib-post", "Pin it");
  private swatches: HTMLButtonElement[] = [];
  private sortBtns: HTMLButtonElement[] = [];
  private camera: Camera;

  constructor(private ctx: GameContext) {
    const { root, net } = ctx;
    this.paper = Math.floor(hash01(ctx.uid, 7) * (PAPERS.length - 1));
    root.classList.add("ib");

    // ---- scene ----
    this.board.append(this.back, ...this.edges, this.face, this.notes);
    this.world.append(this.floor, this.shadow, this.board);
    this.stage.append(this.world, this.empty);
    this.empty.append(h("b", "", "The board is empty."), h("span", "", "Pin the first idea below. Everyone in this room sees it right away."));

    // ---- top bar ----
    const top = h("header", "ib-top");
    const back = h("button", "ib-btn ib-ghost", "← Leave");
    back.title = "Back to the dashboard";
    back.onclick = () => ctx.exit();
    const title = h("div", "ib-title");
    title.append(h("b", "", "Idea Board"), h("span", "ib-room", ctx.room));
    const copyAll = h("button", "ib-btn", "Copy all");
    copyAll.title = "Copy every idea on the board as text";
    copyAll.onclick = () => void this.copyAll(copyAll);
    const download = h("button", "ib-btn ib-ghost", "Download .md");
    download.title = "Save every idea and its votes as a Markdown file";
    download.onclick = () => this.download();
    const fit = h("button", "ib-btn ib-ghost", "Whole board");
    fit.title = "Show the whole board (F)";
    fit.onclick = () => this.fit();
    const help = h("span", "ib-help", "drag to turn · shift-drag to move · scroll to zoom · select text to copy");
    const sorter = h("div", "ib-sort");
    sorter.setAttribute("role", "group");
    sorter.setAttribute("aria-label", "Sort the board");
    for (const [key, label, tip] of [
      ["pinned", "Pinned", "Show notes in the order they were pinned"],
      ["votes", "Top voted", "Show the most upvoted notes first (top left)"],
    ] as const) {
      const b = h("button", "ib-sort-opt", label);
      b.type = "button";
      b.title = tip;
      b.dataset.sort = key;
      b.onclick = () => this.setSort(key);
      this.sortBtns.push(b);
      sorter.append(b);
    }
    top.append(back, title, h("span", "ib-spacer"), this.count, this.people, sorter, fit, download, copyAll);

    // ---- composer ----
    const form = h("form", "ib-composer");
    this.input.placeholder = "Share an idea…  (Enter to pin, Shift+Enter for a new line)";
    this.input.maxLength = MAX_IDEA;
    this.input.rows = 2;
    const palette = h("div", "ib-palette");
    PAPERS.forEach((color, i) => {
      const sw = h("button", "ib-swatch");
      sw.type = "button";
      sw.style.background = color;
      sw.title = "Note colour";
      sw.setAttribute("aria-label", `Note colour ${i + 1}`);
      sw.onclick = () => this.setPaper(i);
      this.swatches.push(sw);
      palette.append(sw);
    });
    this.post.type = "submit";
    const side = h("div", "ib-side");
    side.append(palette, this.left, this.post);
    form.append(this.typingLine, this.input, side);
    form.onsubmit = (e) => {
      e.preventDefault();
      this.submit();
    };
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        this.submit();
      } else if (e.key === "Escape") {
        this.input.blur();
      }
    });
    this.input.addEventListener("input", () => {
      this.updateLeft();
      const now = performance.now();
      if (this.input.value.trim() && now - this.lastTypingSent > TYPING_SEND_GAP) {
        this.lastTypingSent = now;
        net.send(encodeTyping({ uid: ctx.uid, name: ctx.name }));
      }
    });

    root.append(this.stage, top, help, form);
    this.setPaper(this.paper);
    this.renderSort();
    this.updateLeft();

    this.camera = new Camera(this.stage, this.world, ".ib-note, .ib-top, .ib-composer", (t) => {
      // A slow drift when nobody is touching anything, so the board feels like an object in a room.
      const idle = performance.now() - this.camera.lastInput > 6000 && !this.hasSelection() && document.activeElement !== this.input;
      this.swayAmt += ((idle ? 1 : 0) - this.swayAmt) * 0.02;
      return { yaw: Math.sin(t * 0.21) * 4 * this.swayAmt, pitch: Math.sin(t * 0.13 + 1) * 1.6 * this.swayAmt };
    }, ctx.perf);

    // Frame things between the top bar (and its hint line) and the composer.
    this.camera.insets = () => {
      const stage = this.stage.getBoundingClientRect();
      return {
        // The hint line is hidden on small screens (its rect is then all zeros).
        top: Math.max(0, Math.max(top.getBoundingClientRect().bottom, help.getBoundingClientRect().bottom) - stage.top + 8),
        bottom: Math.max(0, stage.bottom - form.getBoundingClientRect().top + 12),
      };
    };

    this.layout();
    this.fit(true);

    // ---- network ----
    this.offs.push(
      net.on("event", (e) => {
        const d = decode(e.data);
        if (!d) return;
        if (d.type === Msg.Idea) this.add({ ...d.m, at: e.at }, !e.replay && this.synced);
        else if (d.type === Msg.Remove) this.remove(d.m.id, d.m.uid);
        else if (d.type === Msg.Vote) this.vote(d.m.id, d.m.uid, d.m.name, d.m.up);
        else if (d.type === Msg.Typing && d.m.uid !== ctx.uid) {
          this.typing.set(d.m.uid, { name: d.m.name, until: performance.now() + TYPING_SHOW_MS });
          this.renderTyping();
        }
      }),
      net.on("joined", () => {
        this.synced = false;
        this.renderPeople();
      }),
      net.on("synced", () => {
        // The first sync builds the board from history; frame it once it is all there.
        const first = !this.synced && this.order.length > 0 && !this.everFit;
        this.synced = true;
        // Votes replayed from history don't re-sort one by one; place everything once.
        this.layout();
        this.renderPeople();
        if (first) this.fit(true);
        this.everFit ||= this.order.length > 0;
      }),
      net.on("peer_joined", () => this.renderPeople()),
      net.on("peer_left", () => this.renderPeople()),
    );

    const onKey = (e: KeyboardEvent) => {
      // Leave keys alone in fields, and Enter/Space on buttons (they press them).
      const el = e.target instanceof HTMLElement ? e.target : null;
      if (el?.closest("input, textarea") || (el?.closest("button") && (e.key === "Enter" || e.key === " "))) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "f" || e.key === "F" || e.key === "0") this.fit();
      else if (e.key === "Enter" || e.key === "n" || e.key === "N") {
        e.preventDefault();
        this.input.focus();
      } else if (e.key === "ArrowLeft") this.camera.nudge(-6, 0);
      else if (e.key === "ArrowRight") this.camera.nudge(6, 0);
      else if (e.key === "ArrowUp") this.camera.nudge(0, 5);
      else if (e.key === "ArrowDown") this.camera.nudge(0, -5);
      else if (e.key === "+" || e.key === "=") this.zoomKey(1.2);
      else if (e.key === "-") this.zoomKey(1 / 1.2);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    this.offs.push(() => window.removeEventListener("keydown", onKey));

    const onResize = () => {
      this.layout();
      this.fit(true);
    };
    window.addEventListener("resize", onResize);
    this.offs.push(() => window.removeEventListener("resize", onResize));

    this.timers.push(window.setInterval(() => this.renderTyping(), 1000));
    this.renderPeople();
  }

  destroy(): void {
    this.camera.destroy();
    this.offs.forEach((f) => f());
    this.timers.forEach((t) => clearInterval(t));
  }

  // ---- ideas -----------------------------------------------------------------

  private submit(): void {
    const text = Array.from(this.input.value.trim()).slice(0, MAX_IDEA).join("");
    if (!text) return;
    if (this.ctx.net.status !== "online" || !this.ctx.net.room) {
      this.flash("Not connected right now. Your idea is still in the box.");
      return;
    }
    this.ctx.net.send(encodeIdea({ id: randomId(), uid: this.ctx.uid, name: this.ctx.name, text, paper: this.paper }), { persist: true, echo: true });
    this.input.value = "";
    this.updateLeft();
    this.lastTypingSent = 0;
  }

  private add(m: Omit<Idea, "el" | "voteBtn" | "jx" | "jy" | "tilt">, live: boolean): void {
    if (this.ideas.has(m.id)) return;
    const idea: Idea = {
      ...m,
      el: h("article", "ib-note"),
      voteBtn: h("button", "ib-vote"),
      jx: (hash01(m.id, 1) - 0.5) * 22,
      jy: (hash01(m.id, 2) - 0.5) * 18,
      tilt: (hash01(m.id, 3) - 0.5) * 6,
    };
    this.build(idea);
    this.ideas.set(m.id, idea);
    this.order.push(m.id);
    this.notes.append(idea.el);
    this.typing.delete(m.uid);
    this.renderTyping();

    if (live) {
      // Fly in from in front of the board, then settle into place.
      idea.el.style.transition = "none";
      idea.el.style.opacity = "0";
      idea.el.style.transform = this.noteTransform(idea, this.sorted().indexOf(m.id), 700, -25);
      void idea.el.offsetWidth;
      idea.el.style.transition = "";
      idea.el.style.opacity = "";
      idea.el.classList.add("ib-fresh");
      this.timers.push(window.setTimeout(() => idea.el.classList.remove("ib-fresh"), 2600));
    }
    // Re-frame when the board grows, so new rows never land off screen.
    if (this.layout() && live) this.fit();
  }

  private build(idea: Idea): void {
    const el = idea.el;
    el.style.setProperty("--paper", PAPERS[idea.paper]);
    el.dataset.id = idea.id;
    const pin = h("i", "ib-pin");
    const vote = idea.voteBtn;
    vote.type = "button";
    vote.onclick = () => this.toggleVote(idea);
    this.renderVotes(idea);
    const text = h("p", "ib-text", idea.text);
    const foot = h("footer", "ib-foot");
    const who = h("span", "ib-who", idea.name || "someone");
    const when = h("time", "ib-when", idea.at ? clock(idea.at) : "");
    if (idea.at) when.dateTime = new Date(idea.at).toISOString();
    const tools = h("span", "ib-tools");
    const copy = h("button", "ib-tool", "copy");
    copy.title = "Copy this idea";
    copy.onclick = async () => {
      const ok = await copyText(idea.text);
      copy.textContent = ok ? "copied" : "failed";
      setTimeout(() => (copy.textContent = "copy"), 1400);
    };
    const look = h("button", "ib-tool", "zoom");
    look.title = "Bring this note close";
    look.onclick = () => this.focus(idea);
    tools.append(copy, look);
    if (idea.uid === this.ctx.uid) {
      const del = h("button", "ib-tool ib-del", "remove");
      del.title = "Take your idea off the board";
      del.onclick = () => {
        if (confirm("Take this idea off the board for everyone?")) this.ctx.net.send(encodeRemove({ id: idea.id, uid: this.ctx.uid }), { persist: true, echo: true });
      };
      tools.append(del);
    }
    foot.append(who, when, tools);
    el.append(pin, vote, text, foot);
    el.addEventListener("dblclick", (e) => {
      // Double-clicking text selects a word; only the paper around it zooms.
      if (!(e.target as Element).closest(".ib-text, .ib-tools, .ib-vote")) this.focus(idea);
    });
  }

  private remove(id: string, uid: string): void {
    const idea = this.ideas.get(id);
    if (!idea || idea.uid !== uid) return;
    this.ideas.delete(id);
    this.votes.delete(id);
    this.order = this.order.filter((x) => x !== id);
    if (this.synced) {
      idea.el.classList.add("ib-gone");
      this.timers.push(window.setTimeout(() => idea.el.remove(), 500));
    } else {
      idea.el.remove();
    }
    this.layout();
  }

  // ---- votes -----------------------------------------------------------------

  private voters(id: string): Map<string, string> {
    let v = this.votes.get(id);
    if (!v) this.votes.set(id, (v = new Map()));
    return v;
  }

  private toggleVote(idea: Idea): void {
    if (this.ctx.net.status !== "online" || !this.ctx.net.room) return this.flash("Not connected right now. Try again in a moment.");
    const up = !this.voters(idea.id).has(this.ctx.uid);
    this.ctx.net.send(encodeVote({ id: idea.id, uid: this.ctx.uid, name: this.ctx.name, up }), { persist: true, echo: true });
  }

  private vote(id: string, uid: string, name: string, up: boolean): void {
    const v = this.voters(id);
    if (up) v.set(uid, name || "someone");
    else v.delete(uid);
    const idea = this.ideas.get(id);
    if (!idea) return;
    this.renderVotes(idea);
    // A vote can change the order; notes glide to their new spots (CSS transition on transform).
    if (this.sort === "votes" && this.synced) this.layout();
  }

  private renderVotes(idea: Idea): void {
    const v = this.votes.get(idea.id);
    const n = v?.size ?? 0;
    const mine = !!v?.has(this.ctx.uid);
    const btn = idea.voteBtn;
    btn.replaceChildren(h("span", "ib-vote-arrow", "▲"), h("span", "ib-vote-n", String(n)));
    btn.classList.toggle("on", mine);
    btn.classList.toggle("some", n > 0);
    btn.setAttribute("aria-pressed", String(mine));
    btn.setAttribute("aria-label", `${n} upvote${n === 1 ? "" : "s"}. ${mine ? "Take your upvote back" : "Upvote this idea"}`);
    const names = v ? [...v.values()] : [];
    btn.title = (mine ? "You upvoted this. Click to take it back." : "Upvote this idea") + (names.length ? `\nLiked by ${names.join(", ")}` : "");
  }

  private voteCount(id: string): number {
    return this.votes.get(id)?.size ?? 0;
  }

  // ---- layout ----------------------------------------------------------------

  /** Ids in display order: pinning order, or most upvoted first with ties in pinning order. */
  private sorted(): string[] {
    if (this.sort === "pinned") return this.order;
    return this.order
      .map((id, i) => ({ id, i, n: this.voteCount(id) }))
      .sort((a, b) => b.n - a.n || a.i - b.i)
      .map((x) => x.id);
  }

  private setSort(sort: Sort): void {
    if (sort === this.sort) return;
    this.sort = sort;
    try {
      localStorage.setItem(SORT_KEY, sort);
    } catch {
      // Storage blocked: the choice just isn't remembered.
    }
    this.renderSort();
    this.layout();
  }

  private renderSort(): void {
    for (const b of this.sortBtns) {
      const on = b.dataset.sort === this.sort;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
    }
  }

  private boardSize(): { w: number; h: number } {
    return { w: this.cols * CELL_W + PAD * 2, h: this.rows * CELL_H + PAD * 2 };
  }

  private noteTransform(idea: Idea, i: number, z = 4, rx = 0): string {
    const col = i % this.cols;
    const row = Math.floor(i / this.cols);
    const x = PAD + col * CELL_W + (CELL_W - NOTE_W) / 2 + idea.jx;
    const y = PAD + row * CELL_H + 18 + idea.jy;
    return `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, ${z}px) rotateX(${rx}deg) rotate(${idea.tilt.toFixed(2)}deg)`;
  }

  /** Place every note and size the board. Returns whether the board got bigger. */
  private layout(): boolean {
    const n = this.order.length;
    // Shape the board like the free screen area (wide on a monitor, tall on a
    // phone), keeping a free spot for the next note.
    const r = this.stage.getBoundingClientRect();
    const { top, bottom } = this.camera.insets();
    const aspect = Math.min(2.4, Math.max(0.5, r.width / Math.max(1, r.height - top - bottom)));
    const portrait = aspect < 1;
    const cols = Math.max(portrait ? 2 : 4, Math.round(Math.sqrt(((n + 1) * aspect * CELL_H) / CELL_W)));
    const rows = Math.max(portrait ? 4 : 3, Math.ceil((n + 1) / cols));
    const grew = cols > this.cols || rows > this.rows;
    this.cols = cols;
    this.rows = rows;
    const { w, h: ht } = this.boardSize();
    this.board.style.width = `${w}px`;
    this.board.style.height = `${ht}px`;
    this.board.style.transform = `translate(${-w / 2}px, ${-ht / 2}px)`;
    this.board.style.setProperty("--depth", `${DEPTH}px`);
    // The floor sits a little below the board, the shadow right under it.
    const floorY = ht / 2 + 160;
    // Planes are rotated about their centre, so lift them by half their height first.
    this.floor.style.width = `${w * 2}px`;
    this.floor.style.transform = `translate3d(-50%, calc(${floorY}px - 50%), 0) rotateX(90deg)`;
    this.shadow.style.width = `${w * 1.08}px`;
    this.shadow.style.transform = `translate3d(-50%, calc(${floorY - 1}px - 50%), ${-DEPTH / 2}px) rotateX(90deg)`;
    const prev = this.shown;
    this.shown = this.sorted();
    this.shown.forEach((id, i) => {
      const idea = this.ideas.get(id)!;
      idea.el.style.transform = this.noteTransform(idea, i);
      // Stagger the reflow a little so moving notes read as being re-pinned.
      idea.el.style.transitionDelay = `${Math.min(i, 30) * 6}ms`;
      // Lift notes that change places above the others while they glide.
      idea.el.style.zIndex = prev.length && prev[i] !== id ? "2" : "";
    });
    this.count.textContent = n === 1 ? "1 idea" : `${n} ideas`;
    this.empty.hidden = n > 0;
    return grew;
  }

  /** Frame the whole board. `instant` skips the easing (first load, resize). */
  private fit(instant = false): void {
    const { w, h: ht } = this.boardSize();
    const t = this.camera.target;
    // Lower the minimum zoom as the board grows, so the whole of it always fits.
    this.camera.minZoom = Math.min(0.15, this.fitZoom(w, ht) * 0.6);
    this.camera.look(-w / 2, -ht / 2, w, ht, { maxZoom: 1.1, margin: 0.86 });
    t.yaw = REST_YAW;
    t.pitch = REST_PITCH;
    if (instant) this.camera.snap();
  }

  private fitZoom(w: number, ht: number): number {
    const r = this.stage.getBoundingClientRect();
    const { top, bottom } = this.camera.insets();
    return Math.min(r.width / w, Math.max(120, r.height - top - bottom) / ht);
  }

  private focus(idea: Idea): void {
    const i = this.shown.indexOf(idea.id);
    if (i < 0) return;
    const { w, h: ht } = this.boardSize();
    const x = PAD + (i % this.cols) * CELL_W - w / 2;
    const y = PAD + Math.floor(i / this.cols) * CELL_H - ht / 2;
    this.camera.look(x, y, CELL_W, CELL_H, { face: true, maxZoom: 1.9, margin: 0.7 });
  }

  private zoomKey(f: number): void {
    const r = this.stage.getBoundingClientRect();
    this.camera.zoomAt(r.left + r.width / 2, r.top + r.height / 2, f);
    this.camera.lastInput = performance.now();
  }

  // ---- side bits ---------------------------------------------------------------

  private setPaper(i: number): void {
    this.paper = i;
    this.swatches.forEach((s, j) => s.classList.toggle("on", i === j));
    this.input.style.setProperty("--paper", PAPERS[i]);
  }

  private updateLeft(): void {
    const left = MAX_IDEA - Array.from(this.input.value).length;
    this.left.textContent = String(left);
    this.left.classList.toggle("low", left < 30);
    this.post.disabled = !this.input.value.trim();
  }

  private renderPeople(): void {
    // The relay's peer list includes this connection.
    const others = [...this.ctx.net.peers.values()].filter((p) => p.id !== this.ctx.net.id).map((p) => p.name);
    const names = [`${this.ctx.name} (you)`, ...others];
    this.people.textContent = names.length === 1 ? "just you here" : `${names.length} here`;
    this.people.title = names.join(", ");
  }

  private renderTyping(): void {
    const now = performance.now();
    for (const [k, v] of this.typing) if (v.until < now) this.typing.delete(k);
    const names = [...this.typing.values()].map((v) => v.name);
    this.typingLine.textContent =
      names.length === 0 ? "" : names.length === 1 ? `${names[0]} is writing an idea…` : names.length === 2 ? `${names[0]} and ${names[1]} are writing…` : `${names.length} people are writing…`;
  }

  private hasSelection(): boolean {
    const s = window.getSelection();
    return !!s && !s.isCollapsed;
  }

  /** Plain text of the whole board, oldest first, ready to paste anywhere. */
  boardText(): string {
    const lines = this.order.map((id) => {
      const idea = this.ideas.get(id)!;
      const body = idea.text.split("\n").join("\n  ");
      const n = this.voteCount(id);
      return `- ${body} (${idea.name || "someone"}${n ? `, ${n} upvote${n === 1 ? "" : "s"}` : ""})`;
    });
    return `Ideas from "${this.ctx.room}" (${lines.length})\n\n${lines.join("\n")}\n`;
  }

  /** The whole board as Markdown, most upvoted first (ties keep pinning order). */
  boardMarkdown(): string {
    const ideas = this.order.map((id, i) => ({ idea: this.ideas.get(id)!, i, n: this.voteCount(id) })).sort((a, b) => b.n - a.n || a.i - b.i);
    const votes = ideas.reduce((sum, x) => sum + x.n, 0);
    const esc = (t: string) => t.replace(/([\\`*_[\]<>#|])/g, "\\$1");
    const lines = [
      `# Ideas from "${esc(this.ctx.room)}"`,
      "",
      `${ideas.length} idea${ideas.length === 1 ? "" : "s"} · ${votes} upvote${votes === 1 ? "" : "s"} · exported ${new Date().toLocaleString()}`,
      "",
    ];
    ideas.forEach(({ idea, n }, k) => {
      const when = idea.at ? ` · ${new Date(idea.at).toLocaleString()}` : "";
      lines.push(`## ${k + 1}. ${n} upvote${n === 1 ? "" : "s"}`, "");
      lines.push(...idea.text.split("\n").map((l) => `> ${esc(l)}`), "");
      lines.push(`by **${esc(idea.name || "someone")}**${when}`);
      const by = [...(this.votes.get(idea.id)?.values() ?? [])];
      if (by.length) lines.push("", `Upvoted by ${by.map(esc).join(", ")}`);
      lines.push("");
    });
    return lines.join("\n");
  }

  private download(): void {
    if (!this.order.length) return this.flash("Nothing to download yet.");
    const blob = new Blob([this.boardMarkdown()], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `ideas-${this.ctx.room.replace(/[^A-Za-z0-9_-]+/g, "-")}-${new Date().toISOString().slice(0, 10)}.md`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    this.flash(`Saved ${this.order.length} idea${this.order.length === 1 ? "" : "s"} with their votes.`);
  }

  private async copyAll(btn: HTMLButtonElement): Promise<void> {
    if (!this.order.length) return this.flash("Nothing to copy yet.");
    const ok = await copyText(this.boardText());
    btn.textContent = ok ? "Copied!" : "Copy failed";
    setTimeout(() => (btn.textContent = "Copy all"), 1600);
    if (ok) this.flash(`Copied ${this.order.length} idea${this.order.length === 1 ? "" : "s"} as text.`);
  }

  private flash(text: string): void {
    const t = h("div", "toast", text);
    document.body.append(t);
    setTimeout(() => t.classList.add("show"), 10);
    setTimeout(() => t.remove(), 3000);
  }
}
