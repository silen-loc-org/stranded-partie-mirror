// The Partie shell: entry code → name → dashboard → game.
// Routes: `#/` dashboard, `#/play/<game>/<room>` in a game (shareable links).

import "./style.css";
import { GAMES, findGame } from "./games";
import type { GameModule } from "./games/types";
import { Partie, type RoomSummary } from "./net";
import { startPerf } from "./perf";

const app = document.getElementById("app")!;

const store = {
  get(k: string): string | null {
    try {
      return localStorage.getItem(`partie.${k}`);
    } catch {
      return null;
    }
  },
  set(k: string, v: string | null): void {
    try {
      if (v === null) localStorage.removeItem(`partie.${k}`);
      else localStorage.setItem(`partie.${k}`, v);
    } catch {
      // storage unavailable: values live for this page only
    }
  },
};

function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

let uid = store.get("uid");
if (!uid) {
  uid = randomId();
  store.set("uid", uid);
}
let token = store.get("token");
let name = store.get("name");
let adminToken = store.get("admin");
let net: Partie | null = null;
let cleanup: (() => void) | null = null;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: (Node | string | null | false)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
    else if (k === "class") el.className = String(v);
    else if (v !== undefined && v !== false) el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of kids) if (kid) el.append(kid);
  return el;
}

/** Replace the page. `view` picks the stylesheet half: the wabi-sabi shell or a game's own look. */
function swap(view: "shell" | "game", ...nodes: Node[]): void {
  cleanup?.();
  cleanup = null;
  document.body.dataset.view = view;
  app.replaceChildren(...nodes);
}

function toast(text: string): void {
  const t = h("div", { class: "toast" }, text);
  document.body.append(t);
  setTimeout(() => t.classList.add("show"), 10);
  setTimeout(() => t.remove(), 3500);
}

function brand(): HTMLElement {
  return h("div", { class: "brand" }, "partie");
}

/** Login and name screens: a quiet card set off-centre. */
function gate(form: HTMLElement): HTMLElement {
  return h("main", { class: "shell gate-page" }, form);
}

// ---- entry code -----------------------------------------------------------

function loginView(): void {
  const input = h("input", { type: "password", placeholder: "Entry code", autocomplete: "current-password", required: true });
  const err = h("p", { class: "error" });
  const button = h("button", { type: "submit" }, "Enter");
  const form = h(
    "form",
    {
      class: "card gate",
      onsubmit: async (e: Event) => {
        e.preventDefault();
        button.disabled = true;
        err.textContent = "";
        try {
          const res = await fetch("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: input.value }) });
          if (!res.ok) {
            err.textContent = res.status === 429 ? "Too many attempts. Wait a few minutes." : "That code is not right.";
            return;
          }
          token = (await res.json()).token as string;
          store.set("token", token);
          route();
        } catch {
          err.textContent = "Could not reach the server.";
        } finally {
          button.disabled = false;
        }
      },
    },
    brand(),
    h("p", { class: "muted" }, "Enter the code you were given to join the party."),
    input,
    button,
    err,
  );
  swap("shell", gate(form));
  input.focus();
}

// ---- name ------------------------------------------------------------------

function nameView(): void {
  const input = h("input", { placeholder: "Your name", maxlength: 24, required: true, value: name ?? "" });
  const form = h(
    "form",
    {
      class: "card gate",
      onsubmit: (e: Event) => {
        e.preventDefault();
        const v = input.value.trim();
        if (!v) return;
        name = v;
        store.set("name", v);
        net?.setName(v);
        route();
      },
    },
    brand(),
    h("p", { class: "muted" }, "What should the others call you? Your name is only stored in this browser."),
    input,
    h("button", { type: "submit" }, "Continue"),
  );
  swap("shell", gate(form));
  input.focus();
  input.select();
}

// ---- connection ------------------------------------------------------------

function ensureNet(): Partie {
  if (net) return net;
  net = new Partie(token!, name!, uid!);
  net.on("status", (s) => {
    document.body.dataset.status = s;
    if (s === "unauthorized") {
      net?.close();
      net = null;
      token = null;
      store.set("token", null);
      toast("The entry code changed. Please enter the new one.");
      route();
    }
  });
  net.on("error", (e) => toast(e.msg));
  net.on("admin", (on) => {
    // Refused while we still hold a token: the admin code was changed.
    if (on || !adminToken) return;
    adminToken = null;
    store.set("admin", null);
    toast("The admin code changed. Unlock admin mode again with the new one.");
  });
  net.setAdmin(adminToken);
  net.connect();
  return net;
}

function whenOnline(n: Partie): Promise<void> {
  if (n.status === "online") return Promise.resolve();
  return new Promise((resolve) => {
    const off = n.on("status", (s) => {
      if (s === "online") {
        off();
        resolve();
      }
    });
  });
}

// ---- dashboard -------------------------------------------------------------

function ago(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

/** Swap the admin code for an admin token and turn admin mode on. Returns an error to show, or null. */
async function unlockAdmin(n: Partie, code: string): Promise<string | null> {
  try {
    const res = await fetch("/api/admin", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ code }),
    });
    if (res.status === 404) return "Admin mode is not enabled on this server.";
    if (res.status === 429) return "Too many attempts. Wait a few minutes.";
    if (!res.ok) return "That admin code is not right.";
    adminToken = (await res.json()).token as string;
    store.set("admin", adminToken);
    n.setAdmin(adminToken);
    return null;
  } catch {
    return "Could not reach the server.";
  }
}

function lockAdmin(n: Partie): void {
  adminToken = null;
  store.set("admin", null);
  n.setAdmin(null);
}

/** Fill `box` with a QR code that signs a phone in with the current session (admins only). */
async function showJoinQr(box: HTMLElement): Promise<void> {
  box.replaceChildren(h("p", { class: "muted" }, "Making the code…"));
  try {
    const res = await fetch(`/api/join-qr?base=${encodeURIComponent(location.origin)}`, {
      headers: { authorization: `Bearer ${token}`, "x-admin-token": adminToken ?? "" },
    });
    if (!res.ok) throw new Error(String(res.status));
    const svg = await res.text();
    // The same address the QR encodes, for sharing by message instead of by scan.
    const link = `${location.origin}/#join=${token}`;
    const linkInput = h("input", { class: "join-link", readonly: true, value: link, "aria-label": "Join link", onfocus: (e: Event) => (e.target as HTMLInputElement).select() });
    const copy = h("button", { class: "link", onclick: async () => {
      try {
        await navigator.clipboard.writeText(link);
        toast("Join link copied.");
      } catch {
        linkInput.select();
        toast("Could not copy. The link is selected, so copy it by hand.");
      }
    } }, "copy link");
    box.replaceChildren(
      h("img", { class: "join-qr-img", alt: "QR code to join the party", src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` }),
      h("p", { class: "muted" }, "Scanning this joins without the entry code, and so does the link below. Changing the entry code makes both stop working."),
      linkInput,
      copy,
    );
  } catch {
    box.replaceChildren(h("p", { class: "error" }, "Could not make the code. Try leaving and unlocking admin mode again."));
  }
}

function dashboard(): void {
  const n = ensureNet();
  const rooms = new Map<string, RoomSummary>();
  const status = h("span", { class: "status" });
  const updateStatus = () => {
    status.textContent = n.status === "online" ? `online · ${Math.round(n.rtt)} ms` : n.status;
    status.dataset.s = n.status;
  };
  updateStatus();

  const roomsOf = (game: GameModule) => [...rooms.values()].filter((r) => r.game === game.id);
  const playing = (game: GameModule) => roomsOf(game).reduce((sum, r) => sum + r.players, 0);
  const busiest = (game: GameModule) => roomsOf(game).filter((r) => r.players < (r.max ?? game.maxPlayers)).sort((a, b) => b.players - a.players)[0];
  const quickPlay = (game: GameModule) => (location.hash = `#/play/${game.id}/${encodeURIComponent(game.solo ? "main" : (busiest(game)?.room ?? "main"))}`);
  /** Games this browser may see: admin-only ones only while admin mode is on. */
  const shownGames = () => GAMES.filter((g) => !g.adminOnly || n.admin);

  // Per-game parts that live room updates refresh. Rebuilt whenever the grid is.
  const lists = new Map<string, HTMLElement>();
  const lives = new Map<string, HTMLElement>();

  const renderRooms = (game: GameModule) => {
    const live = lives.get(game.id);
    if (live) {
      const p = playing(game);
      const busy = roomsOf(game).filter((r) => r.players).length;
      live.textContent = p ? `${p} playing${busy > 1 ? ` in ${busy} rooms` : ""}` : "no one playing";
      live.classList.toggle("on", p > 0);
    }
    const list = lists.get(game.id);
    if (!list) return;
    const mine = roomsOf(game)
      .sort((a, b) => b.players - a.players || b.last_active - a.last_active)
      .slice(0, 8);
    list.replaceChildren(
      ...(mine.length
        ? mine.map((r) => {
            const max = r.max ?? game.maxPlayers;
            const full = r.players >= max;
            return h(
              "li",
              { class: r.players ? "live" : "" },
              h("span", { class: "room-name" }, r.room),
              h("span", { class: "room-meta" }, r.players ? `${r.players}/${max} playing` : `quiet · ${ago(r.last_active)}`),
              h("a", { class: full ? "btn small disabled" : "btn small", href: full ? undefined : `#/play/${game.id}/${encodeURIComponent(r.room)}` }, full ? "Full" : "Join"),
              (r.mine || n.admin) &&
                h(
                  "button",
                  {
                    class: "small danger",
                    title: r.mine ? "Delete this room" : "Delete this room (admin)",
                    onclick: () => {
                      const who = r.players ? ` The ${r.players} player${r.players > 1 ? "s" : ""} in it will be sent out.` : "";
                      const as = r.mine ? "" : " You did not create it; you are deleting it as admin.";
                      if (confirm(`Delete "${r.room}" and its history?${who}${as}`)) n.deleteRoom(game.id, r.room);
                    },
                  },
                  "Delete",
                ),
            );
          })
        : [h("li", { class: "empty" }, "No rooms yet. Start one!")]),
    );
  };

  /** The game's screenshot, framed. Clicking it is Quick play. */
  const shot = (game: GameModule) =>
    h(
      "a",
      {
        class: "shot",
        href: `#/play/${game.id}/main`,
        title: `Quick play ${game.title}`,
        onclick: (e: Event) => {
          e.preventDefault();
          quickPlay(game);
        },
      },
      h("img", { src: game.screenshot, alt: `${game.title} screenshot`, loading: "lazy", decoding: "async", width: 640, height: 360 }),
      h("span", { class: "shot-play", "aria-hidden": "true" }, "Play"),
    );

  const liveLine = (game: GameModule) => {
    if (game.solo) return h("span", { class: "live-count" }, game.adminOnly ? "admins only" : "");
    const el = h("span", { class: "live-count" });
    lives.set(game.id, el);
    return el;
  };

  const quickBtn = (game: GameModule, cls = "") => h("button", { class: cls, onclick: () => quickPlay(game) }, game.solo ? "Open" : "Quick play");

  const fullCard = (game: GameModule) => {
    if (game.solo) {
      return h(
        "article",
        { class: "card game-card" },
        shot(game),
        h("div", { class: "game-head" }, h("h2", {}, game.title), h("span", { class: "genre" }, game.genre)),
        h("p", { class: "tagline" }, game.tagline),
        h("p", { class: "muted" }, game.description),
        h("div", { class: "chips" }, ...game.controls.map(([k, v]) => h("span", { class: "chip" }, h("kbd", {}, k), ` ${v}`))),
        h("div", { class: "actions" }, quickBtn(game), liveLine(game)),
      );
    }
    const list = h("ul", { class: "rooms" });
    lists.set(game.id, list);
    const roomInput = h("input", { placeholder: "New room name", maxlength: 32, pattern: "[A-Za-z0-9 _\\-]+" });
    return h(
      "article",
      { class: "card game-card" },
      shot(game),
      h("div", { class: "game-head" }, h("h2", {}, game.title), h("span", { class: "genre" }, game.genre)),
      h("p", { class: "tagline" }, game.tagline),
      h("p", { class: "muted" }, game.description),
      h("div", { class: "chips" }, ...game.controls.map(([k, v]) => h("span", { class: "chip" }, h("kbd", {}, k), ` ${v}`))),
      h("div", { class: "actions" }, quickBtn(game), liveLine(game)),
      h("h3", {}, "Rooms"),
      list,
      h(
        "form",
        {
          class: "new-room",
          onsubmit: (e: Event) => {
            e.preventDefault();
            const v = roomInput.value.trim();
            if (!/^[A-Za-z0-9 _-]{1,32}$/.test(v)) return toast("Room names use letters, digits, spaces, - and _.");
            location.hash = `#/play/${game.id}/${encodeURIComponent(v)}`;
          },
        },
        roomInput,
        h("button", { type: "submit", class: "secondary" }, "Create"),
      ),
    );
  };

  const tile = (game: GameModule) =>
    h(
      "article",
      { class: "game-tile" },
      shot(game),
      h("div", { class: "game-head" }, h("h2", {}, game.title), h("span", { class: "genre" }, game.genre)),
      h("p", { class: "tagline" }, game.tagline),
      h("div", { class: "actions" }, quickBtn(game, "small"), liveLine(game)),
    );

  const row = (game: GameModule) =>
    h(
      "article",
      { class: "game-row" },
      shot(game),
      h("div", { class: "row-text" }, h("div", { class: "game-head" }, h("h2", {}, game.title), h("span", { class: "genre" }, game.genre)), h("p", { class: "tagline" }, game.tagline), liveLine(game)),
      quickBtn(game, "small"),
    );

  // ---- toolbar: search, genre, sort, layout (remembered in this browser) ----
  type Layout = "cards" | "tiles" | "list";
  type Sort = "genre" | "name" | "busy";
  const LAYOUTS: [Layout, string, string][] = [
    ["cards", "Cards", "Big cards with rooms"],
    ["tiles", "Tiles", "A compact grid of screenshots"],
    ["list", "List", "One game per line"],
  ];
  const SORTS: [Sort, string][] = [
    ["genre", "Genre"],
    ["name", "Name"],
    ["busy", "Most played"],
  ];
  const GENRES = [...new Set(GAMES.map((g) => g.genre))].sort((a, b) => a.localeCompare(b));
  const pick = <T extends string>(v: string | null, ok: readonly T[], dflt: T): T => (ok.includes(v as T) ? (v as T) : dflt);
  let layout = pick(store.get("layout"), LAYOUTS.map((l) => l[0]), "cards");
  let sort = pick(store.get("sort"), SORTS.map((s) => s[0]), "genre");
  let genre = pick(store.get("genre"), ["all", ...GENRES], "all");
  let query = "";

  const grid = h("div", { class: "catalog" });
  const search = h("input", {
    type: "search",
    placeholder: "Search games",
    "aria-label": "Search games",
    autocomplete: "off",
    oninput: () => {
      query = search.value;
      renderGrid();
    },
  });
  const seg = <T extends string>(label: string, items: [T, string, string?][], current: () => T, set: (v: T) => void) => {
    const box = h("div", { class: "seg", role: "group", "aria-label": label });
    const sync = () => box.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.v === current())));
    for (const [v, text, title] of items) {
      const b = h("button", { type: "button", title, onclick: () => (set(v), sync(), renderGrid()) }, text);
      b.dataset.v = v;
      box.append(b);
    }
    sync();
    return box;
  };
  const genreSeg = seg(
    "Genre",
    [["all", "All"], ...GENRES.map((g): [string, string] => [g, g])],
    () => genre,
    (v) => store.set("genre", (genre = v)),
  );
  const sortSelect = h(
    "select",
    {
      "aria-label": "Sort games",
      onchange: () => {
        sort = pick(sortSelect.value, SORTS.map((s) => s[0]), "genre");
        store.set("sort", sort);
        renderGrid();
      },
    },
    ...SORTS.map(([v, text]) => h("option", { value: v, selected: v === sort }, text)),
  );
  const layoutSeg = seg(
    "Layout",
    LAYOUTS,
    () => layout,
    (v) => store.set("layout", (layout = v)),
  );
  const toolbar = h(
    "div",
    { class: "toolbar" },
    h("label", { class: "search" }, search),
    genreSeg,
    h("label", { class: "sort" }, h("span", {}, "Sort by"), sortSelect),
    layoutSeg,
  );

  const matches = (game: GameModule) => {
    if (genre !== "all" && game.genre !== genre) return false;
    const hay = `${game.title} ${game.genre} ${game.tagline} ${game.description} ${game.keywords ?? ""}`.toLowerCase();
    return query
      .toLowerCase()
      .split(/\s+/)
      .every((w) => hay.includes(w));
  };

  const renderGrid = () => {
    lists.clear();
    lives.clear();
    const byName = (a: GameModule, b: GameModule) => a.title.localeCompare(b.title);
    const shown = shownGames().filter(matches).sort(sort === "busy" ? (a, b) => playing(b) - playing(a) || byName(a, b) : sort === "genre" ? (a, b) => a.genre.localeCompare(b.genre) || byName(a, b) : byName);
    const make = layout === "tiles" ? tile : layout === "list" ? row : fullCard;
    const block = (games: GameModule[]) => h("div", { class: `grid layout-${layout}` }, ...games.map(make));
    grid.dataset.layout = layout;
    if (!shown.length) {
      grid.replaceChildren(
        h(
          "p",
          { class: "no-match muted" },
          query.trim() ? `No game matches “${query.trim()}”${genre !== "all" ? ` in ${genre}` : ""}. ` : `No ${genre} games yet. `,
          h(
            "button",
            {
              class: "link",
              onclick: () => {
                search.value = query = "";
                store.set("genre", (genre = "all"));
                genreSeg.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.v === "all")));
                renderGrid();
              },
            },
            "Show all games",
          ),
        ),
      );
    } else if (sort === "genre") {
      const groups = new Map<string, GameModule[]>();
      for (const g of shown) groups.set(g.genre, [...(groups.get(g.genre) ?? []), g]);
      grid.replaceChildren(...[...groups].flatMap(([name, games]) => [h("h2", { class: "genre-head" }, name, h("span", {}, String(games.length))), block(games)]));
    } else {
      grid.replaceChildren(block(shown));
    }
    GAMES.forEach(renderRooms);
  };

  const nameBtn = h("button", { class: "link", onclick: () => nameView() }, "change");
  const adminBadge = h("span", { class: "admin-badge", title: "Admin mode: you can delete any room and open the admin-only pages" }, "admin");
  const adminSlot = h("div", { class: "admin" });
  let unlocking = false;
  const joinBox = h("div", { class: "join-qr", hidden: true });
  const toggleJoinQr = () => {
    joinBox.hidden = !joinBox.hidden;
    if (!joinBox.hidden) void showJoinQr(joinBox);
  };
  const renderAdmin = () => {
    adminBadge.hidden = !n.admin;
    if (n.admin) {
      unlocking = false;
      adminSlot.replaceChildren(
        h("span", {}, "Admin mode is on. "),
        h("button", { class: "link", onclick: toggleJoinQr }, "join QR"),
        " ",
        h("button", { class: "link", onclick: () => lockAdmin(n) }, "Leave admin mode"),
        joinBox,
      );
    } else if (unlocking) {
      const input = h("input", { type: "password", placeholder: "Admin code", autocomplete: "off", required: true });
      const err = h("span", { class: "error" });
      const submit = h("button", { type: "submit", class: "secondary small" }, "Unlock");
      adminSlot.replaceChildren(
        h(
          "form",
          {
            class: "admin-form",
            onsubmit: async (e: Event) => {
              e.preventDefault();
              submit.disabled = true;
              err.textContent = (await unlockAdmin(n, input.value)) ?? "";
              submit.disabled = false;
            },
          },
          input,
          submit,
          h("button", { type: "button", class: "link", onclick: () => ((unlocking = false), renderAdmin()) }, "cancel"),
          err,
        ),
      );
      input.focus();
    } else {
      adminSlot.replaceChildren(h("button", { class: "link", onclick: () => ((unlocking = true), renderAdmin()) }, "admin"));
    }
  };
  renderAdmin();
  renderGrid();
  // Cards settle in once on arrival; later filtering and layout changes only fade.
  setTimeout(() => grid.classList.add("settled"), 2000);
  swap(
    "shell",
    h(
      "div",
      { class: "shell dash" },
      h("header", {}, brand(), h("div", { class: "who" }, h("span", {}, "Playing as "), h("b", {}, name!), " ", nameBtn, adminBadge), status),
      h("main", { class: "games" }, h("h1", {}, "Choose a game"), toolbar, grid),
      h("footer", { class: "muted" }, h("span", {}, "partie · a tiny real-time game shell"), adminSlot),
    ),
  );

  const refresh = async () => {
    await whenOnline(n);
    n.lobby(true);
    for (const r of await n.rooms()) rooms.set(`${r.game}/${r.room}`, r);
    // "Most played" can only order the games once the counts are in.
    if (sort === "busy") renderGrid();
    else GAMES.forEach(renderRooms);
  };
  void refresh();
  const offs = [
    n.on("room", (r) => {
      rooms.set(`${r.game}/${r.room}`, r);
      const g = findGame(r.game);
      if (g) renderRooms(g);
    }),
    n.on("deleted", (d) => {
      if (!rooms.delete(`${d.game}/${d.room}`)) return;
      const g = findGame(d.game);
      if (g) renderRooms(g);
    }),
    n.on("status", (s) => {
      updateStatus();
      if (s === "online") void refresh();
    }),
    n.on("admin", () => {
      renderAdmin();
      // Admin-only games come and go with admin mode.
      renderGrid();
    }),
  ];
  // "/" jumps to the search box, as on most sites.
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.target instanceof HTMLElement && e.target.closest("input, textarea, select, [contenteditable]")) return;
    e.preventDefault();
    search.focus();
  };
  window.addEventListener("keydown", onKey);
  const timer = setInterval(updateStatus, 1000);
  cleanup = () => {
    window.removeEventListener("keydown", onKey);
    offs.forEach((o) => o());
    clearInterval(timer);
    n.lobby(false);
  };
}

// ---- game ------------------------------------------------------------------

function play(game: GameModule, room: string): void {
  const n = ensureNet();
  const root = h("div", { class: "game-root" });
  swap("game", root);
  const perf = startPerf(game.id, n, root);
  const dispose = game.mount({
    net: n,
    root,
    name: name!,
    uid: uid!,
    room,
    perf: perf.probe,
    exit: () => {
      location.hash = "#/";
    },
  });
  let left = false;
  const offDeleted = n.on("deleted", (d) => {
    if (d.game !== game.id || d.room !== room) return;
    toast("This room was deleted.");
    location.hash = "#/";
  });
  // Admin-only games close when admin mode ends (left, or the admin code changed).
  const offAdmin = n.on("admin", (on) => {
    if (on || !game.adminOnly) return;
    toast("That page is only for admins.");
    location.hash = "#/";
  });
  cleanup = () => {
    left = true;
    offDeleted();
    offAdmin();
    dispose();
    perf.stop();
    if (!game.solo) n.leave();
  };
  if (game.solo) return;
  void whenOnline(n).then(() => {
    if (left) return;
    n.join(game.id, room, game.maxPlayers).catch((err: Error) => {
      // "deleted" is reported by the `deleted` handler above.
      if (left || err.message === "superseded" || err.message === "deleted") return;
      toast(err.message);
      location.hash = "#/";
    });
  });
}

// ---- router ------------------------------------------------------------------

function route(): void {
  if (!token) return loginView();
  if (!name) return nameView();
  const m = location.hash.match(/^#\/play\/([a-z0-9-]+)\/(.+)$/);
  if (m) {
    const game = findGame(m[1]);
    const room = decodeURIComponent(m[2]);
    // Admin-only games need admin mode; the server still has to confirm the token, and play() leaves if it refuses.
    if (game?.adminOnly && !adminToken) {
      toast("That page is only for admins.");
      location.hash = "#/";
      return;
    }
    if (game && /^[A-Za-z0-9 _-]{1,32}$/.test(room)) return play(game, room);
    location.hash = "#/";
    return;
  }
  dashboard();
}

/** A `#join=<token>` link (the admin's join QR) signs this browser in without the entry code. */
async function takeJoinLink(): Promise<void> {
  const m = location.hash.match(/^#join=([0-9a-f]{64})$/);
  if (!m) return;
  history.replaceState(null, "", location.pathname + location.search);
  const res = await fetch("/api/session", { headers: { authorization: `Bearer ${m[1]}` } }).catch(() => null);
  if (res?.status === 204) {
    token = m[1];
    store.set("token", token);
  } else {
    toast("That join link is no longer valid.");
  }
}

// Validate a stored token before showing anything that needs it.
async function start(): Promise<void> {
  await takeJoinLink();
  if (token) {
    const res = await fetch("/api/session", { headers: { authorization: `Bearer ${token}` } }).catch(() => null);
    if (res && res.status === 401) {
      token = null;
      store.set("token", null);
    }
  }
  route();
}

// A join link opened while the page is already up has to be taken before routing.
window.addEventListener("hashchange", () => {
  if (location.hash.startsWith("#join=")) void start();
  else route();
});
void start();
