'use strict';
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { ENDPOINT } = require('../../electron/crash-reports.cjs');

async function checkSchema(validator, fetchImpl = fetch) {
  const expected = createHash('sha256').update(validator).digest('hex');
  const response = await fetchImpl(ENDPOINT, {
    method: 'HEAD', redirect: 'error', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(15000),
  });
  if (response.status !== 204) throw new Error('Crash intake schema check returned HTTP ' + response.status + '. Check the deployment before releasing.');
  if (response.headers.get('X-VEAcom-Crash-Schema') !== expected) {
    throw new Error('The deployed crash validator differs from this build. Follow telemetry/TELEMETRY.md and deploy telemetry/gcp/08-crashes.sh before releasing.');
  }
}

if (require.main === module) {
  checkSchema(readFileSync(require.resolve('../../electron/crash-schema.cjs')))
    .then(() => console.log('The live crash intake uses the viewer’s validator.'))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { checkSchema };
