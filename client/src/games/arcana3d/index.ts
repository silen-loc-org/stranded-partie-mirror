import { Game } from "../arcana/game";
import type { GameModule } from "../types";
import screenshot from "./screenshot.webp";
import { View3D } from "./view";

export const arcana3d: GameModule = {
  id: "arcana-3d",
  title: "Arcana 3D",
  tagline: "The same duel, in three dimensions.",
  description:
    "Arcana's arena stood up in 3D: stone pillars, a floating crystal altar and braziers on the walls, lit by your own spells. Same spells, perks and progression as Arcana, with rooms of its own. Needs WebGL2.",
  maxPlayers: 16,
  accent: "#6b8bff",
  genre: "Action",
  keywords: "magic mage wizard spells pvp duel 3d webgl",
  screenshot,
  controls: [
    ["WASD", "move"],
    ["Mouse", "aim & cast"],
    ["Space", "blink"],
    ["Q / E", "nova / meteor"],
  ],
  mount(ctx) {
    if (!document.createElement("canvas").getContext("webgl2")) return unsupported(ctx.root, ctx.exit);
    const game = new Game(ctx, { title: "Arcana 3D", view: (g, root) => new View3D(g, root) });
    // `?debug` exposes the game object for automated tests and tinkering in the console.
    if (new URLSearchParams(location.search).has("debug")) (window as unknown as { arcana?: Game }).arcana = game;
    return () => game.destroy();
  },
};

function unsupported(root: HTMLElement, exit: () => void): () => void {
  const el = document.createElement("div");
  el.className = "arcana-hud";
  el.innerHTML = `<div class="hud-help hud-panel open"><h3>Arcana 3D needs WebGL2</h3><p>This browser cannot draw the 3D arena. Plain Arcana works everywhere.</p><button class="hud-leave">← Lobby</button></div>`;
  el.querySelector("button")!.addEventListener("click", exit);
  root.appendChild(el);
  return () => el.remove();
}
