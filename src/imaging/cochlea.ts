// Cochlear sizes for cochlear implant planning: lengths of the outer (lateral) wall and the angle an electrode array of
// a given length reaches, estimated from the basal turn's diameter A and width B that the reader measures in the
// cochlear view. Nothing here measures the image: the reader draws A and B, this module computes from them.
//
// Source: Schurzig D, et al. A novel method for clinical cochlear duct length estimation toward patient-specific
// cochlear implant selection. OTO Open 2018;2(4). PMID 30719505, full text PMC6348517. Equation numbers below are the
// paper's. A is the basal turn's largest diameter, from the centre of the round window through the modiolar axis to the
// opposite outer wall; B is its width at right angles to A, through the axis (Verbist 2010, PMID 20147866).

import type { Vec3 } from '../model';
import { cross, dot, length, scale, sub } from './geometry';

/** The angles the length polynomial was fitted over: 0° to 900° from the round window (pBTL derivation, 1° steps). */
export const FIT_MAX_DEGREES = 900;
/** Equations 3 to 5: an electrode runs 0.35 mm off the lateral wall (the mean radius of a MED-EL FLEX array), so its
 * path is 0.7 mm shorter than each of A and B. */
const ELECTRODE_OFFSET_MM = 0.7;
/** The inserted lengths the readout gives the angle for, in mm: common lateral-wall array lengths. */
export const ARRAY_LENGTHS_MM = [20, 24, 28, 31.5] as const;

/** The formula's published mean absolute errors against lateral-wall tracings on micro-CT of 20 temporal bones, at 1,
 * 1.5 and 2 turns (abstract: 0.12 ± 0.10, 0.38 ± 0.26 and 0.71 ± 0.43 mm). They are the formula's own error with A and
 * B taken from the same micro-CT, not the reader's. */
export const LENGTH_ERROR_MM = { 360: 0.12, 540: 0.38, 720: 0.71 } as const;
/** Predicted against post-operative insertion angle, 47 patients on cone-beam CT: mean absolute deviation 27°. The
 * abstract gives ± 18°, the results section ± 22°. A and B were measured by hand there, so this one includes the
 * reader. */
export const ANGLE_ERROR_DEGREES = 27;
/** How far apart four specialists measuring A on clinical CT of 20 cadaveric cochleae were on average: a mean absolute
 * difference between readers of 0.77 ± 0.42 mm on standard views and 0.90 ± 0.31 mm on multiplanar reconstructions
 * (Iyaniwura 2017, PMID 28383464). An average, not a limit: two readers can be further apart. The readout shows what
 * the multiplanar figure does to the lengths, the cochlear view being one. */
export const READER_SPREAD_A_MM = 0.9;

/** Equation 1, the elliptic-circular approximation: the lateral-wall length of the basal turn (0° to 360°), in mm. */
export function basalTurnLength(a: number, b: number): number {
  return 1.18 * a + 2.69 * b - Math.sqrt(0.72 * a * b);
}

/** Equation 7: the share of the basal turn length reached `degrees` from the round window, in percent. It rises
 * steadily everywhere (its derivative has no real root), so every length has one angle. */
export function percentOfBasalTurn(degrees: number): number {
  return 8.3e-8 * degrees ** 3 - 2.4e-4 * degrees ** 2 + 0.34 * degrees + 3.7;
}

/** Equation 2: the lateral-wall length from the round window to `degrees`, in mm. */
export const wallLength = (btl: number, degrees: number): number => btl * percentOfBasalTurn(degrees) / 100;

/** Where an inserted length ends: its angle from the round window, marked `beyond` past the fitted 900°; or none, when
 * the length is shorter than where the fit starts (3.7% of the turn at 0°). */
export type Reach = { degrees: number; beyond: boolean } | { unavailable: 'beforeStart' };

/** Equation 6 solved for the angle: where an array inserted `length` mm along a path whose basal turn is `btlI` mm
 * long ends (Schurzig give no closed form; the paper looks the angle up). Bisection: the polynomial rises steadily. */
export function angleAtLength(btlI: number, length: number): Reach {
  if (!Number.isFinite(btlI) || !(btlI > 0) || !Number.isFinite(length)) return { unavailable: 'beforeStart' };
  const target = 100 * length / btlI;
  if (!Number.isFinite(target) || target < percentOfBasalTurn(0)) return { unavailable: 'beforeStart' };
  let low = 0, high = FIT_MAX_DEGREES;
  while (percentOfBasalTurn(high) < target) high *= 2;
  for (let step = 0; step < 100 && high - low > 1e-9; step++) {
    const middle = (low + high) / 2;
    if (percentOfBasalTurn(middle) < target) low = middle; else high = middle;
  }
  const degrees = (low + high) / 2;
  return { degrees, beyond: degrees > FIT_MAX_DEGREES };
}

export interface CochleaEstimate {
  a: number; b: number;
  /** Lateral-wall length to 360° and to 720° (two turns), mm. */
  firstTurn: number; twoTurns: number;
  /** The basal turn along a lateral-wall electrode's path (Equation 4), mm. */
  electrodeTurn: number;
  /** The angle each of ARRAY_LENGTHS_MM reaches. */
  reach: Array<{ length: number; reach: Reach }>;
  /** How much the reader spread in A (READER_SPREAD_A_MM) moves the first turn and two turns, mm. */
  spread: { firstTurn: number; twoTurns: number };
}

/** Everything the readout gives from A and B (mm), or why it gives nothing: a size that is not a positive number, or
 * one too small for an electrode path 0.7 mm inside it. */
export function cochleaEstimate(a: number, b: number): CochleaEstimate | { unavailable: 'size' } {
  const ia = a - ELECTRODE_OFFSET_MM, ib = b - ELECTRODE_OFFSET_MM;
  if (![a, b].every(Number.isFinite) || !(ia > 0) || !(ib > 0)) return { unavailable: 'size' };
  const firstTurn = basalTurnLength(a, b), electrodeTurn = basalTurnLength(ia, ib);
  if (!(firstTurn > 0) || !(electrodeTurn > 0)) return { unavailable: 'size' };
  const twoTurns = wallLength(firstTurn, 720);
  // d(BTL)/dA = 1.18 - sqrt(0.72 B / A) / 2: the first-order change for a change in A.
  const perA = 1.18 - Math.sqrt(0.72 * b / a) / 2;
  const spreadFirst = Math.abs(perA) * READER_SPREAD_A_MM;
  return {
    a, b, firstTurn, twoTurns, electrodeTurn,
    reach: ARRAY_LENGTHS_MM.map(length => ({ length, reach: angleAtLength(electrodeTurn, length) })),
    spread: { firstTurn: spreadFirst, twoTurns: spreadFirst * percentOfBasalTurn(720) / 100 },
  };
}

// A and B together. Both lie in the cochlear view and cross at the modiolar axis, B at right angles to A. These limits
// are VEAcom's own, not published ones: they catch a B drawn on another plane or past A, not a reader's spread.
/** B lies on A's plane when the planes they were drawn on are within this angle of each other... */
const SAME_PLANE_DEGREES = 2;
/** ...and B's points lie within this distance of A's plane (half the 1 mm slab of the cochlear view), mm. */
export const SAME_PLANE_MM = 0.5;
/** B more than this far from right angles to A is said beside the numbers, degrees. */
const SQUARE_DEGREES = 10;
/** How far past either end of a line the two may cross and still count as crossing, mm. */
const CROSS_MM = 0.25;

/** A drawn line: its two points (patient mm) and the normal of the plane it was drawn on. */
interface CochleaLine { points: readonly [Vec3, Vec3]; normal: Vec3 }
export type CochleaCaution = 'square' | 'cross';
/** A and B as a pair: the angle between them (0° to 90°) and what limits the estimate, or why they are no pair. */
type CochleaPair = { angle: number; cautions: CochleaCaution[] } | { unavailable: 'plane' };

/** Whether B lies on A's plane, how square it is to A, and whether the two cross. */
export function pairCochlea(a: CochleaLine, b: CochleaLine): CochleaPair {
  const unit = (vector: Vec3) => { const size = length(vector); return size > 1e-12 ? scale(vector, 1 / size) : null; };
  const normal = unit(a.normal), other = unit(b.normal), alongA = unit(sub(a.points[1], a.points[0])), alongB = unit(sub(b.points[1], b.points[0]));
  if (!normal || !other || !alongA || !alongB) return { unavailable: 'plane' };
  const tilt = Math.acos(Math.min(1, Math.abs(dot(normal, other)))) * 180 / Math.PI;
  const off = Math.max(...b.points.map(point => Math.abs(dot(sub(point, a.points[0]), normal))));
  if (tilt > SAME_PLANE_DEGREES || off > SAME_PLANE_MM) return { unavailable: 'plane' };
  const angle = Math.acos(Math.min(1, Math.abs(dot(alongA, alongB)))) * 180 / Math.PI;
  const cautions: CochleaCaution[] = [];
  if (Math.abs(90 - angle) > SQUARE_DEGREES) cautions.push('square');
  // Where the two lines meet in A's plane, as distances along each from its first point.
  const across = cross(normal, alongA), lengthA = length(sub(a.points[1], a.points[0])), lengthB = length(sub(b.points[1], b.points[0]));
  const start = sub(b.points[0], a.points[0]), step = dot(alongB, across);
  const crosses = Math.abs(step) > 1e-9 && (() => {
    const onB = -dot(start, across) / step, onA = dot(start, alongA) + onB * dot(alongB, alongA);
    return onA >= -CROSS_MM && onA <= lengthA + CROSS_MM && onB >= -CROSS_MM && onB <= lengthB + CROSS_MM;
  })();
  if (!crosses) cautions.push('cross');
  return { angle, cautions };
}
