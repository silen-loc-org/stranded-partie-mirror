import type { Partie } from "../net";

export interface GameContext {
  net: Partie;
  /** Element the game owns for its lifetime (full screen). */
  root: HTMLElement;
  /** Player's display name (stored only in this browser). */
  name: string;
  /** Stable random id of this browser. */
  uid: string;
  room: string;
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
  /** Start the game. It must subscribe to `ctx.net` before returning (the shell joins right after). Returns a cleanup function. */
  mount(ctx: GameContext): () => void;
}
