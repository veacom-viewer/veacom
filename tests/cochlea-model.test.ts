import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import manifest from '../electron/cochlea-model.json';
import finder from '../electron/ear-finder-model.json';
import { cochleaModel } from '../src/web/cochleaModel';

const require = createRequire(import.meta.url);
const { FILES, createCochleaModel } = require('../electron/cochlea-model.cjs');
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))); });

describe('the research inner-ear model on the desktop', () => {
  async function setup() {
    const userData = await mkdtemp(path.join(tmpdir(), 'veacom-cochlea-model-')), folder = await mkdtemp(path.join(tmpdir(), 'veacom-cochlea-dev-'));
    directories.push(userData, folder);
    const bytes = Buffer.from(Array.from({ length: 2048 }, (_, i) => (i * 13 + 5) % 256));
    const entry = { file: 'f0s0_loc.onnx', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    return { userData, folder, bytes, files: { loc: entry, fine: { ...entry, file: 'f0s0_fine.onnx' } } };
  }

  it('pins the two graphs of f0s0 and the ear finder as exported', () => {
    assert.deepEqual(Object.keys(FILES), ['loc', 'fine', 'head']);
    assert.equal(FILES.loc.sha256, '77c753eb13d27c8be589a3a83d999e3da4b21a2776ed771faf7bc0ac93ad914d');
    assert.equal(FILES.fine.sha256, 'f4694215585875ca0d584a27b2f0f46795dfbb4b4afdd8d8b0e536539cac04aa');
    assert.equal(FILES.head.sha256, '4c214a47dd09aa02b0d75cf17f30ff615366acfc3c0ff20c1b14ff13fb46ed0e');
  });

  it('reads a graph from userData or the development folder only when its size and SHA-256 match', async () => {
    const { userData, folder, bytes, files } = await setup();
    // Offline: what is not on the computer cannot be had.
    const offline = async () => { throw new Error('offline'); };
    const model = createCochleaModel({ userData, folder, files, fetchImpl: offline });
    await assert.rejects(model.get('loc'), /offline/);
    await writeFile(path.join(folder, 'f0s0_loc.onnx'), Buffer.concat([bytes, Buffer.from([1])]));
    await assert.rejects(model.get('loc'), /offline/, 'A file of another size is not the model.');
    await writeFile(path.join(folder, 'f0s0_loc.onnx'), bytes.map(byte => byte ^ 1));
    await assert.rejects(model.get('loc'), /offline/, 'A file with another hash is not the model.');
    await writeFile(path.join(folder, 'f0s0_loc.onnx'), bytes);
    assert.deepEqual(await model.get('loc'), bytes);
    await mkdir(path.join(userData, 'cochlea-model'));
    await writeFile(path.join(userData, 'cochlea-model', `${files.loc.sha256}.onnx`), bytes);
    assert.deepEqual(await createCochleaModel({ userData, folder: undefined, files, fetchImpl: offline }).get('loc'), bytes, 'A kept file needs no development folder.');
    for (const part of ['other', '../loc', 7]) await assert.rejects(model.get(part), /Unknown model file/);
  });

  it('downloads a graph from the site the first time, then keeps it', async () => {
    const { userData, bytes, files } = await setup();
    const fetchImpl = mock.fn(async (_input: string, _init?: RequestInit) => new Response(new Uint8Array(bytes)));
    const model = createCochleaModel({ userData, folder: undefined, files, fetchImpl });
    assert.deepEqual(Buffer.from(await model.get('loc')), bytes);
    assert.equal(fetchImpl.mock.calls[0].arguments[0], 'https://viewer.veacom.app/models/f0s0_loc.onnx');
    assert.deepEqual(await readdir(path.join(userData, 'cochlea-model')), [`${files.loc.sha256}.onnx`]);
    assert.deepEqual(Buffer.from(await model.get('loc')), bytes);
    assert.equal(fetchImpl.mock.callCount(), 1, 'The kept file needs no download.');
  });
});

describe('the research inner-ear model in the browser', () => {
  it('reads each graph from the site\'s models/, checks it, and keeps it in a cache of its own', async () => {
    const bytes = Buffer.from(Array.from({ length: 1024 }, (_, i) => (i * 7 + 3) % 256));
    const entry = { file: 'f0s0_loc.onnx', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    const original = { ...manifest.files.loc }, originalFinder = { ...finder.files.head };
    Object.assign(manifest.files.loc, entry);
    Object.assign(finder.files.head, { ...entry, file: 'ear_finder.onnx' });
    try {
      const entries = new Map<string, Response>(), opened: string[] = [];
      const cache = {
        keys: async () => [...entries.keys()].map(url => new Request(url)),
        match: async (url: string) => entries.get(url)?.clone(),
        put: async (url: string, response: Response) => { entries.set(url, response); },
        delete: async (request: string | Request) => entries.delete(typeof request === 'string' ? request : request.url),
      };
      const store = { open: async (name: string) => { opened.push(name); return cache; } } as unknown as CacheStorage;
      const fetchImpl = mock.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response(new Uint8Array(bytes)));
      const base = 'https://viewer.example/';
      assert.deepEqual(Buffer.from(await cochleaModel('loc', { fetchImpl, store, base })), bytes);
      assert.equal(fetchImpl.mock.calls[0].arguments[0], `${base}models/f0s0_loc.onnx`);
      assert.deepEqual(opened, ['veacom-cochlea-model']);
      assert.deepEqual([...entries.keys()], [`${base}models/f0s0_loc.onnx`]);
      // The ear finder shares the cache, and neither model's file drops the other's.
      assert.deepEqual(Buffer.from(await cochleaModel('head', { fetchImpl, store, base })), bytes);
      assert.deepEqual([...entries.keys()], [`${base}models/f0s0_loc.onnx`, `${base}models/ear_finder.onnx`]);
      await cochleaModel('loc', { fetchImpl, store, base });
      assert.equal(fetchImpl.mock.callCount(), 2, 'Both files stay kept.');
      const forged = mock.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response(new Uint8Array(bytes.length)));
      await assert.rejects(cochleaModel('loc', { fetchImpl: forged, store: undefined, base }), /checksum/);
    } finally { Object.assign(manifest.files.loc, original); Object.assign(finder.files.head, originalFinder); }
  });
});
