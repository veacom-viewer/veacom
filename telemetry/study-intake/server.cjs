'use strict';
// Takes plans a reader shares with a study (docs/deformity-labels.md, "Sharing with a study"). One plan per request.
// The reader's study code is the only credential; the service knows codes by their SHA-256 alone. What is stored is
// never the request's bytes: the plan is rebuilt by the same whitelist the viewer uses (electron/study-share.mjs),
// so a field that file does not name cannot reach the bucket. Objects are created, never replaced, under a name made
// from the plan's own content, so sending a folder twice stores nothing twice. The service account can create
// objects in one bucket and can neither read nor list them. Nothing here logs a request, an address or a plan.
const http = require('node:http');
const { createHash, timingSafeEqual } = require('node:crypto');
const { MAX_SHARED_PLAN_BYTES, parseStudyCode, sharedPlan } = require('../../electron/study-share.mjs');

const path = '/v1/study/plans';
const tokenEndpoint = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const sha256 = text => createHash('sha256').update(text).digest('hex');

async function accessToken(signal) {
  const response = await fetch(tokenEndpoint, { headers: { 'Metadata-Flavor': 'Google' }, redirect: 'error', signal });
  if (!response.ok) throw new Error('Storage identity unavailable.');
  const body = await response.json();
  if (typeof body?.access_token !== 'string') throw new Error('Storage identity unavailable.');
  return body.access_token;
}

/** `codeHashes`: the SHA-256 (hex) of every study code in force, separated by commas or white space. */
function createServer({ bucket, codeHashes, fetchImpl = fetch, getToken = accessToken }) {
  if (typeof bucket !== 'string' || !/^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error('Expected a bucket name.');
  const known = String(codeHashes ?? '').split(/[\s,]+/).map(hash => hash.toLowerCase())
    .filter(hash => /^[0-9a-f]{64}$/.test(hash)).map(hash => Buffer.from(hash, 'hex'));
  const accepts = text => {
    const digest = createHash('sha256').update(text).digest();
    let matched = false;
    for (const candidate of known) if (timingSafeEqual(digest, candidate)) matched = true;
    return matched;
  };
  // One limit for the whole instance, so no address or reader is kept: a folder of a few hundred plans passes at once.
  let available = 600, last = Date.now();
  return http.createServer({ requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 8192 }, async (req, res) => {
    const finish = status => { if (res.headersSent || res.destroyed) return; res.writeHead(status, { 'cache-control': 'no-store' }); res.end(); };
    if (req.method !== 'POST' || req.url !== path) return finish(404);
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json' || req.headers['content-encoding']) return finish(415);
    // Authenticate before spending the shared upload quota so unauthenticated traffic cannot starve readers.
    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '');
    const code = bearer ? parseStudyCode(bearer[1]) : null;
    if (!code || !accepts(code.code)) return finish(401);
    const now = Date.now();
    available = Math.min(600, available + Math.max(0, now - last) / 50); last = now;
    if (available < 1) return finish(429);
    available--;
    if (Number(req.headers['content-length']) > MAX_SHARED_PLAN_BYTES) return finish(413);
    const chunks = [];
    let size = 0, received;
    try {
      for await (const chunk of req) {
        size += chunk.length; if (size > MAX_SHARED_PLAN_BYTES) return finish(413);
        chunks.push(chunk);
      }
      received = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch { return finish(400); }
    // The viewer has already put the study's film key in the plan; it is kept, and everything else is rebuilt.
    const plan = sharedPlan(received, received?.film?.sopInstanceSha256);
    if (!plan) return finish(400);
    const text = JSON.stringify(plan);
    const name = `${code.study}/${code.site}/${code.reader}/${plan.film.sopInstanceSha256.slice(0, 16)}-${sha256(text).slice(0, 32)}.json`;
    try {
      const signal = AbortSignal.timeout(10_000);
      const url = new URL(`https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o`);
      url.searchParams.set('uploadType', 'media'); url.searchParams.set('name', name); url.searchParams.set('ifGenerationMatch', '0');
      const response = await fetchImpl(url, { method: 'POST', redirect: 'error', credentials: 'omit',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + await getToken(signal) }, body: text, signal });
      await response.body?.cancel();
      // 412: an object of this name is there already, which is this same plan sent before.
      finish(response.status === 200 ? 201 : response.status === 412 ? 200 : 503);
    } catch { finish(503); }
  });
}
if (require.main === module) createServer({ bucket: process.env.STUDY_BUCKET, codeHashes: process.env.STUDY_CODE_HASHES }).listen(Number(process.env.PORT || 8080), '0.0.0.0');
module.exports = { createServer };
