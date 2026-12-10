import type { GameModule } from "../types";
import screenshot from "./screenshot.webp";
import { Game } from "./game";
import { View } from "./view";

export const arcana: GameModule = {
  id: "arcana",
  title: "Arcana",
  tagline: "Duel with spells. Grow in power.",
  description:
    "A top-down arena for mages. Hurl firebolts, freeze rivals and blink away. Every hit earns experience: level up to unlock Frost Lance, Blink, Arcane Nova and Meteor, and pick a perk each level. Your progress, the hall of fame and the chat stay in the room's history.",
  maxPlayers: 16,
  accent: "#a96bff",
  genre: "Action",
  keywords: "magic mage wizard spells pvp duel top-down 2d",
  screenshot,
  controls: [
    ["WASD", "move"],
    ["Mouse", "aim & cast"],
    ["Space", "blink"],
    ["Q / E", "nova / meteor"],
  ],
  mount(ctx) {
    const game = new Game(ctx, { title: "Arcana", view: (g, root) => new View(g, root) });
    // `?debug` exposes the game object for automated tests and tinkering in the console.
    if (new URLSearchParams(location.search).has("debug")) (window as unknown as { arcana?: Game }).arcana = game;
    return () => game.destroy();
  },
};
