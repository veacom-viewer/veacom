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

async function fetchAndStore(cache, pathname, cacheMode) {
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
    for (const pathname of CORE_ASSETS) {
      const mode = pathname === '/' || pathname === '/manifest.webmanifest' ? 'no-cache' : 'default';
      await fetchAndStore(cache, pathname, mode);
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
    await cache.put(pathname, response.clone());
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
      const unique = [...new Set(requested.map(normalizePath).filter(Boolean))];
      const cache = await caches.open(CACHE_NAME);
      const cached = [];
      let ok = true;
      for (const pathname of unique) {
        try {
          const existing = await cache.match(pathname);
          if (!existing) await fetchAndStore(cache, pathname, 'default');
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
      const extra = Array.isArray(data.required) ? data.required.map(normalizePath).filter(Boolean) : [];
      const required = [...new Set([...CORE_ASSETS, ...extra])];
      let ready = true;
      for (const pathname of required) {
        if (!(await cache.match(pathname))) {
          ready = false;
          break;
        }
      }
      if (reply) reply.postMessage({ cache: CACHE_NAME, ready });
    })());
  }
});
