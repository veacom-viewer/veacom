import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { coras } from '../src/imaging/deformity/analysis';
import {
  autoPlanOsteotomy, defaultTargetWbl, kneeJointLineObliquity, simulatedKneeJointLineObliquity,
} from '../src/imaging/deformity/autoplan';
import { measureLeg, type LegInput } from '../src/imaging/deformity/measure';
import { rotate, type Point } from '../src/imaging/deformity/plane';
import { activePlan, newPlan, type FilmPlans } from '../src/ui/deformityStore';
import { applyAutoPlan } from '../src/ui/deformityPlan';

const deg = Math.PI / 180;

const assertClose = (actual: number | null | undefined, expected: number, digits = 2, note?: string) => {
  assert.equal(typeof actual, 'number', note ?? `expected number, got ${actual}`);
  assert.ok(Math.abs(actual! - expected) < 10 ** -digits, `${note ?? ''} expected ${expected}, got ${actual}`);
};

/**
 * Builds a synthetic calibrated standing leg (mm = [1, 1], Right leg: lateral = [-1, 0]) with controlled
 * mLDFA, MPTA, HKA (varus positive) and JLCA (medial convergence positive), oriented with hip->ankle vertical.
 */
function syntheticLeg(params: {
  side?: 'R' | 'L';
  mLDFA?: number;
  MPTA?: number;
  jlca?: number;
  spacing?: readonly [number, number] | null;
} = {}): LegInput {
  const side = params.side ?? 'R';
  const latSign = side === 'R' ? -1 : 1; // Right leg: lateral is -x; Left leg: lateral is +x.
  const mLDFA = params.mLDFA ?? 88;
  const MPTA = params.MPTA ?? 87;
  const jlca = params.jlca ?? 0;
  const spacing = params.spacing === undefined ? ([1, 1] as const) : params.spacing;
  const px = (p: Point): Point => spacing ? [p[0] / spacing[0], p[1] / spacing[1]] : p;

  // Compute mechanical deformity from Paley equation: HKA ≈ (mLDFA - 90) + (90 - MPTA) + JLCA = mLDFA - MPTA + JLCA.
  // Construct exact joint lines around a knee centre at (0, 420), femur length 420 mm, tibia length 380 mm.
  const femLen = 420, tibLen = 380;
  const hkaVarus = (mLDFA - 90) + (90 - MPTA) + jlca; // positive = varus (knee lateral to hip-ankle line)
  const femTilt = (hkaVarus / 2) * deg;
  const tibTilt = (hkaVarus / 2) * deg;

  // Knee sits at K = (0, 420); hip sits medially/upward, ankle sits medially/downward for varus.
  const K: Point = [0, 420];
  const H: Point = [K[0] - latSign * femLen * Math.sin(femTilt), K[1] - femLen * Math.cos(femTilt)];
  const A: Point = [K[0] - latSign * tibLen * Math.sin(tibTilt), K[1] + tibLen * Math.cos(tibTilt)];

  // Rotate the whole leg rigidly so hip -> ankle is vertical (standing weight-bearing axis).
  const haAngle = Math.atan2(A[0] - H[0], A[1] - H[1]) * 180 / Math.PI;
  const turn = (p: Point): Point => {
    const r = rotate([p[0] - H[0], p[1] - H[1]], haAngle);
    return [H[0] + r[0], H[1] + r[1]];
  };

  const fUp = [H[0] - K[0], H[1] - K[1]] as Point;
  const fUnit = [fUp[0] / Math.hypot(fUp[0], fUp[1]), fUp[1] / Math.hypot(fUp[0], fUp[1])] as Point;
  const tDown = [A[0] - K[0], A[1] - K[1]] as Point;
  const tUnit = [tDown[0] / Math.hypot(tDown[0], tDown[1]), tDown[1] / Math.hypot(tDown[0], tDown[1])] as Point;

  // Build femoral condyle line pointing laterally at exact angle mLDFA from femurAxis (pointing proximally).
  const condLat = [rotate(fUnit, mLDFA), rotate(fUnit, -mLDFA)].find(v => v[0] * latSign > 0)!;
  // Build tibial plateau line pointing medially at exact angle MPTA from tibiaAxis (pointing distally).
  const platMed = [rotate(tUnit, MPTA), rotate(tUnit, -MPTA)].find(v => v[0] * latSign < 0)!;
  const platLat: Point = [-platMed[0], -platMed[1]];

  const halfW = 38;
  const fLat: Point = [K[0] + halfW * condLat[0], K[1] + halfW * condLat[1]];
  const fMed: Point = [K[0] - halfW * condLat[0], K[1] - halfW * condLat[1]];
  const tKnee: Point = [K[0], K[1] + 8];
  const tLat: Point = [tKnee[0] + halfW * platLat[0], tKnee[1] + halfW * platLat[1]];
  const tMed: Point = [tKnee[0] - halfW * platLat[0], tKnee[1] - halfW * platLat[1]];

  // Plafond at normal LDTA = 89° to proximal tibia axis.
  const tUp: Point = [-tUnit[0], -tUnit[1]];
  const plafLat = [rotate(tUp, 89), rotate(tUp, -89)].find(v => v[0] * latSign > 0)!;
  const pLat: Point = [A[0] + 16 * plafLat[0], A[1] + 16 * plafLat[1]];
  const pMed: Point = [A[0] - 16 * plafLat[0], A[1] - 16 * plafLat[1]];

  const head = [[-20, 0], [0, -20], [20, 0]].map(([dx, dy]) => turn([H[0] + dx, H[1] + dy]));
  const gt = turn([H[0] + latSign * 45, H[1] + 2]);

  return {
    side,
    mmPerPixel: spacing ? [spacing[0], spacing[1]] : null,
    lateral: [latSign, 0],
    points: {
      femoralHeadContour: head.map(px),
      greaterTrochanterTip: [px(gt)],
      kneeCentre: [px(turn(K))],
      ankleCentre: [px(turn(A))],
      femoralCondyleMedial: [px(turn(fMed))],
      femoralCondyleLateral: [px(turn(fLat))],
      tibialPlateauMedial: [px(turn(tMed))],
      tibialPlateauLateral: [px(turn(tLat))],
      plafondMedial: [px(turn(pMed))],
      plafondLateral: [px(turn(pLat))],
    },
  };
}

describe('AO / Paley automated osteotomy planner', () => {
  it('recognises an aligned normal leg and does not recommend an unnecessary osteotomy', () => {
    const input = syntheticLeg({ mLDFA: 88, MPTA: 87, jlca: 0 });
    const leg = measureLeg(input);
    const res = autoPlanOsteotomy(input, leg, coras(leg, input.mmPerPixel, input.lateral), { targetWblPercent: 50 });
    assert.equal(res.status, 'aligned');
    assert.equal(res.candidates.length, 0);
    assert.equal(res.recommendedId, null);
  });

  it('fails visibly with explicit missing reason when landmarks or side are absent', () => {
    const input = syntheticLeg({ mLDFA: 88, MPTA: 81 });
    const noSide: LegInput = { ...input, lateral: null };
    assert.equal(autoPlanOsteotomy(noSide, measureLeg(noSide), { femur: null, tibia: null }).missing, 'side');

    const noAnkle: LegInput = { ...input, points: { ...input.points, ankleCentre: undefined } };
    assert.equal(autoPlanOsteotomy(noAnkle, measureLeg(noAnkle), { femur: null, tibia: null }).missing, 'landmarks');
  });

  it('recommends single OWHTO for isolated tibial varus and hits 62.5% and 67.5% WBL targets cleanly', () => {
    const input = syntheticLeg({ mLDFA: 88, MPTA: 81, jlca: 0 });
    const leg = measureLeg(input);
    assertClose(leg.values.MPTA.value, 81, 1);
    assertClose(leg.values.mLDFA.value, 88, 1);
    assert.equal(defaultTargetWbl(leg), 62.5);

    for (const target of [55, 62.5, 67.5]) {
      const res = autoPlanOsteotomy(input, leg, coras(leg, input.mmPerPixel, input.lateral), { targetWblPercent: target });
      assert.equal(res.status, 'ready');
      assert.equal(res.origin, 'tibia');
      assert.equal(res.recommendedId, 'hto');
      const hto = res.candidates.find(c => c.id === 'hto')!;
      assert.equal(hto.feasible, true);
      assert.equal(hto.cuts.length, 1);
      assert.equal(hto.cuts[0].bone, 'tibia');
      assert.equal(hto.cuts[0].wedge, 'opening');
      assert.equal(hto.cuts[0].direction, 'valgus');
      assertClose(hto.simulation.leg.values.WBL.value, target, 0);
      assert.ok(hto.simulation.leg.values.MPTA.value! <= 95);
      assert.ok(Math.abs(hto.jloAfter!) <= 4.0);
    }
  });

  it('recommends single closing-wedge DFO for isolated femoral valgus and preserves standing KJLO', () => {
    const input = syntheticLeg({ mLDFA: 80, MPTA: 88, jlca: 0 });
    const leg = measureLeg(input);
    assertClose(leg.values.mLDFA.value, 80, 1);
    assert.equal(defaultTargetWbl(leg), 50);

    const res = autoPlanOsteotomy(input, leg, coras(leg, input.mmPerPixel, input.lateral));
    assert.equal(res.status, 'ready');
    assert.equal(res.deformity, 'valgus');
    assert.equal(res.origin, 'femur');
    assert.equal(res.recommendedId, 'dfo');

    const dfo = res.candidates.find(c => c.id === 'dfo')!;
    assert.equal(dfo.feasible, true);
    assert.equal(dfo.cuts[0].bone, 'femur');
    assert.equal(dfo.cuts[0].wedge, 'closing');
    assert.equal(dfo.cuts[0].direction, 'varus');
    assertClose(dfo.simulation.leg.values.WBL.value, 50, 0);
    assertClose(dfo.simulation.leg.values.MPTA.value, 88, 1);
    assert.ok(Math.abs(dfo.jloAfter!) <= 4.0);
  });

  it('flags single-HTO MPTA/KJLO violation in severe combined varus and recommends Double-Level (DLO)', () => {
    // Severe varus: femoral varus mLDFA=94° + tibial varus MPTA=84° -> HKA ~10° varus;
    // pushing WBL to 62.5% with single HTO drives MPTA > 95° and KJLO > 4°, triggering AO Double-Level.
    const input = syntheticLeg({ mLDFA: 94, MPTA: 84, jlca: 0 });
    const leg = measureLeg(input);
    const res = autoPlanOsteotomy(input, leg, coras(leg, input.mmPerPixel, input.lateral), { targetWblPercent: 62.5 });
    assert.equal(res.status, 'ready');
    assert.equal(res.origin, 'combined');
    assert.equal(res.recommendedId, 'dlo');

    const hto = res.candidates.find(c => c.id === 'hto')!;
    assert.equal(hto.feasible, false);
    assert.ok(hto.violations.some(v => v.code === 'mpta_high' || v.code === 'jlo_high' || v.code === 'mldfa_high'));

    const dlo = res.candidates.find(c => c.id === 'dlo')!;
    assert.equal(dlo.feasible, true);
    assert.equal(dlo.cuts.length, 2);
    assert.equal(dlo.cuts[0].bone, 'femur');
    assert.equal(dlo.cuts[1].bone, 'tibia');
    assertClose(dlo.simulation.leg.values.WBL.value, 62.5, 0);
    assert.ok(dlo.simulation.leg.values.MPTA.value! <= 95);
    assert.ok(dlo.simulation.leg.values.mLDFA.value! >= 84 && dlo.simulation.leg.values.mLDFA.value! <= 91);
    assert.ok(Math.abs(dlo.jloAfter!) <= 4.0);
  });

  it('preserves identical recommendations across left legs and non-square pixel spacing', () => {
    const right = syntheticLeg({ side: 'R', mLDFA: 88, MPTA: 82, spacing: [1, 1] });
    const leftNonSq = syntheticLeg({ side: 'L', mLDFA: 88, MPTA: 82, spacing: [0.2, 0.35] });
    const rRes = autoPlanOsteotomy(right, measureLeg(right), coras(measureLeg(right), right.mmPerPixel, right.lateral), { targetWblPercent: 62.5 });
    const lRes = autoPlanOsteotomy(leftNonSq, measureLeg(leftNonSq), coras(measureLeg(leftNonSq), leftNonSq.mmPerPixel, leftNonSq.lateral), { targetWblPercent: 62.5 });

    assert.equal(lRes.recommendedId, rRes.recommendedId);
    const rHto = rRes.candidates.find(c => c.id === 'hto')!;
    const lHto = lRes.candidates.find(c => c.id === 'hto')!;
    assertClose(lHto.cuts[0].degrees, rHto.cuts[0].degrees, 1);
    assertClose(lHto.jloAfter, rHto.jloAfter!, 1);
    assertClose(lHto.totalWedge, rHto.totalWedge, 0);
  });

  it('flags significant intra-articular JLCA (> 3°) and reduces bony correction when JLCA compensation is enabled', () => {
    const input = syntheticLeg({ mLDFA: 88, MPTA: 84, jlca: 5 });
    const leg = measureLeg(input);
    const raw = autoPlanOsteotomy(input, leg, coras(leg, input.mmPerPixel, input.lateral), { targetWblPercent: 62.5, compensateJlca: false });
    const comp = autoPlanOsteotomy(input, leg, coras(leg, input.mmPerPixel, input.lateral), { targetWblPercent: 62.5, compensateJlca: true });

    assert.ok(raw.jlcaWarningDeg !== null && raw.jlcaWarningDeg > 4.5);
    assert.ok(comp.effectiveWblPercent < raw.effectiveWblPercent);
    const rawHto = raw.candidates.find(c => c.id === 'hto')!;
    const compHto = comp.candidates.find(c => c.id === 'hto')!;
    assert.ok(compHto.cuts[0].degrees < rawHto.cuts[0].degrees);
  });

  it('recommends a mid-shaft CORA cut when a bent tibia has normal local joint angles and an intra-bone CORA', () => {
    // Build a tibia bent 12° mid-shaft 140 mm below a normal MPTA=87° plateau and normal LDTA=89° plafond.
    const K: Point = [0, 400];
    const C: Point = [140 * Math.sin(3 * deg), 400 + 140 * Math.cos(3 * deg)];
    const q: Point = [Math.sin(-9 * deg), Math.cos(-9 * deg)];
    const A: Point = [C[0] + 240 * q[0], C[1] + 240 * q[1]];
    const up: Point = [-q[0], -q[1]];
    const L = [rotate(up, 89), rotate(up, -89)].find(v => v[0] < 0)!;
    const input: LegInput = {
      side: 'R', mmPerPixel: [1, 1], lateral: [-1, 0],
      points: {
        femoralHeadContour: [[-20, 0], [0, -20], [20, 0]],
        greaterTrochanterTip: [[-45, 0]],
        kneeCentre: [K],
        ankleCentre: [A],
        femoralCondyleMedial: [[35, 398]],
        femoralCondyleLateral: [[-35, 402]],
        tibialPlateauMedial: [[35, 410]],
        tibialPlateauLateral: [[-35, 410]],
        plafondMedial: [[A[0] - 15 * L[0], A[1] - 15 * L[1]]],
        plafondLateral: [[A[0] + 15 * L[0], A[1] + 15 * L[1]]],
      },
    };
    const leg = measureLeg(input);
    const legCora = coras(leg, input.mmPerPixel, input.lateral);
    assert.ok(legCora.tibia && legCora.tibia.magnitude > 10);
    const res = autoPlanOsteotomy(input, leg, legCora, { targetWblPercent: 50 });
    assert.equal(res.status, 'ready');
    assert.ok(res.candidates.some(c => c.id === 'cora_tibia'));
  });

  it('computes standing KJLO accurately before and after simulation and applies strategy via applyAutoPlan', () => {
    const input = syntheticLeg({ mLDFA: 88, MPTA: 81 });
    const leg = measureLeg(input);
    const beforeJlo = kneeJointLineObliquity(leg, input.mmPerPixel, input.lateral);
    assert.ok(beforeJlo !== null && Math.abs(beforeJlo) < 8);

    const res = autoPlanOsteotomy(input, leg, coras(leg, input.mmPerPixel, input.lateral), { targetWblPercent: 62.5 });
    const hto = res.candidates.find(c => c.id === 'hto')!;
    const afterJlo = simulatedKneeJointLineObliquity(leg, hto.simulation.leg, input.mmPerPixel, input.lateral);
    assertClose(afterJlo, hto.jloAfter!, 6);
    // An opening-wedge valgus HTO shifts standing KJLO toward lateral-down (more positive) vs pre-op tibia vara.
    assert.ok(afterJlo! > beforeJlo!);

    const plan = newPlan('R');
    const film: FilmPlans = {
      seriesId: 's1', frame: 0, sopInstanceUid: '1.2.3', frameNumber: 1,
      plans: [plan], active: plan.id, marker: null,
    };
    const applied = applyAutoPlan(film, hto.cuts);
    assert.equal(activePlan(applied).osteotomies.length, 1);
    assert.equal(activePlan(applied).activeCut, 0);
    assert.ok(activePlan(applied).osteotomies[0].id);
  });
});
