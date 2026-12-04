// Offline shell and asset cache for viewer.veacom.app.
// Filled by web/site/prepare.mjs during site assembly and served at /assets/sw.js with
// Service-Worker-Allowed: / and Cache-Control: no-cache.
//
// Security and consistency rules:
// - Cache only same-origin responses from this build's allow-list (never patient files, query URLs,
//   or landmark models, which src/web/landmarkModel.ts stores in its own cache).
// - Preserve original responses and headers (COOP/COEP/CORP/CSP) so cross-origin isolation stays
//   enabled offline.
// - Never overwrite the cached '/' inside an older build's cache during online navigation; updates
//   install into a new versioned cache and activate only when the user reloads or closes all tabs.

const CACHE_NAME = '__VEACOM_CACHE__';
const CORE_ASSETS = __VEACOM_CORE_ASSETS__;
const ALLOWED_ASSETS = new Set(__VEACOM_ALLOWED_ASSETS__);
const CACHE_PREFIX = 'veacom-app-';
const NAVIGATION_TIMEOUT_MS = 3000;

function isAllowedPath(pathname) {
  return typeof pathname === 'string' && ALLOWED_ASSETS.has(pathname);
}

// Vite fingerprints built files under /assets/ with a content hash; sw.js is excluded because it has no hash suffix.
function isContentHashed(pathname) {
  return /^\/assets\/[^/]+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/.test(pathname);
}

function normalizePath(input) {
  if (typeof input !== 'string') return null;
  try {
    const url = new URL(input, self.location.origin);
    if (url.origin !== self.location.origin || url.search) return null;
    const pathname = url.pathname === '/index.html' ? '/' : url.pathname;
    return isAllowedPath(pathname) ? pathname : null;
  } catch {
    return null;
  }
}

async function openPreviousCaches() {
  const names = await caches.keys();
  const previous = [];
  for (const name of names) {
    if (!name.startsWith(CACHE_PREFIX) || name === CACHE_NAME) continue;
    previous.push(await caches.open(name));
  }
  return previous;
}

async function findInCaches(list, pathname) {
  for (const oldCache of list) {
    const match = await oldCache.match(pathname);
    if (match && match.ok && match.type === 'basic') return match;
  }
  return null;
}

async function fetchAndStore(cache, pathname, cacheMode, previousCaches) {
  if (isContentHashed(pathname) && previousCaches && previousCaches.length) {
    const reused = await findInCaches(previousCaches, pathname);
    if (reused) {
      await cache.put(pathname, reused.clone());
      return reused;
    }
  }
  const response = await fetch(new Request(pathname, { credentials: 'same-origin', cache: cacheMode }));
  if (!response.ok || response.type !== 'basic') {
    throw new Error(`Could not cache ${pathname}: HTTP ${response.status}`);
  }
  await cache.put(pathname, response.clone());
  return response;
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    const previousCaches = await openPreviousCaches();
    for (const pathname of CORE_ASSETS) {
      const mode = pathname === '/' || pathname === '/manifest.webmanifest' ? 'no-cache' : 'default';
      await fetchAndStore(cache, pathname, mode, previousCaches);
    }
    // Carry forward unchanged content-hashed runtime assets (such as the active Wasm engine and active locale)
    // from older veacom-app-* caches so JS-only deploys do not re-download unchanged megabytes over slow links.
    const carried = new Set(CORE_ASSETS);
    for (const oldCache of previousCaches) {
      for (const req of await oldCache.keys()) {
        const pathname = normalizePath(req.url);
        if (!pathname || carried.has(pathname) || !isContentHashed(pathname)) continue;
        try {
          const match = await oldCache.match(req);
          if (match && match.ok && match.type === 'basic') {
            await cache.put(pathname, match.clone());
            carried.add(pathname);
          }
        } catch {
          // Best-effort carry-forward: missing optional assets will be fetched and cached after reload.
        }
      }
    }
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(
      names
        .filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
        .map((name) => caches.delete(name)),
    );
  })());
});

async function handleNavigation(request) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NAVIGATION_TIMEOUT_MS);
  try {
    // Pass request.url instead of the navigate-mode Request object so passing AbortSignal works across browsers.
    const response = await fetch(request.url, {
      credentials: 'same-origin',
      cache: 'no-cache',
      signal: controller.signal,
    });
    if (response.ok && response.type === 'basic' && !response.redirected) return response;
  } catch {
    // Offline or slow network: serve this build's cached app shell below.
  } finally {
    clearTimeout(timer);
  }
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match('/');
  if (cached) return cached;
  return fetch(request);
}

async function handleAsset(request, pathname) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(pathname);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok && response.type === 'basic') {
    try {
      await cache.put(pathname, response.clone());
    } catch {
      // Optional cache write failed (for example QuotaExceededError): still return the live network response.
    }
  }
  return response;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/assets/sw.js') return;

  if (request.mode === 'navigate' && (url.pathname === '/' || url.pathname === '/index.html')) {
    event.respondWith(handleNavigation(request));
    return;
  }

  if (!url.search && isAllowedPath(url.pathname)) {
    event.respondWith(handleAsset(request, url.pathname));
  }
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  const reply = event.ports && event.ports[0];

  if (data.type === 'skip-waiting') {
    void self.skipWaiting();
    return;
  }

  if (data.type === 'cache-urls') {
    event.waitUntil((async () => {
      const requested = Array.isArray(data.urls) ? data.urls : [];
      const unique = new Set();
      let ok = true;
      for (const item of requested) {
        const pathname = normalizePath(item);
        if (!pathname) {
          ok = false;
          continue;
        }
        unique.add(pathname);
      }
      const cache = await caches.open(CACHE_NAME);
      const previousCaches = await openPreviousCaches();
      const cached = [];
      for (const pathname of unique) {
        try {
          const existing = await cache.match(pathname);
          if (!existing) await fetchAndStore(cache, pathname, 'default', previousCaches);
          cached.push(pathname);
        } catch {
          ok = false;
        }
      }
      if (reply) reply.postMessage({ ok, cached });
    })());
    return;
  }

  if (data.type === 'status') {
    event.waitUntil((async () => {
      const cache = await caches.open(CACHE_NAME);
      const extraInput = Array.isArray(data.required) ? data.required : [];
      const required = new Set(CORE_ASSETS);
      let ready = true;
      for (const item of extraInput) {
        const pathname = normalizePath(item);
        // Never report offline-ready if the page requires an asset outside this build's allow-list
        // (for example when a newer page runs while an older Service Worker still controls the origin).
        if (!pathname) {
          ready = false;
          break;
        }
        required.add(pathname);
      }
      if (ready) {
        for (const pathname of required) {
          if (!(await cache.match(pathname))) {
            ready = false;
            break;
          }
        }
      }
      if (reply) reply.postMessage({ cache: CACHE_NAME, ready });
    })());
  }
});
