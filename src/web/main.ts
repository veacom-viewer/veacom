// The browser build's entry (web.html): the page's Trusted Types policy first, then the bridge to the engine Worker,
// then the active locale dictionary, then the same application the desktop window runs. Vite preloads the reader chunk
// and stylesheet in web.html.
import { installTrustedTypes } from './trusted-types';
import { createWebBridge } from './bridge';
import { ensureLocale, getLocale, isLocale, setLocale, type Locale } from '../i18n';

installTrustedTypes();
const bridge = createWebBridge();
window.veacom = bridge;

async function loadStartupLocale(preferred: Locale): Promise<Locale | null> {
  if (await ensureLocale(preferred)) return preferred;
  await new Promise(resolve => setTimeout(resolve, 250));
  if (await ensureLocale(preferred)) return preferred;
  const fallback: Locale = preferred === 'tr' ? 'en' : 'tr';
  if (await ensureLocale(fallback)) return fallback;
  return null;
}

function showStartupError(locale: Locale): void {
  const root = document.getElementById('root');
  if (!root) return;
  const main = document.createElement('main');
  main.className = 'fatal-error';
  const heading = document.createElement('h1');
  heading.textContent = locale === 'tr' ? 'VEAcom açılamadı' : 'VEAcom could not start';
  const message = document.createElement('p');
  message.textContent = locale === 'tr'
    ? 'Arayüz dil dosyası yüklenemedi. İnternet bağlantınızı kontrol edip sayfayı yeniden yükleyin.'
    : 'The interface language file could not be loaded. Check your connection and reload the page.';
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = locale === 'tr' ? 'Yeniden yükle' : 'Reload';
  button.addEventListener('click', () => { location.reload(); });
  main.append(heading, message, button);
  root.replaceChildren(main);
}

const preferred = isLocale(bridge.locale) ? bridge.locale : getLocale();
const loaded = await loadStartupLocale(preferred);
if (!loaded) {
  showStartupError(preferred);
} else {
  setLocale(loaded);
  await import('../main');
}
