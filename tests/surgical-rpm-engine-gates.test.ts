import assert from 'node:assert/strict';
import { appendFile } from 'node:fs/promises';
import { test } from 'node:test';
import { RPM_LATENCY, RPM_ORACLE, RPM_ORIGINAL, RPM_SURFACE, RPM_PARITY, RPM_WORKLOAD, runSurgical3dBenchmarks } from '../tools/bench-surgical-3d.mjs';

const { completedRpmWorkload } = await import(new URL('../tools/surgical-rpm-workload.mjs', import.meta.url).href) as {
  completedRpmWorkload: (result: unknown) => boolean;
};

test('a timed workload needs verified candidates and a feasible recommendation', () => {
  const fits = { verification: 'verified', feasible: true, minClearanceMm: 1, maxBreachMm: 0, sdfFit: { feasible: true } };
  const breaches = { verification: 'verified', feasible: false, minClearanceMm: -1, maxBreachMm: 1, sdfFit: { feasible: false } };
  const unknown = { verification: 'unverified', feasible: false, minClearanceMm: null, maxBreachMm: null };
  const plan = { noCut: breaches, singleCut: breaches, bifocal: fits, recommended: fits };
  const result = { triangles: 120_000, reportedTriangles: 120_000, sourceTriangles: 150_000, sdfPoints: 200, ms: 50, plan };
  assert.equal(completedRpmWorkload(result), true);
  assert.equal(completedRpmWorkload({ ...result, plan: { ...plan, singleCut: unknown } }), false);
  assert.equal(completedRpmWorkload({ ...result, plan: { ...plan, recommended: null } }), false);
});

test('the built native and WebAssembly engines pass the RPM accuracy, workload, latency and parity gates', {
  skip: process.env.VEACOM_REQUIRE_PARITY !== '1' && 'The browser CI job builds both engines and requires this check',
}, async () => {
  const report = await runSurgical3dBenchmarks({ preset: 'roi-right' });
  const required = [RPM_ORACLE, RPM_ORIGINAL, RPM_SURFACE, RPM_PARITY, RPM_WORKLOAD, RPM_LATENCY, 'Sanitized STL 80-byte header privacy'];
  const rows = report.results.filter(row => required.includes(row.name));
  for (const row of rows) console.info(`${row.status} ${row.name}: ${row.detail}`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) {
    await appendFile(summary, ['### Surgical RPM benchmark', '',
      ...rows.map(row => `- **${row.name}** (${row.status}): ${row.detail}`),
      '', 'The 120,000-triangle solve must complete within 80 ms on native and 250 ms on WASM. Both limits apply to the median of three warm solves.', '',
    ].join('\n'));
  }
  for (const name of required) {
    const row = rows.find(result => result.name === name);
    assert.equal(row?.status, 'PASS', `${name}: ${row?.detail ?? 'missing row'}`);
  }
});
