// Automated coronal-plane osteotomy strategy analysis and pre-planning (Paley 2002; Nakayama 2018; Schröter 2019;
// Feucht 2021). Every numerical threshold and geometric parameter lives as sourced data in autoplanRules.ts and can be
// edited by the surgeon.
//
// Pure float64 geometry, no DOM: given a measured leg, optional per-landmark uncertainty (sigmaMm), and a target
// weight-bearing line (WBL %), evaluates single tibial (HTO), single femoral (DFO), double-level (DLO: DFO + HTO)
// and mid-shaft CORA strategies, applies an explicit ordered surgeon-readable rule list (no magic weights), reports
// `no_strategy_within_limits` with `recommendedId: null` when nothing meets the guardrails, and runs deterministic
// Monte Carlo landmark perturbation when `sigmaMm` is supplied to quantify strategy stability and post-op uncertainty.
import { coras, type Cora } from './analysis';
import type { TibialCortexSnap } from './cortexSnap';
import type { LandmarkName } from './landmarks';
import { type KneeCentreConvention, type Landmarks, type Leg, type LegInput, measureLeg, toImage, toPlane } from './measure';
import { NORMALS } from './normals';
import {
  coraCut, fragmentFor, type MultiSimulation, type Osteotomy, simulateMany, solveAngleMany, type Target,
} from './osteotomy';
import {
  AUTOPLAN_RULE_SPECS, AUTOPLAN_RULES_VERSION, type AutoPlanLimits, type AutoPlanRules, DEFAULT_AUTOPLAN_LIMITS,
  DEFAULT_AUTOPLAN_RULES, KNEE_CENTRE_CONVENTION, KNEE_CENTRE_CONVENTIONS, kneeCentreConventionSpec,
  type KneeCentreConventionSpec, ORIGIN_STRATEGY_ORDER, PLATEAU_WIDTH_DEFINITION, type PlateauWidthSpec, WBL_PRESETS,
  WBL_PRESET_SPECS,
} from './autoplanRules';
import {
  acrossAxis, add, distance, dot, midpoint, type Point, pointToSegment, rotate, scale, signedAngle, sub, unit,
} from './plane';

export {
  AUTOPLAN_RULE_SPECS, AUTOPLAN_RULES_VERSION, DEFAULT_AUTOPLAN_LIMITS, DEFAULT_AUTOPLAN_RULES,
  KNEE_CENTRE_CONVENTION, KNEE_CENTRE_CONVENTIONS, kneeCentreConventionSpec, ORIGIN_STRATEGY_ORDER,
  PLATEAU_WIDTH_DEFINITION, WBL_PRESETS, WBL_PRESET_SPECS,
  type AutoPlanLimits, type AutoPlanRules, type KneeCentreConvention, type KneeCentreConventionSpec,
  type PlateauWidthSpec, type TibialCortexSnap,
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
  degrees: number | null;
  wedge: number | null;
}

export type DecisionOutcome = StrategyId | 'aligned' | 'at_target' | 'no_strategy_within_limits';

export interface DecisionStability {
  samples: number;
  /** Fraction of perturbed runs that kept the baseline outcome (0..1). */
  agreementShare: number;
  /** Fraction of perturbed runs where the outcome changed (0..1). */
  flipShare: number;
  /** Most frequent alternative outcome across perturbed runs, or null if 100% stable. */
  alternativeOutcome: DecisionOutcome | null;
  /** Share of perturbed runs landing on `alternativeOutcome` (0..1). */
  alternativeShare: number;
  /** Outcome distribution across all `samples` perturbed runs. */
  outcomeShares: Partial<Record<DecisionOutcome, number>>;
}

export interface DecisionStep {
  rule: string;
  summary: string;
}

export interface AutoPlanOptions {
  /** Target weight-bearing line crossing on tibial plateau, % from medial edge (default: 62.5 varus, 50 neutral/valgus). */
  targetWblPercent?: number;
  /** Subtract optional soft-tissue JLCA angular reduction directly from bony cut angle. */
  compensateJlca?: boolean;
  /** Optional per-landmark 1-sigma uncertainty (σ_x, σ_y) in millimetres (e.g. from Stage B v3 RLE sigmaMm). */
  sigmaMm?: LandmarkSigma;
  /** Landmarks whose coordinates come from an unchecked model channel (e.g. plafond or trochanter) and were not verified. */
  uncheckedLandmarks?: readonly LandmarkName[];
  /** Surgeon-editable guardrail overrides (mptaMin/Max, mldfaMin/Max, jloMax, maxSingleAngle). */
  limits?: Partial<AutoPlanLimits>;
  /** Full rule overrides (takes precedence over defaults, overridden by `limits` when both are passed). */
  rules?: Partial<AutoPlanRules>;
  /** Knee-centre convention for mechanical axes and HKA (default `'two_point'`). */
  kneeCentreConvention?: KneeCentreConvention;
  /** Optional film-snapped medial and outer lateral tibial cortices for HTO cut width (`wedgeApproximate` stays true). */
  tibialCortices?: TibialCortexSnap;
}

export interface StrategyCandidate {
  id: StrategyId;
  cuts: Osteotomy[];
  simulation: MultiSimulation;
  /** Predicted standing knee joint-line obliquity after correction, degrees (positive = lateral downward slope). */
  jloAfter: number | null;
  /** Maximum single-cut correction angle among this strategy's cuts, degrees (primary planning output). */
  maxAngle: number;
  /** Sum of approximate wedge base heights across all cuts in plane units (mm, or px uncalibrated). */
  totalWedge: number;
  /** True for default metaphyseal auto-cuts whose cortex width is inferred from joint-line ratios until marked. */
  wedgeApproximate: boolean;
  violations: GuardViolation[];
  feasible: boolean;
  recommended: boolean;
  /** Empirical 1-sigma uncertainty of post-op values across Monte Carlo draws when `sigmaMm` is supplied; null otherwise. */
  postSigma: CandidateSigma | null;
}

export type AutoPlanMissing = 'landmarks' | 'side' | 'axis';

export interface AutoPlanResult {
  rulesVersion: string;
  status: 'ready' | 'aligned' | 'at_target' | 'no_strategy_within_limits' | 'unavailable';
  missing?: AutoPlanMissing;
  /** Pre-op coronal mechanical deformity from HKA alone (never derived from target WBL). */
  deformity: 'varus' | 'valgus' | 'neutral';
  /** Direction the osteotomy turns the distal segment to reach `targetWblPercent`. */
  correctionDirection: 'valgus' | 'varus' | 'none';
  origin: 'tibia' | 'femur' | 'combined' | 'intra_articular' | 'diaphyseal' | 'none';
  /** Unchecked landmarks (if any) that contributed to the reported deformity `origin`. */
  originUncheckedLandmarks: LandmarkName[];
  targetWblPercent: number;
  /** Explicit sourced definition of which two landmarks bound tibial plateau width for `targetWblPercent`. */
  plateauWidthDefinition: PlateauWidthSpec;
  /** Explicit sourced knee-centre convention used for mechanical axes and HKA. */
  kneeCentreConvention: KneeCentreConventionSpec;
  /** Exact target WBL point on the tibial plateau in image pixels, for direct on-film verification. */
  targetWblPoint: Point | null;
  /** Exact angular bony reduction subtracted when `compensateJlca` is active, in degrees (0 when inactive). */
  jlcaReductionDeg: number;
  jlcaWarningDeg: number | null;
  jloBefore: number | null;
  limits: AutoPlanLimits;
  rules: AutoPlanRules;
  /** Analytic central-difference 1-sigma uncertainty of pre-op metrics when `sigmaMm` is supplied; null otherwise. */
  metricSigma: MetricSigma | null;
  /** Seeded Monte Carlo stability summary when `sigmaMm` is supplied; null otherwise. */
  stability: DecisionStability | null;
  /** True when `stability.flipShare >= rules.borderlineFlipThreshold` (requires `sigmaMm`). */
  borderline: boolean;
  /** Most frequent alternative strategy in Monte Carlo perturbation when `borderline` is true, else null. */
  alternativeId: StrategyId | null;
  /** Ordered surgeon-readable decision trace explaining how the outcome was reached. */
  why: DecisionStep[];
  candidates: StrategyCandidate[];
  recommendedId: StrategyId | null;
}

/**
 * Standing knee joint-line obliquity (KJLO) relative to the film's transverse horizontal, in degrees
 * (Nakayama et al., KSSTA 2018, DOI 10.1007/s00167-017-4680-x). Positive when the tibial plateau slopes downward
 * laterally (medial edge higher, the direction induced by medial opening-wedge HTO); negative when sloping downward
 * medially.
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

export function defaultTargetWbl(leg: Leg, rules: AutoPlanRules = DEFAULT_AUTOPLAN_RULES): number {
  const hka = leg.values.HKA.value;
  if (hka !== null && hka > rules.defaultVarusHkaMin) return rules.defaultVarusTargetWbl;
  return rules.defaultNeutralTargetWbl;
}

/**
 * Exact target weight-bearing line point on the tibial plateau in image pixels, interpolated linearly from
 * `tibialPlateauMedial` (0%) to `tibialPlateauLateral` (100%) per `PLATEAU_WIDTH_DEFINITION`.
 * When `extensionSpanRatio > 0`, extends both edges symmetrically outward by `extensionSpanRatio / 2` of the
 * plateau span along the plateau line before interpolating.
 */
export function targetWblPointOnPlateau(
  leg: Leg,
  mmPerPixel: readonly [number, number] | null,
  lateral: Point | null,
  targetWblPercent: number,
  extensionSpanRatio = 0,
): Point | null {
  if (!leg.tibialLine || !lateral || !Number.isFinite(targetWblPercent)) return null;
  const lat = unit(toPlane(lateral, mmPerPixel));
  if (!lat) return null;
  const p0 = toPlane(leg.tibialLine[0], mmPerPixel);
  const p1 = toPlane(leg.tibialLine[1], mmPerPixel);
  const rawMedial = dot(sub(p1, p0), lat) >= 0 ? p0 : p1;
  const rawLateral = rawMedial === p0 ? p1 : p0;
  const spanVec = sub(rawLateral, rawMedial);
  const ext = Number.isFinite(extensionSpanRatio) && extensionSpanRatio > 0 ? extensionSpanRatio / 2 : 0;
  const medial = sub(rawMedial, scale(spanVec, ext));
  const lateralEdge = add(rawLateral, scale(spanVec, ext));
  return toImage(add(medial, scale(sub(lateralEdge, medial), targetWblPercent / 100)), mmPerPixel);
}

const PROPAGATED_LANDMARKS: readonly LandmarkName[] = [
  'femoralHeadContour', 'greaterTrochanterTip', 'femoralShaftProximal', 'femoralShaftDistal',
  'kneeCentre', 'ankleCentre',
  'femoralCondyleMedial', 'femoralCondyleLateral',
  'tibialPlateauMedial', 'tibialPlateauLateral',
  'tibialShaftProximal', 'tibialShaftDistal',
  'plafondMedial', 'plafondLateral',
];

const CORA_UNCHECKED_DEPS: Record<'femur' | 'tibia', readonly LandmarkName[]> = {
  femur: ['greaterTrochanterTip', 'femoralCondyleMedial', 'femoralCondyleLateral'],
  tibia: ['plafondMedial', 'plafondLateral', 'tibialPlateauMedial', 'tibialPlateauLateral'],
};

const ORIGIN_LANDMARK_DEPS: Record<'femur' | 'tibia' | 'combined' | 'intra_articular', readonly LandmarkName[]> = {
  femur: ['femoralHeadContour', 'kneeCentre', 'femoralCondyleMedial', 'femoralCondyleLateral'],
  tibia: ['kneeCentre', 'ankleCentre', 'tibialPlateauMedial', 'tibialPlateauLateral'],
  combined: [
    'femoralHeadContour', 'kneeCentre', 'ankleCentre',
    'femoralCondyleMedial', 'femoralCondyleLateral', 'tibialPlateauMedial', 'tibialPlateauLateral',
  ],
  intra_articular: ['femoralCondyleMedial', 'femoralCondyleLateral', 'tibialPlateauMedial', 'tibialPlateauLateral'],
};

type ShaftEvidence = 'confirmed' | 'straight' | 'absent';

/**
 * Checks whether proximal and distal shaft midline landmarks corroborate a mid-shaft diaphyseal bend in the same
 * sense as `cora`. Returns `'confirmed'` when shaft midlines bow toward the CORA apex above threshold, `'straight'`
 * when shaft midlines are present and run straight (rejecting noisy joint-line intersections), or `'absent'` when
 * shaft midline landmarks are not placed.
 */
function shaftBendEvidence(
  bone: 'femur' | 'tibia',
  leg: Leg,
  cora: Cora | null,
  input: LegInput,
  rules: AutoPlanRules,
): ShaftEvidence {
  if (!cora) return 'absent';
  const mm = input.mmPerPixel;
  const proxDir = unit(toPlane(cora.proximal.direction, mm));
  const distDir = unit(toPlane(cora.distal.direction, mm));
  if (!proxDir || !distDir) return 'absent';
  const coraTurnSign = Math.sign(signedAngle(proxDir, distDir));
  if (coraTurnSign === 0) return 'straight';

  if (bone === 'tibia') {
    const kneeImg = leg.tibialKnee ?? leg.knee;
    if (!leg.tibialShaft || !kneeImg || !leg.ankle) return 'absent';
    const K = toPlane(kneeImg, mm);
    const A = toPlane(leg.ankle, mm);
    const C = toPlane(cora.point, mm);
    const s0 = toPlane(leg.tibialShaft[0], mm);
    const s1 = toPlane(leg.tibialShaft[1], mm);
    const [S1, S2] = distance(s0, K) <= distance(s1, K) ? [s0, s1] : [s1, s0];
    const vProx = sub(S1, K);
    const vDist = sub(A, S2);
    if (distance(S1, K) < 1e-3 || distance(A, S2) < 1e-3) return 'straight';
    const bendSigned = signedAngle(vProx, vDist);
    const sameSense = Math.sign(bendSigned) === coraTurnSign;
    const errStraight = Math.max(pointToSegment(S1, K, A).distance, pointToSegment(S2, K, A).distance);
    const errBent = Math.max(
      Math.min(pointToSegment(S1, K, C).distance, pointToSegment(S1, C, A).distance),
      Math.min(pointToSegment(S2, K, C).distance, pointToSegment(S2, C, A).distance),
    );
    const k = mm ? 1 : distance(K, A) / rules.uncalibratedTibiaMm;
    return sameSense
      && Math.abs(bendSigned) >= rules.minShaftBendDeg
      && errStraight >= rules.minShaftBendMm * k
      && errBent <= errStraight * rules.shaftFitImprovementRatio
      ? 'confirmed'
      : 'straight';
  }

  // Femur: anatomic shaft runs femoralShaftProximal -> femoralShaftDistal -> kneeCentre, bypassing the femoral neck (AMA).
  if (!leg.femoralShaft || !leg.knee || !leg.hip) return 'absent';
  const H = toPlane(leg.hip.centre, mm);
  const K = toPlane(leg.knee, mm);
  const s0 = toPlane(leg.femoralShaft[0], mm);
  const s1 = toPlane(leg.femoralShaft[1], mm);
  const [S1, S2] = distance(s0, H) <= distance(s1, H) ? [s0, s1] : [s1, s0];
  const vProx = sub(S2, S1);
  const vDist = sub(K, S2);
  if (distance(S2, S1) < 1e-3 || distance(K, S2) < 1e-3) return 'straight';
  const bendSigned = signedAngle(vProx, vDist);
  const sameSense = Math.sign(bendSigned) === coraTurnSign;
  const offsetDist = pointToSegment(S2, S1, K).distance;
  const k = mm ? 1 : distance(H, K) / rules.uncalibratedFemurMm;
  return sameSense
    && Math.abs(bendSigned) >= rules.minFemoralShaftBendDeg
    && offsetDist >= rules.minShaftBendMm * k
    ? 'confirmed'
    : 'straight';
}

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

function hasUsableSigma(sigmaMm: LandmarkSigma | undefined, points: Landmarks): sigmaMm is LandmarkSigma {
  if (!sigmaMm) return false;
  return PROPAGATED_LANDMARKS.some(name => {
    if (!points[name]?.length) return false;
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
  if (!input.mmPerPixel || !hasUsableSigma(sigmaMm, input.points)) return null;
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
        const deriv = (plus[k] - minus[k]) / (2 * hMm);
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

/** Deterministic Mulberry32 PRNG + Box-Muller standard normal sampler for reproducible Monte Carlo stability. */
function makeGaussianRng(seed: number): () => number {
  let state = seed >>> 0;
  let spare: number | null = null;
  const uniform = () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return () => {
    if (spare !== null) {
      const out = spare;
      spare = null;
      return out;
    }
    const u1 = Math.max(1e-12, uniform());
    const u2 = uniform();
    const r = Math.sqrt(-2 * Math.log(u1));
    const theta = 2 * Math.PI * u2;
    spare = r * Math.sin(theta);
    return r * Math.cos(theta);
  };
}

function sampleSd(values: readonly number[]): number | null {
  if (values.length < 2) return null;
  let mean = 0;
  for (const v of values) mean += v;
  mean /= values.length;
  let sq = 0;
  for (const v of values) sq += (v - mean) ** 2;
  return Math.sqrt(sq / (values.length - 1));
}

function metaphysealFrame(
  bone: 'femur' | 'tibia',
  leg: Leg,
  input: LegInput,
  rules: AutoPlanRules,
): { top: Point; bottom: Point; axis: Point; lateral: Point; boneLen: number; jointWidth: number; k: number } | null {
  const mm = input.mmPerPixel;
  const topImg = bone === 'femur' ? leg.hip?.centre : (leg.tibialKnee ?? leg.knee);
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
  const k = mm ? 1 : boneLen / (bone === 'femur' ? rules.uncalibratedFemurMm : rules.uncalibratedTibiaMm);
  return { top, bottom, axis, lateral, boneLen, jointWidth, k };
}

function buildTibialCut(
  leg: Leg,
  input: LegInput,
  direction: 'valgus' | 'varus',
  rules: AutoPlanRules,
  tibialCortices?: TibialCortexSnap,
): Osteotomy | null {
  const frame = metaphysealFrame('tibia', leg, input, rules);
  if (!frame || !leg.tibialLine) return null;
  const mm = input.mmPerPixel;
  const p0 = toPlane(leg.tibialLine[0], mm), p1 = toPlane(leg.tibialLine[1], mm);
  const medialEdge = dot(sub(p1, p0), frame.lateral) >= 0 ? p0 : p1;
  const lateralEdge = medialEdge === p0 ? p1 : p0;
  const plateauMid = midpoint(medialEdge, lateralEdge);
  const openSpan = frame.jointWidth * rules.tibiaOpenSpanRatio;
  const hingeOuterSpan = frame.jointWidth * rules.tibiaHingeSpanRatio;
  const hingeInsetDefault = Math.min(rules.hingeInsetMm * frame.k, hingeOuterSpan * rules.hingeInsetMaxRatio);
  const medialDrop = Math.min(rules.tibiaMedialDropMm * frame.k, frame.boneLen * rules.cortexDropMaxBoneRatio);
  const lateralDrop = Math.min(rules.tibiaLateralDropMm * frame.k, frame.boneLen * rules.tibiaHingeDropMaxBoneRatio);

  let medialCortex = add(add(plateauMid, scale(frame.lateral, -openSpan)), scale(frame.axis, medialDrop));
  const lateralOuterDefault = add(add(plateauMid, scale(frame.lateral, hingeOuterSpan)), scale(frame.axis, lateralDrop));
  let lateralHinge = sub(lateralOuterDefault, scale(frame.lateral, hingeInsetDefault));
  let appliedMedial = false;
  let appliedLateral = false;

  if (tibialCortices && tibialCortices.medial.every(Number.isFinite) && tibialCortices.lateral.every(Number.isFinite)) {
    const useMed = tibialCortices.snappedMedial;
    const useLat = tibialCortices.snappedLateral;
    if (useMed || useLat) {
      const candMed = useMed ? toPlane(tibialCortices.medial, mm) : medialCortex;
      const candLatOuter = useLat ? toPlane(tibialCortices.lateral, mm) : lateralOuterDefault;
      const spanAcross = dot(sub(candLatOuter, candMed), frame.lateral);
      if (spanAcross > 10 * frame.k) {
        if (useMed) {
          medialCortex = candMed;
          appliedMedial = true;
        }
        if (useLat) {
          const hingeInset = Math.min(rules.hingeInsetMm * frame.k, spanAcross * rules.hingeInsetMaxRatio);
          lateralHinge = sub(candLatOuter, scale(frame.lateral, hingeInset));
          appliedLateral = true;
        }
      }
    }
  }
  const cut: [Point, Point] = [toImage(medialCortex, mm), toImage(lateralHinge, mm)];
  const hinge = cut[1];
  const fragment = fragmentFor(cut, 'tibia', leg, mm);
  if (!fragment) return null;
  return {
    bone: 'tibia', cut, hinge,
    wedge: direction === 'valgus' ? 'opening' : 'closing',
    degrees: 0, direction, shiftLateral: 0, shiftDistal: 0, lengthen: 0, fragment,
    wedgeApproximate: true,
    ...(appliedMedial || appliedLateral ? { cortexSnapped: { medial: appliedMedial, lateral: appliedLateral } } : {}),
  };
}

function buildFemoralCut(
  leg: Leg,
  input: LegInput,
  direction: 'valgus' | 'varus',
  rules: AutoPlanRules,
): Osteotomy | null {
  const frame = metaphysealFrame('femur', leg, input, rules);
  if (!frame || !leg.femoralLine) return null;
  const mm = input.mmPerPixel;
  const p0 = toPlane(leg.femoralLine[0], mm), p1 = toPlane(leg.femoralLine[1], mm);
  const condyleMid = midpoint(p0, p1);
  const cortexRise = Math.min(rules.femurCortexRiseMm * frame.k, frame.boneLen * rules.cortexDropMaxBoneRatio);
  const hingeRise = Math.min(rules.femurHingeRiseMm * frame.k, frame.boneLen * rules.femurHingeRiseMaxBoneRatio);
  const prox = scale(frame.axis, -1);

  const isValgusCorrection = direction === 'valgus';
  const openSide = isValgusCorrection ? 1 : -1;
  const hingeSide = -openSide;
  const openOuterSpan = frame.jointWidth * (isValgusCorrection ? rules.femurLateralWedgeSpanRatio : rules.femurMedialWedgeSpanRatio);
  const hingeOuterSpan = frame.jointWidth * (isValgusCorrection ? rules.femurMedialHingeSpanRatio : rules.femurLateralHingeSpanRatio);
  const hingeInset = Math.min(rules.hingeInsetMm * frame.k, hingeOuterSpan * rules.hingeInsetMaxRatio);
  const cortexPt = add(add(condyleMid, scale(frame.lateral, openSide * openOuterSpan)), scale(prox, cortexRise));
  const hingePt = add(add(condyleMid, scale(frame.lateral, hingeSide * (hingeOuterSpan - hingeInset))), scale(prox, hingeRise));
  const cut: [Point, Point] = [toImage(cortexPt, mm), toImage(hingePt, mm)];
  const hinge = cut[1];
  const fragment = fragmentFor(cut, 'femur', leg, mm);
  if (!fragment) return null;
  return {
    bone: 'femur', cut, hinge, wedge: 'closing',
    degrees: 0, direction, shiftLateral: 0, shiftDistal: 0, lengthen: 0, fragment,
    wedgeApproximate: true,
  };
}

/**
 * Checks post-op guardrails on the bones operated on by `cuts`, plus standing KJLO and single-cut angle cap.
 * An untouched bone's pre-op deformity is handled explicitly by the ordered origin rules, never as a hidden guard
 * violation on a single-level cut that does not touch that bone.
 */
function checkGuards(
  sim: MultiSimulation,
  jloAfter: number | null,
  limits: AutoPlanLimits,
): GuardViolation[] {
  const violations: GuardViolation[] = [];
  const touchesTibia = sim.cuts.some(c => c.osteotomy.bone === 'tibia');
  const touchesFemur = sim.cuts.some(c => c.osteotomy.bone === 'femur');
  const mpta = sim.leg.values.MPTA.value;
  const mldfa = sim.leg.values.mLDFA.value;
  if (touchesTibia && mpta !== null) {
    if (mpta > limits.mptaMax + 1e-4) violations.push({ code: 'mpta_high', value: mpta, limit: limits.mptaMax });
    if (mpta < limits.mptaMin - 1e-4) violations.push({ code: 'mpta_low', value: mpta, limit: limits.mptaMin });
  }
  if (touchesFemur && mldfa !== null) {
    if (mldfa < limits.mldfaMin - 1e-4) violations.push({ code: 'mldfa_low', value: mldfa, limit: limits.mldfaMin });
    if (mldfa > limits.mldfaMax + 1e-4) violations.push({ code: 'mldfa_high', value: mldfa, limit: limits.mldfaMax });
  }
  if (jloAfter !== null && Math.abs(jloAfter) > limits.jloMax + 1e-4) {
    violations.push({ code: 'jlo_high', value: Math.abs(jloAfter), limit: limits.jloMax });
  }
  const maxAngle = sim.cuts.reduce((best, c) => Math.max(best, c.osteotomy.degrees), 0);
  if (maxAngle > limits.maxSingleAngle + 1e-4) {
    violations.push({ code: 'angle_large', value: maxAngle, limit: limits.maxSingleAngle });
  }
  return violations;
}

function maxViolationExcess(cand: StrategyCandidate): number {
  return cand.violations.reduce((worst, v) => Math.max(worst, Math.abs(v.value - v.limit)), 0);
}

function sumViolationExcess(cand: StrategyCandidate): number {
  return cand.violations.reduce((sum, v) => sum + Math.abs(v.value - v.limit), 0);
}

function evaluateCandidate(
  id: StrategyId,
  cuts: Osteotomy[],
  input: LegInput,
  before: Leg,
  limits: AutoPlanLimits,
): StrategyCandidate | null {
  const simulation = simulateMany(input, before, cuts);
  if (!simulation) return null;
  const jloAfter = simulatedKneeJointLineObliquity(before, simulation.leg, input.mmPerPixel, input.lateral);
  const violations = checkGuards(simulation, jloAfter, limits);
  const maxAngle = simulation.cuts.reduce((best, c) => Math.max(best, c.osteotomy.degrees), 0);
  const totalWedge = simulation.cuts.reduce((sum, c) => sum + c.wedgeHeight, 0);
  return {
    id, cuts, simulation, jloAfter, maxAngle, totalWedge,
    wedgeApproximate: true,
    violations,
    feasible: violations.length === 0,
    recommended: false,
    postSigma: null,
  };
}

/**
 * Exact angular JLCA soft-tissue reduction (degrees) when `compensateJlca` is active:
 * subtracts `jlcaCompFactor * (|JLCA| - jlcaNormalMax)` from the bony correction angle when JLCA converges in the
 * same sense as the deformity (medial convergence JLCA > 2° under valgus-producing correction, or lateral convergence
 * JLCA < -2° under varus-producing correction).
 */
function jlcaAngularReduction(
  leg: Leg,
  correctionDir: 'valgus' | 'varus',
  compensateJlca: boolean,
  rules: AutoPlanRules,
): { reductionDeg: number; warningDeg: number | null } {
  const jlca = leg.values.JLCA.value;
  if (jlca === null) return { reductionDeg: 0, warningDeg: null };
  const absJlca = Math.abs(jlca);
  const warningDeg = absJlca > rules.jlcaWarningMin ? absJlca : null;
  if (!compensateJlca || absJlca <= rules.jlcaNormalMax) return { reductionDeg: 0, warningDeg };
  const alignedWithDeformity = (correctionDir === 'valgus' && jlca > 0) || (correctionDir === 'varus' && jlca < 0);
  if (!alignedWithDeformity) return { reductionDeg: 0, warningDeg };
  const reductionDeg = Number((rules.jlcaCompFactor * (absJlca - rules.jlcaNormalMax)).toFixed(2));
  return { reductionDeg, warningDeg };
}

function dloFemoralGoals(correctionDir: 'valgus' | 'varus', limits: AutoPlanLimits, rules: AutoPlanRules): number[] {
  const lo = limits.mldfaMin + rules.dloGuardMarginDeg;
  const hi = limits.mldfaMax - rules.dloGuardMarginDeg;
  if (lo > hi) return [Number(((limits.mldfaMin + limits.mldfaMax) / 2).toFixed(2))];
  const rawStep = Math.max(rules.dloGoalMinStepDeg, rules.dloFemoralGoalStepDeg);
  const step = Number.isFinite(rawStep) && rawStep > 0 ? Math.max(0.05, rawStep) : 1;
  const ideal = Math.max(lo, Math.min(hi, rules.dloFemoralIdealDeg));
  const goals: number[] = [Number(ideal.toFixed(2))];
  const sign = correctionDir === 'valgus' ? -1 : 1;
  for (let g = ideal + sign * step; (sign < 0 ? g >= lo - 1e-6 : g <= hi + 1e-6) && goals.length < 500; g += sign * step) {
    goals.push(Number(Math.max(lo, Math.min(hi, g)).toFixed(2)));
  }
  const bound = Number((sign < 0 ? lo : hi).toFixed(2));
  if (!goals.some(g => Math.abs(g - bound) < rules.dloViolationTieDeg)) goals.push(bound);
  return goals;
}

/** Lexicographic comparator for two DLO solutions (zero arbitrary weights; tie tolerances from autoplanRules.ts). */
function dloBetter(a: StrategyCandidate, b: StrategyCandidate, rules: AutoPlanRules): boolean {
  if (a.feasible !== b.feasible) return a.feasible;
  if (a.violations.length !== b.violations.length) return a.violations.length < b.violations.length;
  const exDiff = sumViolationExcess(a) - sumViolationExcess(b);
  if (Math.abs(exDiff) > rules.dloViolationTieDeg) return exDiff < 0;
  const jloDiff = Math.abs(a.jloAfter ?? 0) - Math.abs(b.jloAfter ?? 0);
  if (Math.abs(jloDiff) > rules.dloJloTieDeg) return jloDiff < 0;
  const dev = (c: StrategyCandidate) => Math.abs((c.simulation.leg.values.MPTA.value ?? NORMALS.MPTA.typical) - NORMALS.MPTA.typical)
    + Math.abs((c.simulation.leg.values.mLDFA.value ?? NORMALS.mLDFA.typical) - NORMALS.mLDFA.typical);
  return dev(a) < dev(b);
}

interface CorePlan {
  status: 'ready' | 'aligned' | 'at_target' | 'no_strategy_within_limits' | 'unavailable';
  missing?: AutoPlanMissing;
  deformity: 'varus' | 'valgus' | 'neutral';
  correctionDirection: 'valgus' | 'varus' | 'none';
  origin: 'tibia' | 'femur' | 'combined' | 'intra_articular' | 'diaphyseal' | 'none';
  originUncheckedLandmarks: LandmarkName[];
  targetWblPercent: number;
  targetWblPoint: Point | null;
  jlcaReductionDeg: number;
  jlcaWarningDeg: number | null;
  jloBefore: number | null;
  why: DecisionStep[];
  candidates: StrategyCandidate[];
  recommendedId: StrategyId | null;
}

/** Core deterministic rule-based planner without Monte Carlo wrapper (called once at baseline and N times under σ). */
function runCorePlan(
  input: LegInput,
  leg: Leg,
  cora: { femur: Cora | null; tibia: Cora | null },
  requestedWbl: number,
  compensateJlca: boolean,
  uncheckedSet: ReadonlySet<LandmarkName>,
  limits: AutoPlanLimits,
  rules: AutoPlanRules,
  tibialCortices?: TibialCortexSnap,
): CorePlan {
  const jloBefore = kneeJointLineObliquity(leg, input.mmPerPixel, input.lateral);
  const targetWblPoint = targetWblPointOnPlateau(leg, input.mmPerPixel, input.lateral, requestedWbl, rules.plateauRimExtensionSpanRatio);
  const jlcaVal = leg.values.JLCA.value;
  const jlcaWarningBase = jlcaVal !== null && Math.abs(jlcaVal) > rules.jlcaWarningMin ? Math.abs(jlcaVal) : null;

  const empty = (
    status: 'unavailable' | 'aligned',
    why: DecisionStep[],
    missing?: AutoPlanMissing,
    deformity: 'varus' | 'valgus' | 'neutral' = 'neutral',
  ): CorePlan => ({
    status, ...(missing ? { missing } : {}), deformity, correctionDirection: 'none', origin: 'none',
    originUncheckedLandmarks: [], targetWblPercent: requestedWbl, targetWblPoint,
    jlcaReductionDeg: 0, jlcaWarningDeg: jlcaWarningBase, jloBefore,
    why, candidates: [], recommendedId: null,
  });

  if (!input.lateral) return empty('unavailable', [{ rule: 'input', summary: 'Patient orientation or lateral direction is missing.' }], 'side');
  if (!leg.hip || !leg.knee || !leg.ankle || !leg.femoralLine || !leg.tibialLine) {
    return empty('unavailable', [{ rule: 'input', summary: 'Required hip, knee, condyle, plateau or ankle landmarks are missing.' }], 'landmarks');
  }

  const hka = leg.values.HKA.value;
  const wbl = leg.values.WBL.value;
  const mldfa = leg.values.mLDFA.value;
  const mpta = leg.values.MPTA.value;
  if (hka === null || wbl === null || mldfa === null || mpta === null) {
    return empty('unavailable', [{ rule: 'input', summary: 'Limb axes cannot be formed from the current landmarks.' }], 'axis');
  }

  const deformity: 'varus' | 'valgus' | 'neutral' =
    hka > rules.deformityNeutralBandDeg ? 'varus'
    : hka < -rules.deformityNeutralBandDeg ? 'valgus'
    : 'neutral';

  const wblGap = Math.abs(wbl - requestedWbl);
  const femurVarus = mldfa > rules.femoralVarusThreshold + 1e-4;
  const femurValgus = mldfa < rules.femoralValgusThreshold - 1e-4;
  const tibiaVarus = mpta < rules.tibialVarusThreshold - 1e-4;
  const tibiaValgus = mpta > rules.tibialValgusThreshold + 1e-4;
  const jointAbnormal = femurVarus || femurValgus || tibiaVarus || tibiaValgus;
  const inShaft = (c: Cora | null) => Boolean(c && c.magnitude >= rules.coraMinDeg && c.level >= rules.coraLevelMin && c.level <= rules.coraLevelMax);

  const preWhy: DecisionStep[] = [];
  const checkDiaphyseal = (bone: 'femur' | 'tibia'): { qualified: boolean; evidence: ShaftEvidence; uncheckedDeps: LandmarkName[] } => {
    const boneCora = cora[bone];
    if (!inShaft(boneCora) || !boneCora) return { qualified: false, evidence: 'absent', uncheckedDeps: [] };
    const evidence = shaftBendEvidence(bone, leg, boneCora, input, rules);
    const uncheckedDeps = CORA_UNCHECKED_DEPS[bone].filter(name => uncheckedSet.has(name));
    if (evidence === 'straight') {
      preWhy.push({
        rule: 'diaphyseal_rejected_straight_shaft',
        summary: `${bone === 'femur' ? 'Femoral' : 'Tibial'} CORA (${boneCora.magnitude.toFixed(1)}° at ${Math.round(boneCora.level * 100)}%) is not supported by proximal-to-distal shaft midlines; diaphyseal origin withheld.`,
      });
      return { qualified: false, evidence, uncheckedDeps };
    }
    if (evidence === 'absent' && uncheckedDeps.length > 0) {
      preWhy.push({
        rule: 'diaphyseal_rejected_unchecked',
        summary: `${bone === 'femur' ? 'Femoral' : 'Tibial'} CORA depends on unchecked landmark(s) (${uncheckedDeps.join(', ')}) without shaft-midline corroboration; diaphyseal origin withheld.`,
      });
      return { qualified: false, evidence, uncheckedDeps };
    }
    return { qualified: true, evidence, uncheckedDeps };
  };

  const femurCoraCheck = checkDiaphyseal('femur');
  const tibiaCoraCheck = checkDiaphyseal('tibia');
  const femurCoraMid = femurCoraCheck.qualified;
  const tibiaCoraMid = tibiaCoraCheck.qualified;
  const hasMidCora = femurCoraMid || tibiaCoraMid;

  if (Math.abs(hka) < rules.alignedHkaMax && wblGap < rules.alignedWblGap && !jointAbnormal && !hasMidCora) {
    return empty('aligned', [
      ...preWhy,
      {
        rule: 'aligned',
        summary: `HKA ${Math.abs(hka).toFixed(1)}° (< ${rules.alignedHkaMax}°), WBL ${wbl.toFixed(1)}% within ${rules.alignedWblGap}% of target ${requestedWbl.toFixed(1)}%, and normal joint orientation.`,
      },
    ], undefined, deformity);
  }

  const correctionDirection: 'valgus' | 'varus' = requestedWbl >= wbl ? 'valgus' : 'varus';
  const femurDeformed = correctionDirection === 'valgus' ? femurVarus : femurValgus;
  const tibiaDeformed = correctionDirection === 'valgus' ? tibiaVarus : tibiaValgus;

  const origin: CorePlan['origin'] =
    (tibiaCoraMid && !femurDeformed) || (femurCoraMid && !tibiaDeformed) || (femurCoraMid && tibiaCoraMid) ? 'diaphyseal'
    : femurDeformed && tibiaDeformed ? 'combined'
    : femurDeformed ? 'femur'
    : tibiaDeformed ? 'tibia'
    : jlcaVal !== null && Math.abs(jlcaVal) > rules.jlcaNormalMax ? 'intra_articular'
    : 'none';

  const originUncheckedSet = new Set<LandmarkName>();
  if (origin === 'diaphyseal') {
    if (femurCoraMid) for (const u of femurCoraCheck.uncheckedDeps) originUncheckedSet.add(u);
    if (tibiaCoraMid) for (const u of tibiaCoraCheck.uncheckedDeps) originUncheckedSet.add(u);
  } else if (origin !== 'none') {
    for (const name of ORIGIN_LANDMARK_DEPS[origin]) {
      if (uncheckedSet.has(name)) originUncheckedSet.add(name);
    }
  }
  const originUncheckedLandmarks = [...originUncheckedSet];

  const diaphysealNote = (femurCoraMid && femurCoraCheck.evidence === 'confirmed') || (tibiaCoraMid && tibiaCoraCheck.evidence === 'confirmed')
    ? 'corroborated by proximal-to-distal shaft midlines'
    : 'from joint-orientation axes (no shaft midlines supplied)';

  const why: DecisionStep[] = [
    ...preWhy,
    {
      rule: 'origin',
      summary: origin === 'femur'
        ? `Femoral deformity present (mLDFA ${mldfa.toFixed(1)}° outside ${rules.femoralValgusThreshold}°–${rules.femoralVarusThreshold}°); tibial MPTA ${mpta.toFixed(1)}° is normal.`
        : origin === 'tibia'
          ? `Tibial deformity present (MPTA ${mpta.toFixed(1)}° outside ${rules.tibialVarusThreshold}°–${rules.tibialValgusThreshold}°); femoral mLDFA ${mldfa.toFixed(1)}° is normal.`
          : origin === 'combined'
            ? `Combined femoral (mLDFA ${mldfa.toFixed(1)}°) and tibial (MPTA ${mpta.toFixed(1)}°) deformity.`
            : origin === 'intra_articular'
              ? `Intra-articular convergence (JLCA ${Math.abs(jlcaVal ?? 0).toFixed(1)}° > ${rules.jlcaNormalMax}°) with normal bony mLDFA (${mldfa.toFixed(1)}°) and MPTA (${mpta.toFixed(1)}°).`
              : origin === 'diaphyseal'
                ? `Diaphyseal mid-shaft CORA detected ${diaphysealNote} (mLDFA ${mldfa.toFixed(1)}°, MPTA ${mpta.toFixed(1)}°).`
                : `Normal bony angles (mLDFA ${mldfa.toFixed(1)}°, MPTA ${mpta.toFixed(1)}°); ${correctionDirection} shift requested toward WBL ${requestedWbl.toFixed(1)}%.`,
    },
  ];
  if (originUncheckedLandmarks.length > 0) {
    why.push({
      rule: 'origin_unchecked_landmark',
      summary: `Origin classification (${origin}) depends on unchecked landmark(s): ${originUncheckedLandmarks.join(', ')}.`,
    });
  }

  const { reductionDeg: jlcaReductionDeg, warningDeg: jlcaWarningDeg } = jlcaAngularReduction(leg, correctionDirection, compensateJlca, rules);
  if (jlcaReductionDeg > 0) {
    why.push({
      rule: 'jlca_compensation',
      summary: `Subtracted ${jlcaReductionDeg.toFixed(1)}° from bony correction for JLCA ${Math.abs(jlcaVal ?? 0).toFixed(1)}° (factor ${rules.jlcaCompFactor}).`,
    });
  }

  const wblTarget: Target = { kind: 'wbl', percent: requestedWbl };
  const candidates: StrategyCandidate[] = [];
  const belowMinCutSolved: Array<{ id: 'hto' | 'dfo'; degrees: number }> = [];
  let jlcaZeroedCount = 0;

  if (rules.plateauRimExtensionSpanRatio > 0) {
    why.push({
      rule: 'plateau_rim_extension',
      summary: `Tibial plateau span extended outward by ${rules.plateauRimExtensionSpanRatio.toFixed(2)} of span (${(rules.plateauRimExtensionSpanRatio / 2).toFixed(2)} symmetrically per side) per plateauRimExtensionSpanRatio.`,
    });
  }

  // 1. Single Tibial Osteotomy (HTO)
  const htoBase = buildTibialCut(leg, input, correctionDirection, rules, tibialCortices);
  if (htoBase) {
    const solved = solveAngleMany(input, leg, [htoBase], 0, wblTarget);
    if (solved) {
      const deg = Number(Math.max(0, solved.degrees - jlcaReductionDeg).toFixed(1));
      if (deg >= rules.minSingleCutAngle) {
        const cut: Osteotomy = {
          ...htoBase, degrees: deg, direction: solved.direction,
          wedge: solved.direction === 'valgus' ? 'opening' : 'closing',
        };
        const cand = evaluateCandidate('hto', [cut], input, leg, limits);
        if (cand) candidates.push(cand);
      } else if (solved.degrees < rules.minSingleCutAngle) {
        belowMinCutSolved.push({ id: 'hto', degrees: Number(solved.degrees.toFixed(1)) });
      } else {
        jlcaZeroedCount += 1;
      }
    }
  }

  // 2. Single Femoral Osteotomy (DFO)
  const dfoBase = buildFemoralCut(leg, input, correctionDirection, rules);
  if (dfoBase) {
    const solved = solveAngleMany(input, leg, [dfoBase], 0, wblTarget);
    if (solved) {
      const deg = Number(Math.max(0, solved.degrees - jlcaReductionDeg).toFixed(1));
      if (deg >= rules.minSingleCutAngle) {
        const cut: Osteotomy = {
          ...dfoBase, degrees: deg, direction: solved.direction, wedge: 'closing',
        };
        const cand = evaluateCandidate('dfo', [cut], input, leg, limits);
        if (cand) candidates.push(cand);
      } else if (solved.degrees < rules.minSingleCutAngle) {
        belowMinCutSolved.push({ id: 'dfo', degrees: Number(solved.degrees.toFixed(1)) });
      } else {
        jlcaZeroedCount += 1;
      }
    }
  }

  // 3. Double-Level Osteotomy (DLO: Femoral DFO + Tibial HTO), lexicographic selection inside physiological bounds
  if (dfoBase && htoBase) {
    const goals = dloFemoralGoals(correctionDirection, limits, rules);
    let bestDlo: StrategyCandidate | null = null;
    for (const mldfaGoal of goals) {
      const femSolved = solveAngleMany(input, leg, [dfoBase], 0, { kind: 'mLDFA', degrees: mldfaGoal });
      if (!femSolved || femSolved.degrees < rules.minDloCutAngle || femSolved.direction !== correctionDirection) continue;
      const femCut: Osteotomy = {
        ...dfoBase,
        degrees: Number(femSolved.degrees.toFixed(1)),
        direction: femSolved.direction,
        wedge: 'closing',
      };
      const tibSolved = solveAngleMany(input, leg, [femCut, htoBase], 1, wblTarget);
      if (!tibSolved || tibSolved.direction !== correctionDirection) continue;
      const tibDeg = Number(Math.max(0, tibSolved.degrees - jlcaReductionDeg).toFixed(1));
      if (tibDeg < rules.minDloCutAngle) continue;
      const tibCut: Osteotomy = {
        ...htoBase,
        degrees: tibDeg,
        direction: tibSolved.direction,
        wedge: tibSolved.direction === 'valgus' ? 'opening' : 'closing',
      };
      const cand = evaluateCandidate('dlo', [femCut, tibCut], input, leg, limits);
      if (!cand) continue;
      if (!bestDlo || dloBetter(cand, bestDlo, rules)) bestDlo = cand;
    }
    if (bestDlo) candidates.push(bestDlo);
  }

  // 4. Mid-shaft diaphyseal CORA osteotomy (Paley Rule 1): only when shaft evidence and gating confirm diaphyseal CORA
  for (const bone of ['femur', 'tibia'] as const) {
    const qualified = bone === 'femur' ? femurCoraMid : tibiaCoraMid;
    const boneCora = cora[bone];
    if (!qualified || !boneCora) continue;
    const cut = coraCut(boneCora, leg, input, 'opening');
    if (!cut) continue;
    const cand = evaluateCandidate(bone === 'femur' ? 'cora_femur' : 'cora_tibia', [cut], input, leg, limits);
    if (cand) candidates.push(cand);
  }

  const snappedTibial = candidates
    .flatMap(cand => cand.simulation.cuts)
    .map(cs => cs.osteotomy)
    .find(cut => cut.bone === 'tibia' && cut.cortexSnapped && (cut.cortexSnapped.medial || cut.cortexSnapped.lateral));
  if (snappedTibial?.cortexSnapped) {
    const sides = [snappedTibial.cortexSnapped.medial ? 'medial wedge end' : '', snappedTibial.cortexSnapped.lateral ? 'lateral hinge side' : ''].filter(Boolean).join(' and ');
    why.push({
      rule: 'tibial_cortex_snap',
      summary: `Tibial cut snapped to film cortex on ${sides}; wedge height remains marked approximate until cortices are verified.`,
    });
  }

  if (!candidates.length) {
    if (belowMinCutSolved.length > 0) {
      const smallest = Math.min(...belowMinCutSolved.map(item => item.degrees));
      return {
        status: 'at_target', deformity, correctionDirection: 'none', origin, originUncheckedLandmarks,
        targetWblPercent: requestedWbl, targetWblPoint, jlcaReductionDeg, jlcaWarningDeg, jloBefore,
        why: [...why, {
          rule: 'at_target',
          summary: `WBL (${wbl.toFixed(1)}%) is already at target ${requestedWbl.toFixed(1)}%: solved correction (${smallest.toFixed(1)}°) is below minimum single-level cut angle (${rules.minSingleCutAngle}°).`,
        }],
        candidates: [], recommendedId: null,
      };
    }
    if (jlcaZeroedCount > 0) {
      return {
        status: 'no_strategy_within_limits', deformity, correctionDirection, origin, originUncheckedLandmarks,
        targetWblPercent: requestedWbl, targetWblPoint, jlcaReductionDeg, jlcaWarningDeg, jloBefore,
        why: [...why, {
          rule: 'jlca_compensated_zero',
          summary: `JLCA angular reduction (${jlcaReductionDeg.toFixed(1)}°) reduced every candidate cut below the minimum single-level cut angle (${rules.minSingleCutAngle}°).`,
        }],
        candidates: [], recommendedId: null,
      };
    }
    return {
      status: 'unavailable', missing: 'axis', deformity, correctionDirection, origin, originUncheckedLandmarks,
      targetWblPercent: requestedWbl, targetWblPoint, jlcaReductionDeg, jlcaWarningDeg, jloBefore,
      why: [...why, { rule: 'solver', summary: `No osteotomy geometry reached the chosen target within ${rules.maxSolverAngleDeg}°.` }],
      candidates: [], recommendedId: null,
    };
  }

  const byId = (id: StrategyId) => candidates.find(c => c.id === id) ?? null;
  const hto = byId('hto'), dfo = byId('dfo'), dlo = byId('dlo');
  const coraFem = byId('cora_femur'), coraTib = byId('cora_tibia');
  let chosen: StrategyCandidate | null = null;

  // Ordered surgeon-readable decision tree (no magic weights)
  // Rule 1: Diaphyseal mid-shaft CORA with normal joints
  if (origin === 'diaphyseal') {
    const feasibleCoras = [coraFem, coraTib].filter((c): c is StrategyCandidate => {
      if (!c || !c.feasible) return false;
      const postWbl = c.simulation.leg.values.WBL.value;
      return postWbl !== null && Math.abs(postWbl - requestedWbl) <= rules.coraTargetWblTolerance;
    });
    if (feasibleCoras.length) {
      feasibleCoras.sort((a, b) => Math.abs((a.simulation.leg.values.WBL.value ?? requestedWbl) - requestedWbl)
        - Math.abs((b.simulation.leg.values.WBL.value ?? requestedWbl) - requestedWbl));
      chosen = feasibleCoras[0];
      why.push({ rule: 'diaphyseal_cora', summary: `Mid-shaft Paley Rule 1 cut (${chosen.id}) reaches WBL ${chosen.simulation.leg.values.WBL.value?.toFixed(1)}% within all guardrails.` });
    }
  }

  // Rule 2: Isolated femoral deformity (mLDFA outside normal, MPTA normal)
  if (!chosen && (origin === 'femur' || (origin === 'diaphyseal' && femurDeformed && !tibiaDeformed))) {
    if (dfo?.feasible) {
      chosen = dfo;
      why.push({ rule: 'femoral_single', summary: `Single femoral DFO (${dfo.maxAngle.toFixed(1)}°) corrects the deformed femur within all guardrails.` });
    } else if (dlo?.feasible) {
      chosen = dlo;
      const reason = dfo ? `Single DFO violates ${dfo.violations.map(v => v.code).join(', ')}` : 'Single DFO is unavailable';
      why.push({ rule: 'femoral_to_dlo', summary: `${reason}; double-level DLO corrects the deformed femur and reaches WBL ${requestedWbl.toFixed(1)}% within all guardrails.` });
    }
  }

  // Rule 3: Isolated tibial deformity (MPTA outside normal, mLDFA normal)
  if (!chosen && (origin === 'tibia' || (origin === 'diaphyseal' && tibiaDeformed && !femurDeformed))) {
    if (hto?.feasible) {
      chosen = hto;
      why.push({ rule: 'tibial_single', summary: `Single tibial HTO (${hto.maxAngle.toFixed(1)}°) corrects the deformed tibia within all guardrails.` });
    } else if (dlo?.feasible) {
      // A near miss does not add a second cut: within the near-miss margin the single HTO is favoured at the limit
      // and the two-level plan, which meets every guardrail, is named as the alternative. Above the margin the
      // two-level plan is favoured. Either way something is favoured: this branch never ends in a refusal.
      const htoExcess = hto ? maxViolationExcess(hto) : Infinity;
      if (hto && htoExcess <= rules.dloSingleMissMinDeg) {
        chosen = hto;
        why.push({
          rule: 'tibial_single_at_limit',
          summary: `Single HTO misses a guardrail by only ${htoExcess.toFixed(2)}° (<= ${rules.dloSingleMissMinDeg}° near-miss margin) and is favoured at the limit rather than adding a cut to a normal femur (mLDFA ${mldfa.toFixed(1)}°); double-level DLO meets all guardrails and is the alternative.`,
        });
      } else {
        chosen = dlo;
        why.push({
          rule: 'tibial_to_dlo',
          summary: `Single HTO exceeds guardrails by ${htoExcess.toFixed(1)}° (> ${rules.dloSingleMissMinDeg}° near-miss margin); double-level DLO meets all guardrails.`,
        });
      }
    }
  }

  // Rule 4: Combined femoral + tibial deformity (both bones deformed -> DLO first; a single-level plan within every
  // guardrail is favoured only when no DLO is, and the bone left outside normal is named, never left silent)
  if (!chosen && origin === 'combined') {
    if (dlo?.feasible) {
      chosen = dlo;
      why.push({ rule: 'combined_dlo', summary: 'Both femur and tibia are deformed; double-level DLO corrects both bones within all guardrails.' });
    } else {
      const femurOut = correctionDirection === 'valgus' ? mldfa - rules.femoralVarusThreshold : rules.femoralValgusThreshold - mldfa;
      const tibiaOut = correctionDirection === 'valgus' ? rules.tibialVarusThreshold - mpta : mpta - rules.tibialValgusThreshold;
      const first = femurOut >= tibiaOut ? dfo : hto;
      const second = femurOut >= tibiaOut ? hto : dfo;
      const single = first?.feasible ? first : second?.feasible ? second : null;
      if (single) {
        chosen = single;
        const post = single.simulation.leg.values;
        const left = single.id === 'dfo'
          ? `tibial MPTA ${(post.MPTA.value ?? mpta).toFixed(1)}° (normal ${rules.tibialVarusThreshold}°–${rules.tibialValgusThreshold}°)`
          : `femoral mLDFA ${(post.mLDFA.value ?? mldfa).toFixed(1)}° (normal ${rules.femoralValgusThreshold}°–${rules.femoralVarusThreshold}°)`;
        why.push({
          rule: 'combined_single_within_limits',
          summary: `Both femur and tibia are outside normal, and no double-level DLO meets all guardrails; single ${single.id.toUpperCase()} does and is favoured, leaving ${left} uncorrected.`,
        });
      } else {
        why.push({ rule: 'combined_no_dlo', summary: 'Both femur and tibia are deformed, and neither double-level DLO nor a single-level cut meets all guardrails.' });
      }
    }
  }

  // Rule 5: Intra-articular or neutral-bone origin (no bony deformity; prefer the matching single level, then the other
  // single level, then the matching single level at the limit when it misses by no more than the near-miss margin,
  // otherwise the double-level plan when it fits within every guardrail)
  if (!chosen && (origin === 'intra_articular' || origin === 'none' || origin === 'diaphyseal')) {
    const primary = correctionDirection === 'valgus' ? hto : dfo;
    const secondary = correctionDirection === 'valgus' ? dfo : hto;
    if (primary?.feasible) {
      chosen = primary;
      why.push({ rule: 'single_preferred', summary: `No bony deformity; single ${primary.id.toUpperCase()} reaches WBL ${requestedWbl.toFixed(1)}% within all guardrails.` });
    } else if (secondary?.feasible) {
      chosen = secondary;
      why.push({ rule: 'single_alternate', summary: `Primary single-level option violates guardrails; single ${secondary.id.toUpperCase()} fits within all guardrails.` });
    } else if (dlo?.feasible) {
      const primaryExcess = primary ? maxViolationExcess(primary) : Infinity;
      if (primary && primaryExcess <= rules.dloSingleMissMinDeg) {
        chosen = primary;
        why.push({
          rule: 'single_at_limit',
          summary: `No bony deformity; single ${primary.id.toUpperCase()} misses a guardrail by only ${primaryExcess.toFixed(2)}° (<= ${rules.dloSingleMissMinDeg}° near-miss margin) and is favoured at the limit rather than cutting two normal bones; double-level DLO fits within all guardrails and is the alternative.`,
        });
      } else {
        chosen = dlo;
        why.push({
          rule: 'neutral_to_dlo',
          summary: `Single-level correction exceeds guardrails by ${primaryExcess.toFixed(1)}° (> ${rules.dloSingleMissMinDeg}° near-miss margin); double-level DLO fits within all guardrails.`,
        });
      }
    }
  }

  // Deterministic display ordering from ORIGIN_STRATEGY_ORDER (autoplanRules.ts)
  const originOrder: readonly StrategyId[] = ORIGIN_STRATEGY_ORDER[origin];
  const orderOf = (id: StrategyId) => {
    const idx = originOrder.indexOf(id);
    return idx >= 0 ? idx : originOrder.length;
  };

  // Invariant: a plan is refused only when no tibial, femoral or double-level strategy is within every guardrail.
  // The rules above name the strategy preferred for each origin. When that one does not fit and another does, the
  // one that fits is favoured and the reasons say so, rather than reporting that nothing satisfies the limits.
  if (!chosen) {
    const within = [hto, dfo, dlo]
      .filter((c): c is StrategyCandidate => Boolean(c?.feasible))
      .sort((a, b) => orderOf(a.id) - orderOf(b.id));
    if (within.length) {
      chosen = within[0];
      why.push({
        rule: 'within_limits_fallback',
        summary: `The strategy preferred for this origin (${origin}) does not meet all guardrails; ${within[0].id.toUpperCase()} does and is favoured instead.`,
      });
    }
  }

  const ordered = [...candidates].sort((a, b) => {
    if (chosen && a.id === chosen.id) return -1;
    if (chosen && b.id === chosen.id) return 1;
    if (a.feasible !== b.feasible) return a.feasible ? -1 : 1;
    if (!a.feasible && !b.feasible) {
      if (a.violations.length !== b.violations.length) return a.violations.length - b.violations.length;
      const exDiff = sumViolationExcess(a) - sumViolationExcess(b);
      if (Math.abs(exDiff) > rules.dloViolationTieDeg) return exDiff;
    }
    return orderOf(a.id) - orderOf(b.id);
  });

  if (!chosen) {
    why.push({
      rule: 'no_strategy_within_limits',
      summary: 'No single- or double-level strategy satisfies all joint orientation and obliquity limits for this target.',
    });
    return {
      status: 'no_strategy_within_limits',
      deformity, correctionDirection, origin, originUncheckedLandmarks,
      targetWblPercent: requestedWbl, targetWblPoint, jlcaReductionDeg, jlcaWarningDeg, jloBefore,
      why, candidates: ordered, recommendedId: null,
    };
  }

  chosen.recommended = true;
  return {
    status: 'ready',
    deformity, correctionDirection, origin, originUncheckedLandmarks,
    targetWblPercent: requestedWbl, targetWblPoint, jlcaReductionDeg, jlcaWarningDeg, jloBefore,
    why, candidates: ordered, recommendedId: chosen.id,
  };
}

/**
 * Runs `N = rules.borderlineSampleCount` deterministic Monte Carlo landmark perturbations using `sigmaMm`,
 * returning strategy stability shares AND covariance-preserving empirical `postSigma` for every candidate.
 */
function runStabilityMonteCarlo(
  input: LegInput,
  sigmaMm: LandmarkSigma,
  baseOutcome: DecisionOutcome,
  requestedWbl: number,
  compensateJlca: boolean,
  uncheckedSet: ReadonlySet<LandmarkName>,
  limits: AutoPlanLimits,
  rules: AutoPlanRules,
  tibialCortices?: TibialCortexSnap,
): { stability: DecisionStability; postSigmaByStrategy: Partial<Record<StrategyId, CandidateSigma>> } | null {
  if (!input.mmPerPixel || !hasUsableSigma(sigmaMm, input.points)) return null;
  const [sx, sy] = input.mmPerPixel;
  const samples = Math.max(10, Math.round(rules.borderlineSampleCount));
  const randn = makeGaussianRng(0x56454101);
  const counts: Partial<Record<DecisionOutcome, number>> = {};
  const acc = new Map<StrategyId, { mLDFA: number[]; MPTA: number[]; KJLO: number[]; degrees: number[]; wedge: number[] }>();

  const activeNames = PROPAGATED_LANDMARKS.filter(name => {
    const s = sigmaMm[name];
    return Boolean(input.points[name]?.length && s && ((Number.isFinite(s[0]) && s[0] > 0) || (Number.isFinite(s[1]) && s[1] > 0)));
  });

  for (let i = 0; i < samples; i++) {
    const perturbed: Landmarks = { ...input.points };
    for (const name of activeNames) {
      const s = sigmaMm[name]!;
      const dxPx = s[0] > 0 ? (randn() * s[0]) / sx : 0;
      const dyPx = s[1] > 0 ? (randn() * s[1]) / sy : 0;
      perturbed[name] = input.points[name]!.map(([x, y]): Point => [x + dxPx, y + dyPx]);
    }
    const pInput: LegInput = {
      ...input,
      points: perturbed,
      plateauRimExtensionSpanRatio: rules.plateauRimExtensionSpanRatio,
    };
    const pLeg = measureLeg(pInput);
    const pCora = coras(pLeg, pInput.mmPerPixel, pInput.lateral);
    const pPlan = runCorePlan(pInput, pLeg, pCora, requestedWbl, compensateJlca, uncheckedSet, limits, rules, tibialCortices);
    const outcome: DecisionOutcome = pPlan.recommendedId
      ?? (pPlan.status === 'aligned' ? 'aligned'
        : pPlan.status === 'at_target' ? 'at_target'
          : 'no_strategy_within_limits');
    counts[outcome] = (counts[outcome] ?? 0) + 1;

    for (const cand of pPlan.candidates) {
      let bucket = acc.get(cand.id);
      if (!bucket) {
        bucket = { mLDFA: [], MPTA: [], KJLO: [], degrees: [], wedge: [] };
        acc.set(cand.id, bucket);
      }
      const pm = cand.simulation.leg.values;
      if (pm.mLDFA.value !== null) bucket.mLDFA.push(pm.mLDFA.value);
      if (pm.MPTA.value !== null) bucket.MPTA.push(pm.MPTA.value);
      if (cand.jloAfter !== null) bucket.KJLO.push(cand.jloAfter);
      bucket.degrees.push(cand.maxAngle);
      bucket.wedge.push(cand.totalWedge);
    }
  }

  const outcomeShares: Partial<Record<DecisionOutcome, number>> = {};
  for (const [k, count] of Object.entries(counts) as Array<[DecisionOutcome, number]>) {
    outcomeShares[k] = Number((count / samples).toFixed(4));
  }
  const agreementShare = Number(((counts[baseOutcome] ?? 0) / samples).toFixed(4));
  const flipShare = Number((1 - agreementShare).toFixed(4));

  let alternativeOutcome: DecisionOutcome | null = null;
  let altCount = 0;
  for (const [k, count] of Object.entries(counts) as Array<[DecisionOutcome, number]>) {
    if (k !== baseOutcome && count > altCount) {
      altCount = count;
      alternativeOutcome = k;
    }
  }

  const postSigmaByStrategy: Partial<Record<StrategyId, CandidateSigma>> = {};
  for (const [id, b] of acc.entries()) {
    postSigmaByStrategy[id] = {
      mLDFA: sampleSd(b.mLDFA),
      MPTA: sampleSd(b.MPTA),
      KJLO: sampleSd(b.KJLO),
      degrees: sampleSd(b.degrees),
      wedge: sampleSd(b.wedge),
    };
  }

  return {
    stability: {
      samples,
      agreementShare,
      flipShare,
      alternativeOutcome,
      alternativeShare: Number((altCount / samples).toFixed(4)),
      outcomeShares,
    },
    postSigmaByStrategy,
  };
}

const STRATEGY_IDS = new Set<string>(['hto', 'dfo', 'dlo', 'cora_femur', 'cora_tibia']);

function validatedOverrides<T extends object>(raw: Partial<T> | undefined, label: string): Partial<T> {
  if (!raw) return {};
  const clean: Partial<T> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`Invalid ${label} override for "${key}": expected a finite number.`);
    }
    clean[key as keyof T] = value as T[keyof T];
  }
  return clean;
}

/**
 * Runs the automated coronal osteotomy analysis and returns ranked, ready-to-simulate candidate strategies
 * (Single HTO, Single DFO, Double-Level DLO, and mid-shaft CORA where indicated) together with guardrail checks,
 * an explicit surgeon-readable `why` trace, and Monte Carlo stability when `sigmaMm` is supplied.
 */
export function autoPlanOsteotomy(
  input: LegInput,
  leg: Leg,
  cora: { femur: Cora | null; tibia: Cora | null },
  options: AutoPlanOptions = {},
): AutoPlanResult {
  const ruleOverrides = validatedOverrides<AutoPlanRules>(options.rules, 'rules');
  const limitOverrides = validatedOverrides<AutoPlanLimits>(options.limits, 'limits');
  const rules: AutoPlanRules = {
    ...DEFAULT_AUTOPLAN_RULES,
    ...ruleOverrides,
    ...limitOverrides,
  };
  if (ruleOverrides.plateauRimExtensionSpanRatio === undefined && input.plateauRimExtensionSpanRatio !== undefined) {
    if (!Number.isFinite(input.plateauRimExtensionSpanRatio) || input.plateauRimExtensionSpanRatio < 0) {
      throw new Error('Invalid plateauRimExtensionSpanRatio on LegInput: expected a non-negative finite number.');
    }
    rules.plateauRimExtensionSpanRatio = input.plateauRimExtensionSpanRatio;
  }
  const limits: AutoPlanLimits = {
    mptaMin: rules.mptaMin,
    mptaMax: rules.mptaMax,
    mldfaMin: rules.mldfaMin,
    mldfaMax: rules.mldfaMax,
    jloMax: rules.jloMax,
    maxSingleAngle: rules.maxSingleAngle,
  };
  const convention: KneeCentreConvention = options.kneeCentreConvention ?? input.kneeCentreConvention ?? 'two_point';
  const effectiveInput: LegInput = {
    ...input,
    plateauRimExtensionSpanRatio: rules.plateauRimExtensionSpanRatio,
    kneeCentreConvention: convention,
  };
  const needsRemeasure = (input.plateauRimExtensionSpanRatio ?? 0) !== rules.plateauRimExtensionSpanRatio
    || (input.kneeCentreConvention ?? 'two_point') !== convention;
  const effectiveLeg = needsRemeasure ? measureLeg(effectiveInput) : leg;
  const effectiveCora = needsRemeasure ? coras(effectiveLeg, effectiveInput.mmPerPixel, effectiveInput.lateral) : cora;
  const requestedWbl = options.targetWblPercent ?? defaultTargetWbl(effectiveLeg, rules);
  const compensateJlca = Boolean(options.compensateJlca);
  const uncheckedSet = new Set<LandmarkName>(options.uncheckedLandmarks ?? []);
  const metricSigma = propagateMetricSigma(effectiveInput, options.sigmaMm);

  const core = runCorePlan(effectiveInput, effectiveLeg, effectiveCora, requestedWbl, compensateJlca, uncheckedSet, limits, rules, options.tibialCortices);

  let stability: DecisionStability | null = null;
  let borderline = false;
  let alternativeId: StrategyId | null = null;

  if (core.status !== 'unavailable' && options.sigmaMm && hasUsableSigma(options.sigmaMm, input.points) && input.mmPerPixel) {
    const baseOutcome: DecisionOutcome = core.recommendedId
      ?? (core.status === 'aligned' ? 'aligned'
        : core.status === 'at_target' ? 'at_target'
          : 'no_strategy_within_limits');
    const mc = runStabilityMonteCarlo(effectiveInput, options.sigmaMm, baseOutcome, requestedWbl, compensateJlca, uncheckedSet, limits, rules, options.tibialCortices);
    if (mc) {
      stability = mc.stability;
      for (const cand of core.candidates) {
        cand.postSigma = mc.postSigmaByStrategy[cand.id] ?? null;
      }
      borderline = stability.flipShare >= rules.borderlineFlipThreshold - 1e-9;
      if (borderline && stability.alternativeOutcome && STRATEGY_IDS.has(stability.alternativeOutcome)) {
        alternativeId = stability.alternativeOutcome as StrategyId;
      }
      if (borderline) {
        core.why.push({
          rule: 'borderline_stability',
          summary: `${Math.round(stability.flipShare * 100)}% of ${stability.samples} landmark-sigma draws changed outcome (most often to ${stability.alternativeOutcome ?? 'none'}, ${Math.round(stability.alternativeShare * 100)}%).`,
        });
      }
    }
  }

  return {
    rulesVersion: AUTOPLAN_RULES_VERSION,
    status: core.status,
    ...(core.missing ? { missing: core.missing } : {}),
    deformity: core.deformity,
    correctionDirection: core.correctionDirection,
    origin: core.origin,
    originUncheckedLandmarks: core.originUncheckedLandmarks,
    targetWblPercent: core.targetWblPercent,
    plateauWidthDefinition: PLATEAU_WIDTH_DEFINITION,
    kneeCentreConvention: kneeCentreConventionSpec(convention),
    targetWblPoint: core.targetWblPoint,
    jlcaReductionDeg: core.jlcaReductionDeg,
    jlcaWarningDeg: core.jlcaWarningDeg,
    jloBefore: core.jloBefore,
    limits,
    rules,
    metricSigma,
    stability,
    borderline,
    alternativeId,
    why: core.why,
    candidates: core.candidates,
    recommendedId: core.recommendedId,
  };
}
