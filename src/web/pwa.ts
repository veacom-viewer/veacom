// Browser PWA support: Service Worker registration, active-asset offline caching, non-disruptive update flow,
// persistent storage request, and OS file-handler launches (window.launchQueue).
import type { UpdateStatus } from '../model';
import { t } from '../i18n';

interface LaunchFileHandle {
  kind: string;
  name?: string;
  getFile(): Promise<File>;
}

export interface LaunchParams {
  files?: readonly LaunchFileHandle[];
}

interface LaunchQueue {
  setConsumer(consumer: (params: LaunchParams) => void): void;
}

export interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

interface BrowserPwa {
  isOfflineReady(): boolean;
  onOfflineReady(listener: (ready: boolean) => void): () => void;
  canInstallApp(): boolean;
  onInstallAvailable(listener: (available: boolean) => void): () => void;
  installApp(): Promise<boolean>;
  getUpdateStatus(): UpdateStatus;
  checkForUpdates(): Promise<UpdateStatus>;
  installUpdate(): Promise<UpdateStatus>;
  onUpdateStatus(listener: (status: UpdateStatus) => void): () => void;
  cacheAssets(urls: readonly string[]): Promise<boolean>;
  waitForLaunchFiles(): Promise<void>;
}

interface BrowserPwaOptions {
  /** Called whenever the OS launches or opens files in an installed PWA via window.launchQueue. */
  onLaunchFiles?: (files: File[], failed: string[]) => void;
  /** Override for tests; defaults to <meta name="veacom-sw" content="..."> in document.head. */
  swUrl?: string | null;
  /** Override for tests; defaults to window.location.reload(). */
  reload?: () => void;
}

const UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1000;
const SW_MESSAGE_TIMEOUT_MS = 15_000;

function makeStatus(phase: UpdateStatus['phase'], overrides: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    phase,
    currentVersion: 'web',
    message: '',
    canDownload: false,
    canInstall: false,
    sourceBuild: false,
    ...overrides,
  };
}

function defaultSwUrl(): string | null {
  if (typeof document === 'undefined') return null;
  const meta = document.querySelector('meta[name="veacom-sw"]');
  const content = meta?.getAttribute('content')?.trim();
  return content || null;
}

function isStandaloneDisplay(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(display-mode: standalone)').matches;
}

/** Same-origin app resource pathnames already fetched by this window (e.g. active locale and threaded Wasm). */
export function loadedPageResources(): string[] {
  if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function' || typeof location === 'undefined') {
    return [];
  }
  const found = new Set<string>();
  for (const entry of performance.getEntriesByType('resource')) {
    try {
      const url = new URL(entry.name, location.href);
      if (url.origin !== location.origin || url.search || url.pathname === '/assets/sw.js') continue;
      if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/fonts/') || url.pathname.startsWith('/icons/') || url.pathname === '/manifest.webmanifest') {
        found.add(url.pathname);
      }
    } catch { /* Ignore non-URL performance entries. */ }
  }
  return [...found];
}

function sendWorkerMessage<T>(worker: ServiceWorker, message: unknown): Promise<T | null> {
  return new Promise(resolve => {
    const channel = new MessageChannel();
    let done = false;
    const finish = (value: T | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      channel.port1.onmessage = null;
      channel.port1.close();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), SW_MESSAGE_TIMEOUT_MS);
    channel.port1.onmessage = (event: MessageEvent<T>) => finish(event.data ?? null);
    try {
      worker.postMessage(message, [channel.port2]);
    } catch {
      finish(null);
    }
  });
}

export function createBrowserPwa(options: BrowserPwaOptions = {}): BrowserPwa {
  const reload = options.reload ?? (() => { window.location.reload(); });
  const swUrl = options.swUrl !== undefined ? options.swUrl : defaultSwUrl();
  let offlineReady = false;
  let persistRequested = false;
  let reloading = false;
  let lastCheckAt = Date.now();
  let updateStatus: UpdateStatus = makeStatus('idle');
  let registration: ServiceWorkerRegistration | null = null;
  let deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
  const requiredAssets = new Set<string>();
  const offlineListeners = new Set<(ready: boolean) => void>();
  const installListeners = new Set<(available: boolean) => void>();
  const updateListeners = new Set<(status: UpdateStatus) => void>();
  const pendingLaunchReads = new Set<Promise<void>>();

  // Only request persistent storage when installed as a standalone PWA or immediately after an explicit install
  // gesture; calling persist() automatically in a regular tab triggers an unsolicited prompt in Firefox
  // (https://web.dev/articles/persistent-storage).
  const requestPersist = () => {
    if (persistRequested) return;
    persistRequested = true;
    const storage = (navigator as { storage?: { persist?: () => Promise<boolean> } }).storage;
    if (typeof storage?.persist === 'function') {
      // Persistence is a best-effort browser hint; failure leaves Cache Storage working normally.
      void storage.persist().catch(() => {});
    }
  };

  const publishOffline = (next: boolean) => {
    if (next === offlineReady) return;
    offlineReady = next;
    for (const listener of [...offlineListeners]) listener(offlineReady);
    if (offlineReady && isStandaloneDisplay()) requestPersist();
  };

  const publishInstallAvailable = (available: boolean) => {
    for (const listener of [...installListeners]) listener(available);
  };

  const publishUpdate = (next: UpdateStatus) => {
    updateStatus = next;
    for (const listener of [...updateListeners]) listener({ ...updateStatus });
  };

  const markUpdateWaiting = () => {
    publishUpdate(makeStatus('ready', {
      message: t('notice.browserUpdateReady'),
      canInstall: true,
    }));
  };

  const watchInstalling = (worker: ServiceWorker | null, container: ServiceWorkerContainer) => {
    if (!worker) return;
    worker.addEventListener('statechange', () => {
      if (worker.state === 'installed' && container.controller) markUpdateWaiting();
    });
  };

  // Capture Chrome/Edge's deferred install prompt so HelpDialog can offer a quiet Install app action
  // without interrupting the clinical workspace (https://web.dev/articles/promote-install).
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('beforeinstallprompt', event => {
      const promptEvent = event as BeforeInstallPromptEvent;
      if (typeof promptEvent.prompt !== 'function') return;
      promptEvent.preventDefault();
      deferredInstallPrompt = promptEvent;
      publishInstallAvailable(true);
    });
    window.addEventListener('appinstalled', () => {
      deferredInstallPrompt = null;
      publishInstallAvailable(false);
      requestPersist();
    });
  }

  // Register window.launchQueue immediately so OS file launches before mount are never missed.
  const queue = (typeof window !== 'undefined' ? (window as { launchQueue?: LaunchQueue }).launchQueue : undefined);
  if (queue && typeof queue.setConsumer === 'function' && options.onLaunchFiles) {
    const deliver = options.onLaunchFiles;
    queue.setConsumer((params: LaunchParams) => {
      const handles = (params.files ?? []).filter(handle => handle.kind === 'file');
      if (!handles.length) return;
      const read = Promise.allSettled(handles.map(handle => handle.getFile())).then(results => {
        const files: File[] = [];
        const failed: string[] = [];
        for (let i = 0; i < results.length; i++) {
          const result = results[i];
          if (result.status === 'fulfilled') files.push(result.value);
          else failed.push(handles[i].name || `file ${i + 1}`);
        }
        if (files.length || failed.length) deliver(files, failed);
      }).finally(() => {
        pendingLaunchReads.delete(read);
      });
      pendingLaunchReads.add(read);
    });
  }

  let readyWorkerPromise: Promise<ServiceWorker | null> | null = null;
  let visibilityWatched = false;
  const swContainer = typeof navigator !== 'undefined' && 'serviceWorker' in navigator ? navigator.serviceWorker : null;

  function ensureRegistered(): Promise<ServiceWorker | null> {
    if (!swUrl || !swContainer) return Promise.resolve(null);
    if (readyWorkerPromise) return readyWorkerPromise;
    const container = swContainer;
    readyWorkerPromise = (async () => {
      try {
        const reg = await container.register(swUrl, { scope: './' });
        registration = reg;
        if (reg.waiting && container.controller) markUpdateWaiting();
        watchInstalling(reg.installing, container);
        reg.addEventListener('updatefound', () => watchInstalling(reg.installing, container));
        if (!visibilityWatched && typeof document !== 'undefined') {
          visibilityWatched = true;
          document.addEventListener('visibilitychange', () => {
            if (document.visibilityState !== 'visible' || !navigator.onLine) return;
            if (Date.now() - lastCheckAt < UPDATE_CHECK_INTERVAL_MS) return;
            lastCheckAt = Date.now();
            // Background update checks are retried on the next navigation or focus.
            void reg.update().catch(() => {});
          });
        }
        const activeReg = await container.ready;
        return activeReg.active ?? reg.active ?? null;
      } catch {
        // Service Worker unavailable or blocked by browser settings: the viewer still runs online without offline cache.
        readyWorkerPromise = null;
        return null;
      }
    })();
    return readyWorkerPromise;
  }

  // On repeat visits, register right away so a waiting update surfaces immediately. On a first visit, wait until
  // cacheAssets() runs after the imaging engine initializes so precaching never competes with initial Wasm startup.
  if (swUrl && swContainer?.controller) {
    void ensureRegistered();
  }

  async function verifyOfflineStatus(worker: ServiceWorker): Promise<boolean> {
    const status = await sendWorkerMessage<{ ready?: boolean }>(worker, {
      type: 'status',
      required: [...requiredAssets],
    });
    const ready = Boolean(status?.ready);
    publishOffline(ready);
    return ready;
  }

  return {
    isOfflineReady: () => offlineReady,
    onOfflineReady(listener) {
      offlineListeners.add(listener);
      return () => { offlineListeners.delete(listener); };
    },
    canInstallApp: () => deferredInstallPrompt !== null && !isStandaloneDisplay(),
    onInstallAvailable(listener) {
      installListeners.add(listener);
      return () => { installListeners.delete(listener); };
    },
    async installApp() {
      const prompt = deferredInstallPrompt;
      if (!prompt) return false;
      deferredInstallPrompt = null;
      publishInstallAvailable(false);
      try {
        await prompt.prompt();
        const choice = await prompt.userChoice;
        if (choice.outcome === 'accepted') {
          requestPersist();
          return true;
        }
        return false;
      } catch {
        // Browser cancelled or rejected the install dialog; leave the workspace unaffected.
        return false;
      }
    },
    getUpdateStatus: () => ({ ...updateStatus }),
    async checkForUpdates() {
      if (!registration) await ensureRegistered();
      if (!registration) return { ...updateStatus };
      lastCheckAt = Date.now();
      publishUpdate(makeStatus('checking'));
      try {
        await registration.update();
        if (registration.waiting && swContainer?.controller) {
          markUpdateWaiting();
        } else {
          publishUpdate(makeStatus('up-to-date'));
        }
      } catch {
        publishUpdate(makeStatus('unavailable'));
      }
      return { ...updateStatus };
    },
    async installUpdate() {
      const waiting = registration?.waiting;
      if (!waiting || !swContainer) return { ...updateStatus };
      publishUpdate(makeStatus('installing'));
      swContainer.addEventListener('controllerchange', () => {
        if (reloading) return;
        reloading = true;
        reload();
      }, { once: true });
      waiting.postMessage({ type: 'skip-waiting' });
      return { ...updateStatus };
    },
    onUpdateStatus(listener) {
      updateListeners.add(listener);
      return () => { updateListeners.delete(listener); };
    },
    async cacheAssets(urls) {
      const next: string[] = [];
      for (const raw of urls) {
        if (typeof raw !== 'string' || !raw) continue;
        try {
          const parsed = new URL(raw, typeof location !== 'undefined' ? location.href : 'https://viewer.veacom.app/');
          if (typeof location !== 'undefined' && parsed.origin !== location.origin) continue;
          if (parsed.search) continue;
          const pathname = parsed.pathname === '/index.html' ? '/' : parsed.pathname;
          requiredAssets.add(pathname);
          next.push(pathname);
        } catch { /* Ignore invalid URLs. */ }
      }
      const worker = await ensureRegistered();
      if (!worker) return false;
      if (next.length) {
        const result = await sendWorkerMessage<{ ok?: boolean }>(worker, { type: 'cache-urls', urls: next });
        if (!result?.ok) {
          publishOffline(false);
          return false;
        }
      }
      return verifyOfflineStatus(worker);
    },
    async waitForLaunchFiles() {
      while (pendingLaunchReads.size > 0) {
        await Promise.all([...pendingLaunchReads]);
      }
    },
  };
}
