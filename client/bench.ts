// Client benchmark: opens each game in Chromium against a running partie
// server, lets it warm up, then measures for a fixed time and prints a table.
//
//   bun run bench -- --code letmein                      # all games, 30 s each
//   bun run bench -- --code letmein --games pale-horde --players 2 --seconds 60
//   bun run bench -- --code letmein --uncapped --json before.json
//
// It talks to Chromium over the DevTools protocol directly (no Playwright) and
// reads two kinds of numbers:
//   * in the page, `window.partiePerf` (src/perf.ts): frame times, the game's
//     own JS time per phase, JS heap, ping and traffic;
//   * from the browser: main-thread task time per page, CPU time of the
//     renderer and GPU processes, and their resident memory (RSS).
// Each game gets a fresh room (`bench-<time>`), deleted afterwards unless
// `--keep`. Player 1 joins first, so in Pale Horde it is the host. The players
// stand still: this is the cost of the scene, not of a busy fight.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PerfSummary } from "./src/perf";

const ALL_GAMES = ["arcana", "arcana-3d", "ideas", "pale-horde"];

interface Options {
  url: string;
  code: string;
  games: string[];
  seconds: number;
  warmup: number;
  players: number;
  headless: boolean;
  uncapped: boolean;
  overlay: boolean;
  keep: boolean;
  json: string | null;
  shots: string | null;
  chrome: string;
  width: number;
  height: number;
}

function usage(msg?: string): never {
  if (msg) console.error(`bench: ${msg}\n`);
  console.error(`usage: bun run bench -- --code <entry code> [options]

  --url <url>         server (default http://localhost:8080, or $PARTIE_URL)
  --code <code>       entry code (or $ENTRY_CODE)
  --games <a,b>       game ids (default: ${ALL_GAMES.join(",")})
  --seconds <n>       measured time per game (default 30)
  --warmup <n>        seconds before measuring (default 8)
  --players <n>       browser windows in the room; all are measured (default 1)
  --size <WxH>        window size (default 1280x800)
  --uncapped          no vsync and no frame cap: fps shows the headroom
  --headless          headless Chromium (WebGL is then usually software: see the gpu line)
  --overlay           show the perf overlay while measuring
  --keep              keep the bench rooms instead of deleting them
  --json <file>       also write the raw results
  --shots <dir>       save a screenshot of each game (player 1) at the end
  --chrome <path>     browser binary (or $CHROME)`);
  process.exit(2);
}

function parseArgs(argv: string[]): Options {
  const o: Options = {
    url: process.env.PARTIE_URL ?? "http://localhost:8080",
    code: process.env.ENTRY_CODE ?? "",
    games: ALL_GAMES,
    seconds: 30,
    warmup: 8,
    players: 1,
    headless: false,
    uncapped: false,
    overlay: false,
    keep: false,
    json: null,
    shots: null,
    chrome: process.env.CHROME ?? "",
    width: 1280,
    height: 800,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => argv[++i] ?? usage(`${a} needs a value`);
    const num = () => {
      const n = Number(val());
      if (!Number.isFinite(n) || n <= 0) usage(`${a} needs a positive number`);
      return n;
    };
    switch (a) {
      case "--url": o.url = val().replace(/\/$/, ""); break;
      case "--code": o.code = val(); break;
      case "--games": o.games = val().split(",").map((s) => s.trim()).filter(Boolean); break;
      case "--seconds": o.seconds = num(); break;
      case "--warmup": o.warmup = num(); break;
      case "--players": o.players = Math.round(num()); break;
      case "--size": {
        const m = val().match(/^(\d+)x(\d+)$/);
        if (!m) usage("--size wants WxH, e.g. 1920x1080");
        o.width = Number(m[1]);
        o.height = Number(m[2]);
        break;
      }
      case "--uncapped": o.uncapped = true; break;
      case "--headless": o.headless = true; break;
      case "--overlay": o.overlay = true; break;
      case "--keep": o.keep = true; break;
      case "--json": o.json = val(); break;
      case "--shots": o.shots = val(); break;
      case "--chrome": o.chrome = val(); break;
      case "-h": case "--help": usage(); break;
      default: usage(`unknown option ${a}`);
    }
  }
  if (!o.code) usage("no entry code: pass --code or set ENTRY_CODE");
  const unknown = o.games.filter((g) => !ALL_GAMES.includes(g));
  if (unknown.length) usage(`unknown game ${unknown.join(", ")} (known: ${ALL_GAMES.join(", ")})`);
  o.chrome ||= findChrome() ?? usage("no Chromium found: pass --chrome or set CHROME");
  return o;
}

function findChrome(): string | null {
  const names = ["chromium", "chromium-browser", "google-chrome-stable", "google-chrome", "brave", "microsoft-edge"];
  const mac = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"];
  for (const n of names) {
    const p = Bun.which(n);
    if (p) return p;
  }
  return mac.find((p) => Bun.file(p).size > 0) ?? null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- DevTools protocol -------------------------------------------------------------

type Json = Record<string, unknown>;

class Cdp {
  private id = 0;
  private waiting = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();

  private constructor(private ws: WebSocket) {
    ws.onmessage = (e) => {
      const msg = JSON.parse(String(e.data));
      const w = msg.id !== undefined ? this.waiting.get(msg.id) : undefined;
      if (!w) return;
      this.waiting.delete(msg.id);
      if (msg.error) w.reject(new Error(`${msg.error.message} (${msg.error.code})`));
      else w.resolve(msg.result);
    };
  }

  static open(url: string): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.onopen = () => resolve(new Cdp(ws));
      ws.onerror = () => reject(new Error(`cannot reach DevTools at ${url}`));
    });
  }

  send<T = Json>(method: string, params: Json = {}, sessionId?: string): Promise<T> {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => this.waiting.set(id, { resolve: resolve as (v: Json) => void, reject }));
  }

  close(): void {
    this.ws.close();
  }
}

class Page {
  constructor(
    private cdp: Cdp,
    readonly targetId: string,
    private session: string,
  ) {}

  send<T = Json>(method: string, params: Json = {}): Promise<T> {
    return this.cdp.send<T>(method, params, this.session);
  }

  async eval<T>(expression: string): Promise<T> {
    const r = await this.send<{ result: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }

  async goto(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
    for (let i = 0; i < 100; i++) {
      if ((await this.eval<string>("document.readyState").catch(() => "")) === "complete") return;
      await sleep(100);
    }
    throw new Error(`timed out loading ${url}`);
  }

  async metrics(): Promise<Record<string, number>> {
    const r = await this.send<{ metrics: { name: string; value: number }[] }>("Performance.getMetrics");
    return Object.fromEntries(r.metrics.map((m) => [m.name, m.value]));
  }
}

async function launch(o: Options): Promise<{ cdp: Cdp; stop(): void }> {
  const profile = mkdtempSync(join(tmpdir(), "partie-bench-"));
  const args = [
    `--user-data-dir=${profile}`,
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--mute-audio",
    "--autoplay-policy=no-user-gesture-required",
    // Several windows overlap; none of them may be throttled for being covered.
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    `--window-size=${o.width},${o.height}`,
    ...(o.headless ? ["--headless=new"] : []),
    ...(o.uncapped ? ["--disable-gpu-vsync", "--disable-frame-rate-limit"] : []),
    "about:blank",
  ];
  const proc = Bun.spawn([o.chrome, ...args], { stdout: "ignore", stderr: "pipe" });
  const stop = () => {
    proc.kill();
    // Chromium may still hold files for a moment.
    setTimeout(() => rmSync(profile, { recursive: true, force: true }), 500);
  };
  const reader = proc.stderr.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value);
    const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
    if (m) {
      // Keep draining stderr so Chromium never blocks on a full pipe.
      void (async () => {
        while (!(await reader.read()).done);
      })();
      return { cdp: await Cdp.open(m[1]), stop };
    }
  }
  stop();
  throw new Error(`Chromium did not start (${o.chrome}):\n${buf.slice(-800)}`);
}

async function openPage(cdp: Cdp, newWindow: boolean): Promise<Page> {
  const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", newWindow });
  const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  const page = new Page(cdp, targetId, sessionId);
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Performance.enable", { timeDomain: "threadTicks" });
  return page;
}

// ---- processes ---------------------------------------------------------------------

interface Proc {
  type: string;
  id: number;
  cpuTime: number;
}

async function processes(cdp: Cdp): Promise<Proc[]> {
  const r = await cdp.send<{ processInfo: Proc[] }>("SystemInfo.getProcessInfo");
  return r.processInfo;
}

/** Resident MB per process type, summed over that type's processes. */
async function rssByType(cdp: Cdp): Promise<Record<string, number>> {
  const ps = await processes(cdp);
  const mem = await rss(ps.map((p) => p.id));
  const byType: Record<string, number> = {};
  for (const p of ps) byType[p.type] = (byType[p.type] ?? 0) + (mem.get(p.id) ?? 0);
  return byType;
}

/** Resident memory in MB per pid (Linux and macOS `ps`). */
async function rss(pids: number[]): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (!pids.length) return out;
  const p = Bun.spawn(["ps", "-o", "pid=,rss=", "-p", pids.join(",")], { stdout: "pipe", stderr: "ignore" });
  for (const line of (await new Response(p.stdout).text()).split("\n")) {
    const [pid, kb] = line.trim().split(/\s+/).map(Number);
    if (pid && kb) out.set(pid, kb / 1024);
  }
  return out;
}

// ---- server ------------------------------------------------------------------------

async function login(o: Options): Promise<string> {
  const res = await fetch(`${o.url}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: o.code }),
  }).catch((e: Error) => usage(`cannot reach ${o.url}: ${e.message}`));
  if (!res.ok) usage(`login failed: HTTP ${res.status} (wrong entry code?)`);
  return ((await res.json()) as { token: string }).token;
}

/** Delete a bench room as its creator (the uid of player 1). */
async function deleteRoom(o: Options, token: string, uid: string, game: string, room: string): Promise<void> {
  const ws = new WebSocket(`${o.url.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(token)}`);
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      ws.close();
      resolve();
    };
    const timer = setTimeout(() => {
      console.error(`  could not delete room ${game}/${room}`);
      done();
    }, 5000);
    ws.onmessage = (e) => {
      const msg = JSON.parse(String(e.data));
      if (msg.t === "welcome") {
        ws.send(JSON.stringify({ t: "hello", name: "bench", uid }));
        ws.send(JSON.stringify({ t: "delete", game, room }));
      } else if (msg.t === "deleted" && msg.game === game && msg.room === room) done();
      else if (msg.t === "error") {
        console.error(`  could not delete room ${game}/${room}: ${msg.msg}`);
        done();
      }
    };
    ws.onerror = done;
  });
}

// ---- one game ----------------------------------------------------------------------

interface PageResult {
  player: number;
  perf: PerfSummary;
  /** Main-thread busy share from Chromium's own task accounting. */
  mainThread: number;
  scriptS: number;
  layoutS: number;
  styleS: number;
  domNodes: number;
}

interface GameResult {
  game: string;
  room: string;
  seconds: number;
  pages: PageResult[];
  /** CPU time per process type as a share of one core over the run. */
  cpu: Record<string, number>;
  /** Peak resident MB per process type (summed over processes of that type), above the idle browser. */
  rssMB: Record<string, number>;
}

function randomUid(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function benchGame(o: Options, cdp: Cdp, token: string, game: string, idle: Record<string, number>): Promise<GameResult> {
  const room = `bench-${Date.now().toString(36)}`;
  const uids = Array.from({ length: o.players }, randomUid);
  const pages: Page[] = [];
  try {
    for (let i = 0; i < o.players; i++) {
      const page = await openPage(cdp, true);
      pages.push(page);
      await page.goto(`${o.url}/`);
      await page.eval(`(() => {
        localStorage.setItem("partie.token", ${JSON.stringify(token)});
        localStorage.setItem("partie.name", ${JSON.stringify(`bench ${i + 1}`)});
        localStorage.setItem("partie.uid", ${JSON.stringify(uids[i])});
        localStorage.setItem("partie.perf", ${JSON.stringify(o.overlay ? "1" : "0")});
      })()`);
      // A new query string makes this a full load, so the shell reads the values just stored.
      await page.goto(`${o.url}/?bench=${i + 1}#/play/${game}/${room}`);
      // Wait for the game to mount and the clock sync to get its first pong.
      let ok = false;
      for (let t = 0; t < 100 && !ok; t++) {
        ok = await page.eval<boolean>("!!window.partiePerf && (window.partiePerf.summary().ping?.samples ?? 0) > 0").catch(() => false);
        if (!ok) await sleep(100);
      }
      if (!ok) throw new Error(`${game} did not start in window ${i + 1}`);
      // Let the join land before the next window joins, so player 1 is the room's first member.
      await sleep(1500);
    }
    for (const p of pages) await p.send("Page.bringToFront");
    await pages[0].send("Page.bringToFront");
    process.stdout.write(`  ${game}: warming up ${o.warmup}s`);
    await sleep(o.warmup * 1000);

    for (const p of pages) await p.eval("window.partiePerf.reset()");
    const before = await Promise.all(pages.map((p) => p.metrics()));
    const procs0 = await processes(cdp);
    const t0 = performance.now();
    process.stdout.write(`, measuring ${o.seconds}s`);

    const peak: Record<string, number> = {};
    const until = t0 + o.seconds * 1000;
    while (performance.now() < until) {
      for (const [k, v] of Object.entries(await rssByType(cdp))) peak[k] = Math.max(peak[k] ?? 0, v - (idle[k] ?? 0));
      await sleep(Math.min(1000, Math.max(0, until - performance.now())));
    }

    const wall = (performance.now() - t0) / 1000;
    const after = await Promise.all(pages.map((p) => p.metrics()));
    const procs1 = await processes(cdp);
    const perfs = await Promise.all(pages.map((p) => p.eval<PerfSummary>("window.partiePerf.summary()")));
    if (o.shots) {
      mkdirSync(o.shots, { recursive: true });
      const { data } = await pages[0].send<{ data: string }>("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(o.shots, `${game}.png`), Buffer.from(data, "base64"));
    }
    process.stdout.write(" ✓\n");

    // Processes that lived through the whole run; a process that came or went is left out.
    const cpu: Record<string, number> = {};
    for (const p1 of procs1) {
      const p0 = procs0.find((p) => p.id === p1.id);
      if (p0) cpu[p1.type] = (cpu[p1.type] ?? 0) + (p1.cpuTime - p0.cpuTime) / wall;
    }

    return {
      game,
      room,
      seconds: wall,
      cpu,
      rssMB: peak,
      pages: pages.map((_, i) => {
        const d = (k: string) => (after[i][k] ?? 0) - (before[i][k] ?? 0);
        return {
          player: i + 1,
          perf: perfs[i],
          mainThread: d("TaskDuration") / wall,
          scriptS: d("ScriptDuration"),
          layoutS: d("LayoutDuration"),
          styleS: d("RecalcStyleDuration"),
          domNodes: after[i].Nodes ?? 0,
        };
      }),
    };
  } finally {
    for (const p of pages) await cdp.send("Target.closeTarget", { targetId: p.targetId }).catch(() => {});
    if (!o.keep) await deleteRoom(o, token, uids[0], game, room);
  }
}

// ---- report ------------------------------------------------------------------------

function table(rows: string[][]): string {
  const widths = rows[0].map((_, c) => Math.max(...rows.map((r) => r[c].length)));
  return rows.map((r) => r.map((cell, c) => (c === 0 ? cell.padEnd(widths[c]) : cell.padStart(widths[c]))).join("  ")).join("\n");
}

const f = (n: number, d = 0) => n.toFixed(d);
const pctf = (n: number) => `${(n * 100).toFixed(0)}%`;

function report(results: GameResult[], o: Options): void {
  const gpu = results[0]?.pages[0]?.perf.gpu ?? "?";
  console.log(`\n${o.width}×${o.height}${o.uncapped ? ", uncapped" : ""}${o.headless ? ", headless" : ""} · gpu: ${gpu}`);
  if (/swiftshader|llvmpipe|software/i.test(gpu)) console.log("⚠ WebGL runs in software here: 3D numbers say little about real players.");

  console.log("\nFrames and the main thread (per window)");
  const rows = [["game", "player", "fps", "p50 ms", "p95 ms", "p99 ms", "dropped", "long", "main thr", "game JS", "game ms/frame"]];
  for (const r of results) {
    for (const p of r.pages) {
      const phases = Object.entries(p.perf.gameMsPerFrame).sort((a, b) => b[1] - a[1]);
      const total = phases.reduce((s, [, v]) => s + v, 0);
      rows.push([
        r.game,
        o.players > 1 ? `${p.player}${p.player === 1 ? " (host)" : ""}` : "1",
        f(p.perf.fps, 1),
        f(p.perf.frameMs.p50, 1),
        f(p.perf.frameMs.p95, 1),
        f(p.perf.frameMs.p99, 1),
        pctf(p.perf.dropped),
        String(p.perf.longFrames.count),
        pctf(p.mainThread),
        pctf(p.perf.gameBusy),
        `${f(total, 2)} (${phases.slice(0, 3).map(([k, v]) => `${k} ${f(v, 2)}`).join(", ")})`,
      ]);
    }
  }
  console.log(table(rows));

  console.log("\nCPU (share of one core) and memory");
  const mem = [["game", "renderer", "gpu", "browser", "js heap MB", "heap growth", "renderer +MB", "gpu +MB", "dom", "script s", "layout s", "style s"]];
  for (const r of results) {
    const p = r.pages[0];
    const heap = p.perf.heapMB;
    mem.push([
      r.game,
      pctf(r.cpu.renderer ?? 0),
      pctf(r.cpu.GPU ?? r.cpu.gpu ?? 0),
      pctf(r.cpu.browser ?? 0),
      heap ? f(heap.end, 1) : "n/a",
      heap ? `${heap.end - heap.start >= 0 ? "+" : ""}${f(heap.end - heap.start, 1)}` : "n/a",
      f(r.rssMB.renderer ?? 0),
      f(r.rssMB.GPU ?? r.rssMB.gpu ?? 0),
      String(p.domNodes),
      f(p.scriptS, 2),
      f(p.layoutS, 2),
      f(p.styleS, 2),
    ]);
  }
  console.log(table(mem));
  console.log("(+MB: peak resident memory above the idle browser" + (o.players > 1 ? "; process CPU and memory cover every window together, heap and DOM are player 1's)" : ")"));

  console.log("\nNetwork (player 1)");
  const net = [["game", "ping med", "p95", "jitter", "lost", "event delay", "in msg/s", "in KB/s", "out msg/s", "out KB/s"]];
  for (const r of results) {
    const p = r.pages[0].perf;
    net.push([
      r.game,
      p.ping ? f(p.ping.median, 1) : "n/a",
      p.ping ? f(p.ping.p95, 1) : "n/a",
      p.ping ? f(p.ping.jitter, 1) : "n/a",
      p.ping ? String(p.ping.lost) : "n/a",
      p.eventDelayMs ? f(p.eventDelayMs.median, 1) : "n/a",
      f(p.net.inPerSec),
      f(p.net.inKBps, 1),
      f(p.net.outPerSec),
      f(p.net.outKBps, 1),
    ]);
  }
  console.log(table(net));
}

// ---- main --------------------------------------------------------------------------

const o = parseArgs(process.argv.slice(2));
const token = await login(o);
const { cdp, stop } = await launch(o);
const results: GameResult[] = [];
let failed = false;
try {
  // What the browser holds with only a blank tab; games are reported above it.
  await sleep(1500);
  const idle = await rssByType(cdp);
  console.log(`benchmarking ${o.games.join(", ")} on ${o.url} with ${o.players} window${o.players === 1 ? "" : "s"}`);
  for (const game of o.games) {
    try {
      results.push(await benchGame(o, cdp, token, game, idle));
    } catch (e) {
      failed = true;
      console.error(`\n  ${game} failed: ${(e as Error).message}`);
    }
  }
} finally {
  cdp.close();
  stop();
}
if (results.length) report(results, o);
if (o.json) {
  writeFileSync(o.json, JSON.stringify({ at: new Date().toISOString(), options: { ...o, code: undefined }, results }, null, 2));
  console.log(`\nraw results: ${o.json}`);
}
process.exit(failed ? 1 : 0);
