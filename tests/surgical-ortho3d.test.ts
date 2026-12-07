import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { lowerLimbPhantom } from '../tools/fixtures/make-lowerlimb-ct.mjs';
import {
  computeOrtho3dMeasurements, fitSphere3D, formatOrtho3dSummary, landmarksForWorkflow, ORTHO3D_LANDMARKS,
  type Ortho3dLandmarks,
} from '../src/imaging/surgical/ortho3d';
import {
  allowsSurface3dPlacement, applyOrtho3dClearSphere, applyOrtho3dDragCommit, applyOrtho3dPoint, applyOrtho3dUndo,
  assessOrtho3dSphere, createInitialOrtho3dDrafts, isSurfacePickedPoint, markSurfacePickedPoint,
  reconcileDraftForWorkflow,
} from '../src/ui/scene3d/ortho3dDraft';
import {
  applyRigid3, dist3, projectOntoPlane, quatFromAxisAngle, quatRotateVec3, rigid3AboutPivot, sub3, unit3,
} from '../src/imaging/surgical/se3';
import type { Vec3 } from '../src/model';

const toLandmarks = (raw: Record<string, unknown>): Ortho3dLandmarks => {
  const out: Ortho3dLandmarks = {};
  for (const key of ORTHO3D_LANDMARKS) {
    const val = raw[key];
    if (Array.isArray(val) && val.length === 3) out[key] = val as Vec3;
  }
  return out;
};

describe('Stage 1 Ortho 3D CT alignment engine', () => {
  const phantom = lowerLimbPhantom('fast');

  it('recovers all 3D angles within <= 0.25° and distances within <= 0.30 mm on both phantom legs', () => {
    for (const side of ['R', 'L'] as const) {
      const leg = phantom.legs[side];
      const lm = toLandmarks(leg.landmarks);
      const res = computeOrtho3dMeasurements(side, lm);
      const exp = leg.expected;

      const angleChecks: Array<[string, number | undefined, number]> = [
        ['femoralAnteversion', res.metrics.femoralAnteversion?.value, exp.femoralAnteversionDeg],
        ['tibialTorsion', res.metrics.tibialTorsion?.value, exp.tibialTorsionDeg],
        ['posteriorTibialSlope', res.metrics.posteriorTibialSlope?.value, exp.posteriorTibialSlopeDeg],
        ['mLDFA', res.metrics.mLDFA?.value, exp.mldfaDeg],
        ['MPTA', res.metrics.MPTA?.value, exp.mptaDeg],
        ['LDTA', res.metrics.LDTA?.value, exp.ldtaDeg],
        ['hka', res.metrics.hka?.value, exp.hkaDeg],
      ];
      for (const [name, got, want] of angleChecks) {
        assert.ok(got !== undefined && Number.isFinite(got), `${side} ${name} missing`);
        assert.ok(Math.abs(got - want) <= 0.25, `${side} ${name}: got ${got.toFixed(4)}°, expected ${want}°`);
      }

      assert.ok(res.metrics.ttTg !== undefined);
      assert.ok(Math.abs(res.metrics.ttTg.value - exp.ttTgMm) <= 0.30, `${side} TT-TG: got ${res.metrics.ttTg.value}, expected ${exp.ttTgMm}`);
      assert.ok(res.lengths.femurMm !== null && Math.abs(res.lengths.femurMm - exp.femurLengthMm) <= 0.30);
      assert.ok(res.lengths.tibiaMm !== null && Math.abs(res.lengths.tibiaMm - exp.tibiaLengthMm) <= 0.30);
      assert.ok(res.lengths.limbMm !== null && Math.abs(res.lengths.limbMm - exp.limbLengthMm) <= 0.30);

      // Verdicts distinguish pathological Right malunion from normal Left control.
      if (side === 'R') {
        assert.equal(res.metrics.femoralAnteversion?.verdict, 'high');
        assert.equal(res.metrics.posteriorTibialSlope?.verdict, 'high');
        assert.equal(res.metrics.ttTg.verdict, 'high');
        assert.equal(res.metrics.mLDFA?.verdict, 'high');
        assert.equal(res.metrics.MPTA?.verdict, 'low');
        assert.equal(res.metrics.hka?.verdict, 'high');
        assert.equal(res.metrics.tibialTorsion?.verdict, 'normal');
      } else {
        for (const m of Object.values(res.metrics)) {
          assert.equal(m.verdict, 'normal', `Expected normal on Left control for ${m.id}`);
        }
      }
      assert.ok(res.arcs.femoralAnteversion && res.arcs.tibialTorsion && res.arcs.posteriorTibialSlope);
      assert.ok(res.ttTgGeometry);

      // Regression check (#13): every 3D angle arc endpoint must match its projected anatomical vector to < 1e-9!
      const avArc = res.arcs.femoralAnteversion;
      const avEndDir = quatRotateVec3(quatFromAxisAngle(avArc.axis, avArc.angleDeg), avArc.zeroDir);
      const femUp = unit3(sub3(lm.hipCentre as Vec3, lm.kneeCentre as Vec3)) as Vec3;
      const expectedNeckDir = unit3(projectOntoPlane(sub3(lm.hipCentre as Vec3, lm.neckBase as Vec3), femUp)) as Vec3;
      assert.ok(dist3(avEndDir, expectedNeckDir) < 1e-9, `${side} anteversion arc ended at ${avEndDir}, expected ${expectedNeckDir}`);

      const ttArc = res.arcs.tibialTorsion;
      const ttEndDir = quatRotateVec3(quatFromAxisAngle(ttArc.axis, ttArc.angleDeg), ttArc.zeroDir);
      const tibUp = unit3(sub3(lm.tibialKnee as Vec3, lm.ankleCentre as Vec3)) as Vec3;
      const expectedMallDir = unit3(projectOntoPlane(sub3(lm.lateralMalleolus as Vec3, lm.medialMalleolus as Vec3), tibUp)) as Vec3;
      assert.ok(dist3(ttEndDir, expectedMallDir) < 1e-9, `${side} torsion arc ended at ${ttEndDir}, expected ${expectedMallDir}`);

      const slArc = res.arcs.posteriorTibialSlope;
      const slEndDir = quatRotateVec3(quatFromAxisAngle(slArc.axis, slArc.angleDeg), slArc.zeroDir);
      const tibFrame = res.frames.tibia;
      assert.ok(tibFrame);
      const expectedSlopeDir = unit3(projectOntoPlane(sub3(lm.plateauPosterior as Vec3, lm.plateauAnterior as Vec3), tibFrame.lateral)) as Vec3;
      assert.ok(dist3(slEndDir, expectedSlopeDir) < 1e-9, `${side} slope arc ended at ${slEndDir}, expected ${expectedSlopeDir}`);
    }
  });

  it('is strictly SE(3) invariant for all mechanical metrics and axial-invariant for CT-axial TT-TG (#5)', () => {
    const xf = rigid3AboutPivot([0, 0, 0], [0.32, -0.71, 0.62], 27.6, [48.5, -23.1, 91.4]);
    const axialXf = rigid3AboutPivot([0, 0, 0], [0, 0, 1], 37.5, [48.5, -23.1, 91.4]);
    for (const side of ['R', 'L'] as const) {
      const raw = toLandmarks(phantom.legs[side].landmarks);
      const rotated: Ortho3dLandmarks = {};
      const axialRotated: Ortho3dLandmarks = {};
      for (const [key, pt] of Object.entries(raw)) {
        if (pt) {
          rotated[key as keyof Ortho3dLandmarks] = applyRigid3(xf, pt);
          axialRotated[key as keyof Ortho3dLandmarks] = applyRigid3(axialXf, pt);
        }
      }
      const base = computeOrtho3dMeasurements(side, raw);
      const moved = computeOrtho3dMeasurements(side, rotated);
      const axialMoved = computeOrtho3dMeasurements(side, axialRotated);

      for (const key of ['femoralAnteversion', 'tibialTorsion', 'posteriorTibialSlope', 'hka', 'mLDFA', 'MPTA', 'LDTA'] as const) {
        const a = base.metrics[key], b = moved.metrics[key];
        assert.ok(a && b);
        assert.ok(Math.abs(a.value - b.value) < 1e-9, `${side} ${key} shifted by ${Math.abs(a.value - b.value)}`);
      }
      assert.equal(base.metrics.ttTg?.referenceAxis, 'axial-ct');
      assert.ok(Math.abs((base.metrics.ttTg?.value ?? 0) - (axialMoved.metrics.ttTg?.value ?? 0)) < 1e-9);
      assert.ok(Math.abs((base.lengths.femurMm ?? 0) - (moved.lengths.femurMm ?? 0)) < 1e-9);
      assert.ok(Math.abs((base.lengths.tibiaMm ?? 0) - (moved.lengths.tibiaMm ?? 0)) < 1e-9);
      assert.ok(Math.abs((base.lengths.limbMm ?? 0) - (moved.lengths.limbMm ?? 0)) < 1e-9);
    }
  });

  it('prevents rotation-dependent partial mechanical verdicts (#4) and condylar-height TT-TG drift (#5)', () => {
    // Regression (#4): hip/knee/ankle without any medial-lateral anatomical reference MUST NOT report HKA.
    const partialLimb: Ortho3dLandmarks = {
      hipCentre: [0, 0, 400],
      kneeCentre: [0, 0, 0],
      tibialKnee: [0, 0, 0],
      ankleCentre: [50, 0, -400],
    };
    const rot90 = rigid3AboutPivot([0, 0, 0], [0, 0, 1], 90, [0, 0, 0]);
    assert.equal(computeOrtho3dMeasurements('R', partialLimb).metrics.hka, undefined);
    const rotatedPartial: Ortho3dLandmarks = {
      hipCentre: applyRigid3(rot90, partialLimb.hipCentre as Vec3),
      kneeCentre: applyRigid3(rot90, partialLimb.kneeCentre as Vec3),
      tibialKnee: applyRigid3(rot90, partialLimb.tibialKnee as Vec3),
      ankleCentre: applyRigid3(rot90, partialLimb.ankleCentre as Vec3),
    };
    assert.equal(computeOrtho3dMeasurements('R', rotatedPartial).metrics.hka, undefined);

    // Same for posterior tibial slope without any medial-lateral tibial reference.
    const partialSlope: Ortho3dLandmarks = {
      tibialKnee: [0, 0, 0],
      ankleCentre: [0, 0, -380],
      plateauAnterior: [0, -20, 4],
      plateauPosterior: [0, 20, -4],
    };
    assert.equal(computeOrtho3dMeasurements('R', partialSlope).metrics.posteriorTibialSlope, undefined);

    // Once anatomical femoral condyles are added, HKA is SE(3)-invariant under 90° rotation,
    // while posteriorTibialSlope STILL requires a tibial lateral reference (#3: never depends on femur rotation!).
    const withFemPcl: Ortho3dLandmarks = {
      ...partialLimb,
      plateauAnterior: [0, -20, 4],
      plateauPosterior: [0, 20, -4],
      posteriorCondyleMedial: [25, 28, 0],
      posteriorCondyleLateral: [-25, 28, 0],
    };
    const withFemPclRot90: Ortho3dLandmarks = Object.fromEntries(
      Object.entries(withFemPcl).map(([k, v]) => [k, applyRigid3(rot90, v)]),
    );
    const m0 = computeOrtho3dMeasurements('R', withFemPcl);
    const m90 = computeOrtho3dMeasurements('R', withFemPclRot90);
    assert.ok(m0.metrics.hka && m90.metrics.hka);
    assert.ok(Math.abs(m0.metrics.hka.value - m90.metrics.hka.value) < 1e-9);
    assert.equal(m0.metrics.posteriorTibialSlope, undefined, 'Femoral PCL alone must not define tibial sagittal plane');

    // Regression (#3): adding tibial proximal posterior condyles gives a slope strictly independent of 25° femur rotation!
    const kneeWithTibRef: Ortho3dLandmarks = {
      ...withFemPcl,
      proximalTibialPostMedial: [25, 24, -12],
      proximalTibialPostLateral: [-25, 24, -12],
    };
    const rotFem25 = rigid3AboutPivot([0, 0, 0], [0, 0, 1], 25, [0, 0, 0]);
    const rotatedFemurOnly: Ortho3dLandmarks = {
      ...kneeWithTibRef,
      posteriorCondyleMedial: applyRigid3(rotFem25, kneeWithTibRef.posteriorCondyleMedial as Vec3),
      posteriorCondyleLateral: applyRigid3(rotFem25, kneeWithTibRef.posteriorCondyleLateral as Vec3),
    };
    const slopeBase = computeOrtho3dMeasurements('R', kneeWithTibRef).metrics.posteriorTibialSlope?.value;
    const slopeFemRot = computeOrtho3dMeasurements('R', rotatedFemurOnly).metrics.posteriorTibialSlope?.value;
    assert.ok(slopeBase !== undefined && slopeFemRot !== undefined);
    assert.ok(Math.abs(slopeBase - slopeFemRot) < 1e-12, `Tibial slope drifted by ${Math.abs(slopeBase - slopeFemRot)}° when only femur rotated`);
    const kneeWorkflowIds = new Set(landmarksForWorkflow('knee').map(s => s.id));
    assert.ok(kneeWorkflowIds.has('proximalTibialPostMedial') && kneeWorkflowIds.has('proximalTibialPostLateral'),
      'Knee workflow must expose proximal tibial posterior condylar reference');

    // Same tibial slope stays invariant under full 90° rotation of the whole limb.
    const kneeAllRot90: Ortho3dLandmarks = Object.fromEntries(
      Object.entries(kneeWithTibRef).map(([k, v]) => [k, applyRigid3(rot90, v)]),
    );
    const slopeRot90 = computeOrtho3dMeasurements('R', kneeAllRot90).metrics.posteriorTibialSlope?.value;
    assert.ok(slopeRot90 !== undefined && Math.abs(slopeBase - slopeRot90) < 1e-9);

    // Regression (R3 #2): ankle/plafond landmarks MUST NOT define or alter knee posterior tibial slope.
    const kneeWithPlafondOnly: Ortho3dLandmarks = {
      tibialKnee: [0, 0, 0],
      ankleCentre: [0, 0, -360],
      plateauAnterior: [0, -15, 0],
      plateauPosterior: [0, 15, -5],
      plafondMedial: [18, 0, -360],
      plafondLateral: [-18, 0, -360],
    };
    const plafondOnlyRes = computeOrtho3dMeasurements('R', kneeWithPlafondOnly);
    assert.equal(plafondOnlyRes.metrics.posteriorTibialSlope, undefined,
      'Without a proximal tibial ML reference, distal plafond MUST NOT synthesize posterior tibial slope');
    assert.ok(plafondOnlyRes.metrics.LDTA && Math.abs(plafondOnlyRes.metrics.LDTA.value - 90) < 1e-9,
      'Distal tibial LDTA still computes cleanly from tibialKnee + ankleCentre + plafond endpoints');

    // With a proximal tibial reference present, rotating only ankle plafond by 25° changes slope by 0°.
    const rotAnkle25 = rigid3AboutPivot([0, 0, -360], [0, 0, 1], 25, [0, 0, 0]);
    const kneeWithBothRefs: Ortho3dLandmarks = {
      ...kneeWithTibRef,
      plafondMedial: [18, 0, -360],
      plafondLateral: [-18, 0, -360],
    };
    const kneeRotatedAnkle: Ortho3dLandmarks = {
      ...kneeWithBothRefs,
      plafondMedial: applyRigid3(rotAnkle25, kneeWithBothRefs.plafondMedial as Vec3),
      plafondLateral: applyRigid3(rotAnkle25, kneeWithBothRefs.plafondLateral as Vec3),
    };
    const slopeBeforeAnkleRot = computeOrtho3dMeasurements('R', kneeWithBothRefs).metrics.posteriorTibialSlope?.value;
    const slopeAfterAnkleRot = computeOrtho3dMeasurements('R', kneeRotatedAnkle).metrics.posteriorTibialSlope?.value;
    assert.ok(slopeBeforeAnkleRot !== undefined && slopeAfterAnkleRot !== undefined);
    assert.ok(Math.abs(slopeBeforeAnkleRot - slopeAfterAnkleRot) < 1e-12,
      'Rotating ankle plafond MUST NOT change posterior tibial slope');

    // Regression (#5): raising one posterior condylar pick by 5 mm MUST NOT change CT-axial TT-TG.
    const levelPcl = computeOrtho3dMeasurements('R', {
      posteriorCondyleMedial: [0, 28, 0],
      posteriorCondyleLateral: [-50, 28, 0],
      trochlearGroove: [-25, -24, 0],
      tibialTubercle: [-41, -34, -40],
    });
    const raisedPcl = computeOrtho3dMeasurements('R', {
      posteriorCondyleMedial: [0, 28, 0],
      posteriorCondyleLateral: [-50, 28, 5],
      trochlearGroove: [-25, -24, 0],
      tibialTubercle: [-41, -34, -40],
    });
    assert.ok(levelPcl.metrics.ttTg && raisedPcl.metrics.ttTg);
    assert.ok(Math.abs(levelPcl.metrics.ttTg.value - 16.0) < 1e-9);
    assert.ok(Math.abs(raisedPcl.metrics.ttTg.value - 16.0) < 1e-9);
    assert.equal(raisedPcl.metrics.ttTg.referenceAxis, 'axial-ct');
  });

  it('isolates Right and Left drafts (#3) and blocks raw 3D surface clicks for internal centres (#6)', () => {
    const drafts = createInitialOrtho3dDrafts('all');
    // Initial armed landmark is hipCentre (internal): raw 3D surface click MUST be rejected!
    assert.equal(drafts.R.armed, 'hipCentre');
    assert.equal(allowsSurface3dPlacement(drafts.R), false);
    const rejected = applyOrtho3dPoint(drafts.R, 'all', [-130, -24, 400], 'surface-3d');
    assert.equal(rejected.accepted, false);
    if (!rejected.accepted) {
      assert.equal(rejected.reason, 'internal-landmark');
      assert.equal(rejected.landmark, 'hipCentre');
    }

    // 2D MPR crosshair placement IS accepted for internal centres like hipCentre.
    const placedHip = applyOrtho3dPoint(drafts.R, 'all', [-130, 0, 400], 'crosshair-2d');
    assert.equal(placedHip.accepted, true);
    if (!placedHip.accepted) return;
    drafts.R = placedHip.draft;
    assert.deepEqual(drafts.R.landmarks.hipCentre, [-130, 0, 400]);

    // Switching to Left leaves Right landmarks and history untouched; Left starts empty.
    assert.equal(Object.keys(drafts.L.landmarks).length, 0);
    assert.equal(drafts.L.history.length, 0);

    // Sphere-fit mode accepts 4+ 3D cortical surface points and recovers exact internal hipCentre.
    drafts.L = { ...drafts.L, sphereMode: true };
    assert.equal(allowsSurface3dPlacement(drafts.L), true);
    const centre: Vec3 = [130, 0, 400];
    const r = 24;
    for (const d of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1]] as const) {
      const step = applyOrtho3dPoint(drafts.L, 'all', [centre[0] + d[0] * r, centre[1] + d[1] * r, centre[2] + d[2] * r], 'surface-3d');
      assert.equal(step.accepted, true);
      if (step.accepted) drafts.L = step.draft;
    }
    assert.ok(drafts.L.landmarks.hipCentre && dist3(drafts.L.landmarks.hipCentre, centre) < 1e-9);

    // Undoing on Left does not disturb Right's draft.
    drafts.L = applyOrtho3dUndo(drafts.L, 'all');
    assert.equal(drafts.L.sphereSamples.length, 3);
    assert.deepEqual(drafts.R.landmarks.hipCentre, [-130, 0, 400]);

    // Regression (#5): manually dragging a fitted hipCentre clears the superseded sphere fit; Undo restores it!
    const fittedStep = applyOrtho3dPoint(drafts.L, 'all', [centre[0], centre[1], centre[2] + r], 'surface-3d');
    assert.equal(fittedStep.accepted, true);
    if (!fittedStep.accepted) return;
    assert.equal(assessOrtho3dSphere(fittedStep.draft.sphereSamples).status, 'fitted');
    const draggedHip = applyOrtho3dDragCommit(fittedStep.draft, 'hipCentre', [centre[0] + 12, centre[1], centre[2]]);
    assert.equal(draggedHip.sphereSamples.length, 0, 'Manual drag of hipCentre must clear superseded sphere samples');
    assert.equal(assessOrtho3dSphere(draggedHip.sphereSamples).fit, null);
    const undoneDrag = applyOrtho3dUndo(draggedHip, 'all');
    assert.equal(undoneDrag.sphereSamples.length, 4);
    assert.ok(undoneDrag.landmarks.hipCentre && dist3(undoneDrag.landmarks.hipCentre, centre) < 1e-9);

    // Regression (#2): poorly constrained / nearly coplanar sphere samples MUST NOT produce a runaway hipCentre!
    const shallowPts: Vec3[] = [[20, 0, 0], [-20, 0, 0], [0, 20, 0], [0, -19, 0.1]];
    assert.equal(fitSphere3D(shallowPts), null);
    assert.equal(assessOrtho3dSphere(shallowPts).status, 'underconstrained');
    let shallowDraft = { ...createInitialOrtho3dDrafts('all').R, sphereMode: true };
    let lastOutcome;
    for (const pt of shallowPts) {
      lastOutcome = applyOrtho3dPoint(shallowDraft, 'all', pt, 'surface-3d');
      assert.equal(lastOutcome.accepted, true);
      if (lastOutcome.accepted) shallowDraft = lastOutcome.draft;
    }
    assert.equal(shallowDraft.landmarks.hipCentre, undefined, 'Underconstrained sphere fit must not overwrite hipCentre');
    assert.equal(lastOutcome?.accepted && lastOutcome.sphereUnderconstrained, true);

    // Regression (#6): switching to a fresh Left draft while in Knee workflow reconciles armed target & disables sphereMode.
    const hiddenDraft = { ...createInitialOrtho3dDrafts('all').L, sphereMode: true };
    const kneeReconciled = reconcileDraftForWorkflow(hiddenDraft, 'knee');
    assert.equal(kneeReconciled.sphereMode, false);
    assert.ok(kneeReconciled.armed && landmarksForWorkflow('knee').some(s => s.id === kneeReconciled.armed));
    assert.notEqual(kneeReconciled.armed, 'hipCentre');

    // Regression (#7): placing hipCentre and pressing Undo restores armed='hipCentre' (not neckBase).
    let undoDraft = createInitialOrtho3dDrafts('all').R;
    assert.equal(undoDraft.armed, 'hipCentre');
    const hipPlaced = applyOrtho3dPoint(undoDraft, 'all', [-130, 0, 400], 'crosshair-2d');
    assert.equal(hipPlaced.accepted, true);
    if (!hipPlaced.accepted) return;
    undoDraft = hipPlaced.draft;
    assert.equal(undoDraft.armed, 'neckBase');
    undoDraft = applyOrtho3dUndo(undoDraft, 'all');
    assert.equal(undoDraft.landmarks.hipCentre, undefined);
    assert.equal(undoDraft.armed, 'hipCentre', 'Undo must restore the armed landmark so retrying places hipCentre again');

    // Surface landmarks (e.g. trochlearGroove) accept 3D surface clicks cleanly.
    const armedSurface = { ...drafts.R, armed: 'trochlearGroove' as const };
    assert.equal(allowsSurface3dPlacement(armedSurface), true);
    const placedTg = applyOrtho3dPoint(armedSurface, 'all', [-125, -24, 18], 'surface-3d');
    assert.equal(placedTg.accepted, true);

    // Regression (R3 #1): 3D surface-picked point provenance sticks to the Vec3 reference across remounts,
    // while fresh 2D MPR crosshair clicks remain unmarked.
    const surfacePt: Vec3 = [15.5, -0.5, 15.5];
    markSurfacePickedPoint(surfacePt);
    assert.equal(isSurfacePickedPoint(surfacePt), true);
    assert.equal(isSurfacePickedPoint([15.5, -0.5, 15.5]), false);
    assert.equal(isSurfacePickedPoint(null), false);

    // Regression (R3 #4): a 5th sphere sample making a fitted sphere underconstrained invalidates the old
    // sphere-derived hipCentre from measurements and copied summary, while preserving a manual hipCentre.
    let refitDraft = createInitialOrtho3dDrafts('all').R;
    refitDraft = { ...refitDraft, armed: 'kneeCentre' };
    const placedKnee = applyOrtho3dPoint(refitDraft, 'all', [0, 0, 0], 'crosshair-2d');
    assert.equal(placedKnee.accepted, true);
    if (!placedKnee.accepted) return;
    refitDraft = { ...placedKnee.draft, sphereMode: true };
    const sphereCenter: Vec3 = [0, 0, 400];
    const sphereR = 20;
    for (const d of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1]] as const) {
      const step = applyOrtho3dPoint(
        refitDraft, 'all',
        [sphereCenter[0] + d[0] * sphereR, sphereCenter[1] + d[1] * sphereR, sphereCenter[2] + d[2] * sphereR],
        'surface-3d',
      );
      assert.equal(step.accepted, true);
      if (step.accepted) refitDraft = step.draft;
    }
    assert.equal(refitDraft.hipFromSphere, true);
    assert.ok(refitDraft.landmarks.hipCentre && dist3(refitDraft.landmarks.hipCentre, sphereCenter) < 1e-9);
    assert.ok(Math.abs((computeOrtho3dMeasurements('R', refitDraft.landmarks).lengths.femurMm ?? 0) - 400) < 1e-6);

    // Add a 5th distant sample making the 5-point cloud ill-conditioned (sigmaMin / sigmaMax < 0.10) -> underconstrained.
    const badFifth = applyOrtho3dPoint(refitDraft, 'all', [250, 0, 400], 'surface-3d');
    assert.equal(badFifth.accepted, true);
    if (!badFifth.accepted) return;
    assert.equal(badFifth.sphereUnderconstrained, true);
    assert.equal(badFifth.draft.hipFromSphere, false);
    assert.equal(badFifth.draft.landmarks.hipCentre, undefined,
      'Rejected sphere refit must clear the superseded sphere-derived hipCentre');
    assert.equal(computeOrtho3dMeasurements('R', badFifth.draft.landmarks).lengths.femurMm, null,
      'Superseded sphere centre must not remain in measurements or femur length');

    // Undo restores the valid 4-point sphere fit and hipCentre cleanly; Clear pts also removes sphere-derived hipCentre.
    const restored4 = applyOrtho3dUndo(badFifth.draft, 'all');
    assert.equal(restored4.hipFromSphere, true);
    assert.ok(restored4.landmarks.hipCentre && dist3(restored4.landmarks.hipCentre, sphereCenter) < 1e-9);
    const clearedSphere = applyOrtho3dClearSphere(restored4);
    assert.equal(clearedSphere.sphereSamples.length, 0);
    assert.equal(clearedSphere.landmarks.hipCentre, undefined);
    const undoneClearSphere = applyOrtho3dUndo(clearedSphere, 'all');
    assert.equal(undoneClearSphere.sphereSamples.length, 4);
    assert.equal(undoneClearSphere.hipFromSphere, true);
    assert.ok(undoneClearSphere.landmarks.hipCentre && dist3(undoneClearSphere.landmarks.hipCentre, sphereCenter) < 1e-9);

    // Separately placed manual hipCentre MUST be preserved through underconstrained sphere samples and Clear pts.
    let manualDraft = createInitialOrtho3dDrafts('all').R;
    const manualHip = applyOrtho3dPoint(manualDraft, 'all', [0, 0, 400], 'crosshair-2d');
    assert.equal(manualHip.accepted, true);
    if (!manualHip.accepted) return;
    manualDraft = { ...manualHip.draft, sphereMode: true };
    assert.equal(manualDraft.hipFromSphere, false);
    for (const pt of shallowPts) {
      const step = applyOrtho3dPoint(manualDraft, 'all', pt, 'surface-3d');
      assert.equal(step.accepted, true);
      if (step.accepted) manualDraft = step.draft;
    }
    assert.deepEqual(manualDraft.landmarks.hipCentre, [0, 0, 400],
      'Underconstrained sphere samples must preserve a separately placed manual hipCentre');
    const clearedManualSphere = applyOrtho3dClearSphere(manualDraft);
    assert.deepEqual(clearedManualSphere.landmarks.hipCentre, [0, 0, 400],
      'Clearing sphere samples must preserve a separately placed manual hipCentre');
  });

  it('fits the 3D femoral head sphere accurately and rejects degenerate inputs', () => {
    const centre = phantom.legs.R.landmarks.hipCentre as Vec3;
    const radius = phantom.legs.R.landmarks.femoralHeadRadiusMm;
    const invSqrt3 = 1 / Math.sqrt(3);
    const dirs: Vec3[] = [
      [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [invSqrt3, invSqrt3, -invSqrt3],
    ];
    const exactPts: Vec3[] = dirs.map(d => [centre[0] + d[0] * radius, centre[1] + d[1] * radius, centre[2] + d[2] * radius]);
    const exactFit = fitSphere3D(exactPts);
    assert.ok(exactFit);
    assert.ok(dist3(exactFit.center, centre) < 1e-10);
    assert.ok(Math.abs(exactFit.radiusMm - radius) < 1e-10);
    assert.ok(exactFit.rmsErrorMm < 1e-10);

    // Sub-voxel noise (+/-0.18 mm) still recovers center & radius within the 0.30 mm Bench 1 gate.
    const offsets = [0.18, -0.15, 0.12, -0.18, 0.14, -0.11];
    const noisyPts: Vec3[] = dirs.map((d, i) => [
      centre[0] + d[0] * (radius + offsets[i]),
      centre[1] + d[1] * (radius + offsets[i]),
      centre[2] + d[2] * (radius + offsets[i]),
    ]);
    const noisyFit = fitSphere3D(noisyPts);
    assert.ok(noisyFit);
    assert.ok(dist3(noisyFit.center, centre) < 0.30);
    assert.ok(Math.abs(noisyFit.radiusMm - radius) < 0.25);
    assert.ok(noisyFit.rmsErrorMm < 0.20);

    // Rejects < 4 points and coplanar points cleanly.
    assert.equal(fitSphere3D(exactPts.slice(0, 3)), null);
    assert.equal(fitSphere3D([[0, 0, 10], [10, 0, 10], [0, 10, 10], [10, 10, 10], [5, 5, 10]]), null);
  });

  it('computes partial workflows cleanly, fails visibly on degenerate vectors, and formats de-identified summaries', () => {
    const lmR = toLandmarks(phantom.legs.R.landmarks);
    // Only 4 TT-TG landmarks -> computes TT-TG and leaves all others undefined.
    const ttOnly = computeOrtho3dMeasurements('R', {
      posteriorCondyleMedial: lmR.posteriorCondyleMedial,
      posteriorCondyleLateral: lmR.posteriorCondyleLateral,
      trochlearGroove: lmR.trochlearGroove,
      tibialTubercle: lmR.tibialTubercle,
    });
    assert.ok(ttOnly.metrics.ttTg && Math.abs(ttOnly.metrics.ttTg.value - 22.0) < 1e-4);
    assert.equal(ttOnly.metrics.femoralAnteversion, undefined);
    assert.equal(ttOnly.metrics.hka, undefined);

    // Femoral anteversion without kneeCentre falls back explicitly to CT axial axis.
    const avOnly = computeOrtho3dMeasurements('R', {
      hipCentre: lmR.hipCentre,
      neckBase: lmR.neckBase,
      posteriorCondyleMedial: lmR.posteriorCondyleMedial,
      posteriorCondyleLateral: lmR.posteriorCondyleLateral,
    });
    assert.ok(avOnly.metrics.femoralAnteversion);
    assert.equal(avOnly.metrics.femoralAnteversion.referenceAxis, 'axial-ct');
    assert.ok(Math.abs(avOnly.metrics.femoralAnteversion.value - 28.0) < 0.01);

    // Tibial torsion without knee/ankle centres also reports CT axial fallback.
    const ttRotOnly = computeOrtho3dMeasurements('R', {
      proximalTibialPostMedial: lmR.proximalTibialPostMedial,
      proximalTibialPostLateral: lmR.proximalTibialPostLateral,
      medialMalleolus: lmR.medialMalleolus,
      lateralMalleolus: lmR.lateralMalleolus,
    });
    assert.ok(ttRotOnly.metrics.tibialTorsion);
    assert.equal(ttRotOnly.metrics.tibialTorsion.referenceAxis, 'axial-ct');
    assert.ok(Math.abs(ttRotOnly.metrics.tibialTorsion.value - 34.0) < 0.01);

    // Coincident landmarks return undefined (never NaN).
    const degen = computeOrtho3dMeasurements('R', {
      hipCentre: [0, 0, 100],
      neckBase: [0, 0, 100],
      posteriorCondyleMedial: [10, 0, 0],
      posteriorCondyleLateral: [10, 0, 0],
    });
    assert.equal(degen.metrics.femoralAnteversion, undefined);

    // Workflow subsets are non-empty and strictly bounded.
    assert.equal(landmarksForWorkflow('all').length, ORTHO3D_LANDMARKS.length);
    assert.ok(landmarksForWorkflow('rotation').length < ORTHO3D_LANDMARKS.length);
    assert.ok(landmarksForWorkflow('knee').length < ORTHO3D_LANDMARKS.length);
    assert.ok(landmarksForWorkflow('coronal').length < ORTHO3D_LANDMARKS.length);

    // De-identified clinical summary contains zero patient identifiers.
    const full = computeOrtho3dMeasurements('R', lmR);
    const summaryLabels = {
      header: 'Ortho 3D alignment',
      sideName: 'Right',
      metricNames: {
        femoralAnteversion: 'Femoral anteversion',
        tibialTorsion: 'Tibial torsion',
        posteriorTibialSlope: 'Posterior tibial slope',
        ttTg: 'TT-TG distance',
        hka: '3D HKA',
        mLDFA: '3D mLDFA',
        MPTA: '3D MPTA',
        LDTA: '3D LDTA',
      },
      femurLength: 'Femur length',
      tibiaLength: 'Tibia length',
      limbLength: 'Hip-to-ankle length',
      normalWord: 'normal',
      outOfRangeWord: 'out of range',
      axialReferenceLabel: 'CT axial',
      emptyNotice: 'No complete 3D measurements yet.',
    };
    const summary = formatOrtho3dSummary(full, summaryLabels);
    assert.match(summary, /Femoral anteversion: 28\.1° \(10-20°, out of range\)/);
    assert.match(summary, /TT-TG distance: 22\.0 mm \(9-15 mm, out of range, CT axial\)/);
    assert.doesNotMatch(summary, /SYNTHETIC|PATIENT/i);

    // Regression (#14): partial CT-axial anteversion summary preserves the CT axial label.
    const partialSummary = formatOrtho3dSummary(avOnly, summaryLabels);
    assert.match(partialSummary, /Femoral anteversion: 28\.0° \(10-20°, out of range, CT axial\)/);

    const emptySummary = formatOrtho3dSummary(computeOrtho3dMeasurements('L', {}), summaryLabels);
    assert.match(emptySummary, /No complete 3D measurements yet/);
  });
});
