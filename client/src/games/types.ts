import type { Partie } from "../net";
import type { PerfProbe } from "../perf";

export interface GameContext {
  net: Partie;
  /** Element the game owns for its lifetime (full screen). */
  root: HTMLElement;
  /** Player's display name (stored only in this browser). */
  name: string;
  /** Stable random id of this browser. */
  uid: string;
  room: string;
  /**
   * Times the game's own work for the perf overlay and the benchmark. Call `begin()` at the top of the
   * frame callback and `mark("update")`, `mark("render")`, … after each phase. Cheap enough to leave in.
   */
  perf: PerfProbe;
  /** Return to the dashboard. */
  exit(): void;
}

export interface GameModule {
  id: string;
  title: string;
  tagline: string;
  description: string;
  /** Room capacity applied when a room is created. */
  maxPlayers: number;
  /** The game's signature CSS colour. The wabi-sabi dashboard keeps to its own muted palette and does not use it. */
  accent: string;
  /** Shelf the dashboard files the game under, for its genre filter and grouping. */
  genre: string;
  /** Extra words the dashboard search should find the game by (not shown). */
  keywords?: string;
  /** URL of a screenshot (import the image file; the bundler gives its URL). Shown on the game's tile. */
  screenshot: string;
  controls: [string, string][];
  /** Only shown on the dashboard, and only opens, while admin mode is on. */
  adminOnly?: boolean;
  /** Needs no room: the shell joins none for it, and the dashboard lists no rooms for it. */
  solo?: boolean;
  /** Start the game. It must subscribe to `ctx.net` before returning (the shell joins right after). Returns a cleanup function. */
  mount(ctx: GameContext): () => void;
}
