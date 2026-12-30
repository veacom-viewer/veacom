import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { Vec3 } from '../src/model';
import type { Ortho3dLandmarks } from '../src/imaging/surgical/ortho3d';
import {
  computeCutTransform, evaluateOsteotomyPlan, projectPostOpAlignment, type OsteotomyCutSpec,
} from '../src/imaging/surgical/osteotomy3d';
import { applyRigid3, dist3 } from '../src/imaging/surgical/se3';

const neutral: OsteotomyCutSpec = {
  id: 'first', origin: [0, 0, 0], normal: [0, 0, 1], axialDeg: 0, coronalDeg: 0, sagittalDeg: 0,
  translationMm: [0, 0, 0], wedgeMode: 'neutral',
};

it('hinges on the measured outer cortex and separates wedge opening from derotation', () => {
  const corticalContour: Vec3[] = [[-15, 0, 0], [0, -9, 0], [12, 0, 0], [0, 11, 0]];
  const cut = { ...neutral, corticalContour, boneDiameterMm: 18, wedgeMode: 'opening' } as const;
  const opening = computeCutTransform({ ...cut, coronalDeg: 10 });
  assert.deepEqual(opening.hingePoint, [-15, 0, 0]);
  assert.ok(dist3(applyRigid3(opening.transform, opening.hingePoint), opening.hingePoint) < 1e-9);
  assert.ok(opening.wedgeGapMm !== null && Math.abs(opening.wedgeGapMm - 2 * 27 * Math.sin(Math.PI / 36)) < 1e-9);
  const axial = computeCutTransform({ ...cut, axialDeg: 30 });
  assert.equal(axial.wedgeGapMm, 0);
  for (const point of corticalContour) assert.equal(applyRigid3(axial.transform, point)[2], 0);
  assert.equal(computeCutTransform({ ...neutral, coronalDeg: 10 }).wedgeGapMm, null);
});

it('keeps the femur intact after an oblique tibial correction', () => {
  const landmarks = {
    hipCentre: [0, 0, 400], kneeCentre: [0, 0, 2], ankleCentre: [0, 0, -300],
    femoralCondyleMedial: [30, 0, 2], femoralCondyleLateral: [-30, 0, 2],
    posteriorCondyleMedial: [30, 10, 2], posteriorCondyleLateral: [-30, 10, 2],
  } satisfies Ortho3dLandmarks;
  const cut: OsteotomyCutSpec = { ...neutral, origin: [0, 0, -10], normal: [0.5, 0, Math.sqrt(0.75)], coronalDeg: 20 };
  const result = projectPostOpAlignment('R', landmarks, [cut], evaluateOsteotomyPlan([cut]), 'tibia');
  assert.deepEqual(result.transformedLandmarks.femoralCondyleLateral, landmarks.femoralCondyleLateral);
  assert.equal(result.preOp.metrics.mLDFA?.value, 90);
  assert.equal(result.postOp.metrics.mLDFA?.value, 90);
  assert.notDeepEqual(result.transformedLandmarks.ankleCentre, landmarks.ankleCentre);
});

it('stops fragment ownership at the first plane that leaves the landmark on its proximal side', () => {
  const cuts: OsteotomyCutSpec[] = [
    { ...neutral, origin: [0, 0, 20] },
    { ...neutral, id: 'second', origin: [0, 0, 15], normal: [Math.SQRT1_2, 0, Math.SQRT1_2], translationMm: [5, 0, 0] },
  ];
  const landmarks = { kneeCentre: [-12, 0, 22], tibialKnee: [-12, 0, 22] } satisfies Ortho3dLandmarks;
  const result = projectPostOpAlignment('R', landmarks, cuts, evaluateOsteotomyPlan(cuts), 'femur');
  assert.deepEqual(result.transformedLandmarks.kneeCentre, landmarks.kneeCentre);
  assert.deepEqual(result.transformedLandmarks.tibialKnee, [-7, 0, 22]);
});

it('measures the combined distal axial shift and the anatomical endpoint length', () => {
  const cuts: OsteotomyCutSpec[] = [
    { ...neutral, origin: [0, 0, 200], coronalDeg: 30 },
    { ...neutral, id: 'second', origin: [0, 0, 100], coronalDeg: -30 },
  ];
  const evaluation = evaluateOsteotomyPlan(cuts);
  assert.ok(Math.abs(evaluation.totalLengthDeltaMm + 100 * (1 - Math.cos(Math.PI / 6))) < 1e-9);
  const landmarks = { hipCentre: [0, 0, 300], ankleCentre: [0, 0, 0] } satisfies Ortho3dLandmarks;
  const result = projectPostOpAlignment('R', landmarks, cuts, evaluation, 'femur');
  assert.equal(result.preOp.lengths.limbMm, 300);
  assert.ok(result.postOp.lengths.limbMm !== null && Math.abs(result.postOp.lengths.limbMm - 290.9312911176) < 1e-8);
});

it('preserves the orientation of a correction as the oblique plane tilts', () => {
  const tip: Vec3 = [0, 0, -200];
  const tips = [0.89999, 0.90001].map(y => {
    const normal: Vec3 = [0, y, Math.sqrt(1 - y * y)];
    return applyRigid3(computeCutTransform({ ...neutral, normal, coronalDeg: 15 }).transform, tip);
  });
  assert.ok(dist3(tips[0], tips[1]) < 0.01);
});
