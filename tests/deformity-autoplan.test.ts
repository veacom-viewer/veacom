import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';
import { coras } from '../src/imaging/deformity/analysis';
import {
  AUTOPLAN_RULE_SPECS, autoPlanOsteotomy, DEFAULT_AUTOPLAN_RULES, defaultTargetWbl,
  kneeJointLineObliquity, propagateMetricSigma, simulatedKneeJointLineObliquity, WBL_PRESET_SPECS,
  type LandmarkSigma,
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
    assert.ok(dlo.simulation.leg.values.mLDFA.value! >= 85 && dlo.simulation.leg.values.mLDFA.value! <= 90);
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

  it('stores every planner threshold as sourced data with explicit proposal labels', () => {
    const entries = Object.entries(AUTOPLAN_RULE_SPECS);
    assert.ok(entries.length >= 20);
    for (const [key, spec] of entries) {
      assert.equal(Number.isFinite(spec.value), true, key);
      assert.ok(spec.status === 'cited' || spec.status === 'proposal', key);
      assert.ok(spec.source.trim().length > 10, key);
      if (spec.status === 'proposal') {
        assert.match(spec.source, /proposal for the surgeons/i, key);
      }
      assert.equal(DEFAULT_AUTOPLAN_RULES[key as keyof typeof DEFAULT_AUTOPLAN_RULES], spec.value);
    }
    assert.ok(WBL_PRESET_SPECS.length >= 4);
    for (const preset of WBL_PRESET_SPECS) {
      assert.ok(preset.source.trim().length > 10);
    }
  });

  it('respects surgeon-editable guardrail overrides when ranking single vs double-level strategies', () => {
    const input = syntheticLeg({ mLDFA: 89, MPTA: 81, jlca: 0 });
    const leg = measureLeg(input);
    const legCora = coras(leg, input.mmPerPixel, input.lateral);
    const normal = autoPlanOsteotomy(input, leg, legCora, { targetWblPercent: 62.5 });
    assert.equal(normal.recommendedId, 'hto');

    // Tightening mptaMax to 90° and jloMax to 2.5° forces single HTO outside limits and promotes DLO.
    const strict = autoPlanOsteotomy(input, leg, legCora, {
      targetWblPercent: 62.5,
      limits: { mptaMax: 90, jloMax: 2.5 },
    });
    assert.equal(strict.limits.mptaMax, 90);
    assert.equal(strict.limits.jloMax, 2.5);
    const strictHto = strict.candidates.find(c => c.id === 'hto')!;
    assert.equal(strictHto.feasible, false);
    assert.equal(strict.recommendedId, 'dlo');
  });

  it('returns null uncertainty when sigmaMm is absent, propagates sigmaMm when supplied, and flags borderline cases', () => {
    // Clear, mid-range tibial varus to 55% WBL: post-op MPTA ~88°, KJLO ~1°, safely clear of every guardrail.
    const clearInput = syntheticLeg({ mLDFA: 88, MPTA: 81, jlca: 0 });
    const clearLeg = measureLeg(clearInput);
    const clearRes = autoPlanOsteotomy(clearInput, clearLeg, coras(clearLeg, clearInput.mmPerPixel, clearInput.lateral), { targetWblPercent: 55 });
    assert.equal(clearRes.recommendedId, 'hto');
    assert.equal(clearRes.borderline, false);
    assert.equal(clearRes.alternativeId, null);
    assert.equal(clearRes.metricSigma, null);
    assert.equal(clearRes.candidates[0].postSigma, null);

    // Near-threshold varus: mLDFA=90, MPTA=83 to 62.5% WBL pushes single HTO close to MPTA 95° / KJLO 4° boundary.
    const edgeInput = syntheticLeg({ mLDFA: 90, MPTA: 83, jlca: 0 });
    const edgeLeg = measureLeg(edgeInput);
    const edgeRes = autoPlanOsteotomy(edgeInput, edgeLeg, coras(edgeLeg, edgeInput.mmPerPixel, edgeInput.lateral), { targetWblPercent: 62.5 });
    assert.equal(edgeRes.borderline, true);
    assert.ok(edgeRes.alternativeId !== null && edgeRes.alternativeId !== edgeRes.recommendedId);
    assert.ok(edgeRes.borderlineReasons.length > 0);

    // Supplying per-landmark sigmaMm produces finite metricSigma & postSigma and scales monotonically.
    const smallSigma: LandmarkSigma = {
      femoralHeadContour: [1.0, 1.0],
      kneeCentre: [1.0, 1.0],
      ankleCentre: [1.0, 1.0],
      femoralCondyleMedial: [0.8, 0.8],
      femoralCondyleLateral: [0.8, 0.8],
      tibialPlateauMedial: [0.8, 0.8],
      tibialPlateauLateral: [0.8, 0.8],
    };
    const largeSigma: LandmarkSigma = Object.fromEntries(
      Object.entries(smallSigma).map(([k, [sx, sy]]) => [k, [sx * 4, sy * 4] as const]),
    );
    const sSmall = propagateMetricSigma(clearInput, smallSigma)!;
    const sLarge = propagateMetricSigma(clearInput, largeSigma)!;
    assert.ok(sSmall.HKA! > 0 && sSmall.MPTA! > 0 && sSmall.KJLO! > 0);
    assertClose(sLarge.MPTA! / sSmall.MPTA!, 4, 1);

    const withSigma = autoPlanOsteotomy(clearInput, clearLeg, coras(clearLeg, clearInput.mmPerPixel, clearInput.lateral), {
      targetWblPercent: 55,
      sigmaMm: largeSigma,
    });
    assert.ok(withSigma.metricSigma !== null);
    const htoCand = withSigma.candidates.find(c => c.id === 'hto')!;
    assert.ok(htoCand.postSigma !== null && htoCand.postSigma.wedge! > 0 && htoCand.postSigma.MPTA! > 0);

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
    assert.deepEqual(activePlan(accepted).sigmaMm?.ankleCentre, [0.9, 1.1]);
    const moved = moveHandle(accepted, { kind: 'landmark', name: 'kneeCentre', index: 0 }, [102, 201]);
    assert.equal(activePlan(moved).sigmaMm?.kneeCentre, undefined);
    assert.deepEqual(activePlan(moved).sigmaMm?.ankleCentre, [0.9, 1.1]);
  });

  it('runs the standalone headless CLI on direct leg JSON, veacom.deformity-plan v1 JSON, and --list-rules', () => {
    const cli = path.resolve(import.meta.dirname, '..', 'tools', 'autoplan-cli.ts');
    const input = syntheticLeg({ mLDFA: 94, MPTA: 84, jlca: 0 });
    const leg = measureLeg(input);
    const directRes = autoPlanOsteotomy(input, leg, coras(leg, input.mmPerPixel, input.lateral), {
      targetWblPercent: 62.5,
      sigmaMm: { kneeCentre: [1.5, 1.5], tibialPlateauMedial: [1.2, 1.2], tibialPlateauLateral: [1.2, 1.2] },
    });

    // 1. Direct leg JSON on stdin
    const directPayload = {
      side: input.side,
      mmPerPixel: input.mmPerPixel,
      lateral: input.lateral,
      points: input.points,
      sigmaMm: { kneeCentre: [1.5, 1.5], tibialPlateauMedial: [1.2, 1.2], tibialPlateauLateral: [1.2, 1.2] },
    };
    const out1 = JSON.parse(execFileSync(process.execPath, [cli, '-', '--target-wbl', '62.5'], {
      input: JSON.stringify(directPayload),
      encoding: 'utf8',
    }));
    assert.equal(out1.schema, 'veacom.autoplan-result');
    assert.equal(out1.version, 1);
    assert.match(out1.notice, /research/i);
    assert.equal(out1.autoplan.recommendedId, directRes.recommendedId);
    assert.equal(out1.autoplan.borderline, directRes.borderline);
    assert.equal(out1.autoplan.alternativeId, directRes.alternativeId);
    assert.equal(out1.autoplan.candidates.length, directRes.candidates.length);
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
    const out2 = JSON.parse(execFileSync(process.execPath, [cli, '-', '--target-wbl', '62.5', '--rules', '{"mptaMax":98,"jloMax":8,"mldfaMax":96}'], {
      input: JSON.stringify(planFilePayload),
      encoding: 'utf8',
    }));
    assert.equal(out2.schema, 'veacom.autoplan-result');
    assert.equal(out2.autoplan.limits.mptaMax, 98);
    assert.equal(out2.autoplan.limits.jloMax, 8);
    assert.equal(out2.autoplan.candidates.find((c: { id: string }) => c.id === 'hto').feasible, true);

    // 3. --list-rules
    const listed = JSON.parse(execFileSync(process.execPath, [cli, '--list-rules'], { encoding: 'utf8' }));
    assert.equal(listed.rules.mptaMax.value, 95);
    assert.equal(listed.rules.jloMax.value, 4);
    assert.ok(Array.isArray(listed.wblPresets) && listed.wblPresets.length >= 4);
  });
});
