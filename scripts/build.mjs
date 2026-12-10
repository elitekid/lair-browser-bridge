// Bundles the service worker and popup into dist/ and copies static files.
import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "dist");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await build({
  entryPoints: { background: join(root, "src/bridge.ts"), popup: join(root, "src/popup/popup.ts") },
  outdir: out,
  bundle: true,
  format: "esm",
  target: "chrome116",
  sourcemap: "linked",
  minify: false,
  logLevel: "info",
});

cpSync(join(root, "static"), out, { recursive: true });
console.log(`built ${out}`);
