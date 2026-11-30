import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { after, before, it } from 'node:test';
const require = createRequire(import.meta.url);
const { CrashReports } = require('../electron/crash-reports.cjs');
const { buildInfo } = require('../electron/crash-schema.cjs');
const { keepAnswers, unacknowledged } = require('../tools/lib/crash-delivery.cjs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crash-delivery-test-'));
let origin = '', taken = () => {};
// Answers a report by the process it is from: a GPU's is acknowledged, an engine's cannot be stored, a main process's
// is taken and gets no answer, and every other is refused, as a receiver with an older schema refuses what it does not know.
const receiver = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  if (req.method !== 'POST' || req.url !== '/v1/crashes') { res.writeHead(200).end(); return; }
  const from = JSON.parse(body).process;
  if (from === 'gpu') res.writeHead(204).end();
  // The status at once and the end of the body later, as an error page can arrive.
  else if (from === 'engine') { res.writeHead(503); res.write('not stored'); setTimeout(() => res.end(), 300).unref(); }
  else if (from === 'main') taken();
  else res.writeHead(400).end();
});
before(async () => {
  receiver.listen(0, '127.0.0.1'); await once(receiver, 'listening');
  origin = 'http://127.0.0.1:' + (receiver.address() as { port: number }).port;
});
after(() => { receiver.closeAllConnections(); receiver.close(); fs.rmSync(dir, { recursive: true, force: true }); });

// The viewer's own queue, posting with Node's fetch as the viewer does.
async function post(to: string, name: string, record: (reports: InstanceType<typeof CrashReports>) => void) {
  const reports = new CrashReports({ userData: path.join(dir, name), info: buildInfo('1.2.3', 'win32', 'x64', 'lab'), endpoint: to + '/v1/crashes' });
  reports.start(); record(reports);
  await reports.send();
  reports.finish();
  return reports.events as { process: string, reason: string }[];
}

it('keeps the receiver\'s answer to each report the viewer posts, and to nothing else', async () => {
  const answers = keepAnswers(null, '/v1/crashes');
  assert.deepEqual(answers, []);
  const left = await post(origin, 'answered', reports => {
    reports.record('renderer', 'crashed', { code: 5 }); reports.record('gpu', 'killed'); reports.record('renderer', 'render-failed', { exception: 'type' });
  });
  assert.equal((await fetch(origin + '/v1/traces', { method: 'POST', body: '{}' })).status, 200);
  assert.equal((await fetch(origin + '/v1/crashes')).status, 200);
  assert.deepEqual(answers, [400, 204, 400]);
  assert.deepEqual(left.map(r => r.reason), ['crashed', 'render-failed']);
  assert.equal(unacknowledged(left, 3, answers),
    '2 of 3 reports still queued (renderer crashed, renderer render-failed); the receiver answered 400 x2, 204');
});

it('keeps one answer for a report whose response body the viewer drops before it has all arrived', async () => {
  const answers = keepAnswers(null, '/v1/crashes');
  const left = await post(origin, 'late-body', reports => reports.record('engine', 'signal', { signal: 'SIGABRT' }));
  // Longer than the receiver takes to end that body.
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.deepEqual(answers, [503]);
  assert.deepEqual(left.map(r => r.process), ['engine']);
});

it('keeps the error in place of a status that never came', async () => {
  const answers = keepAnswers(null, '/v1/crashes');
  // A port nothing listens on.
  const closed = http.createServer(); closed.listen(0, '127.0.0.1'); await once(closed, 'listening');
  const nowhere = 'http://127.0.0.1:' + (closed.address() as { port: number }).port;
  closed.close(); await once(closed, 'close');
  const unsent = await post(nowhere, 'refused', reports => reports.record('gpu', 'killed'));
  assert.deepEqual(answers, ['ECONNREFUSED']);
  assert.deepEqual(unsent.map(r => r.process), ['gpu']);
  // A receiver that has the post and does not answer. The viewer's own posts end after 6 s, with the error AbortSignal.timeout
  // gives; here the post ends with that error as soon as the receiver has it, so that no time limit decides the test.
  const arrived = new Promise<void>(resolve => { taken = resolve; }), limit = new AbortController();
  const unanswered = fetch(origin + '/v1/crashes', { method: 'POST', body: JSON.stringify({ process: 'main' }), signal: limit.signal });
  await arrived;
  limit.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  await assert.rejects(unanswered);
  assert.deepEqual(answers, ['ECONNREFUSED', 'TimeoutError']);
});

it('names what stayed queued and what the receiver answered', () => {
  const queued = [{ process: 'main', reason: 'unclean-exit' }, { process: 'renderer', reason: 'crashed' }, { process: 'renderer', reason: 'crashed' }];
  assert.equal(unacknowledged(queued, 7, [503, 503, 'TimeoutError', 503]),
    '3 of 7 reports still queued (main unclean-exit, renderer crashed x2); the receiver answered 503 x3, TimeoutError');
  assert.equal(unacknowledged(queued.slice(0, 1), 1, []), '1 of 1 reports still queued (main unclean-exit); the receiver answered nothing');
  assert.equal(unacknowledged(queued.slice(0, 1), 4, null), '1 of 4 reports still queued (main unclean-exit); the receiver\'s answers could not be read');
});
