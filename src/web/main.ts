// The browser build's entry (web.html): the page's Trusted Types policy first, then the bridge to the engine Worker,
// then the active locale dictionary, then the same application the desktop window runs. Vite preloads the reader chunk
// and stylesheet in web.html.
import { installTrustedTypes } from './trusted-types';
import { createWebBridge } from './bridge';
import { ensureLocale, getLocale, isLocale, setLocale } from '../i18n';

installTrustedTypes();
const bridge = createWebBridge();
window.veacom = bridge;
const activeLocale = isLocale(bridge.locale) ? bridge.locale : getLocale();
await ensureLocale(activeLocale);
setLocale(activeLocale);
await import('../main');
