import type { GameModule } from "../types";
import screenshot from "./screenshot.webp";
import assetsShot from "./assets.webp";
import { Game } from "./game";

export const horde: GameModule = {
  id: "pale-horde",
  title: "Pale Horde",
  tagline: "Hold the camp. Share the money.",
  description:
    "A co-op shooter at dusk. The horde climbs out of the earth far off in the fog and walks on your camp. Every kill pays into one shared pool, and anyone can spend it at the camp's stations: nine weapons at the armory, a tree of team upgrades and the base's walls at the bench, a mortar strike at the supply tent. Wind the wave clock when the camp is ready for the next wave. Needs WebGL2, a mouse and a keyboard.",
  maxPlayers: 8,
  accent: "#e59a7a",
  genre: "Shooter",
  keywords: "zombies zombie fps first-person co-op coop survival waves guns 3d webgl",
  screenshot,
  controls: [
    ["Mouse", "look & shoot"],
    ["WASD", "move"],
    ["R", "reload"],
    ["E", "use a station · hold to mend a barricade"],
    ["F", "your role's ability"],
  ],
  mount(ctx) {
    if (!document.createElement("canvas").getContext("webgl2")) return unsupported(ctx.root, ctx.exit);
    ctx.root.classList.add("hz");
    const game = new Game(ctx);
    // `?debug` exposes the game object for automated tests and tinkering in the console.
    if (new URLSearchParams(location.search).has("debug")) (window as unknown as { horde?: Game }).horde = game;
    return () => game.destroy();
  },
};

/** Every model, effect and sound of Pale Horde, one at a time, for admins to look at closely. */
export const hordeAssets: GameModule = {
  id: "pale-horde-assets",
  title: "Pale Horde: asset lobby",
  tagline: "Every model, effect and sound, one at a time.",
  description:
    "For admins: walk through all of Pale Horde's assets on their own. Every zombie kind with each look it can have, the survivors, the nine weapons, machines and totems, the base, the camp's stations, every prop on the field, the power-ups, the effects and the sounds. Turn each one round, zoom in and play its actions. Needs WebGL2.",
  maxPlayers: 1,
  accent: "#e59a7a",
  genre: "Shooter",
  keywords: "admin assets models gallery viewer zombies weapons props effects sounds pale horde",
  screenshot: assetsShot,
  controls: [
    ["Drag", "turn"],
    ["Wheel", "zoom"],
    ["← →", "asset"],
    ["↑ ↓", "variant"],
    ["Space", "play"],
  ],
  adminOnly: true,
  solo: true,
  mount(ctx) {
    if (!document.createElement("canvas").getContext("webgl2")) return unsupported(ctx.root, ctx.exit);
    // Loaded when it opens: players never download the gallery.
    let stop: (() => void) | null = null;
    let gone = false;
    import("./gallery")
      .then((m) => {
        if (!gone) stop = m.mountGallery(ctx);
      })
      .catch(() => {
        if (!gone) ctx.exit();
      });
    return () => {
      gone = true;
      stop?.();
    };
  },
};

function unsupported(root: HTMLElement, exit: () => void): () => void {
  const el = document.createElement("div");
  el.className = "hz-hud";
  el.innerHTML = `<div class="hz-pause open"><div class="hz-pause-card"><h2>Pale Horde needs WebGL2</h2><p>This browser cannot draw the field.</p><button class="hz-btn">← Lobby</button></div></div>`;
  el.querySelector("button")!.addEventListener("click", exit);
  root.appendChild(el);
  return () => el.remove();
}
