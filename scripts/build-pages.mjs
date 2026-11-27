// Builds the GitHub Pages site into _site/ (or the directory given):
//
//   _site/        docs/ - the install page, as before
//   _site/app/    public/ - the app itself, as plain files with no server
//
// The app copy is what an iPhone opens: iOS can't run the Node server, so it
// needs an address that works without one. It runs in "static" mode (see
// STATIC in public/app.js): no programme guide, song titles or relay, and
// channel links use #ch=<slug>. Everything that plays straight from the
// browser still plays.
//
// Only index.html changes: its root-absolute links (needed on the server so a
// /c/<slug> deep link still finds /styles.css) become relative, and it gets the
// <meta name="greektv-static"> marker. Everything else is already
// location-independent.
//
//   node scripts/build-pages.mjs [outDir]

import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT = path.resolve(process.argv[2] || path.join(ROOT, "_site"));

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
await cp(path.join(ROOT, "docs"), OUT, { recursive: true });
await cp(path.join(ROOT, "public"), path.join(OUT, "app"), { recursive: true });

const indexPath = path.join(OUT, "app", "index.html");
let html = await readFile(indexPath, "utf8");
const before = html;
html = html.replace(/\b(href|src)="\/(?!\/)/g, '$1="./');
html = html.replace('<meta charset="utf-8">', '<meta charset="utf-8">\n<meta name="greektv-static" content="1">');
if (html === before || !html.includes("greektv-static")) {
  throw new Error("app/index.html was not rewritten - has its <head> changed?");
}
if (/\b(href|src)="\/(?!\/)/.test(html)) throw new Error("a root-absolute link is left in app/index.html");
await writeFile(indexPath, html, "utf8");

// Plain files only; there is no Jekyll in an Actions deploy, but be explicit.
await writeFile(path.join(OUT, ".nojekyll"), "");

console.log(`Built ${path.relative(ROOT, OUT) || OUT}/ (install page) and app/ (static app).`);
