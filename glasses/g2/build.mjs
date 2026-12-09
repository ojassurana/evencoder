// Bundles src/main.ts -> ../public/g2/app.js and copies index.html next to it.
// --package builds the installable Even Hub bundle into g2/dist with the hub address and
// pairing key baked in (that build is private to the owner).
import { build, context } from "esbuild";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const watch = process.argv.includes("--watch");
const packaged = process.argv.includes("--package");
const outArg = process.argv.indexOf("--out");
const outDir = packaged ? resolve(here, "dist") : outArg > 0 ? resolve(process.argv[outArg + 1]) : resolve(here, "../../worker/public/g2");
let bakedToken = "";
let apiBase = "";
if (packaged) {
  const env = await readFile(resolve(here, "../../.secrets.env"), "utf8").catch(() => "");
  const get = (k) => (env.match(new RegExp(`^${k}=(.+)$`, "m"))?.[1] ?? "").trim();
  // The packaged app is private to the owner: it carries the user token for the Worker.
  bakedToken = get("USER_TOKEN") || get("DEVICE_TOKEN");
  const host = get("PUBLIC_HOSTNAME");
  if (!bakedToken) throw new Error("USER_TOKEN missing from .secrets.env");
  if (!host) throw new Error("PUBLIC_HOSTNAME (your Worker's hostname) missing from .secrets.env");
  apiBase = `https://${host}`;
  // The manifest that gets packed: app.json with your server allowed, and your own
  // Even Hub package id if EVENHUB_PACKAGE_ID is set.
  const manifest = JSON.parse(await readFile(resolve(here, "app.json"), "utf8"));
  manifest.package_id = get("EVENHUB_PACKAGE_ID") || manifest.package_id;
  for (const p of manifest.permissions ?? []) {
    if (p.name === "network") p.whitelist = [`https://${host}`, `wss://${host}`, "https://api.x.ai", "wss://api.x.ai"];
  }
  await writeFile(resolve(here, "app.packaged.json"), JSON.stringify(manifest, null, 2) + "\n");
}

async function copyHtml() {
  const js = await readFile(resolve(outDir, "app.js"));
  const hash = createHash("sha256").update(js).digest("hex").slice(0, 10);
  const html = await readFile(resolve(here, "index.html"), "utf8");
  // Cache-bust the bundle; the URL stays relative.
  await writeFile(resolve(outDir, "index.html"), html.replace('src="app.js"', `src="app.js?v=${hash}"`));
  console.log(`built ${outDir} (app.js ${js.length} bytes, v=${hash})`);
}

const appVersion = JSON.parse(await readFile(resolve(here, "app.json"), "utf8")).version ?? "dev";

const options = {
  entryPoints: [resolve(here, "src/main.ts")],
  outfile: resolve(outDir, "app.js"),
  bundle: true,
  minify: true,
  format: "iife",
  target: "es2020",
  platform: "browser",
  legalComments: "none",
  define: {
    __PACKAGED__: String(packaged),
    __BAKED_TOKEN__: JSON.stringify(bakedToken),
    __API_BASE__: JSON.stringify(apiBase),
    __APP_VERSION__: JSON.stringify(appVersion),
  },
  logLevel: "info",
  plugins: [{ name: "copy-html", setup(b) { b.onEnd((r) => (r.errors.length ? undefined : copyHtml())); } }],
};

await mkdir(outDir, { recursive: true });
if (process.argv.includes("--bench")) {
  await build({ ...options, entryPoints: [resolve(here, "src/bench.ts")], outfile: resolve(outDir, "bench.js"), plugins: [] });
  await writeFile(resolve(outDir, "bench.html"), '<!doctype html><meta charset="utf-8"><body style="background:#222;color:#eee"><script src="bench.js"></script>');
  process.exit(0);
}
if (watch) {
  const ctx = await context(options);
  await ctx.watch();
} else {
  await build(options);
}
