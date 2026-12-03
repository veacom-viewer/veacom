// Makes the site's files (web/site/public) from the browser build (dist-web): web.html becomes the home page, and only
// the files it uses go along, with the licenses of the fonts, the icons, the bundled JavaScript packages and the
// engine's Rust crates (web/engine/RUST_LICENSES.txt), which Help links to. Stops if a file is of a kind a site has no
// reason to publish, or too large for Cloudflare. The models' files are not among them: the site's Worker hands them out
// from Hugging Face under /models/ (worker.js).
//   web\build.ps1; pnpm run build:browser; node web/site/prepare.mjs
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, '../../dist-web');
const out = path.join(here, 'public');
const MAX_FILE = 25 * 1024 * 1024; // Cloudflare's limit for one static file
const PUBLISHABLE = /\.(html|m?js|css|wasm|woff2|svg|png|webmanifest|txt|md)$/;
/** Files from outside the build that the site publishes as well, by their name there. */
const EXTRA = { 'RUST_LICENSES.txt': path.resolve(here, '../engine/RUST_LICENSES.txt') };
const SW_TEMPLATE = path.join(here, 'sw.js');
const SW_PUBLISHED = 'assets/sw.js';
const ENGINE_WORKER_SCRIPT = /^assets\/(engine\.worker|engine\.helper|picture\.worker|veacom_web_engine)-[^/]+\.js$/;

function walk(folder, prefix = '') {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? walk(path.join(folder, entry.name), relative) : [relative];
  });
}

const files = walk(dist);
const byName = new Map();
for (const file of files) {
  const name = path.posix.basename(file);
  if (byName.has(name)) throw new Error(`Two files are called ${name}: ${byName.get(name)} and ${file}`);
  byName.set(name, file);
}

// From the home page, every file a page, script, style sheet or manifest names, and so on.
const keep = new Set(['web.html']);
const queue = ['web.html'];
while (queue.length) {
  const file = queue.pop();
  if (!/\.(html|js|css|webmanifest)$/.test(file)) continue;
  const text = readFileSync(path.join(dist, file), 'utf8');
  for (const [name, target] of byName) {
    if (!keep.has(target) && text.includes(name)) {
      keep.add(target);
      queue.push(target);
    }
  }
}
for (const file of files) if (/LICENSE/.test(file)) keep.add(file);

let bytes = 0;
for (const file of keep) {
  const size = statSync(path.join(dist, file)).size;
  if (!PUBLISHABLE.test(file)) throw new Error(`Not a kind of file the site publishes: ${file}`);
  if (size > MAX_FILE) throw new Error(`Larger than Cloudflare's 25 MiB per file: ${file}`);
  bytes += size;
}

const rawHtml = readFileSync(path.join(dist, 'web.html'), 'utf8');
if (!rawHtml.includes('</head>')) throw new Error('dist-web/web.html has no </head> tag.');
const indexHtml = rawHtml.replace('</head>', '<meta name="veacom-sw" content="./assets/sw.js"></head>');

// Core assets pre-cached on Service Worker install: the app shell, critical startup scripts/CSS/Latin font/icons from
// web.html, and the core engine worker scripts (excluding both .wasm binaries, lazy locale chunks, 3D view, ONNX, and
// extended fonts, which are cached selectively once used).
const coreSet = new Set(['/']);
const coreQueue = [];
const addCoreFile = (relative) => {
  const normalized = relative.replace(/^\.?\//, '');
  if (!keep.has(normalized) || normalized === 'web.html') return;
  const pathname = `/${normalized}`;
  if (coreSet.has(pathname)) return;
  coreSet.add(pathname);
  if (normalized.endsWith('.js')) coreQueue.push(normalized);
};
for (const match of rawHtml.matchAll(/\b(?:href|src)="([^"]+)"/g)) addCoreFile(match[1]);
for (const file of keep) if (ENGINE_WORKER_SCRIPT.test(file)) addCoreFile(file);
while (coreQueue.length) {
  const file = coreQueue.pop();
  const text = readFileSync(path.join(dist, file), 'utf8');
  for (const match of text.matchAll(/(?:from|import)\s*["'](\.[^"']+\.js)["']/g)) {
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), match[1]));
    addCoreFile(resolved);
  }
}
const coreAssets = [...coreSet].sort();
if (coreAssets.some(asset => asset.endsWith('.wasm'))) {
  throw new Error(`Core Service Worker precache must not include .wasm binaries: ${coreAssets.filter(asset => asset.endsWith('.wasm')).join(', ')}`);
}
const allowedAssets = [
  '/',
  ...[...keep].filter(file => file !== 'web.html').map(file => `/${file}`),
  ...Object.keys(EXTRA).map(name => `/${name}`),
].sort();

const swTemplate = readFileSync(SW_TEMPLATE, 'utf8');
for (const token of ['__VEACOM_CACHE__', '__VEACOM_CORE_ASSETS__', '__VEACOM_ALLOWED_ASSETS__']) {
  if (!swTemplate.includes(token)) throw new Error(`web/site/sw.js is missing ${token}`);
}
const buildHasher = createHash('sha256');
buildHasher.update('index.html\0').update(indexHtml).update('\0');
buildHasher.update('sw.js\0').update(swTemplate).update('\0');
for (const file of [...keep].filter(item => item !== 'web.html').sort()) {
  buildHasher.update(file).update('\0').update(readFileSync(path.join(dist, file))).update('\0');
}
for (const name of Object.keys(EXTRA).sort()) {
  buildHasher.update(name).update('\0').update(readFileSync(EXTRA[name])).update('\0');
}
const cacheName = `veacom-app-${buildHasher.digest('hex').slice(0, 16)}`;
const swSource = swTemplate
  .replace('__VEACOM_CACHE__', () => cacheName)
  .replace('__VEACOM_CORE_ASSETS__', () => JSON.stringify(coreAssets))
  .replace('__VEACOM_ALLOWED_ASSETS__', () => JSON.stringify(allowedAssets));

// Files of an earlier build that are not written again are removed one by one: the folder itself stays, since a
// running `wrangler dev` holds it open on Windows.
const published = new Set([
  ...[...keep].map((file) => (file === 'web.html' ? 'index.html' : file)),
  ...Object.keys(EXTRA),
  SW_PUBLISHED,
]);
mkdirSync(out, { recursive: true });
for (const file of walk(out)) if (!published.has(file)) rmSync(path.join(out, file), { force: true });
for (const file of keep) {
  const target = path.join(out, file === 'web.html' ? 'index.html' : file);
  mkdirSync(path.dirname(target), { recursive: true });
  if (file === 'web.html') writeFileSync(target, indexHtml);
  else copyFileSync(path.join(dist, file), target);
}
for (const [name, source] of Object.entries(EXTRA)) copyFileSync(source, path.join(out, name));
mkdirSync(path.join(out, path.dirname(SW_PUBLISHED)), { recursive: true });
writeFileSync(path.join(out, SW_PUBLISHED), swSource);

const left = files.filter((file) => !keep.has(file));
const coreBytes = coreAssets.reduce((sum, asset) => {
  const rel = asset === '/' ? 'index.html' : asset.slice(1);
  return sum + statSync(path.join(out, rel)).size;
}, 0);
console.log(`web/site/public: ${keep.size} files, ${(bytes / 1048576).toFixed(1)} MB (${coreAssets.length} core precache files, ${(coreBytes / 1024).toFixed(0)} KiB, cache ${cacheName}). Left behind: ${left.join(', ') || 'nothing'}`);
