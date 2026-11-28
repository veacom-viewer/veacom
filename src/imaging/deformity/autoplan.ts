// Automated coronal-plane osteotomy strategy analysis and pre-planning (Paley, Principles of Deformity Correction;
// Schröter, Fürmetz & Harrer, AO TC Deformity Correction Planning Task Force; Nakayama et al., KSSTA 2018).
//
// Pure float64 geometry, no DOM: given a measured leg and a target weight-bearing line (WBL %), evaluates single
// tibial (HTO), single femoral (DFO), double-level (DLO: DFO + HTO) and mid-shaft CORA strategies, checks standing
// knee joint-line obliquity (KJLO) and joint orientation guardrails (mLDFA, MPTA, max single-cut angle), and returns
// ready-to-simulate Osteotomy objects with explicit clinical reasons.
import type { Cora } from './analysis';
import { type Leg, type LegInput, toImage, toPlane } from './measure';
import { NORMALS } from './normals';
import {
  coraCut, fragmentFor, type MultiSimulation, type Osteotomy, simulateMany, solveAngleMany, type Target,
} from './osteotomy';
import { acrossAxis, add, distance, dot, midpoint, type Point, rotate, scale, signedAngle, sub, unit } from './plane';

export type StrategyId = 'hto' | 'dfo' | 'dlo' | 'cora_femur' | 'cora_tibia';

export type GuardCode = 'mpta_high' | 'mpta_low' | 'mldfa_low' | 'mldfa_high' | 'jlo_high' | 'angle_large';

export interface GuardViolation {
  code: GuardCode;
  value: number;
  limit: number;
}

/** Physiological post-op guardrails (Nakayama 2018, Schröter / AO Osteotomy Task Force, Feucht 2021). */
export interface AutoPlanLimits {
  mptaMin: number;
  mptaMax: number;
  mldfaMin: number;
  mldfaMax: number;
  /** Maximum acceptable standing knee joint-line obliquity magnitude, degrees (Nakayama 2018: 4°). */
  jloMax: number;
  /** Maximum single-level osteotomy correction angle before favouring double-level (degrees). */
  maxSingleAngle: number;
}

export const DEFAULT_AUTOPLAN_LIMITS: AutoPlanLimits = {
  mptaMin: 84,
  mptaMax: 95,
  mldfaMin: 84,
  mldfaMax: 91,
  jloMax: 4,
  maxSingleAngle: 15,
};

/** Standard clinical target WBL presets (% from medial tibial plateau edge). */
export const WBL_PRESETS = [50, 55, 62.5, 67.5] as const;

export interface AutoPlanOptions {
  /** Target weight-bearing line crossing on tibial plateau, % from medial edge (default: 62.5 varus, 50 valgus). */
  targetWblPercent?: number;
  /** Reduce bony correction for excess intra-articular JLCA above 2° (0.5° bony reduction per 1° excess JLCA). */
  compensateJlca?: boolean;
  limits?: Partial<AutoPlanLimits>;
}

export interface StrategyCandidate {
  id: StrategyId;
  cuts: Osteotomy[];
  simulation: MultiSimulation;
  /** Predicted standing knee joint-line obliquity after correction, degrees (positive = lateral plateau higher). */
  jloAfter: number | null;
  /** Maximum single-cut correction angle among this strategy's cuts, degrees. */
  maxAngle: number;
  /** Sum of wedge base heights across all cuts in plane units (mm, or px uncalibrated). */
  totalWedge: number;
  violations: GuardViolation[];
  feasible: boolean;
  recommended: boolean;
}

export type AutoPlanMissing = 'landmarks' | 'side' | 'axis';

export interface AutoPlanResult {
  status: 'ready' | 'aligned' | 'unavailable';
  missing?: AutoPlanMissing;
  /** Deformity direction of the pre-op limb, or neutral if within alignment tolerance. */
  deformity: 'varus' | 'valgus' | 'neutral';
  /** Deformity origin summary from Paley joint orientation angles (mLDFA, MPTA). */
  origin: 'tibia' | 'femur' | 'combined' | 'intra_articular' | 'diaphyseal' | 'none';
  targetWblPercent: number;
  /** Effective bony WBL target after optional JLCA soft-tissue compensation (equals targetWblPercent when off). */
  effectiveWblPercent: number;
  /** Excess |JLCA| above normal 2° threshold when intra-articular convergence is significant (|JLCA| > 3°). */
  jlcaWarningDeg: number | null;
  /** Pre-op standing knee joint-line obliquity, degrees (positive = lateral plateau higher relative to floor). */
  jloBefore: number | null;
  limits: AutoPlanLimits;
  candidates: StrategyCandidate[];
  recommendedId: StrategyId | null;
}

/**
 * Standing knee joint-line obliquity (KJLO) relative to the film's transverse horizontal, in degrees
 * (Nakayama et al., KSSTA 2018; Park et al., AJSM 2021). Positive when the tibial plateau slopes downward laterally
 * (medial edge higher, the direction induced by medial opening-wedge HTO); negative when sloping downward medially.
 * Returns null when the plateau line or film lateral direction is unavailable.
 */
export function kneeJointLineObliquity(
  leg: Leg,
  mmPerPixel: readonly [number, number] | null,
  lateral: Point | null,
): number | null {
  if (!leg.tibialLine || !lateral) return null;
  const lat = unit(toPlane(lateral, mmPerPixel));
  if (!lat) return null;
  // Film downward vertical perpendicular to the film's lateral axis.
  const downCand: Point = [-lat[1], lat[0]];
  const down: Point = downCand[1] >= 0 ? downCand : scale(downCand, -1);
  const p0 = toPlane(leg.tibialLine[0], mmPerPixel);
  const p1 = toPlane(leg.tibialLine[1], mmPerPixel);
  const raw = unit(sub(p1, p0));
  if (!raw) return null;
  // Plateau vector directed laterally; downward component is positive when sloping laterally down.
  const plateauLat = dot(raw, lat) >= 0 ? raw : scale(raw, -1);
  return Math.atan2(dot(plateauLat, down), dot(plateauLat, lat)) * 180 / Math.PI;
}

/**
 * Predicted standing knee joint-line obliquity after one or more simulated osteotomies.
 * During simulation the femur stays fixed on the film while distal segments rotate, tilting the mechanical hip-ankle
 * line away from its pre-op standing orientation. When the patient stands on the operated leg, the entire limb rotates
 * rigidly to restore the new hip-ankle axis back to the pre-op weight-bearing axis; applying that re-levelling turn
 * to the simulated tibial plateau yields the post-op standing KJLO (invariant for HTO, DFO and double-level cuts).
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
  // Rigid standing re-levelling turn that aligns the post-op mechanical axis back onto the pre-op standing axis.
  const relevelDeg = signedAngle(axisAfter, axisBefore);

  const p0 = toPlane(after.tibialLine[0], mmPerPixel);
  const p1 = toPlane(after.tibialLine[1], mmPerPixel);
  const raw = unit(sub(p1, p0));
  if (!raw) return null;
  // Orient plateau laterally using the post-op leg's transverse direction before re-levelling.
  const latAfter = acrossAxis(axisAfter, lat) ?? lat;
  const plateauLat = dot(raw, latAfter) >= 0 ? raw : scale(raw, -1);
  const standingPlateau = rotate(plateauLat, relevelDeg);
  return Math.atan2(dot(standingPlateau, down), dot(standingPlateau, lat)) * 180 / Math.PI;
}

/**
 * Default target WBL (%) for a leg based on its pre-op alignment: 62.5% (Fujisawa) for varus medial overload,
 * 50% (neutral mechanical axis) for valgus or neutral limbs.
 */
export function defaultTargetWbl(leg: Leg): number {
  const hka = leg.values.HKA.value;
  if (hka !== null && hka > 1.5) return 62.5;
  return 50;
}

/** Local plane frame for placing anatomical metaphyseal cuts on a bone. */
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
  // Scale physical mm offsets when uncalibrated (matching osteotomy.ts convention: ~380 mm typical tibia/femur scale).
  const k = mm ? 1 : boneLen / (bone === 'femur' ? 430 : 380);
  return { top, bottom, axis, lateral, boneLen, jointWidth, k };
}

/**
 * Constructs an anatomical proximal tibial metaphyseal osteotomy (HTO) cut:
 * - Varus correction (`valgus` direction): oblique medial opening-wedge HTO (Lobenhoffer / AO standard), starting
 *   ~36 mm distal to the medial plateau and aiming up toward a safe lateral cortical hinge ~15 mm below the lateral
 *   plateau (upper fibular head level).
 * - Valgus correction (`varus` direction): medial closing-wedge HTO on the same metaphyseal plane with lateral hinge.
 */
function buildTibialCut(
  leg: Leg,
  input: LegInput,
  direction: 'valgus' | 'varus',
): Osteotomy | null {
  const frame = metaphysealFrame('tibia', leg, input);
  if (!frame || !leg.tibialLine) return null;
  const mm = input.mmPerPixel;
  const p0 = toPlane(leg.tibialLine[0], mm), p1 = toPlane(leg.tibialLine[1], mm);
  const medialEdge = dot(sub(p1, p0), frame.lateral) >= 0 ? p0 : p1;
  const lateralEdge = medialEdge === p0 ? p1 : p0;
  const plateauMid = midpoint(medialEdge, lateralEdge);
  // Metaphyseal bone width ~80% of plateau width; inset medial entry slightly and lateral hinge ~6 mm inside cortex.
  const halfSpan = Math.max(frame.jointWidth * 0.36, 20 * frame.k);
  const hingeInset = Math.min(6 * frame.k, halfSpan * 0.2);
  const medialDrop = Math.min(36 * frame.k, frame.boneLen * 0.12);
  const lateralDrop = Math.min(15 * frame.k, frame.boneLen * 0.06);

  const medialCortex = add(add(plateauMid, scale(frame.lateral, -halfSpan)), scale(frame.axis, medialDrop));
  const lateralHinge = add(add(plateauMid, scale(frame.lateral, halfSpan - hingeInset)), scale(frame.axis, lateralDrop));
  const cut: [Point, Point] = [toImage(medialCortex, mm), toImage(lateralHinge, mm)];
  const hinge = cut[1];
  const fragment = fragmentFor(cut, 'tibia', leg, mm);
  if (!fragment) return null;
  return {
    bone: 'tibia',
    cut,
    hinge,
    wedge: direction === 'valgus' ? 'opening' : 'closing',
    degrees: 0,
    direction,
    shiftLateral: 0,
    shiftDistal: 0,
    lengthen: 0,
    fragment,
  };
}

/**
 * Constructs an anatomical distal femoral supracondylar osteotomy (DFO) cut (AO / Schröter standard):
 * - Varus correction (`valgus` direction): lateral closing-wedge DFO (hinge at medial supracondylar cortex ~24 mm
 *   proximal to the condyle line, lateral closing cortex ~40 mm proximal to the condyles).
 * - Valgus correction (`varus` direction): medial closing-wedge DFO (hinge at lateral supracondylar cortex ~24 mm
 *   proximal to the condyle line, medial closing cortex ~40 mm proximal to the condyles).
 */
function buildFemoralCut(
  leg: Leg,
  input: LegInput,
  direction: 'valgus' | 'varus',
): Osteotomy | null {
  const frame = metaphysealFrame('femur', leg, input);
  if (!frame || !leg.femoralLine) return null;
  const mm = input.mmPerPixel;
  const p0 = toPlane(leg.femoralLine[0], mm), p1 = toPlane(leg.femoralLine[1], mm);
  const condyleMid = midpoint(p0, p1);
  const halfSpan = Math.max(frame.jointWidth * 0.34, 20 * frame.k);
  const hingeInset = Math.min(6 * frame.k, halfSpan * 0.2);
  const cortexRise = Math.min(40 * frame.k, frame.boneLen * 0.12);
  const hingeRise = Math.min(24 * frame.k, frame.boneLen * 0.08);
  const prox = scale(frame.axis, -1);

  // Closing wedge on the convex side: lateral closes for varus (medial hinge), medial closes for valgus (lateral hinge).
  const isValgusCorrection = direction === 'valgus';
  const openSide = isValgusCorrection ? 1 : -1; // +1 lateral, -1 medial
  const hingeSide = -openSide;
  const cortexPt = add(add(condyleMid, scale(frame.lateral, openSide * halfSpan)), scale(prox, cortexRise));
  const hingePt = add(add(condyleMid, scale(frame.lateral, hingeSide * (halfSpan - hingeInset))), scale(prox, hingeRise));
  const cut: [Point, Point] = [toImage(cortexPt, mm), toImage(hingePt, mm)];
  const hinge = cut[1];
  const fragment = fragmentFor(cut, 'femur', leg, mm);
  if (!fragment) return null;
  return {
    bone: 'femur',
    cut,
    hinge,
    wedge: 'closing',
    degrees: 0,
    direction,
    shiftLateral: 0,
    shiftDistal: 0,
    lengthen: 0,
    fragment,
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
  if (mpta !== null && mpta > limits.mptaMax + 1e-6) violations.push({ code: 'mpta_high', value: mpta, limit: limits.mptaMax });
  if (mpta !== null && mpta < limits.mptaMin - 1e-6) violations.push({ code: 'mpta_low', value: mpta, limit: limits.mptaMin });
  if (mldfa !== null && mldfa < limits.mldfaMin - 1e-6) violations.push({ code: 'mldfa_low', value: mldfa, limit: limits.mldfaMin });
  if (mldfa !== null && mldfa > limits.mldfaMax + 1e-6) violations.push({ code: 'mldfa_high', value: mldfa, limit: limits.mldfaMax });
  if (jloAfter !== null && Math.abs(jloAfter) > limits.jloMax + 1e-6) violations.push({ code: 'jlo_high', value: Math.abs(jloAfter), limit: limits.jloMax });
  const maxAngle = sim.cuts.reduce((best, c) => Math.max(best, c.osteotomy.degrees), 0);
  if (maxAngle > limits.maxSingleAngle + 1e-6) violations.push({ code: 'angle_large', value: maxAngle, limit: limits.maxSingleAngle });
  return violations;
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
    id,
    cuts,
    simulation,
    jloAfter,
    maxAngle,
    totalWedge,
    violations,
    feasible: violations.length === 0,
    recommended: false,
  };
}

/**
 * Estimates the effective bony WBL target after compensating for excess intra-articular JLCA convergence (> 2°).
 * Each degree of excess JLCA typically accounts for ~0.5° of apparent alignment shift that closes under load
 * (Schröter / Micicoi); 1° of HKA shifts WBL by roughly ~4% across a standard ~75 mm plateau (~400 mm tibia).
 */
function effectiveTargetWbl(leg: Leg, requestedWbl: number, compensateJlca: boolean): { effectiveWbl: number; jlcaWarningDeg: number | null } {
  const jlca = leg.values.JLCA.value;
  if (jlca === null) return { effectiveWbl: requestedWbl, jlcaWarningDeg: null };
  const absJlca = Math.abs(jlca);
  const jlcaWarningDeg = absJlca > 3 ? absJlca : null;
  if (!compensateJlca || absJlca <= 2) return { effectiveWbl: requestedWbl, jlcaWarningDeg };
  const excessDeg = absJlca - 2;
  const bonyReductionDeg = 0.5 * excessDeg;
  // Positive JLCA (medial convergence) exaggerates varus -> pull target WBL back medially (smaller %);
  // negative JLCA (lateral convergence) exaggerates valgus -> pull target WBL back laterally (larger %).
  const wblPerDeg = 4.0;
  const sign = jlca > 0 ? -1 : 1;
  const shifted = requestedWbl + sign * bonyReductionDeg * wblPerDeg;
  return { effectiveWbl: Math.max(30, Math.min(75, Number(shifted.toFixed(1)))), jlcaWarningDeg };
}

/** Classifies primary coronal deformity origin from Paley joint orientation angles and CORA location. */
function classifyOrigin(
  leg: Leg,
  cora: { femur: Cora | null; tibia: Cora | null },
  deformity: 'varus' | 'valgus' | 'neutral',
): AutoPlanResult['origin'] {
  if (deformity === 'neutral') return 'none';
  const mldfa = leg.values.mLDFA.value;
  const mpta = leg.values.MPTA.value;
  const jlca = leg.values.JLCA.value;
  const femurCorMid = Boolean(cora.femur && cora.femur.magnitude >= 4 && cora.femur.level >= 0.2 && cora.femur.level <= 0.8);
  const tibiaCorMid = Boolean(cora.tibia && cora.tibia.magnitude >= 4 && cora.tibia.level >= 0.2 && cora.tibia.level <= 0.8);
  const femurOff = mldfa !== null && (deformity === 'varus' ? mldfa > NORMALS.mLDFA.high : mldfa < NORMALS.mLDFA.low);
  const tibiaOff = mpta !== null && (deformity === 'varus' ? mpta < NORMALS.MPTA.low : mpta > NORMALS.MPTA.high);
  if (femurOff && tibiaOff) return 'combined';
  if (femurCorMid && !tibiaOff && !femurOff) return 'diaphyseal';
  if (tibiaCorMid && !femurOff && !tibiaOff) return 'diaphyseal';
  if (femurOff) return 'femur';
  if (tibiaOff) return 'tibia';
  if (jlca !== null && Math.abs(jlca) > NORMALS.JLCA.high) return 'intra_articular';
  if (femurCorMid || tibiaCorMid) return 'diaphyseal';
  return deformity === 'varus' ? 'tibia' : 'femur';
}

/**
 * Runs the automated AO / Schröter-Paley coronal osteotomy analysis and returns ranked, ready-to-simulate candidate
 * strategies (Single HTO, Single DFO, Double-Level DLO, and mid-shaft CORA where indicated).
 */
export function autoPlanOsteotomy(
  input: LegInput,
  leg: Leg,
  cora: { femur: Cora | null; tibia: Cora | null },
  options: AutoPlanOptions = {},
): AutoPlanResult {
  const limits: AutoPlanLimits = { ...DEFAULT_AUTOPLAN_LIMITS, ...options.limits };
  const jloBefore = kneeJointLineObliquity(leg, input.mmPerPixel, input.lateral);
  const requestedWbl = options.targetWblPercent ?? defaultTargetWbl(leg);
  const { effectiveWbl, jlcaWarningDeg } = effectiveTargetWbl(leg, requestedWbl, Boolean(options.compensateJlca));

  if (!input.lateral) {
    return {
      status: 'unavailable', missing: 'side', deformity: 'neutral', origin: 'none',
      targetWblPercent: requestedWbl, effectiveWblPercent: effectiveWbl, jlcaWarningDeg, jloBefore, limits, candidates: [], recommendedId: null,
    };
  }
  if (!leg.hip || !leg.knee || !leg.ankle || !leg.femoralLine || !leg.tibialLine) {
    return {
      status: 'unavailable', missing: 'landmarks', deformity: 'neutral', origin: 'none',
      targetWblPercent: requestedWbl, effectiveWblPercent: effectiveWbl, jlcaWarningDeg, jloBefore, limits, candidates: [], recommendedId: null,
    };
  }
  const hka = leg.values.HKA.value;
  const wbl = leg.values.WBL.value;
  const mldfa = leg.values.mLDFA.value;
  const mpta = leg.values.MPTA.value;
  if (hka === null || wbl === null || mldfa === null || mpta === null) {
    return {
      status: 'unavailable', missing: 'axis', deformity: 'neutral', origin: 'none',
      targetWblPercent: requestedWbl, effectiveWblPercent: effectiveWbl, jlcaWarningDeg, jloBefore, limits, candidates: [], recommendedId: null,
    };
  }

  const wblGap = Math.abs(wbl - effectiveWbl);
  const jointAbnormal = mldfa < NORMALS.mLDFA.low || mldfa > NORMALS.mLDFA.high || mpta < NORMALS.MPTA.low || mpta > NORMALS.MPTA.high;
  const hasMidCora = Boolean(
    (cora.femur && cora.femur.magnitude >= 4 && cora.femur.level >= 0.2 && cora.femur.level <= 0.8)
    || (cora.tibia && cora.tibia.magnitude >= 4 && cora.tibia.level >= 0.2 && cora.tibia.level <= 0.8),
  );
  if (Math.abs(hka) < 2.0 && wblGap < 8.0 && !jointAbnormal && !hasMidCora) {
    return {
      status: 'aligned', deformity: 'neutral', origin: 'none',
      targetWblPercent: requestedWbl, effectiveWblPercent: effectiveWbl, jlcaWarningDeg, jloBefore, limits, candidates: [], recommendedId: null,
    };
  }

  const deformity: 'varus' | 'valgus' | 'neutral' = hka > 0.5 ? 'varus' : hka < -0.5 ? 'valgus' : effectiveWbl >= wbl ? 'varus' : 'valgus';
  const correctionDir: 'valgus' | 'varus' = effectiveWbl >= wbl ? 'valgus' : 'varus';
  const origin = classifyOrigin(leg, cora, deformity);
  const wblTarget: Target = { kind: 'wbl', percent: effectiveWbl };
  const candidates: StrategyCandidate[] = [];

  // 1. Single Tibial Osteotomy (HTO)
  const htoBase = buildTibialCut(leg, input, correctionDir);
  if (htoBase) {
    const solved = solveAngleMany(input, leg, [htoBase], 0, wblTarget);
    if (solved && solved.degrees >= 0.5) {
      const cut: Osteotomy = {
        ...htoBase,
        degrees: Number(solved.degrees.toFixed(1)),
        direction: solved.direction,
        wedge: solved.direction === 'valgus' ? 'opening' : 'closing',
      };
      const cand = evaluateCandidate('hto', [cut], input, leg, limits);
      if (cand) candidates.push(cand);
    }
  }

  // 2. Single Femoral Osteotomy (DFO)
  const dfoBase = buildFemoralCut(leg, input, correctionDir);
  if (dfoBase) {
    const solved = solveAngleMany(input, leg, [dfoBase], 0, wblTarget);
    if (solved && solved.degrees >= 0.5) {
      const cut: Osteotomy = {
        ...dfoBase,
        degrees: Number(solved.degrees.toFixed(1)),
        direction: solved.direction,
        wedge: 'closing',
      };
      const cand = evaluateCandidate('dfo', [cut], input, leg, limits);
      if (cand) candidates.push(cand);
    }
  }

  // 3. Double-Level Osteotomy (DLO: Femoral DFO + Tibial HTO), AO / Schröter two-step optimisation.
  // Pick the femoral target mLDFA inside [mldfaMin, mldfaMax] that keeps tibial MPTA and KJLO within safe bounds
  // while minimising total obliquity and surgical magnitude.
  if (dfoBase && htoBase) {
    const femoralTargets = correctionDir === 'valgus'
      ? [87, 86, 85, 88] // Varus limb: bring mLDFA to normal 87° (or slightly lower if needed to keep MPTA <= 95°).
      : [88, 89, 90, 87]; // Valgus limb: bring mLDFA to normal 88° (or up to 90° to keep MPTA >= 84°).
    let bestDlo: StrategyCandidate | null = null;
    for (const mldfaGoal of femoralTargets) {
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
      const cand = evaluateCandidate('dlo', [femCut, tibCut], input, leg, limits);
      if (!cand) continue;
      if (!bestDlo) { bestDlo = cand; continue; }
      const score = (c: StrategyCandidate) => {
        const jlo = Math.abs(c.jloAfter ?? 0);
        const mptaPen = Math.abs((c.simulation.leg.values.MPTA.value ?? 87) - 88);
        const mldfaPen = Math.abs((c.simulation.leg.values.mLDFA.value ?? 88) - 87.5);
        return c.violations.length * 100 + jlo * 3 + mptaPen + mldfaPen;
      };
      if (score(cand) < score(bestDlo)) bestDlo = cand;
    }
    if (bestDlo) candidates.push(bestDlo);
  }

  // 4. Mid-shaft diaphyseal CORA osteotomy (Paley Rule 1) when an intra-bone CORA >= 4° lies between 20% and 80%.
  for (const bone of ['femur', 'tibia'] as const) {
    const boneCora = cora[bone];
    if (!boneCora || boneCora.magnitude < 4 || boneCora.level < 0.2 || boneCora.level > 0.8) continue;
    const cut = coraCut(boneCora, leg, input, 'opening');
    if (!cut) continue;
    const cand = evaluateCandidate(bone === 'femur' ? 'cora_femur' : 'cora_tibia', [cut], input, leg, limits);
    if (cand) candidates.push(cand);
  }

  if (!candidates.length) {
    return {
      status: 'unavailable', missing: 'axis', deformity, origin,
      targetWblPercent: requestedWbl, effectiveWblPercent: effectiveWbl, jlcaWarningDeg, jloBefore, limits, candidates: [], recommendedId: null,
    };
  }

  // Rank strategies transparently:
  // 1. Fewest physiological guardrail violations (0 violations strictly beats any violation).
  // 2. Match anatomical deformity origin (e.g. tibial varus -> HTO, femoral valgus -> DFO, combined -> DLO, shaft -> CORA).
  // 3. When single-level and double-level are both feasible and only one bone is abnormal, prefer single-level (lower surgical morbidity).
  // 4. Tie-break by lower standing |KJLO| and joint angles closer to anatomical normal.
  const rankScore = (c: StrategyCandidate): number => {
    const excess = c.violations.reduce((sum, v) => sum + Math.abs(v.value - v.limit), 0);
    let score = c.violations.length * 1000 + excess * 40;
    // Penalise unnecessary double-level surgery when a single-level option on the affected bone is already feasible.
    if (c.id === 'dlo') {
      const singleFeasible = candidates.some(other => (other.id === 'hto' || other.id === 'dfo') && other.feasible);
      if (singleFeasible && origin !== 'combined') score += 40;
      if (origin === 'combined') score -= 25;
    }
    if (origin === 'tibia' && c.id === 'hto') score -= 20;
    if (origin === 'femur' && c.id === 'dfo') score -= 20;
    if (origin === 'diaphyseal' && (c.id === 'cora_femur' || c.id === 'cora_tibia')) score -= 35;
    // If a mid-shaft CORA cut leaves large residual alignment error from the WBL target, penalise it.
    if (c.id === 'cora_femur' || c.id === 'cora_tibia') {
      const postWbl = c.simulation.leg.values.WBL.value;
      if (postWbl !== null) score += Math.max(0, Math.abs(postWbl - effectiveWbl) - 6) * 2;
    }
    const jloPen = Math.abs(c.jloAfter ?? 0) * 2.5;
    const postMpta = c.simulation.leg.values.MPTA.value ?? NORMALS.MPTA.typical;
    const postMldfa = c.simulation.leg.values.mLDFA.value ?? NORMALS.mLDFA.typical;
    const jointPen = Math.abs(postMpta - NORMALS.MPTA.typical) + Math.abs(postMldfa - NORMALS.mLDFA.typical);
    // Gentle clinical preference for HTO in varus / DFO in valgus when scores are otherwise tied.
    const clinicalTie = deformity === 'varus' ? (c.id === 'hto' ? -1 : 0) : (c.id === 'dfo' ? -1 : 0);
    return score + jloPen + jointPen + clinicalTie;
  };

  candidates.sort((a, b) => rankScore(a) - rankScore(b));
  candidates[0].recommended = true;

  return {
    status: 'ready',
    deformity,
    origin,
    targetWblPercent: requestedWbl,
    effectiveWblPercent: effectiveWbl,
    jlcaWarningDeg,
    jloBefore,
    limits,
    candidates,
    recommendedId: candidates[0].id,
  };
}
