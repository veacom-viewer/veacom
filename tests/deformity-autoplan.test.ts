import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';
import { coras } from '../src/imaging/deformity/analysis';
import {
  AUTOPLAN_RULE_SPECS, AUTOPLAN_RULES_VERSION, autoPlanOsteotomy, DEFAULT_AUTOPLAN_RULES, defaultTargetWbl, type AutoPlanLimits,
  kneeJointLineObliquity, PLATEAU_WIDTH_DEFINITION, propagateMetricSigma, simulatedKneeJointLineObliquity,
  targetWblPointOnPlateau, WBL_PRESET_SPECS, type LandmarkSigma,
} from '../src/imaging/deformity/autoplan';
import { measureLeg, type LegInput } from '../src/imaging/deformity/measure';
import { rotate, type Point } from '../src/imaging/deformity/plane';
import { activePlan, newPlan, type FilmPlans } from '../src/ui/deformityStore';
import { acceptSuggestions, applyAutoPlan, moveHandle, withSuggestions } from '../src/ui/deformityPlan';

const deg = Math.PI / 180;

const assertClose = (actual: number | null | undefined, expected: number, digits = 2, note?: string) => {
  assert.equal(typeof actual, 'number', note ?? `expected number, got ${actual}`);
  assert.ok(Math.abs(actual! - expected) < 10 ** -digits, `${note ?? ''} expected ${expected}, got ${actual}`);
};

const unitVec = (v: Point): Point => {
  const n = Math.hypot(v[0], v[1]);
  return [v[0] / n, v[1] / n];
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
  jointHalf?: number;
  spacing?: readonly [number, number] | null;
} = {}): LegInput {
  const side = params.side ?? 'R';
  const latSign = side === 'R' ? -1 : 1; // Right leg: lateral is -x; Left leg: lateral is +x.
  const mLDFA = params.mLDFA ?? 88;
  const MPTA = params.MPTA ?? 87;
  const jlca = params.jlca ?? 0;
  const spacing = params.spacing === undefined ? ([1, 1] as const) : params.spacing;
  const px = (p: Point): Point => spacing ? [p[0] / spacing[0], p[1] / spacing[1]] : p;

  const femLen = 420, tibLen = 380;
  const hkaVarus = (mLDFA - 90) + (90 - MPTA) + jlca;
  const femTilt = (hkaVarus / 2) * deg;
  const tibTilt = (hkaVarus / 2) * deg;

  const K: Point = [0, 420];
  const H: Point = [K[0] - latSign * femLen * Math.sin(femTilt), K[1] - femLen * Math.cos(femTilt)];
  const A: Point = [K[0] - latSign * tibLen * Math.sin(tibTilt), K[1] + tibLen * Math.cos(tibTilt)];

  const haAngle = Math.atan2(A[0] - H[0], A[1] - H[1]) * 180 / Math.PI;
  const turn = (p: Point): Point => {
    const r = rotate([p[0] - H[0], p[1] - H[1]], haAngle);
    return [H[0] + r[0], H[1] + r[1]];
  };

  const fUp = [H[0] - K[0], H[1] - K[1]] as Point;
  const fUnit = [fUp[0] / Math.hypot(fUp[0], fUp[1]), fUp[1] / Math.hypot(fUp[0], fUp[1])] as Point;
  const tDown = [A[0] - K[0], A[1] - K[1]] as Point;
  const tUnit = [tDown[0] / Math.hypot(tDown[0], tDown[1]), tDown[1] / Math.hypot(tDown[0], tDown[1])] as Point;

  const condLat = [rotate(fUnit, mLDFA), rotate(fUnit, -mLDFA)].find(v => v[0] * latSign > 0)!;
  const platMed = [rotate(tUnit, MPTA), rotate(tUnit, -MPTA)].find(v => v[0] * latSign < 0)!;
  const platLat: Point = [-platMed[0], -platMed[1]];

  const halfW = params.jointHalf ?? 38;
  const fLat: Point = [K[0] + halfW * condLat[0], K[1] + halfW * condLat[1]];
  const fMed: Point = [K[0] - halfW * condLat[0], K[1] - halfW * condLat[1]];
  const tKnee: Point = [K[0], K[1] + 8];
  const tLat: Point = [tKnee[0] + halfW * platLat[0], tKnee[1] + halfW * platLat[1]];
  const tMed: Point = [tKnee[0] - halfW * platLat[0], tKnee[1] - halfW * platLat[1]];

  const tUp: Point = [-tUnit[0], -tUnit[1]];
  const plafLat = [rotate(tUp, 89), rotate(tUp, -89)].find(v => v[0] * latSign > 0)!;
  const pLat: Point = [A[0] + 16 * plafLat[0], A[1] + 16 * plafLat[1]];
  const pMed: Point = [A[0] - 16 * plafLat[0], A[1] - 16 * plafLat[1]];

  const head = [[-20, 0], [0, -20], [20, 0]].map(([dx, dy]) => turn([H[0] + dx, H[1] + dy]));
  const gt = turn([H[0] + latSign * 45, H[1] + 2]);

  return {
    side,
    mmPerPixel: spacing ? [spacing[0], spacing[1]] : null,
    lateral: [latSign / (spacing?.[0] ?? 1), 0],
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
    assert.ok(res.why.some(step => step.rule === 'aligned'));
  });

  it('distinguishes neutral pre-op deformity from valgus correction direction when targeting 62.5%', () => {
    const input = syntheticLeg({ mLDFA: 88, MPTA: 88, jlca: 0 });
    const leg = measureLeg(input);
    assertClose(leg.values.HKA.value, 0, 2);
    const res = autoPlanOsteotomy(input, leg, coras(leg, input.mmPerPixel, input.lateral), { targetWblPercent: 62.5 });
    assert.equal(res.deformity, 'neutral');
    assert.equal(res.correctionDirection, 'valgus');
    assert.equal(res.recommendedId, 'hto');
  });

  it('fails visibly with explicit missing reason when landmarks or side are absent', () => {
    const input = syntheticLeg({ mLDFA: 88, MPTA: 81 });
    const noSide: LegInput = { ...input, lateral: null };
    assert.equal(autoPlanOsteotomy(noSide, measureLeg(noSide), { femur: null, tibia: null }).missing, 'side');

    const noAnkle: LegInput = { ...input, points: { ...input.points, ankleCentre: undefined } };
    assert.equal(autoPlanOsteotomy(noAnkle, measureLeg(noAnkle), { femur: null, tibia: null }).missing, 'landmarks');
  });

  it('recommends single OWHTO for textbook isolated tibial varus across 55%, 62.5%, and 67.5% targets', () => {
    const input = syntheticLeg({ mLDFA: 88, MPTA: 82, jlca: 0 });
    const leg = measureLeg(input);
    assertClose(leg.values.MPTA.value, 82, 1);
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
      assert.equal(hto.wedgeApproximate, true);
      assertClose(hto.simulation.leg.values.WBL.value, target, 0);
      assert.ok(hto.simulation.leg.values.MPTA.value! <= 95);
      assert.ok(Math.abs(hto.jloAfter!) <= 5.0);
    }
  });

  it('favours the single HTO at the limit, not a second cut, when HTO misses a guardrail within the near-miss margin and DLO is within limits', () => {
    const input = syntheticLeg({ mLDFA: 88, MPTA: 82, jlca: 0 });
    const leg = measureLeg(input);
    const legCora = coras(leg, input.mmPerPixel, input.lateral);
    const base = autoPlanOsteotomy(input, leg, legCora, { targetWblPercent: 62.5 });
    const baseHto = base.candidates.find(c => c.id === 'hto')!;
    const htoMpta = baseHto.simulation.leg.values.MPTA.value!;
    // Tighten mptaMax just 0.2° below HTO's MPTA (within the 0.5° dloSingleMissMinDeg margin) while DLO remains
    // within every guardrail. The planner must not add a cut to a normal femur for a miss this small, and it must
    // not report that no strategy satisfies the limits either: the single HTO is favoured at the limit and the
    // double-level plan is named as the alternative.
    const nearLimit = Number((htoMpta - 0.2).toFixed(2));
    const near = autoPlanOsteotomy(input, leg, legCora, {
      targetWblPercent: 62.5,
      limits: { mptaMax: nearLimit },
    });
    const nearHto = near.candidates.find(c => c.id === 'hto')!;
    assert.equal(nearHto.feasible, false);
    assert.equal(near.candidates.find(c => c.id === 'dlo')!.feasible, true);
    assert.equal(near.status, 'ready');
    assert.equal(near.recommendedId, 'hto');
    assert.equal(nearHto.recommended, true);
    assert.ok(near.why.some(step => step.rule === 'tibial_single_at_limit' && /DLO/.test(step.summary)));
    assert.ok(!near.why.some(step => step.rule === 'no_strategy_within_limits'));

    // With the margin set to 0 only plans within every guardrail are favoured: the double-level plan.
    const strict = autoPlanOsteotomy(input, leg, legCora, {
      targetWblPercent: 62.5,
      limits: { mptaMax: nearLimit },
      rules: { dloSingleMissMinDeg: 0 },
    });
    assert.equal(strict.status, 'ready');
    assert.equal(strict.recommendedId, 'dlo');
    assert.ok(strict.why.some(step => step.rule === 'tibial_to_dlo'));
  });

  it('never reports no_strategy_within_limits while a tibial, femoral or double-level candidate is within every guardrail', () => {
    let refused = 0, planned = 0, atLimit = 0;
    // Default limits, a few tightened sets, and a fine sweep of the joint-line limit so that near misses occur.
    const limitSets: Array<Partial<AutoPlanLimits>> = [{}, { jloMax: 3 }, { mptaMax: 92, mldfaMin: 86 }, { mptaMax: 93.4 }, { jloMax: 4.6 },
      ...Array.from({ length: 14 }, (_, k) => ({ jloMax: Number((2.6 + 0.25 * k).toFixed(2)) }))];
    for (const mLDFA of [80, 83, 85.5, 88, 90.5, 93]) {
      for (const MPTA of [80, 83, 85.5, 88, 90.5, 93]) {
        for (const jlca of [0, 3]) {
          for (const limits of limitSets) {
            const input = syntheticLeg({ mLDFA, MPTA, jlca });
            const leg = measureLeg(input);
            const res = autoPlanOsteotomy(input, leg, coras(leg, input.mmPerPixel, input.lateral), { limits });
            const at = `mLDFA ${mLDFA}, MPTA ${MPTA}, JLCA ${jlca}, limits ${JSON.stringify(limits)}`;
            const within = res.candidates.filter(c => c.feasible && (c.id === 'hto' || c.id === 'dfo' || c.id === 'dlo')).map(c => c.id);
            if (res.status === 'no_strategy_within_limits') {
              refused += 1;
              assert.deepEqual(within, [], `refused although ${within.join(', ')} is within every guardrail (${at})`);
            }
            if (res.recommendedId) {
              planned += 1;
              const favoured = res.candidates.find(c => c.id === res.recommendedId)!;
              if (!favoured.feasible) {
                // The only favoured plan allowed outside a guardrail: one cut, within the near-miss margin, named as
                // such, and only when a double-level plan within every guardrail is the alternative.
                atLimit += 1;
                const worst = Math.max(...favoured.violations.map(v => Math.abs(v.value - v.limit)));
                assert.ok(worst <= DEFAULT_AUTOPLAN_RULES.dloSingleMissMinDeg + 1e-9, `the favoured plan is outside a guardrail by ${worst.toFixed(2)}° (${at})`);
                assert.equal(favoured.cuts.length, 1, `a two-level plan is favoured outside a guardrail (${at})`);
                assert.ok(res.why.some(step => step.rule === 'tibial_single_at_limit' || step.rule === 'single_at_limit'), `a favoured plan outside a guardrail has no at-the-limit reason (${at})`);
                assert.ok(res.candidates.some(c => c.id === 'dlo' && c.feasible), `an at-the-limit plan is favoured although no double-level plan is within limits (${at})`);
              }
            }
          }
        }
      }
    }
    assert.ok(refused > 0, 'the grid must include legs that no strategy can plan within limits');
    assert.ok(planned > 0);
    assert.ok(atLimit > 0, 'the grid must include a near miss favoured at the limit');
  });

  it('favours a single-level plan within every guardrail, naming the bone left outside normal, when both bones are outside normal and no double-level plan fits', () => {
    // Femoral valgus with a tibia 0.3° past its normal bound: a combined origin. The minimum per-bone DLO cut is raised
    // so that no double-level candidate exists, as happens on real limbs whose tibial share is under that minimum.
    const input = syntheticLeg({ mLDFA: 82, MPTA: 90.3, jlca: 1.5 });
    const leg = measureLeg(input);
    const res = autoPlanOsteotomy(input, leg, coras(leg, input.mmPerPixel, input.lateral), { rules: { minDloCutAngle: 10 } });
    assert.equal(res.origin, 'combined');
    assert.equal(res.candidates.find(c => c.id === 'dlo')?.feasible ?? false, false);
    assert.equal(res.candidates.find(c => c.id === 'dfo')!.feasible, true);
    assert.equal(res.status, 'ready');
    assert.equal(res.recommendedId, 'dfo');
    const step = res.why.find(s => s.rule === 'combined_single_within_limits');
    assert.ok(step && /MPTA/.test(step.summary), 'the reasons name the tibial angle left outside normal');
  });

  it('recommends single closing-wedge DFO for isolated femoral valgus and single closing-wedge HTO for tibial valgus', () => {
    const femValgus = syntheticLeg({ mLDFA: 80, MPTA: 88, jlca: 0 });
    const femLeg = measureLeg(femValgus);
    assert.equal(defaultTargetWbl(femLeg), 50);
    const fRes = autoPlanOsteotomy(femValgus, femLeg, coras(femLeg, femValgus.mmPerPixel, femValgus.lateral));
    assert.equal(fRes.status, 'ready');
    assert.equal(fRes.deformity, 'valgus');
    assert.equal(fRes.origin, 'femur');
    assert.equal(fRes.recommendedId, 'dfo');
    const dfo = fRes.candidates.find(c => c.id === 'dfo')!;
    assert.equal(dfo.cuts[0].bone, 'femur');
    assert.equal(dfo.cuts[0].wedge, 'closing');
    assert.equal(dfo.cuts[0].direction, 'varus');
    assertClose(dfo.simulation.leg.values.WBL.value, 50, 0);

    const tibValgus = syntheticLeg({ mLDFA: 88, MPTA: 93, jlca: 0 });
    const tibLeg = measureLeg(tibValgus);
    const tRes = autoPlanOsteotomy(tibValgus, tibLeg, coras(tibLeg, tibValgus.mmPerPixel, tibValgus.lateral), { targetWblPercent: 50 });
    assert.equal(tRes.status, 'ready');
    assert.equal(tRes.deformity, 'valgus');
    assert.equal(tRes.origin, 'tibia');
    assert.equal(tRes.recommendedId, 'hto');
    const hto = tRes.candidates.find(c => c.id === 'hto')!;
    assert.equal(hto.cuts[0].bone, 'tibia');
    assert.equal(hto.cuts[0].wedge, 'closing');
    assert.equal(hto.cuts[0].direction, 'varus');
    assertClose(hto.simulation.leg.values.WBL.value, 50, 0);
  });

  it('recommends Double-Level (DLO) in severe combined varus and returns no_strategy_within_limits when all options violate guards', () => {
    const combined = syntheticLeg({ mLDFA: 94, MPTA: 84, jlca: 0 });
    const cLeg = measureLeg(combined);
    const cRes = autoPlanOsteotomy(combined, cLeg, coras(cLeg, combined.mmPerPixel, combined.lateral), { targetWblPercent: 62.5 });
    assert.equal(cRes.status, 'ready');
    assert.equal(cRes.origin, 'combined');
    assert.equal(cRes.recommendedId, 'dlo');
    const dlo = cRes.candidates.find(c => c.id === 'dlo')!;
    assert.equal(dlo.feasible, true);
    assert.equal(dlo.cuts.length, 2);
    assertClose(dlo.simulation.leg.values.WBL.value, 62.5, 0);
    assert.ok(dlo.simulation.leg.values.MPTA.value! <= 95);
    assert.ok(dlo.simulation.leg.values.mLDFA.value! >= 85 && dlo.simulation.leg.values.mLDFA.value! <= 90);
    assert.ok(Math.abs(dlo.jloAfter!) <= 5.0);

    // Severe intra-articular convergence (JLCA 6°) with tight mptaMax/jloMax: nothing fits within limits.
    const intra = syntheticLeg({ mLDFA: 88, MPTA: 86, jlca: 6 });
    const iLeg = measureLeg(intra);
    const iRes = autoPlanOsteotomy(intra, iLeg, coras(iLeg, intra.mmPerPixel, intra.lateral), {
      targetWblPercent: 62.5,
      limits: { mptaMax: 91, jloMax: 1.5 },
    });
    assert.equal(iRes.status, 'no_strategy_within_limits');
    assert.equal(iRes.recommendedId, null);
    assert.ok(iRes.candidates.length >= 2);
    assert.ok(iRes.candidates.every(c => !c.recommended && !c.feasible));
    assert.ok(iRes.why.some(step => step.rule === 'no_strategy_within_limits'));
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

  it('flags significant intra-articular JLCA (> 3°) and subtracts exact angular reduction when JLCA compensation is enabled', () => {
    const input = syntheticLeg({ mLDFA: 88, MPTA: 84, jlca: 5 });
    const leg = measureLeg(input);
    const raw = autoPlanOsteotomy(input, leg, coras(leg, input.mmPerPixel, input.lateral), { targetWblPercent: 62.5, compensateJlca: false });
    const comp = autoPlanOsteotomy(input, leg, coras(leg, input.mmPerPixel, input.lateral), { targetWblPercent: 62.5, compensateJlca: true });

    assert.ok(raw.jlcaWarningDeg !== null && raw.jlcaWarningDeg > 4.5);
    assert.equal(raw.jlcaReductionDeg, 0);
    // Exact angular reduction: 0.5 * (5.0 - 2.0) = 1.5° subtracted directly from the solved HTO cut angle.
    assertClose(comp.jlcaReductionDeg, 1.5, 1);
    const rawHto = raw.candidates.find(c => c.id === 'hto')!;
    const compHto = comp.candidates.find(c => c.id === 'hto')!;
    assertClose(rawHto.cuts[0].degrees - compHto.cuts[0].degrees, 1.5, 1);
  });

  it('recommends a mid-shaft CORA cut when a bent tibia has normal local joint angles and an intra-bone CORA', () => {
    // Normal femur (mLDFA=88° on horizontal condyles) + tibia bent 12° mid-shaft 140 mm below a normal MPTA=87° plateau.
    const hx = -400 * Math.sin(2 * deg);
    const K: Point = [0, 400];
    const C: Point = [140 * Math.sin(3 * deg), 400 + 140 * Math.cos(3 * deg)];
    const q: Point = [Math.sin(-9 * deg), Math.cos(-9 * deg)];
    const A: Point = [C[0] + 240 * q[0], C[1] + 240 * q[1]];
    const up: Point = [-q[0], -q[1]];
    const L = [rotate(up, 89), rotate(up, -89)].find(v => v[0] < 0)!;
    const input: LegInput = {
      side: 'R', mmPerPixel: [1, 1], lateral: [-1, 0],
      points: {
        femoralHeadContour: [[hx - 20, 0], [hx, -20], [hx + 20, 0]],
        greaterTrochanterTip: [[hx - 45, 0]],
        kneeCentre: [K],
        ankleCentre: [A],
        femoralCondyleMedial: [[35, 400]],
        femoralCondyleLateral: [[-35, 400]],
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
    assert.equal(res.origin, 'diaphyseal');
    assert.equal(res.recommendedId, 'cora_tibia');
  });

  it('rejects false diaphyseal origin on straight shafts with noisy plafond or trochanter, confirms real shaft bends, and gates unchecked landmarks', () => {
    // 1. Straight tibia (MPTA 82° varus) with 2.2° noisy LDTA (91.2° instead of 89°) creates a mid-shaft CORA intersection
    // around level 0.30, while proximal/distal tibial shaft points stay straight on K->A: must NOT classify diaphyseal.
    const base = syntheticLeg({ mLDFA: 88, MPTA: 82, jlca: 0 });
    const K = base.points.kneeCentre![0];
    const A = base.points.ankleCentre![0];
    const tAxis = [A[0] - K[0], A[1] - K[1]] as const;
    const tLen = Math.hypot(tAxis[0], tAxis[1]);
    const tUp = [-tAxis[0] / tLen, -tAxis[1] / tLen] as const;
    const noisyPlafLat = [rotate(tUp, 91.2), rotate(tUp, -91.2)].find(v => v[0] < 0)!;
    const s1Straight: Point = [K[0] + 0.25 * tAxis[0], K[1] + 0.25 * tAxis[1]];
    const s2Straight: Point = [K[0] + 0.80 * tAxis[0], K[1] + 0.80 * tAxis[1]];
    const straightNoisyInput: LegInput = {
      ...base,
      points: {
        ...base.points,
        plafondMedial: [[A[0] - 16 * noisyPlafLat[0], A[1] - 16 * noisyPlafLat[1]]],
        plafondLateral: [[A[0] + 16 * noisyPlafLat[0], A[1] + 16 * noisyPlafLat[1]]],
        tibialShaftProximal: [s1Straight],
        tibialShaftDistal: [s2Straight],
      },
    };
    const straightLeg = measureLeg(straightNoisyInput);
    const straightCora = coras(straightLeg, straightNoisyInput.mmPerPixel, straightNoisyInput.lateral);
    assert.ok(straightCora.tibia && straightCora.tibia.magnitude > 4 && straightCora.tibia.level >= 0.2 && straightCora.tibia.level <= 0.8);
    const straightRes = autoPlanOsteotomy(straightNoisyInput, straightLeg, straightCora, { targetWblPercent: 62.5 });
    assert.equal(straightRes.origin, 'tibia');
    assert.equal(straightRes.recommendedId, 'hto');
    assert.ok(straightRes.why.some(step => step.rule === 'diaphyseal_rejected_straight_shaft'));
    assert.equal(straightRes.candidates.some(c => c.id === 'cora_tibia'), false);

    // 2. Aligned straight leg with noisy plafond + straight shaft stays `aligned` (not misclassified diaphyseal).
    const alignedBase = syntheticLeg({ mLDFA: 88, MPTA: 88.5, jlca: 0 });
    const aK = alignedBase.points.kneeCentre![0];
    const aA = alignedBase.points.ankleCentre![0];
    const aAxis = [aA[0] - aK[0], aA[1] - aK[1]] as const;
    const aLen = Math.hypot(aAxis[0], aAxis[1]);
    const aUp = [-aAxis[0] / aLen, -aAxis[1] / aLen] as const;
    const noisyNormalPlaf = [rotate(aUp, 84.5), rotate(aUp, -84.5)].find(v => v[0] < 0)!;
    const alignedNoisyInput: LegInput = {
      ...alignedBase,
      points: {
        ...alignedBase.points,
        plafondMedial: [[aA[0] - 16 * noisyNormalPlaf[0], aA[1] - 16 * noisyNormalPlaf[1]]],
        plafondLateral: [[aA[0] + 16 * noisyNormalPlaf[0], aA[1] + 16 * noisyNormalPlaf[1]]],
        tibialShaftProximal: [[aK[0] + 0.25 * aAxis[0], aK[1] + 0.25 * aAxis[1]]],
        tibialShaftDistal: [[aK[0] + 0.80 * aAxis[0], aK[1] + 0.80 * aAxis[1]]],
      },
    };
    const alignedLeg = measureLeg(alignedNoisyInput);
    const alignedCora = coras(alignedLeg, alignedNoisyInput.mmPerPixel, alignedNoisyInput.lateral);
    assert.ok(alignedCora.tibia && alignedCora.tibia.magnitude > 4 && alignedCora.tibia.level >= 0.2 && alignedCora.tibia.level <= 0.8);
    const alignedRes = autoPlanOsteotomy(alignedNoisyInput, alignedLeg, alignedCora, { targetWblPercent: 50 });
    assert.equal(alignedRes.status, 'aligned');
    assert.equal(alignedRes.origin, 'none');

    // 3. Truly bent mid-shaft tibia (10° at 50%) WITH shaft midlines on the bent segments: confirms diaphyseal!
    const hx = -400 * Math.sin(2 * deg);
    const bK: Point = [0, 400];
    const bC: Point = [190 * Math.sin(3 * deg), 400 + 190 * Math.cos(3 * deg)];
    const bQ: Point = [Math.sin(-7 * deg), Math.cos(-7 * deg)];
    const bA: Point = [bC[0] + 190 * bQ[0], bC[1] + 190 * bQ[1]];
    const bUp: Point = [-bQ[0], -bQ[1]];
    const bPlaf = [rotate(bUp, 89), rotate(bUp, -89)].find(v => v[0] < 0)!;
    const bentNoShaft: LegInput = {
      side: 'R', mmPerPixel: [1, 1], lateral: [-1, 0],
      points: {
        femoralHeadContour: [[hx - 20, 0], [hx, -20], [hx + 20, 0]],
        greaterTrochanterTip: [[hx - 45, 0]],
        kneeCentre: [bK],
        ankleCentre: [bA],
        femoralCondyleMedial: [[35, 400]],
        femoralCondyleLateral: [[-35, 400]],
        tibialPlateauMedial: [[35, 410]],
        tibialPlateauLateral: [[-35, 410]],
        plafondMedial: [[bA[0] - 15 * bPlaf[0], bA[1] - 15 * bPlaf[1]]],
        plafondLateral: [[bA[0] + 15 * bPlaf[0], bA[1] + 15 * bPlaf[1]]],
      },
    };
    // 3a. Without shaft points + unchecked plafond -> diaphyseal origin withheld!
    const bentNoShaftLeg = measureLeg(bentNoShaft);
    const bentNoShaftCora = coras(bentNoShaftLeg, bentNoShaft.mmPerPixel, bentNoShaft.lateral);
    const blockedUnchecked = autoPlanOsteotomy(bentNoShaft, bentNoShaftLeg, bentNoShaftCora, {
      targetWblPercent: 50,
      uncheckedLandmarks: ['plafondMedial', 'plafondLateral'],
    });
    assert.notEqual(blockedUnchecked.origin, 'diaphyseal');
    assert.ok(blockedUnchecked.why.some(step => step.rule === 'diaphyseal_rejected_unchecked'));

    // 3b. With bent shaft points on K->C and C->A + unchecked plafond -> confirmed by shaft, and records unchecked provenance!
    const bentWithShaft: LegInput = {
      ...bentNoShaft,
      points: {
        ...bentNoShaft.points,
        tibialShaftProximal: [[(bK[0] + bC[0]) / 2, (bK[1] + bC[1]) / 2]],
        tibialShaftDistal: [[bC[0] + 0.6 * (bA[0] - bC[0]), bC[1] + 0.6 * (bA[1] - bC[1])]],
      },
    };
    const bentShaftLeg = measureLeg(bentWithShaft);
    const bentShaftCora = coras(bentShaftLeg, bentWithShaft.mmPerPixel, bentWithShaft.lateral);
    const confirmedBent = autoPlanOsteotomy(bentWithShaft, bentShaftLeg, bentShaftCora, {
      targetWblPercent: 50,
      uncheckedLandmarks: ['plafondMedial', 'plafondLateral'],
    });
    assert.equal(confirmedBent.origin, 'diaphyseal');
    assert.equal(confirmedBent.recommendedId, 'cora_tibia');
    assert.deepEqual(confirmedBent.originUncheckedLandmarks, ['plafondMedial', 'plafondLateral']);
    assert.ok(confirmedBent.why.some(step => step.rule === 'origin_unchecked_landmark'));

    // 4. Straight femur with AMA 6° and noisy trochanter: anatomic shaft (S1, S2, K collinear) rejects false femoral diaphyseal origin.
    const fBase = syntheticLeg({ mLDFA: 93, MPTA: 87, jlca: 0 });
    const fH = fBase.points.femoralHeadContour!.reduce<Point>((s, p) => [s[0] + p[0] / 3, s[1] + p[1] / 3], [0, 0]);
    const fK = fBase.points.kneeCentre![0];
    const femAxisUp = unitVec([fH[0] - fK[0], fH[1] - fK[1]]);
    const anatUp = [rotate(femAxisUp, 6), rotate(femAxisUp, -6)].find(v => v[0] < 0)!;
    const fS1: Point = [fK[0] + 294 * anatUp[0], fK[1] + 294 * anatUp[1]];
    const fS2: Point = [fK[0] + 105 * anatUp[0], fK[1] + 105 * anatUp[1]];
    const noisyGtDir = [rotate([-femAxisUp[0], -femAxisUp[1]], 94), rotate([-femAxisUp[0], -femAxisUp[1]], -94)].find(v => v[0] < 0)!;
    const straightFemurNoisy: LegInput = {
      ...fBase,
      points: {
        ...fBase.points,
        greaterTrochanterTip: [[fH[0] + 45 * noisyGtDir[0], fH[1] + 45 * noisyGtDir[1]]],
        femoralShaftProximal: [fS1],
        femoralShaftDistal: [fS2],
      },
    };
    const fLeg = measureLeg(straightFemurNoisy);
    const fCora = coras(fLeg, straightFemurNoisy.mmPerPixel, straightFemurNoisy.lateral);
    assert.ok(fCora.femur && fCora.femur.magnitude > 4 && fCora.femur.level >= 0.2 && fCora.femur.level <= 0.8);
    const fRes = autoPlanOsteotomy(straightFemurNoisy, fLeg, fCora, { targetWblPercent: 62.5 });
    assert.equal(fRes.origin, 'femur');
    assert.ok(fRes.why.some(step => step.rule === 'diaphyseal_rejected_straight_shaft'));
  });

  it('exposes explicit plateau-width definition rule and exact targetWblPoint on the tibial plateau', () => {
    const input = syntheticLeg({ mLDFA: 88, MPTA: 82, jlca: 0 });
    const leg = measureLeg(input);
    const res = autoPlanOsteotomy(input, leg, coras(leg, input.mmPerPixel, input.lateral), { targetWblPercent: 62.5 });
    assert.equal(res.plateauWidthDefinition.medialLandmark, 'tibialPlateauMedial');
    assert.equal(res.plateauWidthDefinition.lateralLandmark, 'tibialPlateauLateral');
    assert.match(res.plateauWidthDefinition.source, /proposal for the surgeons/i);
    assert.ok(res.plateauWidthDefinition.surgeonQuestion.includes('62.5%'));
    assert.ok(res.targetWblPoint !== null);

    const med = input.points.tibialPlateauMedial![0];
    const lat = input.points.tibialPlateauLateral![0];
    const expectedWidened = targetWblPointOnPlateau(leg, input.mmPerPixel, input.lateral, 62.5, 0.46)!;
    assertClose(res.targetWblPoint[0], expectedWidened[0], 4);
    assertClose(res.targetWblPoint[1], expectedWidened[1], 4);
    assert.equal(res.rules.plateauRimExtensionSpanRatio, 0.46);
    assert.ok(res.why.some(step => step.rule === 'plateau_rim_extension'));

    const helperPt = targetWblPointOnPlateau(leg, input.mmPerPixel, input.lateral, 50, 0.46)!;
    assertClose(helperPt[0], (med[0] + lat[0]) / 2, 4);
    assertClose(helperPt[1], (med[1] + lat[1]) / 2, 4);
    assert.equal(PLATEAU_WIDTH_DEFINITION.medialLandmark, 'tibialPlateauMedial');
    assert.equal(res.kneeCentreConvention.convention, 'two_point');

    // Disabling plateauRimExtensionSpanRatio = 0 measures targetWblPoint directly between raw landmarks
    // without changing tibial cut width (cut sizing always uses the raw detected span).
    const rawRes = autoPlanOsteotomy(input, leg, coras(leg, input.mmPerPixel, input.lateral), {
      targetWblPercent: 62.5,
      rules: { plateauRimExtensionSpanRatio: 0 },
    });
    const expectedRaw: Point = [med[0] + 0.625 * (lat[0] - med[0]), med[1] + 0.625 * (lat[1] - med[1])];
    assertClose(rawRes.targetWblPoint![0], expectedRaw[0], 4);
    assertClose(rawRes.targetWblPoint![1], expectedRaw[1], 4);
    assert.equal(rawRes.why.some(step => step.rule === 'plateau_rim_extension'), false);
    assertClose(
      res.candidates.find(c => c.id === 'hto')!.simulation.cuts[0].boneWidth,
      rawRes.candidates.find(c => c.id === 'hto')!.simulation.cuts[0].boneWidth,
      6,
    );

    // Targeting 62.5% on the 1.46x widened plateau matches targeting 50 + 1.46 * (62.5 - 50) on the raw plateau.
    const matchedTargetRes = autoPlanOsteotomy(input, leg, coras(leg, input.mmPerPixel, input.lateral), {
      targetWblPercent: 50 + 1.46 * (62.5 - 50),
      rules: { plateauRimExtensionSpanRatio: 0 },
    });
    assertClose(
      res.candidates.find(c => c.id === 'hto')!.cuts[0].degrees,
      matchedTargetRes.candidates.find(c => c.id === 'hto')!.cuts[0].degrees,
      1,
    );
  });

  it('returns status at_target instead of unavailable when required correction is below minSingleCutAngle', () => {
    // Valgus limb (mLDFA 84, MPTA 90 -> HKA -3°) targeting just 0.5% away from its measured widened WBL:
    // not aligned (abnormal mLDFA & HKA), yet already within < 0.5° minSingleCutAngle -> must report at_target!
    const input = syntheticLeg({ mLDFA: 84, MPTA: 90, jlca: 0 });
    const leg = measureLeg({ ...input, plateauRimExtensionSpanRatio: DEFAULT_AUTOPLAN_RULES.plateauRimExtensionSpanRatio });
    const wbl = leg.values.WBL.value!;
    const res = autoPlanOsteotomy(input, leg, coras(leg, input.mmPerPixel, input.lateral), {
      targetWblPercent: Number((wbl - 0.5).toFixed(1)),
    });
    assert.equal(res.status, 'at_target');
    assert.equal(res.missing, undefined);
    assert.equal(res.recommendedId, null);
    assert.equal(res.candidates.length, 0);
    assert.ok(res.why.some(step => step.rule === 'at_target'));
    assert.equal(res.why.some(step => step.rule === 'solver'), false);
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
    assert.ok(afterJlo !== null && afterJlo > beforeJlo);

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

  it('stores every planner threshold as sourced data with verified DOIs and explicit proposal labels', () => {
    const entries = Object.entries(AUTOPLAN_RULE_SPECS);
    assert.ok(entries.length >= 30);
    assert.ok(AUTOPLAN_RULES_VERSION.length > 0);
    for (const [key, spec] of entries) {
      assert.equal(Number.isFinite(spec.value), true, key);
      assert.ok(spec.status === 'cited' || spec.status === 'proposal', key);
      assert.ok(spec.source.trim().length > 10, key);
      assert.ok(spec.verifiedBy.trim().length > 5, key);
      if (spec.status === 'cited') {
        assert.match((spec as { doi?: string }).doi ?? '', /^10\.\d{4,9}\//, `cited rule ${key} needs verified DOI`);
      } else {
        assert.match(spec.source, /proposal for the surgeons/i, key);
      }
      assert.equal(DEFAULT_AUTOPLAN_RULES[key as keyof typeof DEFAULT_AUTOPLAN_RULES], spec.value);
    }
    assert.equal(AUTOPLAN_RULE_SPECS.jloMax.value, 5);
    assert.ok(WBL_PRESET_SPECS.length >= 4);
    for (const preset of WBL_PRESET_SPECS) {
      assert.ok(preset.source.trim().length > 10);
      assert.ok(preset.verifiedBy.trim().length > 5);
    }
  });

  it('respects surgeon-editable guardrail overrides when single-level fails by more than precondition margin', () => {
    const input = syntheticLeg({ mLDFA: 89, MPTA: 81, jlca: 0 });
    const leg = measureLeg(input);
    const legCora = coras(leg, input.mmPerPixel, input.lateral);
    const normal = autoPlanOsteotomy(input, leg, legCora, { targetWblPercent: 62.5 });
    assert.equal(normal.recommendedId, 'hto');

    const strict = autoPlanOsteotomy(input, leg, legCora, {
      targetWblPercent: 62.5,
      limits: { mptaMax: 90, jloMax: 3 },
    });
    assert.equal(strict.limits.mptaMax, 90);
    assert.equal(strict.limits.jloMax, 3);
    assert.equal(strict.candidates.find(c => c.id === 'hto')!.feasible, false);
    assert.equal(strict.recommendedId, 'dlo');
  });

  it('returns null uncertainty without sigmaMm, and runs seeded Monte Carlo stability + postSigma when sigmaMm is provided', () => {
    const clearInput = syntheticLeg({ mLDFA: 88, MPTA: 81, jlca: 0 });
    const clearLeg = measureLeg(clearInput);
    const noSig = autoPlanOsteotomy(clearInput, clearLeg, coras(clearLeg, clearInput.mmPerPixel, clearInput.lateral), { targetWblPercent: 55 });
    assert.equal(noSig.recommendedId, 'hto');
    assert.equal(noSig.borderline, false);
    assert.equal(noSig.alternativeId, null);
    assert.equal(noSig.metricSigma, null);
    assert.equal(noSig.stability, null);
    assert.equal(noSig.candidates[0].postSigma, null);

    // Clear tibial varus with moderate sigma: stable HTO, borderline false, empirical postSigma populated.
    const smallSigma: LandmarkSigma = {
      femoralHeadContour: [0.8, 0.8],
      kneeCentre: [0.8, 0.8],
      ankleCentre: [0.8, 0.8],
      femoralCondyleMedial: [0.8, 0.8],
      femoralCondyleLateral: [0.8, 0.8],
      tibialPlateauMedial: [0.8, 0.8],
      tibialPlateauLateral: [0.8, 0.8],
    };
    const clearSig = autoPlanOsteotomy(clearInput, clearLeg, coras(clearLeg, clearInput.mmPerPixel, clearInput.lateral), {
      targetWblPercent: 55,
      sigmaMm: smallSigma,
    });
    assert.equal(clearSig.recommendedId, 'hto');
    assert.equal(clearSig.borderline, false);
    assert.ok(clearSig.stability !== null && clearSig.stability.samples === 200 && clearSig.stability.agreementShare > 0.85);
    assert.ok(clearSig.candidates[0].postSigma !== null && clearSig.candidates[0].postSigma.wedge! > 0 && clearSig.candidates[0].postSigma.degrees! > 0);

    // Near-boundary femoral varus (mLDFA 90.5°, MPTA 87°) with 1.5 mm sigma flips between DLO and HTO -> borderline true.
    const edgeInput = syntheticLeg({ mLDFA: 90.5, MPTA: 87, jlca: 0 });
    const edgeLeg = measureLeg(edgeInput);
    const edgeSigma: LandmarkSigma = {
      kneeCentre: [1.5, 1.5],
      ankleCentre: [1.5, 1.5],
      femoralCondyleMedial: [1.5, 1.5],
      femoralCondyleLateral: [1.5, 1.5],
      tibialPlateauMedial: [1.5, 1.5],
      tibialPlateauLateral: [1.5, 1.5],
    };
    const edgeRes = autoPlanOsteotomy(edgeInput, edgeLeg, coras(edgeLeg, edgeInput.mmPerPixel, edgeInput.lateral), {
      targetWblPercent: 62.5,
      sigmaMm: edgeSigma,
    });
    assert.equal(edgeRes.recommendedId, 'dlo');
    assert.equal(edgeRes.borderline, true);
    assert.equal(edgeRes.alternativeId, 'hto');
    assert.ok(edgeRes.stability !== null && edgeRes.stability.flipShare >= 0.15);

    // Analytic metricSigma scales linearly with sigmaMm.
    const largeSigma: LandmarkSigma = Object.fromEntries(
      Object.entries(smallSigma).map(([k, [sx, sy]]) => [k, [sx * 4, sy * 4] as const]),
    );
    const sSmall = propagateMetricSigma(clearInput, smallSigma)!;
    const sLarge = propagateMetricSigma(clearInput, largeSigma)!;
    assertClose(sLarge.MPTA! / sSmall.MPTA!, 4, 1);

    // Accepting suggestions keeps sigmaMm on LegPlan; manually moving a landmark drops its sigmaMm.
    const plan = newPlan('R');
    const film: FilmPlans = {
      seriesId: 's1', frame: 0, sopInstanceUid: '1.2.3', frameNumber: 1,
      plans: [plan], active: plan.id, marker: null,
    };
    const model = { model: 'test', sha256: { stageA: 'a', stageB: 'b' } };
    const suggested = withSuggestions(film, { kneeCentre: [[100, 200]], ankleCentre: [[100, 600]] }, model, [], {
      kneeCentre: [1.2, 1.5],
      ankleCentre: [0.9, 1.1],
    });
    const accepted = acceptSuggestions(suggested);
    assert.deepEqual(activePlan(accepted).sigmaMm?.kneeCentre, [1.2, 1.5]);
    const moved = moveHandle(accepted, { kind: 'landmark', name: 'kneeCentre', index: 0 }, [102, 201]);
    assert.equal(activePlan(moved).sigmaMm?.kneeCentre, undefined);
    assert.deepEqual(activePlan(moved).sigmaMm?.ankleCentre, [0.9, 1.1]);
  });

  it('runs the standalone headless CLI on direct leg JSON, veacom.deformity-plan v1 JSON, and --list-rules', () => {
    const cli = path.resolve(import.meta.dirname, '..', 'tools', 'autoplan-cli.ts');
    const input = syntheticLeg({ mLDFA: 94, MPTA: 84, jlca: 0 });
    const leg = measureLeg(input);
    const sigma = { kneeCentre: [1.5, 1.5] as const, tibialPlateauMedial: [1.2, 1.2] as const, tibialPlateauLateral: [1.2, 1.2] as const };
    const directRes = autoPlanOsteotomy(input, leg, coras(leg, input.mmPerPixel, input.lateral), {
      targetWblPercent: 62.5,
      sigmaMm: sigma,
    });

    // 1. Direct leg JSON on stdin
    const directPayload = {
      side: input.side,
      mmPerPixel: input.mmPerPixel,
      lateral: input.lateral,
      points: input.points,
      sigmaMm: sigma,
    };
    const out1 = JSON.parse(execFileSync(process.execPath, [cli, '-', '--target-wbl', '62.5'], {
      input: JSON.stringify(directPayload),
      encoding: 'utf8',
    }));
    assert.equal(out1.schema, 'veacom.autoplan-result');
    assert.equal(out1.version, 1);
    assert.equal(out1.rulesVersion, AUTOPLAN_RULES_VERSION);
    assert.match(out1.notice, /research/i);
    assert.equal(out1.autoplan.recommendedId, directRes.recommendedId);
    assert.equal(out1.autoplan.borderline, directRes.borderline);
    assert.equal(out1.autoplan.alternativeId, directRes.alternativeId);
    assert.deepEqual(out1.autoplan.stability, directRes.stability);
    assert.equal(out1.autoplan.plateauWidthDefinition.medialLandmark, 'tibialPlateauMedial');
    assert.equal(out1.autoplan.plateauWidthDefinition.lateralLandmark, 'tibialPlateauLateral');
    assert.ok(Array.isArray(out1.autoplan.targetWblPoint) && out1.autoplan.targetWblPoint.length === 2);
    assert.deepEqual(out1.autoplan.originUncheckedLandmarks, []);
    assert.ok(Array.isArray(out1.autoplan.why) && out1.autoplan.why.length >= 2);
    assert.ok(out1.autoplan.candidates[0].cuts[0].assumedBoneWidth > 20);
    assert.equal(out1.autoplan.candidates[0].cuts[0].wedgeHeightApproximate, true);
    assertClose(out1.autoplan.candidates[0].totalWedge, directRes.candidates[0].totalWedge, 4);
    assertClose(out1.autoplan.candidates[0].postSigma.wedge, directRes.candidates[0].postSigma!.wedge!, 4);

    // 2. Saved `veacom.deformity-plan` v1 JSON on stdin with --rules override
    const planFilePayload = {
      schema: 'veacom.deformity-plan',
      version: 1,
      film: { patientOrientation: ['L', 'F'] },
      calibration: { mmPerPixel: input.mmPerPixel },
      active: 0,
      plans: [{
        side: input.side,
        landmarks: Object.entries(input.points).map(([name, points]) => ({ name, points })),
      }],
    };
    const out2 = JSON.parse(execFileSync(process.execPath, [cli, '-', '--target-wbl', '62.5', '--rules', '{"mptaMax":98,"jloMax":8}'], {
      input: JSON.stringify(planFilePayload),
      encoding: 'utf8',
    }));
    assert.equal(out2.schema, 'veacom.autoplan-result');
    assert.equal(out2.autoplan.limits.mptaMax, 98);
    assert.equal(out2.autoplan.limits.jloMax, 8);
    assert.equal(out2.autoplan.candidates.find((c: { id: string }) => c.id === 'hto').feasible, true);

    // 2b. CLI measurements.WBL moves with plateauRimExtensionSpanRatio (default 0.46 vs forced 0 or JSON input 0) while HTO cut width stays constant.
    const outRaw = JSON.parse(execFileSync(process.execPath, [cli, '-', '--target-wbl', '62.5', '--rules', '{"plateauRimExtensionSpanRatio":0}'], {
      input: JSON.stringify(directPayload),
      encoding: 'utf8',
    }));
    const outInputZero = JSON.parse(execFileSync(process.execPath, [cli, '-', '--target-wbl', '62.5'], {
      input: JSON.stringify({ ...directPayload, plateauRimExtensionSpanRatio: 0 }),
      encoding: 'utf8',
    }));
    assert.ok(out1.measurements.WBL.value > outRaw.measurements.WBL.value + 5);
    assertClose(outInputZero.measurements.WBL.value, outRaw.measurements.WBL.value, 6);
    assert.equal(outInputZero.autoplan.rules.plateauRimExtensionSpanRatio, 0);
    assertClose(
      out1.autoplan.candidates.find((c: { id: string }) => c.id === 'hto').cuts[0].boneWidth,
      outRaw.autoplan.candidates.find((c: { id: string }) => c.id === 'hto').cuts[0].boneWidth,
      6,
    );

    // 3. --list-rules
    const listed = JSON.parse(execFileSync(process.execPath, [cli, '--list-rules'], { encoding: 'utf8' }));
    assert.equal(listed.rulesVersion, AUTOPLAN_RULES_VERSION);
    assert.equal(listed.rules.mptaMax.value, 95);
    assert.equal(listed.rules.jloMax.value, 5);
    assert.equal(listed.rules.jloMax.doi, '10.1007/s00167-017-4680-x');
    assert.equal(listed.rules.plateauRimExtensionSpanRatio.value, 0.46);
    assert.equal(listed.plateauWidthDefinition.medialLandmark, 'tibialPlateauMedial');
    assert.equal(listed.kneeCentreConvention.convention, 'two_point');
    assert.deepEqual(listed.kneeCentreConvention.availableConventions, ['two_point', 'plateau_midpoint', 'intercondylar_notch_top']);
    assert.ok(Array.isArray(listed.originStrategyOrder?.femur) && listed.originStrategyOrder.femur[0] === 'dfo');
    assert.ok(Array.isArray(listed.wblPresets) && listed.wblPresets.length >= 4);
  });

  it('scales tibial and femoral cut widths from joint span with no 20 mm floor and clears wedgeApproximate on cortex drag', () => {
    const planFor = (input: LegInput) => {
      const leg = measureLeg(input);
      return autoPlanOsteotomy(input, leg, coras(leg, input.mmPerPixel, input.lateral), { targetWblPercent: 62.5 });
    };
    const narrow = syntheticLeg({ mLDFA: 94, MPTA: 81, jlca: 0, jointHalf: 18 }); // 36 mm span
    const wide = syntheticLeg({ mLDFA: 94, MPTA: 81, jlca: 0, jointHalf: 28 }); // 56 mm span
    const planNarrow = planFor(narrow);
    const planWide = planFor(wide);
    const htoNarrow = planNarrow.candidates.find(c => c.id === 'hto')!;
    const htoWide = planWide.candidates.find(c => c.id === 'hto')!;
    const dfoNarrow = planNarrow.candidates.find(c => c.id === 'dfo')!;
    const dfoWide = planWide.candidates.find(c => c.id === 'dfo')!;

    // Expected horizontal spans without a 20 mm floor:
    // tibia: (0.48 + 0.80) * span - 6, vertical delta 21 mm; femur (varus -> valgus): (0.70 + 0.86) * span - 6, vertical delta 16 mm.
    assertClose(htoNarrow.simulation.cuts[0].boneWidth, Math.hypot((0.48 + 0.80) * 36 - 6, 21), 1);
    assertClose(htoWide.simulation.cuts[0].boneWidth, Math.hypot((0.48 + 0.80) * 56 - 6, 21), 1);
    assert.ok(htoWide.simulation.cuts[0].boneWidth > htoNarrow.simulation.cuts[0].boneWidth + 20);
    assertClose(dfoNarrow.simulation.cuts[0].boneWidth, Math.hypot((0.70 + 0.86) * 36 - 6, 16), 1);
    assertClose(dfoWide.simulation.cuts[0].boneWidth, Math.hypot((0.70 + 0.86) * 56 - 6, 16), 1);
    assert.ok(dfoWide.simulation.cuts[0].boneWidth > dfoNarrow.simulation.cuts[0].boneWidth + 25);

    // Valgus femur (varus correction -> medial wedge, lateral hinge): (0.84 + 0.81) * span - 6, vertical delta 16 mm.
    const valgusFemur = syntheticLeg({ mLDFA: 80, MPTA: 88, jlca: 0, jointHalf: 24 }); // 48 mm span
    const dfoValgus = autoPlanOsteotomy(valgusFemur, measureLeg(valgusFemur), coras(measureLeg(valgusFemur), valgusFemur.mmPerPixel, valgusFemur.lateral), { targetWblPercent: 50 })
      .candidates.find(c => c.id === 'dfo')!;
    assertClose(dfoValgus.simulation.cuts[0].boneWidth, Math.hypot((0.84 + 0.81) * 48 - 6, 16), 1);

    // Auto-planned cuts stay approximate until BOTH the opening cortex end and the hinge end are dragged.
    assert.equal(htoWide.cuts[0].wedgeApproximate, true);
    assert.equal(dfoWide.cuts[0].wedgeApproximate, true);
    const plan = newPlan('R');
    const film: FilmPlans = {
      seriesId: 's1', frame: 0, sopInstanceUid: '1.2.3', frameNumber: 1,
      plans: [plan], active: plan.id, marker: null,
    };
    const applied = applyAutoPlan(film, htoWide.cuts);
    assert.equal(activePlan(applied).osteotomies[0].wedgeApproximate, true);
    const draggedEndOnly = moveHandle(applied, { kind: 'cut', cutIndex: 0, index: 0 }, [210, 560]);
    assert.equal(activePlan(draggedEndOnly).osteotomies[0].wedgeApproximate, true);
    const draggedHingeOnly = moveHandle(applied, { kind: 'hinge', cutIndex: 0 }, [160, 540]);
    assert.equal(activePlan(draggedHingeOnly).osteotomies[0].wedgeApproximate, true);
    const draggedBoth = moveHandle(draggedEndOnly, { kind: 'hinge', cutIndex: 0 }, [160, 540]);
    assert.equal(activePlan(draggedBoth).osteotomies[0].wedgeApproximate, undefined);
  });

  it('guards non-numeric rule overrides, zero DLO steps, unplaced sigma, explicit input plateau ratio, and JLCA-zeroed cuts', () => {
    const input = syntheticLeg({ mLDFA: 94, MPTA: 81, jlca: 5 });
    const leg = measureLeg(input);
    const legCora = coras(leg, input.mmPerPixel, input.lateral);

    // Non-numeric override is rejected rather than silently disabling guardrails.
    assert.throws(() => autoPlanOsteotomy(input, leg, legCora, {
      limits: { jloMax: 'invalid' as unknown as number },
    }), /Invalid limits override/);

    // Zero DLO step overrides do not hang and still produce a finite plan.
    const zeroStep = autoPlanOsteotomy(input, leg, legCora, {
      targetWblPercent: 62.5,
      rules: { dloFemoralGoalStepDeg: 0, dloGoalMinStepDeg: 0 },
    });
    assert.ok(zeroStep.candidates.length > 0);

    // Sigma supplied only on an unplaced landmark (syntheticLeg omits tibialShaftProximal) returns null uncertainty and stability.
    const unplacedSig = autoPlanOsteotomy(input, leg, legCora, {
      targetWblPercent: 62.5,
      sigmaMm: { tibialShaftProximal: [2, 2] },
    });
    assert.equal(unplacedSig.metricSigma, null);
    assert.equal(unplacedSig.stability, null);

    // Explicit plateauRimExtensionSpanRatio = 0 on LegInput is preserved when no rule override is passed.
    const manualInput: LegInput = { ...input, plateauRimExtensionSpanRatio: 0 };
    const manualPlan = autoPlanOsteotomy(manualInput, measureLeg(manualInput), legCora, { targetWblPercent: 62.5 });
    assert.equal(manualPlan.rules.plateauRimExtensionSpanRatio, 0);

    // Extreme JLCA compensation that zeroes every single-level cut does not falsely report at_target.
    const jlcaZeroed = autoPlanOsteotomy(input, leg, legCora, {
      targetWblPercent: 62.5,
      compensateJlca: true,
      rules: { jlcaCompFactor: 100 },
    });
    assert.notEqual(jlcaZeroed.status, 'at_target');
    assert.ok(jlcaZeroed.why.some(step => step.rule === 'jlca_compensated_zero'));
  });
});
