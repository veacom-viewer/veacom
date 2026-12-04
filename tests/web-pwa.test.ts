// Unit tests for browser PWA helpers (src/web/pwa.ts), lazy browser locale loading
// (src/i18n/dictionaries.web.ts), and Cloudflare Worker headers (web/site/worker.js).
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { dictionaries as webDictionaries, hasLocale as webHasLocale, loadLocale as webLoadLocale } from '../src/i18n/dictionaries.web';
import { createBrowserPwa, loadedPageResources, type LaunchParams } from '../src/web/pwa';

interface SiteWorker {
  fetch(request: Request, env: { ASSETS: { fetch(request: Request): Promise<Response> } }): Promise<Response>;
}
const worker = ((await import(new URL('../web/site/worker.js', import.meta.url).href)) as { default: SiteWorker }).default;

type Listener = (event?: unknown) => void;

class FakeTarget {
  listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, listener: Listener, options?: { once?: boolean }): void {
    const wrapped: Listener = options?.once
      ? (event => { this.listeners.get(type)?.delete(wrapped); listener(event); })
      : listener;
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(wrapped);
  }
  dispatch(type: string, event?: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
}

class FakeServiceWorker extends FakeTarget {
  state: ServiceWorkerState;
  posted: unknown[] = [];
  onMessage?: (message: unknown, port?: MessagePort) => void;
  constructor(state: ServiceWorkerState = 'activated') {
    super();
    this.state = state;
  }
  postMessage(message: unknown, transfer?: Transferable[]): void {
    this.posted.push(message);
    const port = transfer?.[0] as MessagePort | undefined;
    this.onMessage?.(message, port);
  }
}

const originalGlobals = {
  window: globalThis.window,
  navigator: globalThis.navigator,
  location: globalThis.location,
  document: globalThis.document,
};

afterEach(() => {
  Object.defineProperty(globalThis, 'window', { value: originalGlobals.window, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'navigator', { value: originalGlobals.navigator, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'location', { value: originalGlobals.location, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: originalGlobals.document, configurable: true, writable: true });
});

describe('browser lazy locale dictionary loader', () => {
  it('loads each locale chunk on demand without pulling the other language', async () => {
    assert.equal(webHasLocale('en'), false);
    assert.equal(webHasLocale('tr'), false);
    const [first, second] = await Promise.all([webLoadLocale('en'), webLoadLocale('en')]);
    assert.equal(first, true);
    assert.equal(second, true);
    assert.equal(webHasLocale('en'), true);
    assert.equal(webHasLocale('tr'), false);
    assert.equal(webDictionaries.en['notice.reload'], 'Reload');
    assert.equal(webDictionaries.tr['notice.reload'], undefined);

    assert.equal(await webLoadLocale('tr'), true);
    assert.equal(webHasLocale('tr'), true);
    assert.equal(webDictionaries.tr['notice.reload'], 'Yeniden yükle');
  });
});

describe('browser PWA controller', () => {
  it('skips Service Worker registration when no sw meta URL is given and reports readable and failed launchQueue files', async () => {
    let registered = 0;
    let consumer: ((params: LaunchParams) => void) | null = null;
    const launched: { files: string[]; failed: string[] }[] = [];
    const doc = new FakeTarget();
    Object.defineProperty(globalThis, 'document', { value: Object.assign(doc, { visibilityState: 'visible', querySelector: () => null }), configurable: true, writable: true });
    Object.defineProperty(globalThis, 'window', {
      value: { launchQueue: { setConsumer(fn: (params: LaunchParams) => void) { consumer = fn; } } },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'navigator', {
      value: { onLine: true, serviceWorker: { register: async () => { registered++; throw new Error('should not register'); } } },
      configurable: true,
      writable: true,
    });

    const pwa = createBrowserPwa({
      swUrl: null,
      onLaunchFiles: (files, failed) => { launched.push({ files: files.map(f => f.name), failed }); },
    });
    assert.equal(registered, 0);
    assert.equal(pwa.isOfflineReady(), false);
    assert.ok(consumer);

    const fileA = new File([new Uint8Array([1, 2, 3])], 'slice.dcm');
    (consumer as (params: LaunchParams) => void)({
      files: [
        { kind: 'directory', getFile: async () => { throw new Error('directory ignored'); } },
        { kind: 'file', name: 'slice.dcm', getFile: async () => fileA },
        { kind: 'file', name: 'denied.dcm', getFile: async () => { throw new Error('permission denied'); } },
      ],
    });
    await pwa.waitForLaunchFiles();
    assert.deepEqual(launched, [{ files: ['slice.dcm'], failed: ['denied.dcm'] }]);

    (consumer as (params: LaunchParams) => void)({
      files: [
        { kind: 'file', name: 'missing.dcm', getFile: async () => { throw new Error('not found'); } },
      ],
    });
    await pwa.waitForLaunchFiles();
    assert.deepEqual(launched[1], { files: [], failed: ['missing.dcm'] });
  });

  it('caches active same-origin assets, clears readiness on cache failure, skips tab persist, and applies waiting updates', async () => {
    const active = new FakeServiceWorker('activated');
    const cachedPaths = new Set<string>();
    let failCache = false;
    active.onMessage = (message, port) => {
      const data = message as { type: string; urls?: string[]; required?: string[] };
      if (data.type === 'cache-urls') {
        if (failCache) {
          port?.postMessage({ ok: false, cached: [] });
          return;
        }
        for (const item of data.urls ?? []) cachedPaths.add(item);
        port?.postMessage({ ok: true, cached: [...cachedPaths] });
      } else if (data.type === 'status') {
        const ready = (data.required ?? []).every(item => cachedPaths.has(item));
        port?.postMessage({ cache: 'veacom-app-test', ready });
      }
    };

    const waiting = new FakeServiceWorker('installed');
    const registration = Object.assign(new FakeTarget(), {
      active,
      waiting: null as FakeServiceWorker | null,
      installing: null as FakeServiceWorker | null,
      update: async () => {},
    });
    const container = Object.assign(new FakeTarget(), {
      controller: active,
      ready: Promise.resolve(registration),
      register: async (url: string, opts?: RegistrationOptions) => {
        assert.equal(url, './assets/sw.js');
        assert.equal(opts?.scope, './');
        return registration;
      },
    });
    let persistCalls = 0;
    let reloads = 0;
    const doc = Object.assign(new FakeTarget(), { visibilityState: 'visible', querySelector: () => null });
    Object.defineProperty(globalThis, 'document', { value: doc, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'location', { value: new URL('https://viewer.veacom.app/'), configurable: true, writable: true });
    Object.defineProperty(globalThis, 'window', {
      value: { matchMedia: () => ({ matches: false }) },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        onLine: true,
        serviceWorker: container,
        storage: { persist: async () => { persistCalls++; return true; } },
      },
      configurable: true,
      writable: true,
    });

    const pwa = createBrowserPwa({ swUrl: './assets/sw.js', reload: () => { reloads++; } });
    const offlineEvents: boolean[] = [];
    const updateEvents: string[] = [];
    pwa.onOfflineReady(ready => offlineEvents.push(ready));
    pwa.onUpdateStatus(status => updateEvents.push(status.phase));

    // Only same-origin pathnames without query strings are forwarded to the Service Worker.
    const ready = await pwa.cacheAssets([
      'https://viewer.veacom.app/assets/engine.wasm',
      'https://viewer.veacom.app/assets/en-123.js',
      'https://viewer.veacom.app/assets/ignored.js?x=1',
      'https://evil.example/payload.js',
    ]);
    assert.equal(ready, true);
    assert.equal(pwa.isOfflineReady(), true);
    assert.deepEqual(offlineEvents, [true]);
    assert.deepEqual([...cachedPaths].sort(), ['/assets/en-123.js', '/assets/engine.wasm']);
    // Regular browser tabs must not call storage.persist() on load (avoids Firefox unsolicited prompt).
    assert.equal(persistCalls, 0);

    // If a later cache-urls request fails (for example quota or allow-list mismatch), offlineReady clears to false.
    failCache = true;
    assert.equal(await pwa.cacheAssets(['https://viewer.veacom.app/assets/tr-999.js']), false);
    assert.equal(pwa.isOfflineReady(), false);
    assert.deepEqual(offlineEvents, [true, false]);

    // Simulate a new Service Worker finishing install while the current controller is active.
    const installing = new FakeServiceWorker('installing');
    registration.installing = installing;
    registration.dispatch('updatefound');
    installing.state = 'installed';
    registration.waiting = waiting;
    installing.dispatch('statechange');

    assert.equal(pwa.getUpdateStatus().phase, 'ready');
    assert.equal(pwa.getUpdateStatus().canInstall, true);
    assert.deepEqual(updateEvents, ['ready']);

    await pwa.installUpdate();
    assert.deepEqual(waiting.posted, [{ type: 'skip-waiting' }]);
    assert.equal(reloads, 0);
    container.dispatch('controllerchange');
    container.dispatch('controllerchange');
    assert.equal(reloads, 1);
  });

  it('collects same-origin app resources without sw.js and checks for updates via meta registration', async () => {
    const active = new FakeServiceWorker('activated');
    let updateResult: 'up-to-date' | 'waiting' | 'fail' = 'up-to-date';
    const registration = Object.assign(new FakeTarget(), {
      active,
      waiting: null as FakeServiceWorker | null,
      installing: null as FakeServiceWorker | null,
      update: async () => {
        if (updateResult === 'fail') throw new Error('offline');
        registration.waiting = updateResult === 'waiting' ? new FakeServiceWorker('installed') : null;
      },
    });
    const container = Object.assign(new FakeTarget(), {
      controller: active,
      ready: Promise.resolve(registration),
      register: async (url: string) => {
        assert.equal(url, './assets/sw.js');
        return registration;
      },
    });
    const doc = Object.assign(new FakeTarget(), {
      visibilityState: 'visible',
      querySelector: (selector: string) => selector === 'meta[name="veacom-sw"]'
        ? { getAttribute: () => './assets/sw.js' }
        : null,
    });
    const originalPerformance = globalThis.performance;
    try {
      Object.defineProperty(globalThis, 'document', { value: doc, configurable: true, writable: true });
      Object.defineProperty(globalThis, 'location', { value: new URL('https://viewer.veacom.app/'), configurable: true, writable: true });
      Object.defineProperty(globalThis, 'window', { value: {}, configurable: true, writable: true });
      Object.defineProperty(globalThis, 'navigator', { value: { onLine: true, serviceWorker: container }, configurable: true, writable: true });
      Object.defineProperty(globalThis, 'performance', {
        value: {
          getEntriesByType: () => [
            { name: 'https://viewer.veacom.app/assets/en-1.js' },
            { name: 'https://viewer.veacom.app/assets/sw.js' },
            { name: 'https://viewer.veacom.app/fonts/InterVariable-latin.woff2' },
            { name: 'https://viewer.veacom.app/manifest.webmanifest' },
            { name: 'https://viewer.veacom.app/assets/skip.js?v=1' },
            { name: 'https://other.example/assets/evil.js' },
          ],
        },
        configurable: true,
        writable: true,
      });

      assert.deepEqual(loadedPageResources().sort(), [
        '/assets/en-1.js',
        '/fonts/InterVariable-latin.woff2',
        '/manifest.webmanifest',
      ]);

      const pwa = createBrowserPwa();
      await container.ready;
      assert.equal((await pwa.checkForUpdates()).phase, 'up-to-date');
      updateResult = 'waiting';
      assert.equal((await pwa.checkForUpdates()).phase, 'ready');
      updateResult = 'fail';
      assert.equal((await pwa.checkForUpdates()).phase, 'unavailable');
    } finally {
      Object.defineProperty(globalThis, 'performance', { value: originalPerformance, configurable: true, writable: true });
    }
  });

  it('defers first-visit Service Worker registration until cacheAssets runs after engine startup', async () => {
    const active = new FakeServiceWorker('activated');
    const cachedPaths = new Set<string>();
    active.onMessage = (message, port) => {
      const data = message as { type: string; urls?: string[]; required?: string[] };
      if (data.type === 'cache-urls') {
        for (const item of data.urls ?? []) cachedPaths.add(item);
        port?.postMessage({ ok: true });
      } else if (data.type === 'status') {
        port?.postMessage({ ready: (data.required ?? []).every(item => cachedPaths.has(item)) });
      }
    };
    const registration = Object.assign(new FakeTarget(), {
      active,
      waiting: null as FakeServiceWorker | null,
      installing: null as FakeServiceWorker | null,
      update: async () => {},
    });
    let registerCalls = 0;
    const container = Object.assign(new FakeTarget(), {
      controller: null as FakeServiceWorker | null,
      ready: Promise.resolve(registration),
      register: async () => {
        registerCalls++;
        return registration;
      },
    });
    const doc = Object.assign(new FakeTarget(), { visibilityState: 'visible', querySelector: () => null });
    Object.defineProperty(globalThis, 'document', { value: doc, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'location', { value: new URL('https://viewer.veacom.app/'), configurable: true, writable: true });
    Object.defineProperty(globalThis, 'window', { value: {}, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'navigator', { value: { onLine: true, serviceWorker: container }, configurable: true, writable: true });

    const pwa = createBrowserPwa({ swUrl: './assets/sw.js' });
    assert.equal(registerCalls, 0);
    assert.equal(await pwa.cacheAssets(['/assets/engine.wasm']), true);
    assert.equal(registerCalls, 1);
    assert.equal(pwa.isOfflineReady(), true);
  });

  it('captures beforeinstallprompt for HelpDialog install action and requests persist only on install or standalone mode', async () => {
    const win = new FakeTarget();
    let standalone = false;
    let persistCalls = 0;
    const doc = Object.assign(new FakeTarget(), { visibilityState: 'visible', querySelector: () => null });
    Object.defineProperty(globalThis, 'document', { value: doc, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'window', {
      value: Object.assign(win, { matchMedia: () => ({ matches: standalone }) }),
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'navigator', {
      value: { onLine: true, storage: { persist: async () => { persistCalls++; return true; } } },
      configurable: true,
      writable: true,
    });

    const pwa = createBrowserPwa({ swUrl: null });
    const installEvents: boolean[] = [];
    pwa.onInstallAvailable(available => installEvents.push(available));
    assert.equal(pwa.canInstallApp(), false);
    assert.equal(await pwa.installApp(), false);

    let prevented = false;
    let prompted = 0;
    win.dispatch('beforeinstallprompt', {
      preventDefault: () => { prevented = true; },
      prompt: async () => { prompted++; },
      userChoice: Promise.resolve({ outcome: 'accepted' as const }),
    });
    assert.equal(prevented, true);
    assert.equal(pwa.canInstallApp(), true);
    assert.deepEqual(installEvents, [true]);

    assert.equal(await pwa.installApp(), true);
    assert.equal(prompted, 1);
    assert.equal(pwa.canInstallApp(), false);
    assert.deepEqual(installEvents, [true, false]);
    assert.equal(persistCalls, 1);

    // Standalone mode requests persistence once offline-ready without needing a new install gesture.
    standalone = true;
    const active = new FakeServiceWorker('activated');
    active.onMessage = (message, port) => {
      const data = message as { type: string };
      if (data.type === 'cache-urls') port?.postMessage({ ok: true });
      else if (data.type === 'status') port?.postMessage({ ready: true });
    };
    const registration = Object.assign(new FakeTarget(), { active, waiting: null, installing: null, update: async () => {} });
    const container = Object.assign(new FakeTarget(), { controller: active, ready: Promise.resolve(registration), register: async () => registration });
    Object.defineProperty(globalThis, 'location', { value: new URL('https://viewer.veacom.app/'), configurable: true, writable: true });
    Object.defineProperty(globalThis, 'navigator', {
      value: { onLine: true, serviceWorker: container, storage: { persist: async () => { persistCalls++; return true; } } },
      configurable: true,
      writable: true,
    });
    const installedPwa = createBrowserPwa({ swUrl: './assets/sw.js' });
    assert.equal(await installedPwa.cacheAssets(['/assets/engine.wasm']), true);
    assert.equal(persistCalls, 2);
  });
});

describe('Cloudflare Worker PWA headers', () => {
  const assets = {
    async fetch(request: Request) {
      const { pathname } = new URL(request.url);
      const type = pathname === '/' ? 'text/html; charset=utf-8'
        : pathname.endsWith('.webmanifest') ? 'application/manifest+json'
        : 'text/javascript; charset=utf-8';
      return new Response('ok', { status: 200, headers: { 'Content-Type': type } });
    },
  };

  it('sets manifest-src, Service-Worker-Allowed, and no-cache on /assets/sw.js while keeping hashed assets immutable', async () => {
    const sw = await worker.fetch(new Request('https://viewer.veacom.app/assets/sw.js'), { ASSETS: assets });
    assert.equal(sw.headers.get('Service-Worker-Allowed'), '/');
    assert.equal(sw.headers.get('Cache-Control'), 'no-cache');
    assert.match(sw.headers.get('Content-Security-Policy') ?? '', /manifest-src 'self'/);
    assert.equal(sw.headers.get('Cross-Origin-Opener-Policy'), 'same-origin');
    assert.equal(sw.headers.get('Cross-Origin-Embedder-Policy'), 'require-corp');

    const chunk = await worker.fetch(new Request('https://viewer.veacom.app/assets/main-abc123.js'), { ASSETS: assets });
    assert.equal(chunk.headers.get('Service-Worker-Allowed'), null);
    assert.equal(chunk.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');

    const home = await worker.fetch(new Request('https://viewer.veacom.app/'), { ASSETS: assets });
    assert.equal(home.headers.get('Cache-Control'), 'no-cache, no-transform');
    assert.match(home.headers.get('Content-Security-Policy') ?? '', /manifest-src 'self'/);

    const manifest = await worker.fetch(new Request('https://viewer.veacom.app/manifest.webmanifest'), { ASSETS: assets });
    assert.equal(manifest.headers.get('Cache-Control'), 'no-cache');
  });
});
