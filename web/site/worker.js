// viewer.veacom.app: the browser build of VEAcom, served from ./public (made by prepare.mjs) with the headers it needs.
// The files a user opens never reach this Worker: the page reads them on the user's computer. The Worker only hands
// out the site's own files, and only for reading.
//
// It also hands out the models' files under /models/, for the page and for the desktop app (electron/model-files.cjs).
// They live on Hugging Face, and the Worker fetches each from the repository and revision VEAcom's manifest pins.
// Nothing else is fetched: a name that is not in a manifest is not found. The Worker keeps each file it fetched in
// Cloudflare's cache under its own address, so Hugging Face is asked rarely and never sees who asked; only a whole file
// is kept, never Hugging Face's short-lived redirect or an error. The page still connects only to this site.
import innerEar from '../../electron/cochlea-model.json' with { type: 'json' };
import earFinder from '../../electron/ear-finder-model.json' with { type: 'json' };
import landmarks from '../../electron/landmark-model.json' with { type: 'json' };

/** Each model file the site hands out, by its name under /models/: the revision its manifest pins and where it lives
 * on Hugging Face. When a manifest moves on to a new file, the old one stays listed here (as a manifest of retired
 * files), because app releases that pinned it still ask for it. */
const MODEL_FILES = new Map([landmarks, innerEar, earFinder].flatMap(manifest => Object.values(manifest.files).map(entry =>
  [entry.file, { revision: manifest.revision, source: `https://huggingface.co/${manifest.repository}/resolve/${manifest.revision}/${entry.file}` }])));

/** A model file, from Cloudflare's cache or from Hugging Face, streamed as it arrives; the reader checks its size and
 * SHA-256 against the manifest. `waitUntil` lets the copy for the cache finish after the answer. */
async function modelFile(name, request, policy, waitUntil) {
  const listed = MODEL_FILES.get(name);
  if (!listed) return new Response('Not found', { status: 404, headers: policy });
  const headers = new Headers(policy);
  headers.set('Content-Type', 'application/octet-stream');
  headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  // Kept under the site's own address with the pinned revision, so a manifest that moves to a new revision under the
  // same file name is fetched again and never answered with the old revision's bytes. Cloudflare has the cache;
  // elsewhere, as in the checks run by Node, every request goes to Hugging Face.
  const cache = globalThis.caches?.default, key = new Request(new URL(`/models/${name}?revision=${listed.revision}`, request.url).href);
  let body, length;
  const kept = await cache?.match(key);
  if (kept?.body) {
    body = kept.body;
    length = kept.headers.get('Content-Length');
  } else {
    // No caching of the request itself: Hugging Face answers with a redirect to an address that expires.
    const upstream = await fetch(listed.source, { headers: { Accept: 'application/octet-stream' }, cache: 'no-store' });
    if (!upstream.ok || !upstream.body) {
      await upstream.body?.cancel();
      return new Response(`The model file is not available (HTTP ${upstream.status}).`, { status: 502, headers: policy });
    }
    length = upstream.headers.get('Content-Length');
    body = upstream.body;
    if (cache) {
      const [answer, copy] = body.tee();
      body = answer;
      const stored = new Headers({ 'Content-Type': 'application/octet-stream', 'Cache-Control': 'public, max-age=31536000, immutable' });
      if (length) stored.set('Content-Length', length);
      // A copy the cache refused costs only another fetch from Hugging Face; Cloudflare's logs say so.
      waitUntil(cache.put(key, new Response(copy, { headers: stored })).catch(error => console.error(`The model file ${name} was not cached:`, error)));
    }
  }
  if (length) headers.set('Content-Length', length);
  if (request.method === 'HEAD') { await body.cancel(); return new Response(null, { status: 200, headers }); }
  return new Response(body, { status: 200, headers });
}

const HEADERS = {
  // Cross-origin isolation: SharedArrayBuffer, so the engine can decode on several threads.
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), usb=(), serial=(), bluetooth=()',
  'Strict-Transport-Security': 'max-age=31536000',
};

/** Opened files are untrusted. The page and its Workers may run only the site's own built scripts (under /assets/, so
 * not even Cloudflare's own scripts under /cdn-cgi/) and its WebAssembly, may connect only to the site itself, and may
 * not turn text into HTML or script (Trusted Types; the one policy, `default`, is in src/web/trusted-types.ts). */
function contentPolicy(origin) {
  return [
    "default-src 'none'",
    `script-src ${origin}/assets/ 'wasm-unsafe-eval'`,
    `worker-src ${origin}/assets/`,
    "connect-src 'self'",
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self' blob: data:",
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "require-trusted-types-for 'script'",
    'trusted-types default',
  ].join('; ');
}

export default {
  async fetch(request, env, context) {
    const url = new URL(request.url);
    // Over plain HTTP the page cannot work (no secure context) and could be changed on the way: always HTTPS. Cloudflare
    // says how the visitor came; wrangler dev on this computer says nothing and is left alone.
    const visitor = request.headers.get('X-Forwarded-Proto') ?? (/"scheme":"(\w+)"/.exec(request.headers.get('CF-Visitor') ?? '')?.[1]);
    if (url.protocol === 'http:' && visitor === 'http') {
      url.protocol = 'https:';
      return new Response(null, { status: 301, headers: { ...HEADERS, Location: url.href } });
    }
    const policy = { ...HEADERS, 'Content-Security-Policy': contentPolicy(url.origin) };
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { ...policy, Allow: 'GET, HEAD' } });
    }
    if (url.pathname.startsWith('/models/')) {
      return modelFile(url.pathname.slice('/models/'.length), request, policy, promise => context?.waitUntil(promise));
    }
    const response = await env.ASSETS.fetch(request);
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(policy)) headers.set(name, value);
    // Names under /assets/ change with their content, so the browser keeps those files and never asks again (the
    // engine among them). The Service Worker itself (/assets/sw.js) keeps a fixed name so the browser checks it on
    // every visit and grants it scope '/' via Service-Worker-Allowed. Anything else is checked on every visit, so a new
    // version reaches everyone. The page also says no-transform: otherwise Cloudflare adds its analytics script to it
    // (a setting of the whole veacom.app zone). The content policy blocks that script anyway, but the page should
    // arrive as it was built. Only the page: no-transform would also stop Cloudflare compressing the engine. A 304 for
    // an asset keeps the long caching too, or one revalidation would undo it.
    const serviceWorker = url.pathname === '/assets/sw.js';
    const page = (headers.get('Content-Type') ?? '').startsWith('text/html');
    const kept = !serviceWorker && url.pathname.startsWith('/assets/') && (response.ok || response.status === 304);
    if (serviceWorker) headers.set('Service-Worker-Allowed', '/');
    headers.set('Cache-Control', kept ? 'public, max-age=31536000, immutable' : page ? 'no-cache, no-transform' : 'no-cache');
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  },
};
