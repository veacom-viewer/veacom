// Synchronous dictionaries for the desktop app and Node tests. The browser build aliases this module to
// dictionaries.web.ts so only the active language chunk downloads on first load.
import { en } from './en';
import { tr } from './tr';

export type Locale = 'tr' | 'en';
type Dictionary = Partial<Record<string, string>>;

export const dictionaries: Record<Locale, Dictionary> = { tr, en };

export function hasLocale(locale: Locale): boolean {
  return Object.keys(dictionaries[locale]).length > 0;
}

export async function loadLocale(_locale: Locale): Promise<boolean> {
  return true;
}
