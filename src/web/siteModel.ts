// A model's files in the browser build: the landmark model (docs/landmark-model.md) and the research inner-ear model
// (docs/cochlear-view.md). This site hands them out under models/, from the Hugging Face repository and revision each
// manifest pins (web/site/worker.js), so the page connects only to its own site.
// - Each file is checked against its size and SHA-256 before Cache Storage keeps it, so a later visit downloads nothing.
// - The files of an earlier model are dropped from its cache.
// - No Subresource Integrity: with it, fetch() gives nothing until the whole file has arrived, so the download could show
//   no progress.

/** A manifest in electron/: each file's name, size and SHA-256 by its part. */
export interface SiteModelManifest { files: Record<string, { file: string; bytes: number; sha256: string }> }
export interface SiteModelOptions { fetchImpl?: typeof fetch; store?: CacheStorage; base?: string }

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');

/** The model's files from this site, kept in the Cache Storage `cacheName`, and a Cancel for the downloads under way. */
export function createSiteModel<M extends SiteModelManifest>(manifest: M, cacheName: string) {
  let controller = new AbortController();
  async function get(part: keyof M['files'] & string, onProgress?: (received: number) => void,
    { fetchImpl = fetch, store = globalThis.caches as CacheStorage | undefined, base = location.href }: SiteModelOptions = {}): Promise<ArrayBuffer> {
    if (!Object.hasOwn(manifest.files, part)) throw new Error('Unknown model file.');
    // Cancel stops the request it was pressed for, also while the cache is still being read.
    const signal = controller.signal;
    const entry = manifest.files[part], url = new URL(`models/${entry.file}`, base).href;
    const wanted = new Set(Object.values(manifest.files).map(file => new URL(`models/${file.file}`, base).href));
    // Cache Storage exists only in a secure context, and a browser may refuse it (private windows): then it downloads.
    const cache = await store?.open(cacheName).catch(() => undefined);
    if (cache) for (const request of await cache.keys()) if (!wanted.has(request.url)) await cache.delete(request);
    const hit = await cache?.match(url);
    if (hit) {
      const bytes = await hit.arrayBuffer();
      if (bytes.byteLength === entry.bytes && hex(await crypto.subtle.digest('SHA-256', bytes)) === entry.sha256) return bytes;
      await cache!.delete(url);
    }
    signal.throwIfAborted();
    const response = await fetchImpl(url, { credentials: 'same-origin', cache: 'no-store', signal });
    if (!response.ok || !response.body) throw new Error(`The model file was not served (HTTP ${response.status}).`);
    const bytes = new Uint8Array(entry.bytes), reader = response.body.getReader();
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (received + value.length > entry.bytes) { await reader.cancel(); throw new Error('The model file is larger than expected.'); }
      bytes.set(value, received); received += value.length;
      onProgress?.(received);
    }
    if (received !== entry.bytes) throw new Error('The model file is incomplete.');
    if (hex(await crypto.subtle.digest('SHA-256', bytes)) !== entry.sha256) throw new Error('checksum');
    // A cache that refuses the file (its quota, private browsing) costs only a download next time: the checked bytes are used now.
    await cache?.put(url, new Response(bytes.slice(0), { headers: { 'Content-Type': 'application/octet-stream' } })).catch(() => {});
    return bytes.buffer;
  }
  /** Stops the downloads under way; the next request starts again. */
  const cancel = () => { controller.abort(); controller = new AbortController(); };
  return { get, cancel };
}
