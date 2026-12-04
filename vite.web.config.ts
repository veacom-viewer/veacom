import { createHash } from 'node:crypto';
import path from 'node:path';
import { build, defineConfig, type Plugin } from 'vite';
import { onnxRuntime, reactCompiler } from './vite.config';

/** Load each browser language chunk on demand so first-time visitors download only the active locale. */
function lazyBrowserLocales(): Plugin {
  const desktop = path.resolve(import.meta.dirname, 'src/i18n/dictionaries.ts').replaceAll('\\', '/');
  const web = path.resolve(import.meta.dirname, 'src/i18n/dictionaries.web.ts');
  return {
    name: 'veacom-web-locales',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (source !== './dictionaries' && !source.endsWith('/i18n/dictionaries')) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (resolved?.id.replaceAll('\\', '/') === desktop) return web;
      return null;
    },
  };
}

/** Install the drop listener before the parser creates the page body, while the reader bundle is still loading. */
function captureDropsBeforeTheReader(): Plugin {
  let filename: string;
  return {
    name: 'capture-file-drops',
    apply: 'build',
    async buildStart() {
      const built = await build({
        configFile: false, publicDir: false, logLevel: 'warn',
        build: { write: false, target: 'es2022', lib: { entry: 'src/web/startupDrop.ts', formats: ['iife'], name: 'veacomStartupDrop' } },
      });
      const output = Array.isArray(built) ? built[0] : built;
      if (!('output' in output) || output.output[0]?.type !== 'chunk') throw new Error('The browser drop listener did not build.');
      const source = output.output[0].code;
      const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
      filename = 'assets/startup-drop-' + hash + '.js';
      this.emitFile({ type: 'asset', fileName: filename, source });
    },
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        const tags: { tag: string; attrs: Record<string, string | boolean>; injectTo: 'head' | 'head-prepend' }[] = [
          { tag: 'script', attrs: { src: './' + filename }, injectTo: 'head-prepend' },
        ];
        const bundle = ctx.bundle;
        if (bundle) {
          const seen = new Set<string>();
          for (const match of html.matchAll(/href="\.\/([^"]+)"/g)) seen.add(match[1]);
          const mainChunk = Object.values(bundle).find(
            item => item.type === 'chunk' && item.facadeModuleId?.replaceAll('\\', '/').endsWith('/src/main.tsx'),
          );
          if (mainChunk?.type === 'chunk') {
            const queue = [mainChunk.fileName];
            while (queue.length) {
              const file = queue.shift()!;
              if (seen.has(file)) continue;
              seen.add(file);
              tags.push({ tag: 'link', attrs: { rel: 'modulepreload', crossorigin: true, href: './' + file }, injectTo: 'head' });
              const chunk = bundle[file];
              if (chunk?.type === 'chunk') {
                for (const imp of chunk.imports) queue.push(imp);
                const cssFiles = (chunk as { viteMetadata?: { importedCss?: Set<string> } }).viteMetadata?.importedCss;
                if (cssFiles) {
                  for (const css of cssFiles) {
                    if (!seen.has(css)) {
                      seen.add(css);
                      tags.push({ tag: 'link', attrs: { rel: 'stylesheet', crossorigin: true, href: './' + css }, injectTo: 'head' });
                    }
                  }
                }
              }
            }
          }
        }
        return tags;
      },
    },
  };
}

// The browser build (viewer.veacom.app): web.html runs the same application with its engine in a Web Worker
// (src/web), compiled to WebAssembly by web/build.ps1 first. Built apart from the desktop's pages, so neither
// carries the other's code: `pnpm run build:browser`, then web/site/prepare.mjs makes the site's files.
export default defineConfig({
  plugins: [lazyBrowserLocales(), reactCompiler(), captureDropsBeforeTheReader()],
  resolve: { alias: [onnxRuntime] },
  base: './', server: { host: '127.0.0.1', port: 5174, strictPort: true },
  // The bundled packages' licences go with the site, as the desktop build's go with the app (Help links to them).
  build: { outDir: 'dist-web', target: 'es2022', license: { fileName: 'THIRD_PARTY_JAVASCRIPT_LICENSES.md' }, modulePreload: { polyfill: false },
    rolldownOptions: { input: { web: 'web.html' } } },
  // The engine Worker loads one of two engine builds when it starts: module Workers allow that.
  worker: { format: 'es' },
});
