import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { lowerLimbPhantom } from '../tools/fixtures/make-lowerlimb-ct.mjs';
import {
  computeOrtho3dMeasurements, fitSphere3D, formatOrtho3dSummary, landmarksForWorkflow, ORTHO3D_LANDMARKS,
  type Ortho3dLandmarks,
} from '../src/imaging/surgical/ortho3d';
import { applyRigid3, dist3, rigid3AboutPivot } from '../src/imaging/surgical/se3';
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
    }
  });

  it('is strictly SE(3) rigid-body invariant under arbitrary 3D rotation and translation', () => {
    const xf = rigid3AboutPivot([0, 0, 0], [0.32, -0.71, 0.62], 27.6, [48.5, -23.1, 91.4]);
    for (const side of ['R', 'L'] as const) {
      const raw = toLandmarks(phantom.legs[side].landmarks);
      const rotated: Ortho3dLandmarks = {};
      for (const [key, pt] of Object.entries(raw)) {
        if (pt) rotated[key as keyof Ortho3dLandmarks] = applyRigid3(xf, pt);
      }
      const base = computeOrtho3dMeasurements(side, raw);
      const moved = computeOrtho3dMeasurements(side, rotated);

      for (const key of Object.keys(base.metrics) as Array<keyof typeof base.metrics>) {
        const a = base.metrics[key], b = moved.metrics[key];
        assert.ok(a && b);
        assert.ok(Math.abs(a.value - b.value) < 1e-9, `${side} ${key} shifted by ${Math.abs(a.value - b.value)}`);
      }
      assert.ok(Math.abs((base.lengths.femurMm ?? 0) - (moved.lengths.femurMm ?? 0)) < 1e-9);
      assert.ok(Math.abs((base.lengths.tibiaMm ?? 0) - (moved.lengths.tibiaMm ?? 0)) < 1e-9);
      assert.ok(Math.abs((base.lengths.limbMm ?? 0) - (moved.lengths.limbMm ?? 0)) < 1e-9);
    }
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
      emptyNotice: 'No complete 3D measurements yet.',
    };
    const summary = formatOrtho3dSummary(full, summaryLabels);
    assert.match(summary, /Femoral anteversion: 28\.1°/);
    assert.match(summary, /TT-TG distance: 22\.0 mm/);
    assert.doesNotMatch(summary, /SYNTHETIC|PATIENT/i);

    const emptySummary = formatOrtho3dSummary(computeOrtho3dMeasurements('L', {}), summaryLabels);
    assert.match(emptySummary, /No complete 3D measurements yet/);
  });
});
