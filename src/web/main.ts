// The browser build's entry (web.html): the page's Trusted Types policy first, then the bridge to the engine Worker,
// then the same application the desktop window runs. Vite preloads the reader chunk and stylesheet in web.html.
import { installTrustedTypes } from './trusted-types';
import { createWebBridge } from './bridge';

installTrustedTypes();
window.veacom = createWebBridge();
await import('../main');
