import assert from 'node:assert/strict';
import { it } from 'node:test';
import { suggestOrtho3dLandmarks } from '../src/imaging/surgical/autoLandmarks';
import { computeOrtho3dMeasurements, type Ortho3dLandmarkKey } from '../src/imaging/surgical/ortho3d';
import type { Series, Vec3, Volume } from '../src/model';
import {
  applyOrtho3dDragCommit, applyOrtho3dReset, applyOrtho3dSuggestions, applyOrtho3dUndo, createEmptySideDraft,
} from '../src/ui/scene3d/ortho3dDraft';
import { lowerLimbPhantom } from '../tools/fixtures/make-lowerlimb-ct.mjs';

function phantomVolume(preset: 'standard' | 'roi-right') {
  const p = lowerLimbPhantom(preset);
  const series: Series = {
    id: 'ct', uid: '1', studyUid: '2', patientId: 'test', patientName: 'Synthetic', studyDate: '20000101',
    description: 'Synthetic CT', modality: 'CT', seriesNumber: 1, dimensions: [...p.grid.dimensions] as Vec3,
    spacing: [...p.grid.spacing] as Vec3, origin: [...p.grid.origin] as Vec3, direction: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    windowCenter: 400, windowWidth: 2000, valueUnit: 'HU', suvFactor: null, canReconstruct: true, warnings: [],
    photometricInterpretation: 'MONOCHROME2', bodyPartExamined: 'LEG',
  };
  return { p, volume: { series, data: p.buildVolume() } satisfies Volume };
}

it('measures the known angles of both synthetic legs from the points it places', async () => {
  const { p, volume } = phantomVolume('standard');
  for (const side of ['R', 'L'] as const) {
    const points = await suggestOrtho3dLandmarks(volume, side);
    const { metrics, lengths } = computeOrtho3dMeasurements(side, points);
    const truth = p.legs[side].expected;
    const near = (name: string, value: number | null | undefined, expected: number, within: number) =>
      assert.ok(value != null && Math.abs(value - expected) <= within, `${side} ${name}: ${value} instead of ${expected}`);
    const head = p.legs[side].landmarks.hipCentre;
    assert.ok(Math.hypot(...points.hipCentre!.map((v, i) => v - head[i])) < 1, `${side} femoral head`);
    near('HKA', metrics.hka?.value, truth.hkaDeg, 1.5);
    near('MPTA', metrics.MPTA?.value, truth.mptaDeg, 2);
    near('mLDFA', metrics.mLDFA?.value, truth.mldfaDeg, 2.5);
    near('slope', metrics.posteriorTibialSlope?.value, truth.posteriorTibialSlopeDeg, 2);
    near('TT-TG', metrics.ttTg?.value, truth.ttTgMm, 3);
    near('femur', lengths.femurMm, truth.femurLengthMm, 5);
    near('tibia', lengths.tibiaMm, truth.tibiaLengthMm, 3);
    // The synthetic femur has no lesser trochanter, and the synthetic leg has no fibula.
    for (const missing of ['neckBase', 'lateralMalleolus'] as Ortho3dLandmarkKey[]) assert.equal(points[missing], undefined);
    assert.equal(metrics.femoralAnteversion, undefined);
    assert.equal(metrics.tibialTorsion, undefined);
  }
});

it('places nothing on a CT of one leg, whose bones it cannot name', async () => {
  assert.deepEqual(await suggestOrtho3dLandmarks(phantomVolume('roi-right').volume, 'R'), {});
});

it('never replaces a point the user placed, and forgets that a point was automatic once the user moves it', () => {
  const mine: Vec3 = [1, 2, 3];
  const hand = applyOrtho3dDragCommit(createEmptySideDraft(), 'kneeCentre', mine);
  const filled = applyOrtho3dSuggestions(hand, 'all', { kneeCentre: [9, 9, 9], hipCentre: [4, 5, 6], tibialKnee: [7, 8, 9] });
  assert.deepEqual(filled.landmarks.kneeCentre, mine);
  assert.deepEqual(filled.suggested, ['hipCentre', 'tibialKnee']);
  const moved = applyOrtho3dDragCommit(filled, 'hipCentre', mine);
  assert.deepEqual(moved.suggested, ['tibialKnee']);
  assert.deepEqual(applyOrtho3dUndo(moved).suggested, ['hipCentre', 'tibialKnee']);
  assert.deepEqual(applyOrtho3dUndo(filled).landmarks, { kneeCentre: mine });
  assert.deepEqual(applyOrtho3dReset(filled, 'all').suggested, []);
});
