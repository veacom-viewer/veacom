import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
const require = createRequire(import.meta.url);
const { createLabelFolder, studyEndpoint, PLAN_SUFFIX } = require('../electron/label-folder.cjs');
const { createServer } = require('../telemetry/study-intake/server.cjs');

const suffix = 'A2'.repeat(10);
const code = `ALIGN-IST01-R2-${suffix}`, other = `ALIGN-IST01-R9-${suffix}`, shortCode = 'STUDY-S1-R1';
const saved = (sop: string, points: unknown = [[200, 500]]) => JSON.stringify({ schema: 'veacom.deformity-plan', version: 1, software: { name: 'VEAcom', version: '0.1.0-beta.4', kernel: 1 },
  savedAt: '2026-01-01T00:00:00.000Z', coordinates: 'dicom-image-relative', film: { sopInstanceSha256: sop, frame: 1, columns: 400, rows: 1000, modality: 'DX' },
  calibration: { state: 'detector', mmPerPixel: [0.3, 0.3], marker: null }, active: 0,
  plans: [{ name: 'Bay Yilmaz sol diz', side: 'R', osteotomy: null, values: {},
    landmarks: [{ name: 'kneeCentre', points, confidence: 'manual', provenance: ['placed'], spacing: 'detector', side: 'R', software: '0.1.0-beta.4', suggestionShown: false }] }] });
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const step of cleanup.splice(0)) await step(); });

describe('sending a folder\'s plans to a study, from the desktop', () => {
  async function setup(endpointFor: (url: string) => string | null = url => url) {
    const root = await mkdtemp(path.join(tmpdir(), 'veacom-study-test-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    await writeFile(path.join(root, 'ahmet-yilmaz-1.dcm'), 'film'); await writeFile(path.join(root, 'ahmet-yilmaz-1.dcm' + PLAN_SUFFIX), saved('c'.repeat(64)));
    await writeFile(path.join(root, 'film-2.dcm'), 'film'); await writeFile(path.join(root, 'film-2.dcm' + PLAN_SUFFIX), saved('d'.repeat(64), [[1, 'x']]));
    await writeFile(path.join(root, 'film-3.dcm'), 'film');
    const stored: Array<{ name: string; body: string }> = [], names = new Set<string>();
    const server = createServer({ bucket: 'study-bucket', codeHashes: createHash('sha256').update(code).digest('hex'), getToken: async () => 'storage-token',
      fetchImpl: async (url: URL, options: RequestInit) => {
        const name = url.searchParams.get('name')!;
        if (names.has(name)) return new Response('{}', { status: 412 });
        names.add(name); stored.push({ name, body: String(options.body) });
        return new Response('{}', { status: 200 });
      } });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    cleanup.push(() => { server.closeAllConnections(); return new Promise(done => server.close(done)); });
    const endpoint = endpointFor(`http://127.0.0.1:${server.address().port}/v1/study/plans`);
    const labels = createLabelFolder({ dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [root] }) }, getWindow: () => null, authorize: async () => [], t: (key: string) => key, endpoint });
    return { labels, stored, folder: await labels.open(), root };
  }

  it('sends each saved plan rebuilt, once, and counts what could not go', async () => {
    const { labels, stored, folder } = await setup();
    assert.equal(folder.shares, true);
    assert.deepEqual(await labels.share(folder.token, code), { stored: 1, already: 0, refused: 1, failed: 0 });
    assert.equal(stored.length, 1);
    assert.match(stored[0].name, /^ALIGN\/IST01\/R2\/[0-9a-f]{16}-[0-9a-f]{32}\.json$/);
    const plan = JSON.parse(stored[0].body);
    assert.equal(plan.plans[0].name, ''); assert.notEqual(plan.film.sopInstanceSha256, 'c'.repeat(64));
    assert.doesNotMatch(stored[0].name + stored[0].body, new RegExp(`yilmaz|Yilmaz|\\.dcm|${suffix}`), 'No file name, plan name or code reaches storage.');
    assert.deepEqual(await labels.share(folder.token, code), { stored: 0, already: 1, refused: 1, failed: 0 }, 'A second press stores nothing twice.');
  });

  it('stops at a code the study does not know, and says so', async () => {
    const { labels, stored, folder } = await setup();
    assert.deepEqual(await labels.share(folder.token, other), { stored: 0, already: 0, refused: 0, failed: 0, rejected: true });
    assert.deepEqual(await labels.share(folder.token, shortCode), { stored: 0, already: 0, refused: 0, failed: 0, rejected: true });
    assert.equal(stored.length, 0);
  });

  it('counts plans that did not go when the service cannot be reached', async () => {
    const { labels, folder } = await setup(() => 'http://127.0.0.1:9/v1/study/plans');
    assert.deepEqual(await labels.share(folder.token, code), { stored: 0, already: 0, refused: 1, failed: 1 });
  });

  it('counts 400 and 413 as refused, stops trying after three failures in a row, and rejects overlapping shares', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'veacom-study-breaker-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    for (let i = 1; i <= 6; i++) {
      await writeFile(path.join(root, `film-${i}.dcm`), 'film');
      await writeFile(path.join(root, `film-${i}.dcm` + PLAN_SUFFIX), saved(String(i).repeat(64)));
    }
    const statuses = [400, 413, 503, 503, 503, 201];
    let calls = 0, releaseFirst!: () => void;
    const firstStarted = new Promise<void>(resolve => { releaseFirst = resolve; });
    let holdFirst!: () => void;
    const gate = new Promise<void>(resolve => { holdFirst = resolve; });
    const labels = createLabelFolder({
      dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [root] }) },
      getWindow: () => null, authorize: async () => [], t: (key: string) => key,
      endpoint: 'http://127.0.0.1:8080/v1/study/plans',
      fetchImpl: async () => {
        const index = calls++;
        if (index === 0) { releaseFirst(); await gate; }
        return new Response('', { status: statuses[index] ?? 500 });
      },
    });
    const folder = await labels.open();
    const first = labels.share(folder.token, code);
    await firstStarted;
    await assert.rejects(labels.share(folder.token, code), /label\.studySharing/);
    holdFirst();
    const result = await first;
    // Films 1 & 2 get 400 & 413 (refused, resetting failedInARow); films 3-5 fail 3 times; film 6 is counted failed without another call.
    assert.deepEqual(result, { stored: 0, already: 0, refused: 2, failed: 4 });
    assert.equal(calls, 5);
  });

  it('offers no sending where no study service is set', async () => {
    const { labels, folder } = await setup(() => null);
    assert.equal(folder.shares, undefined);
    await assert.rejects(labels.share(folder.token, code));
    // A packaged viewer sends only to the built-in address, which is empty until the service exists; a source build
    // only to a local test server.
    assert.equal(studyEndpoint(true, { VEACOM_STUDY_ENDPOINT: 'http://127.0.0.1:8080/v1/study/plans' }), null);
    assert.equal(studyEndpoint(false, { VEACOM_STUDY_ENDPOINT: 'http://127.0.0.1:8080/v1/study/plans' }), 'http://127.0.0.1:8080/v1/study/plans');
    assert.equal(studyEndpoint(false, { VEACOM_STUDY_ENDPOINT: 'https://example.com/v1/study/plans' }), null);
    assert.equal(studyEndpoint(false, {}), null);
  });
});
