// The research inner-ear model's first download from the 3D view (src/ui/innerEar3d.ts): Cancel stops it where it runs,
// and a download that failed says why in the reader's language.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { errorMessage, getLocale, LocalizedError, setLocale } from '../src/i18n';
import type { Volume } from '../src/model';
import { downloadFailure, findEars, runInnerEar } from '../src/ui/innerEar3d';
import { cancelCochleaModel, cochleaModel } from '../src/web/cochleaModel';
import { createSiteModel } from '../src/web/siteModel';
import { restoreGlobals, stubGlobal, waitFor } from './support';

const require = createRequire(import.meta.url);
const { createCochleaModel, registerCochleaModel } = require('../electron/cochlea-model.cjs') as {
  createCochleaModel: (options: object) => { get: (part: string) => Promise<Buffer>; cancel: () => void };
  registerCochleaModel: (options: { handle: (channel: string, fn: (...args: never[]) => unknown) => void; userData: string }) => void;
};

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
const directories: string[] = [];
const realFetch = globalThis.fetch, modelFolder = process.env.VEACOM_COCHLEA_MODEL_DIR;
afterEach(async () => {
  restoreGlobals();
  globalThis.fetch = realFetch;
  if (modelFolder === undefined) delete process.env.VEACOM_COCHLEA_MODEL_DIR; else process.env.VEACOM_COCHLEA_MODEL_DIR = modelFolder;
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

const bytes = Buffer.from(Array.from({ length: 2048 }, (_, i) => (i * 13 + 5) % 256));
const entry = { file: 'f0s0_loc.onnx', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
const files = { loc: entry, fine: { ...entry, file: 'f0s0_fine.onnx' }, head: { ...entry, file: 'ear_finder.onnx' } };
/** A download that never answers and ends only when it is stopped, as a slow first download does. */
const hanging = () => mock.fn<Fetch>((_url, init) => new Promise((_resolve, reject) => {
  init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
}));
/** A CT as far as the first download reads it: the graphs are fetched before any voxel is touched. */
const ct = { series: { modality: 'CT', valueUnit: 'HU' } } as unknown as Volume;

/** The desktop's model store behind the page's bridge, as preload.cjs hands it over. */
async function desktop(fetchImpl: Fetch) {
  const userData = await mkdtemp(path.join(tmpdir(), 'veacom-inner-ear-download-'));
  directories.push(userData);
  const model = createCochleaModel({ userData, folder: '', files, fetchImpl });
  const cancel = mock.fn(async () => model.cancel());
  stubGlobal('window', { veacom: { cochleaModel: (part: string) => model.get(part), cancelCochleaModel: cancel } });
  return { model, cancel };
}
const failure = (error: unknown) => {
  assert.ok(error instanceof LocalizedError);
  return [error.messageKey, error.messageParams];
};

describe('Cancel during the inner-ear model\'s first download', () => {
  it('stops the main process\'s download and ends as a cancel, for the model and for the ear finder', async () => {
    const fetchImpl = hanging(), { cancel } = await desktop(fetchImpl);
    const first = new AbortController(), run = runInnerEar(ct, { signal: first.signal });
    await waitFor(() => assert.equal(fetchImpl.mock.callCount(), 2));
    first.abort();
    await assert.rejects(run, { name: 'AbortError' });
    assert.equal(cancel.mock.callCount(), 1);
    assert.ok(fetchImpl.mock.calls.every(call => call.arguments[1]?.signal?.aborted), 'Both graphs\' downloads were stopped.');

    const second = new AbortController(), find = findEars(ct, { signal: second.signal });
    await waitFor(() => assert.equal(fetchImpl.mock.callCount(), 3));
    second.abort();
    await assert.rejects(find, { name: 'AbortError' });
    assert.equal(cancel.mock.callCount(), 2);

    // The next press starts a download of its own; it does not join a stopped one.
    const third = new AbortController(), again = runInnerEar(ct, { signal: third.signal });
    await waitFor(() => assert.equal(fetchImpl.mock.callCount(), 5));
    third.abort();
    await assert.rejects(again, { name: 'AbortError' });
  });

  it('asks for nothing when the run was cancelled before it began', async () => {
    const fetchImpl = hanging(), { cancel } = await desktop(fetchImpl);
    await assert.rejects(runInnerEar(ct, { signal: AbortSignal.abort() }), { name: 'AbortError' });
    assert.equal(fetchImpl.mock.callCount(), 0);
    assert.equal(cancel.mock.callCount(), 0);
  });

  it('is a channel of the main process beside the download\'s', async () => {
    const userData = await mkdtemp(path.join(tmpdir(), 'veacom-inner-ear-download-'));
    directories.push(userData);
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    // A developer's own model folder would answer without a download; this test is about the download.
    delete process.env.VEACOM_COCHLEA_MODEL_DIR;
    registerCochleaModel({ handle: (channel, fn) => { handlers.set(channel, fn as (...args: unknown[]) => unknown); }, userData });
    assert.deepEqual([...handlers.keys()], ['cochlea:model', 'cochlea:cancel']);
    const fetchImpl = hanging();
    globalThis.fetch = fetchImpl as unknown as typeof fetch;
    const pending = handlers.get('cochlea:model')!('loc') as Promise<Buffer>;
    await waitFor(() => assert.equal(fetchImpl.mock.callCount(), 1));
    handlers.get('cochlea:cancel')!();
    await assert.rejects(pending, /aborted/);
  });

  it('stops the browser version\'s download', async () => {
    const fetchImpl = hanging(), base = 'https://viewer.example/';
    const pending = cochleaModel('loc', { fetchImpl: fetchImpl as unknown as typeof fetch, store: undefined, base });
    await waitFor(() => assert.equal(fetchImpl.mock.callCount(), 1));
    cancelCochleaModel();
    await assert.rejects(pending, /aborted/);
  });
});

describe('an inner-ear model download that failed', () => {
  const longer = Buffer.concat([bytes, Buffer.from([1])]), forged = Buffer.alloc(bytes.length, 7);
  const offline = async (): Promise<Response> => { throw new TypeError('fetch failed'); };
  const answers: Array<[string, Fetch, unknown[]]> = [
    ['other bytes of the right size', async () => new Response(new Uint8Array(forged)), ['innerEar.download.mismatch', undefined]],
    ['a file past its size', async () => new Response(new Uint8Array(longer)), ['innerEar.download.mismatch', undefined]],
    ['a file short of its size', async () => new Response(new Uint8Array(bytes.subarray(1))), ['innerEar.download.mismatch', undefined]],
    ['a site without the file', async () => new Response('Not found', { status: 404 }), ['innerEar.download.notServed', { status: '404' }]],
    ['no connection', offline, ['innerEar.download.connection', undefined]],
  ];

  it('names the reason the desktop\'s main process gave', async () => {
    const redirect: Fetch = async () => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example/' } });
    for (const [what, fetchImpl, expected] of [...answers, ['a redirect', redirect, ['innerEar.download.redirected', undefined]] as const]) {
      const { model } = await desktop(fetchImpl);
      assert.deepEqual(failure(downloadFailure(await model.get('loc').then(() => assert.fail(what), error => error))), expected, what);
    }
  });

  it('names the reason the browser version\'s own download gave', async () => {
    const model = createSiteModel({ files }, 'veacom-test-model');
    for (const [what, fetchImpl, expected] of answers) {
      const failed = await model.get('loc', undefined, { fetchImpl: fetchImpl as unknown as typeof fetch, store: undefined, base: 'https://viewer.example/' })
        .then(() => assert.fail(what), error => error);
      assert.deepEqual(failure(downloadFailure(failed)), expected, what);
    }
  });

  it('shows it in the reader\'s language, with none of the main process\'s English', async () => {
    const before = getLocale();
    try {
      await desktop(async () => new Response('Not found', { status: 404 }));
      const signal = new AbortController().signal;
      const english = await runInnerEar(ct, { signal }).then(() => assert.fail(), error => error);
      assert.equal((english as LocalizedError).messageKey, 'innerEar.noModel');
      assert.equal(errorMessage(english), 'The research inner-ear model could not be downloaded from viewer.veacom.app: the site answered HTTP 404 and did not send the file.');
      setLocale('tr');
      const turkish = await findEars(ct, { signal }).then(() => assert.fail(), error => error);
      assert.equal((turkish as LocalizedError).messageKey, 'innerEar.noFinder');
      assert.equal(errorMessage(turkish), 'Araştırma kulak bulucusu viewer.veacom.app adresinden indirilemedi: site HTTP 404 yanıtı verdi ve dosyayı göndermedi.');
    } finally { setLocale(before); }
  });
});
