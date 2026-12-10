// Client performance monitor: frame rate, the game's own CPU time per frame,
// memory and network, for whichever game is mounted. It always runs while a
// game is up (a few `performance.now()` calls per frame); the overlay only
// draws when shown. Toggle it with ` (backquote) or open a game with `?perf`.
// `window.partiePerf` exposes the numbers to the benchmark script.

import type { Partie } from "./net";

/** Handed to games as `ctx.perf` so they can time their own work. */
export interface PerfProbe {
  /** Start timing: call first thing in a frame (or timer) callback. */
  begin(): void;
  /** Charge the time since `begin()` or the previous `mark()` to `phase` ("update", "render", …). */
  mark(phase: string): void;
}

export interface PerfSummary {
  game: string;
  seconds: number;
  frames: number;
  fps: number;
  /** Display refresh interval estimated from the fastest frames (at most 16.7 ms). */
  refreshMs: number;
  frameMs: { p50: number; p95: number; p99: number; max: number };
  /** Share of frames that took longer than 1.5 refresh intervals (missed at least one vsync). */
  dropped: number;
  /** Frames the browser flagged as long (≥ 50 ms), with their total blocking time. */
  longFrames: { count: number; worstMs: number; blockingMs: number };
  /** Game JS time per rendered frame, by phase, from `ctx.perf`. */
  gameMsPerFrame: Record<string, number>;
  /** Game JS time as a share of wall time (one core's main thread). */
  gameBusy: number;
  /** JS heap in MB (Chromium only; null elsewhere). */
  heapMB: { start: number; end: number; peak: number } | null;
  domNodes: number;
  canvas: string;
  ping: { median: number; p95: number; jitter: number; lost: number; samples: number } | null;
  /** Relay→here delay of live events, until the game handles them (rests on the clock sync). */
  eventDelayMs: { median: number; p95: number; samples: number } | null;
  net: { inPerSec: number; outPerSec: number; inKBps: number; outKBps: number };
  gpu: string;
}

const RING = 600; // ~10 s of frames at 60 Hz, for the overlay's live window
const BUCKET = 0.25; // ms per histogram bucket
const BUCKETS = 800; // 200 ms; slower frames land in the last bucket

type LoafEntry = PerformanceEntry & { blockingDuration?: number };
type Heap = { usedJSHeapSize: number };

function heapMB(): number | null {
  const m = (performance as unknown as { memory?: Heap }).memory;
  return m ? m.usedJSHeapSize / 1048576 : null;
}

function pct(sorted: ArrayLike<number>, p: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

function median(xs: number[]): number {
  return pct([...xs].sort((a, b) => a - b), 0.5);
}

let gpuName: string | null = null;
function gpu(): string {
  if (gpuName !== null) return gpuName;
  try {
    const gl = document.createElement("canvas").getContext("webgl2") ?? document.createElement("canvas").getContext("webgl");
    const info = gl?.getExtension("WEBGL_debug_renderer_info");
    gpuName = gl ? String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER)) : "no WebGL";
    (gl?.getExtension("WEBGL_lose_context") as { loseContext(): void } | null)?.loseContext();
  } catch {
    gpuName = "unknown";
  }
  return gpuName;
}

class Monitor implements PerfProbe {
  // Frame intervals: a ring for the live window and a histogram for the session.
  private ring = new Float32Array(RING);
  private ringAt = 0;
  private ringLen = 0;
  private hist = new Uint32Array(BUCKETS + 1);
  private frames = 0;
  private maxFrame = 0;
  private lastTs = 0;
  private raf = 0;
  // Game work from the probe.
  private cursor = 0;
  private phases = new Map<string, number>();
  private windowPhases = new Map<string, number>();
  // Long frames.
  private long = { count: 0, worstMs: 0, blockingMs: 0 };
  private observer: PerformanceObserver | null = null;
  // Memory and session bounds.
  private heap: { start: number; end: number; peak: number } | null = null;
  private startedAt = performance.now();
  private net0: { msgsIn: number; msgsOut: number; bytesIn: number; bytesOut: number };
  // Overlay.
  private el: HTMLElement | null = null;
  private text: HTMLElement | null = null;
  private spark: HTMLCanvasElement | null = null;
  private sampleTimer = 0;
  private live: {
    fps: number;
    workPerFrame: number;
    busy: number;
    phases: string[];
    inPerSec: number;
    outPerSec: number;
    inKBps: number;
    outKBps: number;
  } | null = null;
  private lastSample = { at: performance.now(), frames: 0, net: { msgsIn: 0, msgsOut: 0, bytesIn: 0, bytesOut: 0 } };

  constructor(
    private game: string,
    private net: Partie,
    private root: HTMLElement,
  ) {
    this.net0 = { ...net.stats.counters };
    this.lastSample.net = { ...net.stats.counters };
    this.raf = requestAnimationFrame(this.tick);
    // Incoming messages run the game's event handlers outside its frame; charge them as "net".
    net.stats.onWork = (ms) => this.add("net", ms);
    document.addEventListener("visibilitychange", this.onVisibility);
    this.observeLongFrames();
    this.sampleHeap();
    this.sampleTimer = window.setInterval(() => this.sample(), 500);
  }

  // ---- probe ----

  begin(): void {
    this.cursor = performance.now();
  }

  mark(phase: string): void {
    const now = performance.now();
    this.add(phase, now - this.cursor);
    this.cursor = now;
  }

  private add(phase: string, ms: number): void {
    this.phases.set(phase, (this.phases.get(phase) ?? 0) + ms);
    this.windowPhases.set(phase, (this.windowPhases.get(phase) ?? 0) + ms);
  }

  // ---- collection ----

  private tick = (ts: number): void => {
    this.raf = requestAnimationFrame(this.tick);
    if (this.lastTs) {
      const dt = ts - this.lastTs;
      this.ring[this.ringAt] = dt;
      this.ringAt = (this.ringAt + 1) % RING;
      this.ringLen = Math.min(RING, this.ringLen + 1);
      this.hist[Math.min(BUCKETS, Math.floor(dt / BUCKET))]++;
      this.frames++;
      if (dt > this.maxFrame) this.maxFrame = dt;
    }
    this.lastTs = ts;
  };

  /** A hidden tab gets no frames; the gap is not a slow frame. */
  private onVisibility = (): void => {
    this.lastTs = 0;
  };

  private observeLongFrames(): void {
    const types = PerformanceObserver.supportedEntryTypes ?? [];
    const type = types.includes("long-animation-frame") ? "long-animation-frame" : types.includes("longtask") ? "longtask" : null;
    if (!type) return;
    this.observer = new PerformanceObserver((list) => {
      for (const e of list.getEntries() as LoafEntry[]) {
        this.long.count++;
        this.long.worstMs = Math.max(this.long.worstMs, e.duration);
        this.long.blockingMs += e.blockingDuration ?? Math.max(0, e.duration - 50);
      }
    });
    this.observer.observe({ type, buffered: false });
  }

  private sampleHeap(): void {
    const mb = heapMB();
    if (mb === null) return;
    if (!this.heap) this.heap = { start: mb, end: mb, peak: mb };
    this.heap.end = mb;
    this.heap.peak = Math.max(this.heap.peak, mb);
  }

  /** Every 500 ms: close the live window (shown in the overlay) and start the next. */
  private sample(): void {
    this.sampleHeap();
    const now = performance.now();
    const secs = Math.max(0.001, (now - this.lastSample.at) / 1000);
    const frames = Math.max(1, this.frames - this.lastSample.frames);
    const c = this.net.stats.counters;
    const n0 = this.lastSample.net;
    let work = 0;
    const phases: string[] = [];
    for (const [k, ms] of this.windowPhases) {
      work += ms;
      phases.push(`${k} ${(ms / frames).toFixed(1)}`);
    }
    this.live = {
      fps: (this.frames - this.lastSample.frames) / secs,
      workPerFrame: work / frames,
      busy: work / (secs * 1000),
      phases,
      inPerSec: (c.msgsIn - n0.msgsIn) / secs,
      outPerSec: (c.msgsOut - n0.msgsOut) / secs,
      inKBps: (c.bytesIn - n0.bytesIn) / 1024 / secs,
      outKBps: (c.bytesOut - n0.bytesOut) / 1024 / secs,
    };
    this.windowPhases.clear();
    this.lastSample = { at: now, frames: this.frames, net: { ...c } };
    if (this.el) this.draw();
  }

  /** Clear everything measured so far (the benchmark calls this after its warm-up). */
  reset(): void {
    this.ringLen = 0;
    this.hist.fill(0);
    this.frames = 0;
    this.maxFrame = 0;
    this.phases.clear();
    this.long = { count: 0, worstMs: 0, blockingMs: 0 };
    this.heap = null;
    this.sampleHeap();
    this.startedAt = performance.now();
    this.net0 = { ...this.net.stats.counters };
    this.net.stats.resetLatency();
    this.windowPhases.clear();
    this.lastSample = { at: this.startedAt, frames: 0, net: { ...this.net0 } };
  }

  private histPct(p: number): number {
    const want = p * this.frames;
    let seen = 0;
    for (let i = 0; i <= BUCKETS; i++) {
      seen += this.hist[i];
      if (seen > want) return (i + 0.5) * BUCKET;
    }
    return 0;
  }

  summary(): PerfSummary {
    const seconds = (performance.now() - this.startedAt) / 1000;
    // The fastest frames show the display's interval; when every frame is slow, judge against 60 Hz.
    const refreshMs = Math.min(1000 / 60, this.histPct(0.05));
    let dropped = 0;
    for (let i = Math.ceil((refreshMs * 1.5) / BUCKET); i <= BUCKETS; i++) dropped += this.hist[i];
    const gameMsPerFrame: Record<string, number> = {};
    let busy = 0;
    for (const [k, ms] of this.phases) {
      gameMsPerFrame[k] = this.frames ? ms / this.frames : 0;
      busy += ms;
    }
    const s = this.net.stats;
    const c = s.counters;
    return {
      game: this.game,
      seconds,
      frames: this.frames,
      fps: seconds ? this.frames / seconds : 0,
      refreshMs,
      frameMs: { p50: this.histPct(0.5), p95: this.histPct(0.95), p99: this.histPct(0.99), max: this.maxFrame },
      dropped: this.frames ? dropped / this.frames : 0,
      longFrames: { ...this.long },
      gameMsPerFrame,
      gameBusy: seconds ? busy / (seconds * 1000) : 0,
      heapMB: this.heap ? { ...this.heap } : null,
      domNodes: document.getElementsByTagName("*").length,
      canvas: this.canvasSize(),
      ping: s.pings.length ? { ...s.pingStats(), lost: s.lost, samples: s.pings.length } : null,
      eventDelayMs: s.delays.length ? { median: median(s.delays), p95: pct([...s.delays].sort((a, b) => a - b), 0.95), samples: s.delays.length } : null,
      net: {
        inPerSec: seconds ? (c.msgsIn - this.net0.msgsIn) / seconds : 0,
        outPerSec: seconds ? (c.msgsOut - this.net0.msgsOut) / seconds : 0,
        inKBps: seconds ? (c.bytesIn - this.net0.bytesIn) / 1024 / seconds : 0,
        outKBps: seconds ? (c.bytesOut - this.net0.bytesOut) / 1024 / seconds : 0,
      },
      gpu: gpu(),
    };
  }

  private canvasSize(): string {
    let best: HTMLCanvasElement | null = null;
    for (const c of this.root.querySelectorAll("canvas")) if (!best || c.width * c.height > best.width * best.height) best = c;
    return best ? `${best.width}×${best.height}` : "none";
  }

  // ---- overlay ----

  get shown(): boolean {
    return this.el !== null;
  }

  show(on: boolean): void {
    if (on === this.shown) return;
    if (!on) {
      this.el?.remove();
      this.el = this.text = this.spark = null;
      return;
    }
    this.el = document.createElement("div");
    this.el.className = "perf-hud";
    this.text = document.createElement("pre");
    this.spark = document.createElement("canvas");
    this.spark.width = 240;
    this.spark.height = 48;
    this.el.append(this.text, this.spark);
    document.body.append(this.el);
    this.draw();
  }

  private draw(): void {
    const l = this.live;
    const live = Array.from(this.ring.subarray(0, this.ringLen)).sort((a, b) => a - b);
    const heap = heapMB();
    const s = this.net.stats;
    const ping = s.pings.length ? s.pingStats() : null;
    const p99 = pct(live, 0.99);
    const tag = (bad: boolean, warn: boolean, text: string) => (bad ? `<b class="bad">${text}</b>` : warn ? `<b class="warn">${text}</b>` : text);
    const lines = [
      `<b>${this.game}</b>  ${this.canvasSize()} @${devicePixelRatio}x`,
      `fps   ${l ? tag(l.fps < 30, l.fps < 55, l.fps.toFixed(0).padStart(4)) : "   …"}   frame p50 ${pct(live, 0.5).toFixed(1)}  p95 ${pct(live, 0.95).toFixed(1)}  p99 ${tag(p99 > 33.4, p99 > 20, p99.toFixed(1))} ms`,
      `long  ${String(this.long.count).padStart(4)}   worst ${this.long.worstMs.toFixed(0)} ms  blocked ${this.long.blockingMs.toFixed(0)} ms`,
      l
        ? `game  ${l.workPerFrame.toFixed(1).padStart(4)} ms/frame  ${tag(l.busy > 0.5, l.busy > 0.25, `${(l.busy * 100).toFixed(0)}%`)} main thread`
        : `game   …`,
      l?.phases.length ? `      ${l.phases.join(" · ")}` : `      (no ctx.perf marks)`,
      `heap  ${heap === null ? " n/a" : heap.toFixed(0).padStart(4) + " MB"}${this.heap ? `  peak ${this.heap.peak.toFixed(0)}` : ""}   dom ${document.getElementsByTagName("*").length}`,
      ping
        ? `ping  ${tag(ping.median > 120, ping.median > 60, ping.median.toFixed(0).padStart(4))} ms  p95 ${ping.p95.toFixed(0)}  jitter ${ping.jitter.toFixed(0)}  lost ${s.lost}`
        : `ping     …`,
      l ? `net   ↓ ${l.inPerSec.toFixed(0)}/s ${l.inKBps.toFixed(1)} KB/s   ↑ ${l.outPerSec.toFixed(0)}/s ${l.outKBps.toFixed(1)} KB/s` : `net      …`,
    ];
    if (s.delays.length) lines.push(`event ${median(s.delays).toFixed(0).padStart(4)} ms relay→here  p95 ${pct([...s.delays].sort((a, b) => a - b), 0.95).toFixed(0)}`);
    this.text!.innerHTML = lines.join("\n");
    this.drawSpark();
  }

  /** The last 240 frame times, with lines at 60 and 30 fps. */
  private drawSpark(): void {
    const cv = this.spark!;
    const g = cv.getContext("2d")!;
    const w = cv.width;
    const hgt = cv.height;
    const scale = hgt / 50; // 50 ms tall
    g.clearRect(0, 0, w, hgt);
    g.fillStyle = "rgba(255,255,255,0.18)";
    g.fillRect(0, hgt - 16.7 * scale, w, 1);
    g.fillRect(0, hgt - 33.3 * scale, w, 1);
    const n = Math.min(w, this.ringLen);
    for (let i = 0; i < n; i++) {
      const dt = this.ring[(this.ringAt - n + i + RING) % RING];
      g.fillStyle = dt > 33.4 ? "#ff6b5a" : dt > 20 ? "#f0c060" : "#7fd99a";
      const bar = Math.min(hgt, dt * scale);
      g.fillRect(w - n + i, hgt - bar, 1, bar);
    }
  }

  stop(): void {
    cancelAnimationFrame(this.raf);
    clearInterval(this.sampleTimer);
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.observer?.disconnect();
    this.net.stats.onWork = null;
    if (this.shown) console.info("partie perf", this.summary());
    this.show(false);
  }
}

// ---- shell entry point ----

const STORE_KEY = "partie.perf";

function wanted(): boolean {
  if (new URLSearchParams(location.search).has("perf")) return true;
  try {
    return localStorage.getItem(STORE_KEY) === "1";
  } catch {
    return false;
  }
}

declare global {
  interface Window {
    /** Set while a game is mounted; read by `client/bench.ts`. */
    partiePerf?: { summary(): PerfSummary; reset(): void };
  }
}

/** Start measuring a freshly mounted game. Returns the probe for `ctx.perf` and a stop function. */
export function startPerf(game: string, net: Partie, root: HTMLElement): { probe: PerfProbe; stop(): void } {
  const m = new Monitor(game, net, root);
  m.show(wanted());
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "`" || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    m.show(!m.shown);
    try {
      localStorage.setItem(STORE_KEY, m.shown ? "1" : "0");
    } catch {
      // storage unavailable: the toggle lasts for this page only
    }
  };
  window.addEventListener("keydown", onKey);
  window.partiePerf = { summary: () => m.summary(), reset: () => m.reset() };
  return {
    probe: m,
    stop() {
      window.removeEventListener("keydown", onKey);
      delete window.partiePerf;
      m.stop();
    },
  };
}
