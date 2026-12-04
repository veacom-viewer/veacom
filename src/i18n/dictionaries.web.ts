// Lazy-loaded dictionaries for the browser build (aliased from ./dictionaries in vite.web.config.ts).
// Each language ships in its own chunk so first-time visitors download only the active locale.
export type Locale = 'tr' | 'en';
type Dictionary = Partial<Record<string, string>>;

export const dictionaries: Record<Locale, Dictionary> = { tr: {}, en: {} };
const loaded = new Set<Locale>();
const inflight = new Map<Locale, Promise<boolean>>();

export function hasLocale(locale: Locale): boolean {
  return loaded.has(locale);
}

export function loadLocale(locale: Locale): Promise<boolean> {
  if (loaded.has(locale)) return Promise.resolve(true);
  const existing = inflight.get(locale);
  if (existing) return existing;
  const pending = (locale === 'en'
    ? import('./en').then(module => { dictionaries.en = module.en; })
    : import('./tr').then(module => { dictionaries.tr = module.tr; }))
    .then(() => { loaded.add(locale); inflight.delete(locale); return true; })
    .catch(() => {
      // Offline or failed chunk fetch: keep the active loaded language and allow a retry once back online.
      inflight.delete(locale);
      return false;
    });
  inflight.set(locale, pending);
  return pending;
}
