import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, it, mock } from 'node:test';
import innerEar from '../electron/cochlea-model.json';
import earFinder from '../electron/ear-finder-model.json';
import landmarks from '../electron/landmark-model.json';

const require = createRequire(import.meta.url);
/** The site's Worker (plain JavaScript, deployed by wrangler), as the tests call it. */
type SiteWorker = { fetch: (request: Request, env: { ASSETS: { fetch: (request: Request) => Promise<Response> } }, context?: { waitUntil: (promise: Promise<unknown>) => void }) => Promise<Response> };
const workerModule = '../web/site/worker.js';
const site = (await import(workerModule) as { default: SiteWorker }).default;
const { createModelStore, modelUrl } = require('../electron/model-files.cjs') as {
  createModelStore: (options: object) => { get: (part: string) => Promise<Buffer>; cancel: () => void };
  modelUrl: (entry: { file: string }) => string;
};

const folders: string[] = [];
const realFetch = globalThis.fetch;
afterEach(async () => {
  globalThis.fetch = realFetch;
  await Promise.all(folders.splice(0).map(folder => rm(folder, { recursive: true, force: true })));
});

/** Synthetic bytes standing for a model file, with the manifest entry made for them. */
function file(name = 'synthetic.onnx', size = 2048) {
  const bytes = Buffer.from(Array.from({ length: size }, (_, i) => (i * 13 + 5) % 256));
  return { bytes, entry: { file: name, bytes: size, sha256: createHash('sha256').update(bytes).digest('hex') } };
}

describe('model files on the desktop (model-files.cjs)', () => {
  async function store(fetchImpl: (url: string, init: RequestInit) => Promise<Response>, entry = file().entry) {
    const folder = await mkdtemp(path.join(tmpdir(), 'veacom-model-files-'));
    folders.push(folder);
    return createModelStore({ folder, manifest: { files: { graph: entry } }, fetchImpl });
  }

  it('asks the site for the plain file name, without credentials and without following a redirect', async () => {
    const { bytes, entry } = file();
    const fetchImpl = mock.fn(async (_url: string, _init: RequestInit) => new Response(new Uint8Array(bytes)));
    assert.deepEqual(Buffer.from(await (await store(fetchImpl, entry)).get('graph')), bytes);
    const [url, init] = fetchImpl.mock.calls[0].arguments;
    assert.equal(url, 'https://viewer.veacom.app/models/synthetic.onnx');
    assert.deepEqual([init.redirect, init.credentials], ['manual', 'omit']);
  });

  it('refuses to be sent elsewhere, and a file served past its size', async () => {
    const { bytes, entry } = file();
    const redirected = await store(async () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/x.onnx' } }), entry);
    await assert.rejects(redirected.get('graph'), /sent elsewhere/);
    const longer = await store(async () => new Response(new Uint8Array([...bytes, 0])), entry);
    await assert.rejects(longer.get('graph'), /larger than expected/);
    const missing = await store(async () => new Response('gone', { status: 404 }), entry);
    await assert.rejects(missing.get('graph'), /HTTP 404/);
  });

  it('builds no address from a name that could reach another path', () => {
    for (const name of ['../secrets.onnx', 'a/b.onnx', '.hidden.onnx', 'model.bin', 'x.onnx?y=1', '']) {
      assert.throws(() => modelUrl({ file: name }), /Invalid model file name/, name);
    }
    assert.equal(modelUrl({ file: landmarks.files.stageA.file }), `https://viewer.veacom.app/models/${landmarks.files.stageA.file}`);
  });
});

describe('model files on the site (web/site/worker.js)', () => {
  const ask = (pathname: string, method = 'GET') => site.fetch(new Request(`https://viewer.veacom.app${pathname}`, { method }),
    { ASSETS: { fetch: async () => new Response('asset') } });

  it('hands out every manifest\'s files, each from the commit its manifest pins', async () => {
    const upstream = mock.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response('x'));
    globalThis.fetch = upstream;
    for (const manifest of [landmarks, innerEar, earFinder]) {
      // A branch name would hand out whatever is pushed to it next.
      assert.match(manifest.revision, /^[0-9a-f]{40}$/, `${manifest.name} pins a commit`);
      for (const entry of Object.values(manifest.files)) {
        assert.equal((await ask(`/models/${entry.file}`)).status, 200, entry.file);
        assert.equal(upstream.mock.calls.at(-1)?.arguments[0], `https://huggingface.co/${manifest.repository}/resolve/${manifest.revision}/${entry.file}`);
      }
    }
  });

  it('hands out a manifest file from its pinned Hugging Face revision, kept a year, under the site\'s headers', async () => {
    const { bytes } = file();
    const upstream = mock.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response(new Uint8Array(bytes), { headers: { 'Content-Length': String(bytes.length) } }));
    globalThis.fetch = upstream;
    const response = await ask(`/models/${landmarks.files.stageB.file}`);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    assert.equal(upstream.mock.calls[0].arguments[0], `https://huggingface.co/${landmarks.repository}/resolve/${landmarks.revision}/${landmarks.files.stageB.file}`);
    assert.equal(response.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
    assert.equal(response.headers.get('Cross-Origin-Resource-Policy'), 'same-origin');
    assert.match(response.headers.get('Content-Security-Policy') ?? '', /connect-src 'self'/);
  });

  it('fetches nothing for a name no manifest lists, answers HEAD without a body, and says when Hugging Face fails', async () => {
    const upstream = mock.fn(async () => new Response('x'));
    globalThis.fetch = upstream;
    for (const name of ['other.onnx', '..%2Fworker.js', `${landmarks.files.stageA.file}/x`]) assert.equal((await ask(`/models/${name}`)).status, 404, name);
    assert.equal(upstream.mock.callCount(), 0, 'Nothing was fetched for them.');
    const head = await ask(`/models/${landmarks.files.stageA.file}`, 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.body, null);
    globalThis.fetch = async () => new Response('busy', { status: 503 });
    const failed = await ask(`/models/${landmarks.files.stageA.file}`);
    assert.equal(failed.status, 502);
    assert.match(await failed.text(), /HTTP 503/);
    assert.equal((await ask(`/models/${landmarks.files.stageA.file}`, 'POST')).status, 405);
  });

  it('keeps a whole file in Cloudflare\'s cache under its own address and pinned revision, and nothing that failed', async () => {
    const { bytes } = file();
    const stored = new Map<string, Response>(), pending: Promise<unknown>[] = [];
    const cache = {
      match: async (request: Request) => stored.get(request.url)?.clone(),
      put: async (request: Request, response: Response) => { stored.set(request.url, new Response(await response.arrayBuffer(), { headers: response.headers })); },
    };
    Object.defineProperty(globalThis, 'caches', { value: { default: cache }, configurable: true, writable: true });
    try {
      const context = { waitUntil: (promise: Promise<unknown>) => { pending.push(promise); } };
      const askKept = (pathname: string) => site.fetch(new Request(`https://viewer.veacom.app${pathname}`), { ASSETS: { fetch: async () => new Response('asset') } }, context);
      globalThis.fetch = async () => new Response('busy', { status: 503 });
      assert.equal((await askKept(`/models/${landmarks.files.stageA.file}`)).status, 502);
      await Promise.all(pending);
      assert.equal(stored.size, 0, 'An error is not kept.');
      const upstream = mock.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        assert.equal(init?.cache, 'no-store', 'Hugging Face\'s answer itself is not cached: its redirect expires.');
        return new Response(new Uint8Array(bytes), { headers: { 'Content-Length': String(bytes.length) } });
      });
      globalThis.fetch = upstream;
      assert.deepEqual(Buffer.from(await (await askKept(`/models/${landmarks.files.stageA.file}`)).arrayBuffer()), bytes);
      await Promise.all(pending);
      // The revision is part of the key: the same name at a new revision is fetched again, not answered from the old one.
      assert.deepEqual([...stored.keys()], [`https://viewer.veacom.app/models/${landmarks.files.stageA.file}?revision=${landmarks.revision}`]);
      assert.deepEqual(Buffer.from(await (await askKept(`/models/${landmarks.files.stageA.file}`)).arrayBuffer()), bytes);
      assert.equal(upstream.mock.callCount(), 1, 'The kept file needs no second fetch.');
    } finally { delete (globalThis as { caches?: unknown }).caches; }
  });
});
