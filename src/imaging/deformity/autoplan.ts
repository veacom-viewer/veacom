// Automated coronal-plane osteotomy strategy analysis and pre-planning (Paley 2002; Nakayama 2018; Schröter 2019;
// Feucht 2021). All numerical thresholds and their sources live in autoplanRules.ts and are surgeon-editable.
//
// Pure float64 geometry, no DOM: given a measured leg, optional per-landmark uncertainty (sigmaMm), and a target
// weight-bearing line (WBL %), evaluates single tibial (HTO), single femoral (DFO), double-level (DLO: DFO + HTO)
// and mid-shaft CORA strategies, checks standing knee joint-line obliquity (KJLO) and joint orientation guardrails,
// propagates landmark uncertainty, and returns borderline flags with an explicit alternative when near a threshold.
import type { Cora } from './analysis';
import type { LandmarkName } from './landmarks';
import { type Landmarks, type Leg, type LegInput, measureLeg, toImage, toPlane } from './measure';
import { NORMALS } from './normals';
import {
  coraCut, fragmentFor, type MultiSimulation, type Osteotomy, simulateMany, solveAngleMany, type Target,
} from './osteotomy';
import {
  AUTOPLAN_RULE_SPECS, type AutoPlanLimits, type AutoPlanRules, DEFAULT_AUTOPLAN_LIMITS,
  DEFAULT_AUTOPLAN_RULES, WBL_PRESETS, WBL_PRESET_SPECS,
} from './autoplanRules';
import { acrossAxis, add, distance, dot, midpoint, type Point, rotate, scale, signedAngle, sub, unit } from './plane';

export {
  AUTOPLAN_RULE_SPECS, DEFAULT_AUTOPLAN_LIMITS, DEFAULT_AUTOPLAN_RULES, WBL_PRESETS, WBL_PRESET_SPECS,
  type AutoPlanLimits, type AutoPlanRules,
};

export type StrategyId = 'hto' | 'dfo' | 'dlo' | 'cora_femur' | 'cora_tibia';

export type GuardCode = 'mpta_high' | 'mpta_low' | 'mldfa_low' | 'mldfa_high' | 'jlo_high' | 'angle_large';

export interface GuardViolation {
  code: GuardCode;
  value: number;
  limit: number;
}

export type LandmarkSigma = Partial<Record<LandmarkName, readonly [number, number]>>;

export interface MetricSigma {
  HKA: number | null;
  mLDFA: number | null;
  MPTA: number | null;
  JLCA: number | null;
  WBL: number | null;
  KJLO: number | null;
}

export interface CandidateSigma {
  mLDFA: number | null;
  MPTA: number | null;
  KJLO: number | null;
  wedge: number | null;
}

export type BorderlineCode = GuardCode | 'strategy_close' | 'alignment_threshold';

export interface BorderlineReason {
  code: BorderlineCode;
  candidateId: StrategyId | null;
  /** Signed or unsigned distance from the relevant threshold or runner-up, in degrees or %. */
  margin: number;
  /** Effective 1-sigma or rule margin against which the boundary was tested. */
  uncertainty: number;
}

export interface AutoPlanOptions {
  /** Target weight-bearing line crossing on tibial plateau, % from medial edge (default: 62.5 varus, 50 valgus). */
  targetWblPercent?: number;
  /** Reduce bony correction for excess intra-articular JLCA above 2°. */
  compensateJlca?: boolean;
  /** Optional per-landmark 1-sigma uncertainty (σ_x, σ_y) in millimetres (e.g. from Stage B v3 RLE sigmaMm). */
  sigmaMm?: LandmarkSigma;
  /** Surgeon-editable guardrail overrides (mptaMin/Max, mldfaMin/Max, jloMax, maxSingleAngle). */
  limits?: Partial<AutoPlanLimits>;
  /** Full rule overrides (takes precedence over defaults, overridden by `limits` when both are passed). */
  rules?: Partial<AutoPlanRules>;
}

export interface StrategyCandidate {
  id: StrategyId;
  cuts: Osteotomy[];
  simulation: MultiSimulation;
  /** Predicted standing knee joint-line obliquity after correction, degrees (positive = lateral downward slope). */
  jloAfter: number | null;
  /** Maximum single-cut correction angle among this strategy's cuts, degrees. */
  maxAngle: number;
  /** Sum of wedge base heights across all cuts in plane units (mm, or px uncalibrated). */
  totalWedge: number;
  violations: GuardViolation[];
  feasible: boolean;
  recommended: boolean;
  /** Propagated 1-sigma uncertainty of post-op alignment and wedge height when `sigmaMm` is supplied; null otherwise. */
  postSigma: CandidateSigma | null;
}

export type AutoPlanMissing = 'landmarks' | 'side' | 'axis';

export interface AutoPlanResult {
  status: 'ready' | 'aligned' | 'unavailable';
  missing?: AutoPlanMissing;
  deformity: 'varus' | 'valgus' | 'neutral';
  origin: 'tibia' | 'femur' | 'combined' | 'intra_articular' | 'diaphyseal' | 'none';
  targetWblPercent: number;
  effectiveWblPercent: number;
  jlcaWarningDeg: number | null;
  jloBefore: number | null;
  limits: AutoPlanLimits;
  rules: AutoPlanRules;
  /** Propagated 1-sigma uncertainty of pre-op alignment metrics when `sigmaMm` is supplied; null otherwise. */
  metricSigma: MetricSigma | null;
  /** True when the recommended strategy or aligned verdict sits within measurement uncertainty of a threshold. */
  borderline: boolean;
  /** Runner-up strategy to inspect alongside the top recommendation when `borderline` is true. */
  alternativeId: StrategyId | null;
  borderlineReasons: BorderlineReason[];
  candidates: StrategyCandidate[];
  recommendedId: StrategyId | null;
}

/**
 * Standing knee joint-line obliquity (KJLO) relative to the film's transverse horizontal, in degrees
 * (Nakayama et al., KSSTA 2018; Park et al., AJSM 2021). Positive when the tibial plateau slopes downward laterally
 * (medial edge higher, the direction induced by medial opening-wedge HTO); negative when sloping downward medially.
 */
export function kneeJointLineObliquity(
  leg: Leg,
  mmPerPixel: readonly [number, number] | null,
  lateral: Point | null,
): number | null {
  if (!leg.tibialLine || !lateral) return null;
  const lat = unit(toPlane(lateral, mmPerPixel));
  if (!lat) return null;
  const downCand: Point = [-lat[1], lat[0]];
  const down: Point = downCand[1] >= 0 ? downCand : scale(downCand, -1);
  const p0 = toPlane(leg.tibialLine[0], mmPerPixel);
  const p1 = toPlane(leg.tibialLine[1], mmPerPixel);
  const raw = unit(sub(p1, p0));
  if (!raw) return null;
  const plateauLat = dot(raw, lat) >= 0 ? raw : scale(raw, -1);
  return Math.atan2(dot(plateauLat, down), dot(plateauLat, lat)) * 180 / Math.PI;
}

/**
 * Predicted standing knee joint-line obliquity after one or more simulated osteotomies.
 * During simulation the femur stays fixed on the film while distal segments rotate; when the patient stands on the
 * operated leg, the entire limb rotates rigidly to restore the new hip-ankle axis back to the pre-op weight-bearing
 * orientation. Applying that re-levelling turn to the simulated tibial plateau gives the standing post-op KJLO.
 */
export function simulatedKneeJointLineObliquity(
  before: Leg,
  after: Leg,
  mmPerPixel: readonly [number, number] | null,
  lateral: Point | null,
): number | null {
  if (!before.hip || !before.ankle || !after.hip || !after.ankle || !after.tibialLine || !lateral) return null;
  const lat = unit(toPlane(lateral, mmPerPixel));
  if (!lat) return null;
  const downCand: Point = [-lat[1], lat[0]];
  const down: Point = downCand[1] >= 0 ? downCand : scale(downCand, -1);

  const axisBefore = unit(sub(toPlane(before.ankle, mmPerPixel), toPlane(before.hip.centre, mmPerPixel)));
  const axisAfter = unit(sub(toPlane(after.ankle, mmPerPixel), toPlane(after.hip.centre, mmPerPixel)));
  if (!axisBefore || !axisAfter) return null;
  const relevelDeg = signedAngle(axisAfter, axisBefore);

  const p0 = toPlane(after.tibialLine[0], mmPerPixel);
  const p1 = toPlane(after.tibialLine[1], mmPerPixel);
  const raw = unit(sub(p1, p0));
  if (!raw) return null;
  const latAfter = acrossAxis(axisAfter, lat) ?? lat;
  const plateauLat = dot(raw, latAfter) >= 0 ? raw : scale(raw, -1);
  const standingPlateau = rotate(plateauLat, relevelDeg);
  return Math.atan2(dot(standingPlateau, down), dot(standingPlateau, lat)) * 180 / Math.PI;
}

export function defaultTargetWbl(leg: Leg): number {
  const hka = leg.values.HKA.value;
  if (hka !== null && hka > 1.5) return 62.5;
  return 50;
}

const PROPAGATED_LANDMARKS: readonly LandmarkName[] = [
  'femoralHeadContour', 'kneeCentre', 'ankleCentre',
  'femoralCondyleMedial', 'femoralCondyleLateral',
  'tibialPlateauMedial', 'tibialPlateauLateral',
];

function shiftLandmarkPoints(
  points: Landmarks,
  name: LandmarkName,
  dxPx: number,
  dyPx: number,
): Landmarks {
  const list = points[name];
  if (!list?.length) return points;
  return { ...points, [name]: list.map(([x, y]): Point => [x + dxPx, y + dyPx]) };
}

function hasUsableSigma(sigmaMm: LandmarkSigma | undefined): sigmaMm is LandmarkSigma {
  if (!sigmaMm) return false;
  return PROPAGATED_LANDMARKS.some(name => {
    const s = sigmaMm[name];
    return Boolean(s && ((Number.isFinite(s[0]) && s[0] > 0) || (Number.isFinite(s[1]) && s[1] > 0)));
  });
}

/**
 * Deterministic first-order Gaussian uncertainty propagation from per-landmark (σ_x, σ_y) in mm onto pre-op
 * alignment metrics (HKA, mLDFA, MPTA, JLCA, WBL, KJLO) via symmetric central finite differences (±h mm).
 * Returns null if no usable landmark sigma is provided or the film has no millimetre calibration.
 */
export function propagateMetricSigma(
  input: LegInput,
  sigmaMm: LandmarkSigma | undefined,
): MetricSigma | null {
  if (!input.mmPerPixel || !hasUsableSigma(sigmaMm)) return null;
  const [sx, sy] = input.mmPerPixel;
  const hMm = 0.5;
  const varSum = { HKA: 0, mLDFA: 0, MPTA: 0, JLCA: 0, WBL: 0, KJLO: 0 };
  const valid = { HKA: true, mLDFA: true, MPTA: true, JLCA: true, WBL: true, KJLO: true };

  const sample = (pts: Landmarks) => {
    const l = measureLeg({ ...input, points: pts });
    return {
      HKA: l.values.HKA.value,
      mLDFA: l.values.mLDFA.value,
      MPTA: l.values.MPTA.value,
      JLCA: l.values.JLCA.value,
      WBL: l.values.WBL.value,
      KJLO: kneeJointLineObliquity(l, input.mmPerPixel, input.lateral),
    };
  };

  for (const name of PROPAGATED_LANDMARKS) {
    const sig = sigmaMm[name];
    if (!sig || !input.points[name]?.length) continue;
    for (const axis of [0, 1] as const) {
      const s = sig[axis];
      if (!(Number.isFinite(s) && s > 0)) continue;
      const dx = axis === 0 ? hMm / sx : 0;
      const dy = axis === 1 ? hMm / sy : 0;
      const plus = sample(shiftLandmarkPoints(input.points, name, dx, dy));
      const minus = sample(shiftLandmarkPoints(input.points, name, -dx, -dy));
      for (const k of ['HKA', 'mLDFA', 'MPTA', 'JLCA', 'WBL', 'KJLO'] as const) {
        if (plus[k] === null || minus[k] === null) { valid[k] = false; continue; }
        const deriv = (plus[k]! - minus[k]!) / (2 * hMm);
        varSum[k] += (deriv * s) ** 2;
      }
    }
  }
  return {
    HKA: valid.HKA ? Math.sqrt(varSum.HKA) : null,
    mLDFA: valid.mLDFA ? Math.sqrt(varSum.mLDFA) : null,
    MPTA: valid.MPTA ? Math.sqrt(varSum.MPTA) : null,
    JLCA: valid.JLCA ? Math.sqrt(varSum.JLCA) : null,
    WBL: valid.WBL ? Math.sqrt(varSum.WBL) : null,
    KJLO: valid.KJLO ? Math.sqrt(varSum.KJLO) : null,
  };
}

/**
 * Propagates per-landmark uncertainty onto a strategy's simulated post-op mLDFA, MPTA, KJLO and wedge height.
 * Uses local finite-difference derivatives with respect to each cut's angle (±0.5°) to fold pre-op WBL/HKA
 * uncertainty through the target-WBL angle solver into post-op joint orientation and cortex wedge uncertainty.
 */
function propagateCandidateSigma(
  cand: StrategyCandidate,
  input: LegInput,
  before: Leg,
  metricSigma: MetricSigma | null,
  rules: AutoPlanRules,
): CandidateSigma | null {
  if (!metricSigma) return null;
  const cuts = cand.cuts;
  const hDeg = 0.5;
  const lastIdx = cuts.length - 1;
  const bump = (idx: number, delta: number) => {
    const tweaked = cuts.map((c, i) => i === idx ? { ...c, degrees: Math.max(0, c.degrees + delta) } : c);
    const sim = simulateMany(input, before, tweaked);
    if (!sim) return null;
    const jlo = simulatedKneeJointLineObliquity(before, sim.leg, input.mmPerPixel, input.lateral);
    return {
      wbl: sim.leg.values.WBL.value,
      mpta: sim.leg.values.MPTA.value,
      mldfa: sim.leg.values.mLDFA.value,
      jlo,
      wedge: sim.cuts.reduce((s, cs) => s + cs.wedgeHeight, 0),
    };
  };

  const plus = bump(lastIdx, hDeg);
  const minus = bump(lastIdx, -hDeg);
  const deriv = (a: number | null | undefined, b: number | null | undefined) => (
    a !== null && a !== undefined && b !== null && b !== undefined ? (a - b) / (2 * hDeg) : null
  );
  const dWbl = deriv(plus?.wbl, minus?.wbl);
  const dMpta = deriv(plus?.mpta, minus?.mpta) ?? 0;
  const dMldfa = deriv(plus?.mldfa, minus?.mldfa) ?? 0;
  const dJlo = deriv(plus?.jlo, minus?.jlo) ?? 0;
  const dWedge = deriv(plus?.wedge, minus?.wedge);

  const wblSlope = dWbl !== null && Math.abs(dWbl) > 0.25 ? Math.abs(dWbl) : rules.wblPercentPerDegHka;
  const sigmaThetaWbl = metricSigma.WBL !== null ? metricSigma.WBL / wblSlope : metricSigma.HKA;
  const quad = (a: number | null, b: number | null) => {
    if (a === null && b === null) return null;
    return Math.hypot(a ?? 0, b ?? 0);
  };

  if (cand.id === 'dlo' && cuts.length === 2) {
    // Femoral cut solves to mLDFA target (carries mLDFA uncertainty); tibial cut absorbs remaining WBL + femoral shift.
    const sigmaFem = metricSigma.mLDFA ?? 0;
    const sigmaTib = sigmaThetaWbl !== null ? Math.hypot(sigmaThetaWbl, sigmaFem) : null;
    const wFem = cand.simulation.cuts[0]?.boneWidth ?? 0;
    const wTib = cand.simulation.cuts[1]?.boneWidth ?? 0;
    const wedge = sigmaTib !== null
      ? Math.hypot(wFem * sigmaFem * Math.PI / 180, wTib * sigmaTib * Math.PI / 180)
      : null;
    return {
      mLDFA: metricSigma.mLDFA,
      MPTA: sigmaTib !== null ? quad(metricSigma.MPTA, Math.abs(dMpta) * sigmaTib) : metricSigma.MPTA,
      KJLO: sigmaTib !== null ? quad(metricSigma.KJLO, Math.abs(dJlo) * sigmaTib) : metricSigma.KJLO,
      wedge,
    };
  }

  const sigmaTheta = sigmaThetaWbl;
  const totalWidth = cand.simulation.cuts.reduce((sum, cs) => sum + cs.boneWidth, 0);
  const wedgePerDeg = dWedge !== null && Math.abs(dWedge) > 1e-4 ? Math.abs(dWedge) : totalWidth * Math.PI / 180;
  return {
    mLDFA: sigmaTheta !== null ? quad(metricSigma.mLDFA, Math.abs(dMldfa) * sigmaTheta) : metricSigma.mLDFA,
    MPTA: sigmaTheta !== null ? quad(metricSigma.MPTA, Math.abs(dMpta) * sigmaTheta) : metricSigma.MPTA,
    KJLO: sigmaTheta !== null ? quad(metricSigma.KJLO, Math.abs(dJlo) * sigmaTheta) : metricSigma.KJLO,
    wedge: sigmaTheta !== null && wedgePerDeg > 0 ? wedgePerDeg * sigmaTheta : null,
  };
}

function metaphysealFrame(
  bone: 'femur' | 'tibia',
  leg: Leg,
  input: LegInput,
): { top: Point; bottom: Point; axis: Point; lateral: Point; boneLen: number; jointWidth: number; k: number } | null {
  const mm = input.mmPerPixel;
  const topImg = bone === 'femur' ? leg.hip?.centre : leg.knee;
  const bottomImg = bone === 'femur' ? leg.knee : leg.ankle;
  const jointLine = bone === 'femur' ? leg.femoralLine : leg.tibialLine;
  if (!topImg || !bottomImg || !jointLine || !input.lateral) return null;
  const top = toPlane(topImg, mm), bottom = toPlane(bottomImg, mm);
  const axis = unit(sub(bottom, top));
  const imageLat = unit(toPlane(input.lateral, mm));
  if (!axis || !imageLat) return null;
  const lateral = acrossAxis(axis, imageLat);
  if (!lateral) return null;
  const boneLen = distance(top, bottom);
  const jointWidth = distance(toPlane(jointLine[0], mm), toPlane(jointLine[1], mm));
  if (!(boneLen > 1e-6) || !(jointWidth > 1e-6)) return null;
  const k = mm ? 1 : boneLen / (bone === 'femur' ? 430 : 380);
  return { top, bottom, axis, lateral, boneLen, jointWidth, k };
}

function buildTibialCut(
  leg: Leg,
  input: LegInput,
  direction: 'valgus' | 'varus',
  rules: AutoPlanRules,
): Osteotomy | null {
  const frame = metaphysealFrame('tibia', leg, input);
  if (!frame || !leg.tibialLine) return null;
  const mm = input.mmPerPixel;
  const p0 = toPlane(leg.tibialLine[0], mm), p1 = toPlane(leg.tibialLine[1], mm);
  const medialEdge = dot(sub(p1, p0), frame.lateral) >= 0 ? p0 : p1;
  const lateralEdge = medialEdge === p0 ? p1 : p0;
  const plateauMid = midpoint(medialEdge, lateralEdge);
  const halfSpan = Math.max(frame.jointWidth * rules.tibiaHalfSpanRatio, 20 * frame.k);
  const hingeInset = Math.min(rules.hingeInsetMm * frame.k, halfSpan * 0.2);
  const medialDrop = Math.min(rules.tibiaMedialDropMm * frame.k, frame.boneLen * 0.12);
  const lateralDrop = Math.min(rules.tibiaLateralDropMm * frame.k, frame.boneLen * 0.06);

  const medialCortex = add(add(plateauMid, scale(frame.lateral, -halfSpan)), scale(frame.axis, medialDrop));
  const lateralHinge = add(add(plateauMid, scale(frame.lateral, halfSpan - hingeInset)), scale(frame.axis, lateralDrop));
  const cut: [Point, Point] = [toImage(medialCortex, mm), toImage(lateralHinge, mm)];
  const hinge = cut[1];
  const fragment = fragmentFor(cut, 'tibia', leg, mm);
  if (!fragment) return null;
  return {
    bone: 'tibia', cut, hinge,
    wedge: direction === 'valgus' ? 'opening' : 'closing',
    degrees: 0, direction, shiftLateral: 0, shiftDistal: 0, lengthen: 0, fragment,
  };
}

function buildFemoralCut(
  leg: Leg,
  input: LegInput,
  direction: 'valgus' | 'varus',
  rules: AutoPlanRules,
): Osteotomy | null {
  const frame = metaphysealFrame('femur', leg, input);
  if (!frame || !leg.femoralLine) return null;
  const mm = input.mmPerPixel;
  const p0 = toPlane(leg.femoralLine[0], mm), p1 = toPlane(leg.femoralLine[1], mm);
  const condyleMid = midpoint(p0, p1);
  const halfSpan = Math.max(frame.jointWidth * rules.femurHalfSpanRatio, 20 * frame.k);
  const hingeInset = Math.min(rules.hingeInsetMm * frame.k, halfSpan * 0.2);
  const cortexRise = Math.min(rules.femurCortexRiseMm * frame.k, frame.boneLen * 0.12);
  const hingeRise = Math.min(rules.femurHingeRiseMm * frame.k, frame.boneLen * 0.08);
  const prox = scale(frame.axis, -1);

  const isValgusCorrection = direction === 'valgus';
  const openSide = isValgusCorrection ? 1 : -1;
  const hingeSide = -openSide;
  const cortexPt = add(add(condyleMid, scale(frame.lateral, openSide * halfSpan)), scale(prox, cortexRise));
  const hingePt = add(add(condyleMid, scale(frame.lateral, hingeSide * (halfSpan - hingeInset))), scale(prox, hingeRise));
  const cut: [Point, Point] = [toImage(cortexPt, mm), toImage(hingePt, mm)];
  const hinge = cut[1];
  const fragment = fragmentFor(cut, 'femur', leg, mm);
  if (!fragment) return null;
  return {
    bone: 'femur', cut, hinge, wedge: 'closing',
    degrees: 0, direction, shiftLateral: 0, shiftDistal: 0, lengthen: 0, fragment,
  };
}

function checkGuards(
  sim: MultiSimulation,
  jloAfter: number | null,
  limits: AutoPlanLimits,
): GuardViolation[] {
  const violations: GuardViolation[] = [];
  const mpta = sim.leg.values.MPTA.value;
  const mldfa = sim.leg.values.mLDFA.value;
  if (mpta !== null && mpta > limits.mptaMax + 1e-4) violations.push({ code: 'mpta_high', value: mpta, limit: limits.mptaMax });
  if (mpta !== null && mpta < limits.mptaMin - 1e-4) violations.push({ code: 'mpta_low', value: mpta, limit: limits.mptaMin });
  if (mldfa !== null && mldfa < limits.mldfaMin - 1e-4) violations.push({ code: 'mldfa_low', value: mldfa, limit: limits.mldfaMin });
  if (mldfa !== null && mldfa > limits.mldfaMax + 1e-4) violations.push({ code: 'mldfa_high', value: mldfa, limit: limits.mldfaMax });
  if (jloAfter !== null && Math.abs(jloAfter) > limits.jloMax + 1e-4) violations.push({ code: 'jlo_high', value: Math.abs(jloAfter), limit: limits.jloMax });
  const maxAngle = sim.cuts.reduce((best, c) => Math.max(best, c.osteotomy.degrees), 0);
  if (maxAngle > limits.maxSingleAngle + 1e-4) violations.push({ code: 'angle_large', value: maxAngle, limit: limits.maxSingleAngle });
  return violations;
}

function evaluateCandidate(
  id: StrategyId,
  cuts: Osteotomy[],
  input: LegInput,
  before: Leg,
  limits: AutoPlanLimits,
  rules: AutoPlanRules,
  metricSigma: MetricSigma | null,
): StrategyCandidate | null {
  const simulation = simulateMany(input, before, cuts);
  if (!simulation) return null;
  const jloAfter = simulatedKneeJointLineObliquity(before, simulation.leg, input.mmPerPixel, input.lateral);
  const violations = checkGuards(simulation, jloAfter, limits);
  const maxAngle = simulation.cuts.reduce((best, c) => Math.max(best, c.osteotomy.degrees), 0);
  const totalWedge = simulation.cuts.reduce((sum, c) => sum + c.wedgeHeight, 0);
  const cand: StrategyCandidate = {
    id, cuts, simulation, jloAfter, maxAngle, totalWedge, violations,
    feasible: violations.length === 0,
    recommended: false,
    postSigma: null,
  };
  cand.postSigma = propagateCandidateSigma(cand, input, before, metricSigma, rules);
  return cand;
}

function effectiveTargetWbl(
  leg: Leg,
  requestedWbl: number,
  compensateJlca: boolean,
  rules: AutoPlanRules,
): { effectiveWbl: number; jlcaWarningDeg: number | null } {
  const jlca = leg.values.JLCA.value;
  if (jlca === null) return { effectiveWbl: requestedWbl, jlcaWarningDeg: null };
  const absJlca = Math.abs(jlca);
  const jlcaWarningDeg = absJlca > rules.jlcaWarningMin ? absJlca : null;
  if (!compensateJlca || absJlca <= NORMALS.JLCA.high) return { effectiveWbl: requestedWbl, jlcaWarningDeg };
  const excessDeg = absJlca - NORMALS.JLCA.high;
  const bonyReductionDeg = rules.jlcaCompFactor * excessDeg;
  const sign = jlca > 0 ? -1 : 1;
  const shifted = requestedWbl + sign * bonyReductionDeg * rules.wblPercentPerDegHka;
  return { effectiveWbl: Math.max(30, Math.min(75, Number(shifted.toFixed(1)))), jlcaWarningDeg };
}

function classifyOrigin(
  leg: Leg,
  cora: { femur: Cora | null; tibia: Cora | null },
  deformity: 'varus' | 'valgus' | 'neutral',
  rules: AutoPlanRules,
): AutoPlanResult['origin'] {
  if (deformity === 'neutral') return 'none';
  const mldfa = leg.values.mLDFA.value;
  const mpta = leg.values.MPTA.value;
  const jlca = leg.values.JLCA.value;
  const inShaft = (c: Cora | null) => Boolean(c && c.magnitude >= rules.coraMinDeg && c.level >= rules.coraLevelMin && c.level <= rules.coraLevelMax);
  const femurCorMid = inShaft(cora.femur);
  const tibiaCorMid = inShaft(cora.tibia);
  const femurOff = mldfa !== null && (deformity === 'varus' ? mldfa > NORMALS.mLDFA.high + 1e-4 : mldfa < NORMALS.mLDFA.low - 1e-4);
  const tibiaOff = mpta !== null && (deformity === 'varus' ? mpta < NORMALS.MPTA.low - 1e-4 : mpta > NORMALS.MPTA.high + 1e-4);
  if (femurOff && tibiaOff) return 'combined';
  if ((femurCorMid || tibiaCorMid) && !tibiaOff && !femurOff) return 'diaphyseal';
  if (femurOff) return 'femur';
  if (tibiaOff) return 'tibia';
  if (jlca !== null && Math.abs(jlca) > NORMALS.JLCA.high) return 'intra_articular';
  if (femurCorMid || tibiaCorMid) return 'diaphyseal';
  return deformity === 'varus' ? 'tibia' : 'femur';
}

/**
 * Evaluates whether the top recommendation (or runner-up) sits within measurement uncertainty of a guardrail or
 * decision flip, returning structured reasons and the alternative strategy to inspect alongside it.
 */
function assessBorderline(
  candidates: readonly StrategyCandidate[],
  scores: readonly number[],
  limits: AutoPlanLimits,
  rules: AutoPlanRules,
  metricSigma: MetricSigma | null,
): { borderline: boolean; alternativeId: StrategyId | null; reasons: BorderlineReason[] } {
  if (!candidates.length) return { borderline: false, alternativeId: null, reasons: [] };
  const top = candidates[0];
  const runnerUp = candidates.length > 1 ? candidates[1] : null;
  const reasons: BorderlineReason[] = [];

  const effUnc = (sigmaVal: number | null) => Math.max(rules.borderlineMarginDeg, sigmaVal ?? 0);
  const guardSigma = (cand: StrategyCandidate, code: GuardCode): number | null => {
    const ps = cand.postSigma;
    switch (code) {
      case 'mpta_high':
      case 'mpta_low':
        return ps?.MPTA ?? metricSigma?.MPTA ?? null;
      case 'mldfa_low':
      case 'mldfa_high':
        return ps?.mLDFA ?? metricSigma?.mLDFA ?? null;
      case 'jlo_high':
        return ps?.KJLO ?? metricSigma?.KJLO ?? null;
      case 'angle_large':
        return metricSigma?.HKA ?? null;
    }
  };
  const checkNear = (cand: StrategyCandidate, code: GuardCode, value: number | null, limit: number) => {
    if (value === null) return;
    const margin = Math.abs(value - limit);
    const unc = effUnc(guardSigma(cand, code));
    if (margin <= unc + 1e-6) reasons.push({ code, candidateId: cand.id, margin: Number(margin.toFixed(2)), uncertainty: Number(unc.toFixed(2)) });
  };

  // Check whether the top strategy sits near any guardrail boundary (just inside or just outside).
  const checkCandidateBoundaries = (cand: StrategyCandidate) => {
    const mpta = cand.simulation.leg.values.MPTA.value;
    const mldfa = cand.simulation.leg.values.mLDFA.value;
    const jlo = cand.jloAfter !== null ? Math.abs(cand.jloAfter) : null;
    checkNear(cand, 'mpta_high', mpta, limits.mptaMax);
    checkNear(cand, 'mpta_low', mpta, limits.mptaMin);
    checkNear(cand, 'mldfa_low', mldfa, limits.mldfaMin);
    checkNear(cand, 'mldfa_high', mldfa, limits.mldfaMax);
    checkNear(cand, 'jlo_high', jlo, limits.jloMax);
    checkNear(cand, 'angle_large', cand.maxAngle, limits.maxSingleAngle);
  };

  checkCandidateBoundaries(top);

  // Also check if any non-top strategy (e.g. HTO when DLO won) failed a single guardrail by less than uncertainty,
  // meaning ±1σ landmark uncertainty could flip the choice between single-level and double-level.
  for (const other of candidates.slice(1)) {
    if (other.feasible || other.violations.length !== 1) continue;
    const v = other.violations[0];
    const margin = Math.abs(v.value - v.limit);
    const unc = effUnc(guardSigma(other, v.code));
    if (margin <= unc + 1e-6) {
      reasons.push({ code: v.code, candidateId: other.id, margin: Number(margin.toFixed(2)), uncertainty: Number(unc.toFixed(2)) });
    }
  }

  // Check close score gap between two feasible strategies.
  if (runnerUp && top.feasible === runnerUp.feasible && scores.length >= 2) {
    const gap = Math.abs(scores[1] - scores[0]);
    if (gap <= 12) {
      reasons.push({ code: 'strategy_close', candidateId: runnerUp.id, margin: Number(gap.toFixed(1)), uncertainty: 12 });
    }
  }

  const borderline = reasons.length > 0;
  const altFromReason = reasons.find(r => r.candidateId !== null && r.candidateId !== top.id)?.candidateId ?? null;
  return { borderline, alternativeId: borderline ? (altFromReason ?? runnerUp?.id ?? null) : null, reasons };
}

/**
 * Runs the automated coronal osteotomy analysis and returns ranked, ready-to-simulate candidate strategies
 * (Single HTO, Single DFO, Double-Level DLO, and mid-shaft CORA where indicated) together with guardrail checks
 * and borderline uncertainty classification.
 */
export function autoPlanOsteotomy(
  input: LegInput,
  leg: Leg,
  cora: { femur: Cora | null; tibia: Cora | null },
  options: AutoPlanOptions = {},
): AutoPlanResult {
  const rules: AutoPlanRules = {
    ...DEFAULT_AUTOPLAN_RULES,
    ...options.rules,
    ...options.limits,
  };
  const limits: AutoPlanLimits = {
    mptaMin: rules.mptaMin,
    mptaMax: rules.mptaMax,
    mldfaMin: rules.mldfaMin,
    mldfaMax: rules.mldfaMax,
    jloMax: rules.jloMax,
    maxSingleAngle: rules.maxSingleAngle,
  };
  const jloBefore = kneeJointLineObliquity(leg, input.mmPerPixel, input.lateral);
  const requestedWbl = options.targetWblPercent ?? defaultTargetWbl(leg);
  const { effectiveWbl, jlcaWarningDeg } = effectiveTargetWbl(leg, requestedWbl, Boolean(options.compensateJlca), rules);
  const metricSigma = propagateMetricSigma(input, options.sigmaMm);

  const empty = (status: 'unavailable' | 'aligned', missing?: AutoPlanMissing, borderline = false, borderlineReasons: BorderlineReason[] = []): AutoPlanResult => ({
    status, ...(missing ? { missing } : {}), deformity: 'neutral', origin: 'none',
    targetWblPercent: requestedWbl, effectiveWblPercent: effectiveWbl, jlcaWarningDeg, jloBefore,
    limits, rules, metricSigma, borderline, alternativeId: null, borderlineReasons, candidates: [], recommendedId: null,
  });

  if (!input.lateral) return empty('unavailable', 'side');
  if (!leg.hip || !leg.knee || !leg.ankle || !leg.femoralLine || !leg.tibialLine) return empty('unavailable', 'landmarks');

  const hka = leg.values.HKA.value;
  const wbl = leg.values.WBL.value;
  const mldfa = leg.values.mLDFA.value;
  const mpta = leg.values.MPTA.value;
  if (hka === null || wbl === null || mldfa === null || mpta === null) return empty('unavailable', 'axis');

  const wblGap = Math.abs(wbl - effectiveWbl);
  const jointAbnormal = mldfa < NORMALS.mLDFA.low - 1e-4 || mldfa > NORMALS.mLDFA.high + 1e-4 || mpta < NORMALS.MPTA.low - 1e-4 || mpta > NORMALS.MPTA.high + 1e-4;
  const inShaft = (c: Cora | null) => Boolean(c && c.magnitude >= rules.coraMinDeg && c.level >= rules.coraLevelMin && c.level <= rules.coraLevelMax);
  const hasMidCora = inShaft(cora.femur) || inShaft(cora.tibia);
  if (Math.abs(hka) < rules.alignedHkaMax && wblGap < rules.alignedWblGap && !jointAbnormal && !hasMidCora) {
    const hkaUnc = Math.max(rules.borderlineMarginDeg * 0.5, metricSigma?.HKA ?? 0);
    const margin = Math.max(0, rules.alignedHkaMax - Math.abs(hka));
    const nearAligned = margin <= hkaUnc;
    return empty('aligned', undefined, nearAligned, nearAligned
      ? [{ code: 'alignment_threshold', candidateId: null, margin: Number(margin.toFixed(2)), uncertainty: Number(hkaUnc.toFixed(2)) }]
      : []);
  }

  const deformity: 'varus' | 'valgus' | 'neutral' = hka > 0.5 ? 'varus' : hka < -0.5 ? 'valgus' : effectiveWbl >= wbl ? 'varus' : 'valgus';
  const correctionDir: 'valgus' | 'varus' = effectiveWbl >= wbl ? 'valgus' : 'varus';
  const origin = classifyOrigin(leg, cora, deformity, rules);
  const wblTarget: Target = { kind: 'wbl', percent: effectiveWbl };
  const candidates: StrategyCandidate[] = [];

  // 1. Single Tibial Osteotomy (HTO)
  const htoBase = buildTibialCut(leg, input, correctionDir, rules);
  if (htoBase) {
    const solved = solveAngleMany(input, leg, [htoBase], 0, wblTarget);
    if (solved && solved.degrees >= 0.5) {
      const cut: Osteotomy = {
        ...htoBase,
        degrees: Number(solved.degrees.toFixed(1)),
        direction: solved.direction,
        wedge: solved.direction === 'valgus' ? 'opening' : 'closing',
      };
      const cand = evaluateCandidate('hto', [cut], input, leg, limits, rules, metricSigma);
      if (cand) candidates.push(cand);
    }
  }

  // 2. Single Femoral Osteotomy (DFO)
  const dfoBase = buildFemoralCut(leg, input, correctionDir, rules);
  if (dfoBase) {
    const solved = solveAngleMany(input, leg, [dfoBase], 0, wblTarget);
    if (solved && solved.degrees >= 0.5) {
      const cut: Osteotomy = {
        ...dfoBase,
        degrees: Number(solved.degrees.toFixed(1)),
        direction: solved.direction,
        wedge: 'closing',
      };
      const cand = evaluateCandidate('dfo', [cut], input, leg, limits, rules, metricSigma);
      if (cand) candidates.push(cand);
    }
  }

  // 3. Double-Level Osteotomy (DLO: Femoral DFO + Tibial HTO), two-step optimisation inside physiological bounds.
  if (dfoBase && htoBase) {
    // Keep target goals at least 0.15° inside [mldfaMin, mldfaMax] so 0.1° cut rounding never steps over a guardrail.
    const lo = limits.mldfaMin + 0.15;
    const hi = limits.mldfaMax - 0.15;
    const femoralTargets = (correctionDir === 'valgus' ? [87, 86, 85.2, 88] : [88, 89, 89.8, 87])
      .filter(g => g >= lo && g <= hi);
    const goals = femoralTargets.length ? femoralTargets : [Math.max(limits.mldfaMin, Math.min(limits.mldfaMax, (limits.mldfaMin + limits.mldfaMax) / 2))];
    let bestDlo: StrategyCandidate | null = null;
    for (const mldfaGoal of goals) {
      const femSolved = solveAngleMany(input, leg, [dfoBase], 0, { kind: 'mLDFA', degrees: mldfaGoal });
      if (!femSolved || femSolved.degrees < 1.5 || femSolved.direction !== correctionDir) continue;
      const femCut: Osteotomy = {
        ...dfoBase,
        degrees: Number(femSolved.degrees.toFixed(1)),
        direction: femSolved.direction,
        wedge: 'closing',
      };
      const tibSolved = solveAngleMany(input, leg, [femCut, htoBase], 1, wblTarget);
      if (!tibSolved || tibSolved.degrees < 1.5 || tibSolved.direction !== correctionDir) continue;
      const tibCut: Osteotomy = {
        ...htoBase,
        degrees: Number(tibSolved.degrees.toFixed(1)),
        direction: tibSolved.direction,
        wedge: tibSolved.direction === 'valgus' ? 'opening' : 'closing',
      };
      const cand = evaluateCandidate('dlo', [femCut, tibCut], input, leg, limits, rules, metricSigma);
      if (!cand) continue;
      if (!bestDlo) { bestDlo = cand; continue; }
      const dloScore = (c: StrategyCandidate) => {
        const excess = c.violations.reduce((sum, v) => sum + Math.abs(v.value - v.limit), 0);
        const jlo = Math.abs(c.jloAfter ?? 0);
        const mptaPen = Math.abs((c.simulation.leg.values.MPTA.value ?? 87) - 88);
        const mldfaPen = Math.abs((c.simulation.leg.values.mLDFA.value ?? 88) - 87.5);
        return c.violations.length * 100 + excess * 20 + jlo * 3 + mptaPen + mldfaPen;
      };
      if (dloScore(cand) < dloScore(bestDlo)) bestDlo = cand;
    }
    if (bestDlo) candidates.push(bestDlo);
  }

  // 4. Mid-shaft diaphyseal CORA osteotomy (Paley Rule 1) when an intra-bone CORA lies inside the diaphysis.
  for (const bone of ['femur', 'tibia'] as const) {
    const boneCora = cora[bone];
    if (!inShaft(boneCora) || !boneCora) continue;
    const cut = coraCut(boneCora, leg, input, 'opening');
    if (!cut) continue;
    const cand = evaluateCandidate(bone === 'femur' ? 'cora_femur' : 'cora_tibia', [cut], input, leg, limits, rules, metricSigma);
    if (cand) candidates.push(cand);
  }

  if (!candidates.length) return empty('unavailable', 'axis');

  const rankScore = (c: StrategyCandidate): number => {
    const excess = c.violations.reduce((sum, v) => sum + Math.abs(v.value - v.limit), 0);
    let score = c.violations.length * 1000 + excess * 40;
    if (c.id === 'dlo') {
      const singleFeasible = candidates.some(other => (other.id === 'hto' || other.id === 'dfo') && other.feasible);
      if (singleFeasible && origin !== 'combined') score += 40;
      if (origin === 'combined') score -= 25;
    }
    if (origin === 'tibia' && c.id === 'hto') score -= 20;
    if (origin === 'femur' && c.id === 'dfo') score -= 20;
    if (origin === 'diaphyseal' && (c.id === 'cora_femur' || c.id === 'cora_tibia')) score -= 35;
    if (c.id === 'cora_femur' || c.id === 'cora_tibia') {
      const postWbl = c.simulation.leg.values.WBL.value;
      if (postWbl !== null) score += Math.max(0, Math.abs(postWbl - effectiveWbl) - 6) * 2;
    }
    const jloPen = Math.abs(c.jloAfter ?? 0) * 2.5;
    const postMpta = c.simulation.leg.values.MPTA.value ?? NORMALS.MPTA.typical;
    const postMldfa = c.simulation.leg.values.mLDFA.value ?? NORMALS.mLDFA.typical;
    const jointPen = Math.abs(postMpta - NORMALS.MPTA.typical) + Math.abs(postMldfa - NORMALS.mLDFA.typical);
    const clinicalTie = deformity === 'varus' ? (c.id === 'hto' ? -1 : 0) : (c.id === 'dfo' ? -1 : 0);
    return score + jloPen + jointPen + clinicalTie;
  };

  const scored = candidates.map(c => ({ c, s: rankScore(c) })).sort((a, b) => a.s - b.s);
  const sortedCandidates = scored.map(item => item.c);
  const sortedScores = scored.map(item => item.s);
  sortedCandidates[0].recommended = true;

  const { borderline, alternativeId, reasons } = assessBorderline(sortedCandidates, sortedScores, limits, rules, metricSigma);

  return {
    status: 'ready',
    deformity,
    origin,
    targetWblPercent: requestedWbl,
    effectiveWblPercent: effectiveWbl,
    jlcaWarningDeg,
    jloBefore,
    limits,
    rules,
    metricSigma,
    borderline,
    alternativeId,
    borderlineReasons: reasons,
    candidates: sortedCandidates,
    recommendedId: sortedCandidates[0].id,
  };
}
