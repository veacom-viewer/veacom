import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { afterEach, it } from 'node:test';
const require = createRequire(import.meta.url);
const { createServer } = require('../telemetry/study-intake/server.cjs');

const suffix = 'A2'.repeat(10);
const code = `ALIGN-IST01-R2-${suffix}`, hash = createHash('sha256').update(code).digest('hex');
const plan = () => ({ schema: 'veacom.deformity-plan', version: 1, software: { name: 'VEAcom', version: '0.1.0-beta.4', kernel: 1 }, savedAt: '2026-01-01T00:00:00.000Z',
  coordinates: 'dicom-image-relative', film: { sopInstanceSha256: 'e'.repeat(64), frame: 1, columns: 400, rows: 1000, modality: 'DX' },
  calibration: { state: 'detector', mmPerPixel: [0.3, 0.3], marker: null }, active: 0,
  plans: [{ name: '', side: 'R', osteotomy: null, values: { HKA: { value: 2.1, unit: '°' } },
    landmarks: [{ name: 'kneeCentre', points: [[200, 500]], confidence: 'manual', provenance: ['placed'], spacing: 'detector', side: 'R', software: '0.1.0-beta.4', suggestionShown: false }] }] });
const servers: ReturnType<typeof createServer>[] = [];
async function setup(storage: typeof fetch, hashes = `${hash.toUpperCase()}, ${'0'.repeat(64)}`) {
  const server = createServer({ bucket: 'study-bucket', codeHashes: hashes, fetchImpl: storage, getToken: async () => 'storage-token' });
  servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/v1/study/plans';
  return (body: unknown, headers: Record<string, string> = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + code }, raw?: string) =>
    fetch(url, { method: 'POST', headers, body: raw ?? JSON.stringify(body) });
}
afterEach(async () => { for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(done => server.close(done)); } });

it('stores a rebuilt plan once, under the reader\'s place and a name made from its content', async () => {
  const stored: Array<{ url: URL; body: string; auth: string | null }> = [];
  const send = await setup(async (url, options) => {
    stored.push({ url: new URL(String(url)), body: String(options?.body), auth: new Headers(options?.headers).get('Authorization') });
    return new Response('{}', { status: stored.length === 1 ? 200 : 412 });
  });
  const sent = { ...plan(), note: 'call the patient', plans: [{ ...plan().plans[0], name: 'Bay Yilmaz', comment: 'private' }] };
  assert.equal((await send(sent)).status, 201);
  const [first] = stored;
  assert.equal(first.url.origin + first.url.pathname, 'https://storage.googleapis.com/upload/storage/v1/b/study-bucket/o');
  assert.equal(first.url.searchParams.get('ifGenerationMatch'), '0', 'An object is created, never replaced.');
  assert.match(first.url.searchParams.get('name')!, /^ALIGN\/IST01\/R2\/e{16}-[0-9a-f]{32}\.json$/);
  assert.equal(first.auth, 'Bearer storage-token');
  assert.deepEqual(JSON.parse(first.body), plan(), 'What is stored is the rebuilt plan: no stray field, no plan name.');
  assert.doesNotMatch(first.body + first.url.href, new RegExp(`Yilmaz|call the patient|${suffix}`));
  assert.equal((await send(sent)).status, 200, 'The same plan again: already there.');
  assert.equal(stored[1].url.searchParams.get('name'), first.url.searchParams.get('name'));
});

it('refuses a request without a known study code, and anything that is not one whole plan', async () => {
  let calls = 0;
  const send = await setup(async () => { calls++; return new Response('{}', { status: 200 }); });
  const json = { 'Content-Type': 'application/json' };
  assert.equal((await send(plan(), json)).status, 401);
  assert.equal((await send(plan(), { ...json, Authorization: 'Bearer ALIGN-IST01-R2' })).status, 401);
  assert.equal((await send(plan(), { ...json, Authorization: `Bearer ALIGN-IST01-R9-${suffix}` })).status, 401, 'A well-formed code that was never issued.');
  const auth = { ...json, Authorization: 'Bearer ' + code };
  assert.equal((await send(plan(), { 'Content-Type': 'text/plain', Authorization: 'Bearer ' + code })).status, 415);
  assert.equal((await send(plan(), { ...auth, 'Content-Encoding': 'gzip' })).status, 415);
  assert.equal((await send(null, auth, '{not json')).status, 400);
  assert.equal((await send({ ...plan(), schema: 'veacom.study-bundle' }, auth)).status, 400);
  const coerced = plan(); (coerced.film as Record<string, unknown>).sopInstanceSha256 = [[['e'.repeat(64)]]];
  assert.equal((await send(coerced, auth)).status, 400);
  const broken = plan(); (broken.plans[0].landmarks[0].points as unknown[]) = [[1, 'x']];
  assert.equal((await send(broken, auth)).status, 400);
  assert.equal((await send(null, auth, JSON.stringify({ ...plan(), pad: 'x'.repeat(210_000) }))).status, 413);
  assert.equal(calls, 0, 'Nothing reached storage.');
  const elsewhere = await fetch(String((await send(plan(), auth)).url).replace('/v1/study/plans', '/'), { method: 'POST' });
  assert.equal(elsewhere.status, 404);
});

it('does not let unauthenticated requests spend the upload rate limit', async () => {
  const send = await setup(async () => new Response('{}', { status: 200 }));
  const bad = { 'Content-Type': 'application/json', Authorization: `Bearer ALIGN-IST01-R9-${suffix}` };
  for (let i = 0; i < 620; i++) assert.equal((await send(plan(), bad)).status, 401);
  assert.equal((await send(plan())).status, 201);
});

it('says so when storage does not take the plan', async () => {
  const send = await setup(async () => new Response('{}', { status: 403 }));
  assert.equal((await send(plan())).status, 503);
  const failing = await setup(async () => { throw new Error('offline'); });
  assert.equal((await failing(plan())).status, 503);
});
