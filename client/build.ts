// Bundles the web client into dist/: index.html plus one hashed JS and one
// hashed CSS file under dist/assets/, and a chunk for each page that is imported
// when it opens (the admin-only ones). No runtime dependencies.
import { rmSync, watch } from "node:fs";

const outdir = new URL("./dist", import.meta.url).pathname;

async function build(): Promise<boolean> {
  rmSync(outdir, { recursive: true, force: true });
  const result = await Bun.build({
    entrypoints: [new URL("./index.html", import.meta.url).pathname],
    outdir,
    minify: true,
    sourcemap: "none",
    target: "browser",
    // Admin-only pages are imported when they open, so players never download them.
    splitting: true,
    // Absolute URLs, so imported images resolve to /assets/… from any page.
    publicPath: "/",
    naming: { entry: "[name].[ext]", chunk: "assets/[name]-[hash].[ext]", asset: "assets/[name]-[hash].[ext]" },
  });
  for (const log of result.logs) console.error(log);
  if (!result.success) return false;
  for (const out of result.outputs) console.log(`  ${out.path.replace(outdir, "dist")}  ${(out.size / 1024).toFixed(1)} KiB`);
  return true;
}

const ok = await build();
if (process.argv.includes("--watch")) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  watch(new URL("./src", import.meta.url).pathname, { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(() => void build(), 80);
  });
  console.log("watching src/ …");
} else if (!ok) {
  process.exit(1);
}
