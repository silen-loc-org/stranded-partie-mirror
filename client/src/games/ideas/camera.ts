// An orbit camera for a CSS 3D scene. The stage has `perspective`; the world
// element sits at the stage centre and gets one transform per frame:
//
//   rotateX(pitch) rotateY(yaw) scale3d(zoom) translate(-x, -y)
//
// so (x, y) in world units is the point the camera looks at and orbits around.
// Drag orbits, shift/right/middle drag pans, the wheel zooms toward the cursor,
// two fingers pinch and pan. Input that starts on `ignore` targets (the notes)
// is left alone, so text there can be selected and copied normally.

import type { PerfProbe } from "../../perf";

export interface View {
  x: number;
  y: number;
  zoom: number;
  yaw: number;
  pitch: number;
}

const YAW_LIMIT = 65;
const PITCH_LIMIT = 50;
/** Resting tilt: looking slightly up at the board, a little from the side. */
export const REST_YAW = -8;
export const REST_PITCH = 6;

export class Camera {
  /** Where the camera eases toward. */
  target: View = { x: 0, y: 0, zoom: 1, yaw: REST_YAW, pitch: REST_PITCH };
  private cur: View = { ...this.target };
  minZoom = 0.15;
  maxZoom = 2.5;
  /** Last user input (performance.now()); the idle sway waits for quiet. */
  lastInput = performance.now();

  private pointers = new Map<number, { x: number; y: number }>();
  private mode: "orbit" | "pan" | null = null;
  private pinch: { dist: number; mid: { x: number; y: number } } | null = null;
  private raf = 0;
  private last = "";
  private offs: (() => void)[] = [];

  constructor(
    private stage: HTMLElement,
    private world: HTMLElement,
    /** Pointer-downs inside these elements do not move the camera. */
    private ignore: string,
    /** Extra yaw/pitch from the idle sway, given the time in seconds. */
    private sway: (t: number) => { yaw: number; pitch: number },
    perf: PerfProbe,
  ) {
    const on = <K extends keyof HTMLElementEventMap>(el: HTMLElement | Window, ev: K, fn: (e: HTMLElementEventMap[K]) => void, opts?: AddEventListenerOptions) => {
      el.addEventListener(ev, fn as EventListener, opts);
      this.offs.push(() => el.removeEventListener(ev, fn as EventListener, opts));
    };
    on(stage, "pointerdown", (e) => this.down(e));
    on(stage, "pointermove", (e) => this.move(e));
    on(stage, "pointerup", (e) => this.up(e));
    on(stage, "pointercancel", (e) => this.up(e));
    on(stage, "wheel", (e) => this.wheel(e), { passive: false });
    on(stage, "contextmenu", (e) => {
      if (!(e.target as Element).closest(this.ignore)) e.preventDefault();
    });
    const tick = () => {
      perf.begin();
      this.frame();
      perf.mark("camera");
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  destroy(): void {
    cancelAnimationFrame(this.raf);
    this.offs.forEach((f) => f());
  }

  /** Jump straight to the target (no easing), e.g. on first layout. */
  snap(): void {
    this.cur = { ...this.target };
    this.frame();
  }

  private clampTarget(): void {
    const t = this.target;
    t.zoom = Math.min(this.maxZoom, Math.max(this.minZoom, t.zoom));
    t.yaw = Math.min(YAW_LIMIT, Math.max(-YAW_LIMIT, t.yaw));
    t.pitch = Math.min(PITCH_LIMIT, Math.max(-PITCH_LIMIT, t.pitch));
  }

  private frame(): void {
    const c = this.cur;
    const t = this.target;
    const k = 0.16;
    c.x += (t.x - c.x) * k;
    c.y += (t.y - c.y) * k;
    // Ease zoom in log space so zooming in and out feel the same.
    c.zoom = Math.exp(Math.log(c.zoom) + (Math.log(t.zoom) - Math.log(c.zoom)) * k);
    c.yaw += (t.yaw - c.yaw) * k;
    c.pitch += (t.pitch - c.pitch) * k;
    const s = this.sway(performance.now() / 1000);
    const css = `rotateX(${(c.pitch + s.pitch).toFixed(3)}deg) rotateY(${(c.yaw + s.yaw).toFixed(3)}deg) scale3d(${c.zoom.toFixed(4)}, ${c.zoom.toFixed(4)}, ${c.zoom.toFixed(4)}) translate(${(-c.x).toFixed(2)}px, ${(-c.y).toFixed(2)}px)`;
    if (css !== this.last) {
      this.world.style.transform = css;
      this.last = css;
    }
  }

  private down(e: PointerEvent): void {
    if ((e.target as Element).closest(this.ignore)) return;
    this.lastInput = performance.now();
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    this.stage.setPointerCapture(e.pointerId);
    // Clicking the empty board drops any text selection, like clicking a page.
    window.getSelection()?.removeAllRanges();
    if (this.pointers.size === 2) {
      this.mode = null;
      this.pinch = this.pinchInfo();
    } else {
      this.mode = e.shiftKey || e.button === 1 || e.button === 2 ? "pan" : "orbit";
      this.stage.classList.add(this.mode === "pan" ? "panning" : "orbiting");
    }
    e.preventDefault();
  }

  private pinchInfo(): { dist: number; mid: { x: number; y: number } } {
    const [a, b] = [...this.pointers.values()];
    return { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
  }

  private move(e: PointerEvent): void {
    // Any pointer movement counts as activity, so the idle sway never drifts a note away from the cursor.
    this.lastInput = performance.now();
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    p.x = e.clientX;
    p.y = e.clientY;
    const t = this.target;
    if (this.pinch && this.pointers.size === 2) {
      const next = this.pinchInfo();
      this.zoomAt(next.mid.x, next.mid.y, next.dist / this.pinch.dist);
      t.x -= (next.mid.x - this.pinch.mid.x) / t.zoom;
      t.y -= (next.mid.y - this.pinch.mid.y) / t.zoom;
      this.pinch = next;
    } else if (this.mode === "orbit") {
      t.yaw += dx * 0.22;
      t.pitch -= dy * 0.22;
    } else if (this.mode === "pan") {
      t.x -= dx / t.zoom;
      t.y -= dy / t.zoom;
    }
    this.clampTarget();
  }

  private up(e: PointerEvent): void {
    if (!this.pointers.delete(e.pointerId)) return;
    if (this.pointers.size < 2) this.pinch = null;
    if (this.pointers.size === 0) {
      this.mode = null;
      this.stage.classList.remove("orbiting", "panning");
    }
  }

  private wheel(e: WheelEvent): void {
    // Let a note's own scrolling (if any) and the composer keep the wheel.
    if ((e.target as Element).closest(this.ignore) && !e.ctrlKey) return;
    e.preventDefault();
    this.lastInput = performance.now();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    // Trackpads send ctrl+wheel for pinches; make those a bit livelier.
    const speed = e.ctrlKey ? 0.01 : 0.0015;
    this.zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * unit * speed));
    this.clampTarget();
  }

  /** Zoom by `factor`, keeping the world point under the screen point (sx, sy) in place (exact when the board faces us). */
  zoomAt(sx: number, sy: number, factor: number): void {
    const t = this.target;
    const r = this.stage.getBoundingClientRect();
    const ox = sx - (r.left + r.width / 2);
    const oy = sy - (r.top + r.height / 2);
    const wx = t.x + ox / t.zoom;
    const wy = t.y + oy / t.zoom;
    t.zoom = Math.min(this.maxZoom, Math.max(this.minZoom, t.zoom * factor));
    t.x = wx - ox / t.zoom;
    t.y = wy - oy / t.zoom;
  }

  /** Screen pixels at the top and bottom of the stage covered by overlays; `look` frames into the rest. */
  insets: () => { top: number; bottom: number } = () => ({ top: 0, bottom: 0 });

  /** Ease to look at the rectangle (world units) so it fills the visible stage, facing it squarely if `face`. */
  look(x: number, y: number, w: number, h: number, opts: { face?: boolean; margin?: number; maxZoom?: number } = {}): void {
    const r = this.stage.getBoundingClientRect();
    const { top, bottom } = this.insets();
    const free = Math.max(120, r.height - top - bottom);
    const margin = opts.margin ?? 0.88;
    const t = this.target;
    t.zoom = Math.min(opts.maxZoom ?? this.maxZoom, this.maxZoom, Math.max(this.minZoom, Math.min((r.width * margin) / w, (free * margin) / h)));
    // Centre the rectangle in the free band, not in the whole stage.
    t.x = x + w / 2;
    t.y = y + h / 2 - (top - bottom) / 2 / t.zoom;
    if (opts.face) {
      t.yaw = 0;
      t.pitch = 0;
    }
    this.clampTarget();
    this.lastInput = performance.now();
  }

  /** Orbit the target by a step, for keyboard control. */
  nudge(yaw: number, pitch: number): void {
    this.target.yaw += yaw;
    this.target.pitch += pitch;
    this.clampTarget();
    this.lastInput = performance.now();
  }
}
