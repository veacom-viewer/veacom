import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { it } from 'node:test';

const { compareRpmPlans } = createRequire(import.meta.url)('../tools/surgical-rpm-parity.mjs') as {
  compareRpmPlans: (native: unknown, wasm: unknown) => { maxDelta: number; mismatch: string | null };
};

function rpmPlan() {
  const transform = { rotation: [0, 0, 0, 1], translation: [0, 0, 2] };
  const singleCut = {
    feasible: true,
    cuts: [{ id: 'cut-1', origin: [0, 0, 20] }],
    evaluation: { fragments: new Map([['frag-0', transform], ['frag-1', structuredClone(transform)]]) },
    sdfFit: {
      stations: [
        { severity: 'safe', fragmentIndex: 0, clearanceMm: 1 },
        { severity: 'tight', fragmentIndex: 1, clearanceMm: 0.25 },
      ],
      pollerScrew: { position: [3, 0, 2] },
    },
  };
  return {
    solveMs: 10, rule: 'single-cut-feasible', noCut: { feasible: false },
    singleCut, bifocal: structuredClone(singleCut), recommended: structuredClone(singleCut),
  };
}

it('compares all station decisions and fragment assignments, ignoring elapsed solver time', () => {
  const native = rpmPlan(), wasm = rpmPlan();
  wasm.solveMs = 999;
  assert.deepEqual(compareRpmPlans(native, wasm), { maxDelta: 0, mismatch: null });
  wasm.bifocal.sdfFit.stations[0].severity = 'breach';
  assert.match(compareRpmPlans(native, wasm).mismatch ?? '', /bifocal\.sdfFit\.stations\[0\]\.severity/);
  wasm.bifocal.sdfFit.stations[0].severity = 'safe';
  wasm.bifocal.sdfFit.stations[0].fragmentIndex = 1;
  assert.match(compareRpmPlans(native, wasm).mismatch ?? '', /stations\[0\]\.fragmentIndex/);
  wasm.noCut.feasible = true;
  assert.match(compareRpmPlans(native, wasm).mismatch ?? '', /noCut\.feasible/);
});

it('measures recommended cut and transform differences independently of the candidate summaries', () => {
  const native = rpmPlan(), wasm = rpmPlan();
  wasm.recommended.cuts[0].origin[2] += 4;
  assert.deepEqual(compareRpmPlans(native, wasm), { maxDelta: 4, mismatch: null });
  const moved = wasm.recommended.evaluation.fragments.get('frag-1');
  assert.ok(moved);
  moved.translation[0] = 5;
  assert.deepEqual(compareRpmPlans(native, wasm), { maxDelta: 5, mismatch: null });
  wasm.recommended.evaluation.fragments.delete('frag-0');
  assert.match(compareRpmPlans(native, wasm).mismatch ?? '', /recommended\.evaluation\.fragments\["frag-0"\]/);
});

it('rejects missing fits and stations and non-finite values, including matching infinities', () => {
  const native = rpmPlan();
  const missing = { ...native, singleCut: { feasible: true, cuts: native.singleCut.cuts, evaluation: native.singleCut.evaluation } };
  assert.match(compareRpmPlans(native, missing).mismatch ?? '', /singleCut\.sdfFit: missing/);
  const wasm = rpmPlan();
  wasm.singleCut.sdfFit.stations.pop();
  assert.match(compareRpmPlans(native, wasm).mismatch ?? '', /singleCut\.sdfFit\.stations: array lengths/);
  const bad = rpmPlan();
  for (const value of [Infinity, NaN]) {
    bad.bifocal.sdfFit.pollerScrew.position[0] = value;
    assert.match(compareRpmPlans(native, bad).mismatch ?? '', /pollerScrew\.position\[0\]: non-finite/);
    assert.match(compareRpmPlans(bad, structuredClone(bad)).mismatch ?? '', /pollerScrew\.position\[0\]: non-finite/);
  }
});
