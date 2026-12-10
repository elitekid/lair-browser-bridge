// Renders store images from shot.html with headless Chrome for Testing / Chromium.
// Icons first: sh store/images/src/make-icons.sh (icon.svg -> static/icons, edge logo).
// Usage: npm run build && node store/images/src/render.mjs --chrome "<path to Chrome for Testing>"
// Output: store/images/{screenshot-1-en,screenshot-1-ko,screenshot-2-en,screenshot-2-ko}.png (1280x800),
//         store/images/promo-small-440x280.png, store/images/icon128.png (copy of static/icons/icon128.png).
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const out = join(root, "store/images");
const { values } = parseArgs({ options: { chrome: { type: "string" } } });
const chrome = values.chrome ?? process.env.CHROME_PATH;
if (!chrome) throw new Error("--chrome <path> or CHROME_PATH is required");
if (!existsSync(join(root, "dist/popup.html"))) throw new Error("run npm run build first");

const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml" };
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname));
  const file = join(root, path);
  if (!file.startsWith(root) || !existsSync(file)) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}/store/images/src/shot.html`;

function shot(query, file, [w, h]) {
  const profile = mkdtempSync(join(tmpdir(), "lbb-shot-"));
  return new Promise((resolve, reject) => {
    const child = spawn(chrome, [
      "--headless", `--user-data-dir=${profile}`, "--use-mock-keychain", "--password-store=basic",
      "--hide-scrollbars", "--force-dark-mode", "--force-device-scale-factor=1", `--window-size=${w},${h}`,
      "--virtual-time-budget=4000", `--screenshot=${join(out, file)}`, `${base}?${query}`,
    ], { stdio: "ignore" });
    child.once("error", reject);
    child.once("exit", (code) => {
      rmSync(profile, { recursive: true, force: true });
      code === 0 ? resolve() : reject(new Error(`${file}: exit ${code}`));
    });
  });
}

for (const lang of ["en", "ko"]) {
  await shot(`kind=hero&lang=${lang}`, `screenshot-1-${lang}.png`, [1280, 800]);
  await shot(`kind=how&lang=${lang}`, `screenshot-2-${lang}.png`, [1280, 800]);
}
await shot("kind=tile&lang=en", "promo-small-440x280.png", [440, 280]);
copyFileSync(join(root, "static/icons/icon128.png"), join(out, "icon128.png"));
server.close();
console.log(`wrote ${out}`);
