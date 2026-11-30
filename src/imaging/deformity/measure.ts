// Frontal-plane alignment of one leg from its landmarks (Paley, Principles of Deformity Correction, ch. 1): the
// mechanical and anatomic axes, the joint orientation angles, the joint line convergence angle, the hip–knee–ankle
// angle and the mechanical axis deviation, with the femoral, tibial and limb lengths. Pure float64, no DOM: the
// unit tests check it against hand-computed values and tools/check-deformity-plan.cjs against the synthetic film.
//
// Landmarks come in image pixels (x right, y down). Every length and angle is computed in the plane of the film in
// millimetres, each pixel `mmPerPixel` wide and high, so pixels need not be square. Without a calibration the plane
// is in pixels: angles then assume square pixels, which is said beside them, and lengths are in px.
import { CONTOUR_MINIMUM, type LandmarkName, PAIRS } from './landmarks';
import { NORMALS, type ValueKey, verdict, type Verdict } from './normals';
import { acrossAxis, add, angleBetween, along, cross, dot, fitCircle, intersect, length, midpoint, offsetFrom, type Point, scale, signedAngle, sub, unit } from './plane';

export type Side = 'R' | 'L';
export type Landmarks = Partial<Record<LandmarkName, readonly Point[]>>;
export type KneeCentreConvention = 'two_point' | 'plateau_midpoint' | 'intercondylar_notch_top';

export interface LegInput {
  side: Side;
  points: Landmarks;
  /** Millimetres per pixel along x and y, or null in pixels only. */
  mmPerPixel: readonly [number, number] | null;
  /** The leg's lateral side as a direction on the image, in pixels, or null when the film does not say which side of
   * the image is the patient's right. */
  lateral: Point | null;
  /** Optional symmetric outward extension of the tibial plateau span for WBL % only (fraction of detected span, default 0). */
  plateauRimExtensionSpanRatio?: number;
  /** Knee-centre convention for mechanical axes and HKA (default `'two_point'`: femoral axis to notch top, tibial axis from plateau midpoint). */
  kneeCentreConvention?: KneeCentreConvention;
}

/** Why a value is not given: landmarks not placed, a pair placed on one point (no line), or a reason. */
export type Missing = { landmarks: LandmarkName[] } | { together: LandmarkName[] } | { reason: 'side' | 'axis' | 'parallel' | 'calibration' };

export interface Value {
  key: ValueKey | 'WBL' | 'femurLength' | 'tibiaLength' | 'limbLength';
  value: number | null;
  unit: '°' | 'mm' | 'px' | '%';
  missing?: Missing;
  verdict?: Verdict;
}

/** What one leg's landmarks construct, in image pixels for drawing, and its values. */
export interface Leg {
  hip: { centre: Point; radius: number; residual: number } | null;
  knee: Point | null;
  /** Proximal tibial mechanical-axis origin in image pixels (plateau midpoint under two-point / plateau-midpoint, falling back to `knee` without plateau points). */
  tibialKnee: Point | null;
  ankle: Point | null; trochanter: Point | null;
  femoralLine: [Point, Point] | null; tibialLine: [Point, Point] | null; plafondLine: [Point, Point] | null;
  femoralShaft: [Point, Point] | null; tibialShaft: [Point, Point] | null;
  /** Where the hip–ankle line passes the knee: the foot of the perpendicular from the tibial knee centre. */
  madFoot: Point | null;
  /** Where the hip–ankle line crosses the plateau line. */
  wblPoint: Point | null;
  /** Distance between the femoral and tibial joint midpoints across the leg, in millimetres. */
  jointOffsetMm: number | Missing;
  values: Record<Value['key'], Value>;
  /** Medial and lateral points placed on the wrong sides of the leg, and a femoral head that is not round. */
  swapped: LandmarkName[];
  /** Pairs placed on one point (within half a pixel), which give no line. */
  together: LandmarkName[];
  headFitPoor: boolean;
  unit: 'mm' | 'px';
}

/** The leg's lateral direction on the image from Patient Orientation, or from the reader's answer to which side of the
 * image the patient's right is on; null when neither is known (the kit then asks). */
export function lateralOnImage(side: Side, orientation: readonly string[] | undefined, patientRight: 'left' | 'right' | undefined): Point | null {
  let right: Point | null = null;
  if (orientation?.length === 2) {
    // The patient's right in LPS is −x: how far each image axis runs towards it.
    const towardsRight = (value: string) => [...value].reduce((sum, letter) => sum + (letter === 'R' ? 1 : letter === 'L' ? -1 : 0), 0) / Math.max(1, value.length);
    right = unit([towardsRight(orientation[0]), towardsRight(orientation[1])]);
  } else if (patientRight) right = [patientRight === 'right' ? 1 : -1, 0];
  if (!right) return null;
  // + 0 turns a −0 into 0.
  return side === 'R' ? [right[0] + 0, right[1] + 0] : [-right[0] + 0, -right[1] + 0];
}

const one = (points: Landmarks, name: LandmarkName): Point | null => points[name]?.[0] ?? null;

/** Minimum separation in pixels required for a medial/lateral pair to define a line. */
const MIN_PAIR_PIXELS = 0.5;

/** Whether two landmarks are both placed and separated by at least half a pixel (matching `measureLeg`'s pair check). */
export function hasUsablePair(
  points: Landmarks,
  medial: LandmarkName,
  lateral: LandmarkName,
  mmPerPixel: readonly [number, number] | null = null,
): boolean {
  const m = one(points, medial), l = one(points, lateral);
  if (!m || !l) return false;
  const [sx, sy] = mmPerPixel ?? [1, 1];
  return Math.hypot((l[0] - m[0]) * sx, (l[1] - m[1]) * sy) >= MIN_PAIR_PIXELS * Math.min(sx, sy);
}

export function measureLeg(input: LegInput): Leg {
  const [sx, sy] = input.mmPerPixel ?? [1, 1];
  const unitName = input.mmPerPixel ? 'mm' : 'px';
  const toPlane = (p: Point): Point => [p[0] * sx, p[1] * sy];
  const toImage = (p: Point): Point => [p[0] / sx, p[1] / sy];
  const at = (name: LandmarkName) => { const p = one(input.points, name); return p ? toPlane(p) : null; };
  const contour = (input.points.femoralHeadContour ?? []).map(toPlane);
  const head = contour.length >= CONTOUR_MINIMUM ? fitCircle(contour) : null;
  const H = head?.centre ?? null, K = at('kneeCentre'), A = at('ankleCentre'), GT = at('greaterTrochanterTip');
  // A pair placed within half a pixel of each other gives no line: its values are not given, and say why.
  const together = new Set<LandmarkName>();
  const pair = (medial: LandmarkName, lateral: LandmarkName) => {
    const m = at(medial), l = at(lateral);
    if (!m || !l) return null;
    if (!hasUsablePair(input.points, medial, lateral, input.mmPerPixel)) { together.add(medial); together.add(lateral); return null; }
    return [m, l] as [Point, Point];
  };
  const condyles = pair('femoralCondyleMedial', 'femoralCondyleLateral'), plateau = pair('tibialPlateauMedial', 'tibialPlateauLateral');
  const plafond = pair('plafondMedial', 'plafondLateral');
  const femoralShaft = pair('femoralShaftProximal', 'femoralShaftDistal'), tibialShaft = pair('tibialShaftProximal', 'tibialShaftDistal');
  const convention: KneeCentreConvention = input.kneeCentreConvention ?? 'two_point';
  const plateauMid = plateau ? midpoint(plateau[0], plateau[1]) : null;
  const Kf = convention === 'plateau_midpoint' ? (plateauMid ?? K) : K;
  const Kt = convention === 'intercondylar_notch_top' ? K : (plateauMid ?? K);
  // The leg runs distally from the hip to the ankle; its lateral side is the film's, kept square to that.
  const distal = H && A ? unit(sub(A, H)) : Kt && A ? unit(sub(A, Kt)) : H && Kf ? unit(sub(Kf, H)) : null;
  const imageLateral = input.lateral ? unit(toPlane(input.lateral)) : null;
  const lateral = imageLateral && distal ? acrossAxis(distal, imageLateral) : null;
  const lateralMissing: Missing = !imageLateral ? { reason: 'side' } : !distal ? { reason: 'axis' } : { reason: 'parallel' };
  /** A joint line as a direction pointing lateral. */
  const lateralWards = (line: [Point, Point] | null, towards = lateral) => {
    if (!line || !towards) return null;
    const d = sub(line[1], line[0]);
    return dot(d, towards) >= 0 ? d : scale(d, -1);
  };
  const needs = (...names: Array<[LandmarkName, unknown]>): Missing | undefined => {
    const absent = names.filter(([, value]) => value === null || value === undefined).map(([name]) => name);
    const unplaced = absent.filter(name => !together.has(name));
    return unplaced.length ? { landmarks: unplaced } : absent.length ? { together: absent } : undefined;
  };
  const values = {} as Record<Value['key'], Value>;
  const angle = (key: ValueKey, landmarks: Missing | undefined, compute: () => number | null, direction: Missing | null = lateral ? null : lateralMissing) => {
    const missing = landmarks ?? direction;
    const value = missing ? null : compute();
    values[key] = { key, value, unit: '°', ...(missing ? { missing } : value === null ? { missing: { reason: 'parallel' } } : {}),
      ...(value !== null ? { verdict: verdict(key, value) } : {}) };
  };
  const femurAxis = H && Kf ? sub(H, Kf) : null; // pointing proximally
  const femDistal = H && Kf ? sub(Kf, H) : null; // pointing distally
  const tibiaAxis = Kt && A ? sub(A, Kt) : null; // pointing distally
  const shaftAxis = femoralShaft && unit(sub(femoralShaft[0], femoralShaft[1]));
  const shaftLateral = shaftAxis && imageLateral ? acrossAxis(shaftAxis, imageLateral) : null;
  angle('mLPFA', needs(['femoralHeadContour', H], ['kneeCentre', Kf], ['greaterTrochanterTip', GT]), () => femDistal && GT && H ? angleBetween(femDistal, sub(GT, H)) : null, null);
  angle('mLDFA', needs(['femoralHeadContour', H], ['kneeCentre', Kf], ['femoralCondyleMedial', condyles], ['femoralCondyleLateral', condyles]), () => {
    const dir = lateralWards(condyles);
    return femurAxis && dir ? angleBetween(femurAxis, dir) : null;
  });
  angle('aLDFA', needs(['femoralShaftProximal', femoralShaft], ['femoralShaftDistal', femoralShaft], ['femoralCondyleMedial', condyles], ['femoralCondyleLateral', condyles]),
    () => {
      const dir = lateralWards(condyles, shaftLateral);
      return shaftAxis && dir ? angleBetween(shaftAxis, dir) : null;
    }, shaftLateral ? null : { reason: imageLateral ? 'parallel' : 'side' });
  const mptaMissing = needs(
    ...(convention === 'intercondylar_notch_top' ? [['kneeCentre', K] as [LandmarkName, unknown]] : []),
    ['ankleCentre', A], ['tibialPlateauMedial', plateau], ['tibialPlateauLateral', plateau],
  );
  angle('MPTA', mptaMissing, () => {
    const dir = lateralWards(plateau);
    return tibiaAxis && dir ? angleBetween(tibiaAxis, scale(dir, -1)) : null;
  });
  angle('LDTA', needs(['kneeCentre', Kt], ['ankleCentre', A], ['plafondMedial', plafond], ['plafondLateral', plafond]), () => {
    const dir = lateralWards(plafond);
    return tibiaAxis && dir ? angleBetween(scale(tibiaAxis, -1), dir) : null;
  });
  // Positive when the joint lines converge medially: the tibial line turned from the femoral one so that its lateral
  // end lies further from it (Paley).
  const jointLandmarks = ['femoralCondyleMedial', 'femoralCondyleLateral', 'tibialPlateauMedial', 'tibialPlateauLateral'] as const;
  const jointMissing = needs(...jointLandmarks.map((name): [LandmarkName, Point | null] => [name, together.has(name) ? null : one(input.points, name)]));
  angle('JLCA', jointMissing, () => {
    const cDir = lateralWards(condyles), pDir = lateralWards(plateau);
    return cDir && pDir && distal && lateral ? signedAngle(cDir, pDir) * Math.sign(-signedAngle(distal, lateral)) + 0 : null;
  });
  const jointOffsetMm: number | Missing = condyles && plateau && lateral && input.mmPerPixel
    ? Math.abs(dot(sub(midpoint(...plateau), midpoint(...condyles)), lateral))
    : jointMissing ?? (input.mmPerPixel ? lateralMissing : { reason: 'calibration' });
  angle('AMA', needs(['femoralHeadContour', H], ['kneeCentre', Kf], ['femoralShaftProximal', femoralShaft], ['femoralShaftDistal', femoralShaft]),
    () => {
      const a = femurAxis && femoralShaft ? angleBetween(femurAxis, sub(femoralShaft[0], femoralShaft[1])) : null;
      return a === null ? null : Math.min(a, 180 - a);
    }, null);
  // The tibial knee centre's distance from the hip–ankle line, positive when the line passes medial to it (varus).
  const madMissing = needs(['femoralHeadContour', H], ['kneeCentre', Kt], ['ankleCentre', A]);
  const mad = !madMissing && H && Kt && A && lateral ? offsetFrom(Kt, H, sub(A, H), lateral) : null;
  values.MAD = { key: 'MAD', value: mad, unit: unitName, ...(madMissing ? { missing: madMissing } : !lateral ? { missing: lateralMissing } : {}),
    ...(mad !== null && unitName === 'mm' ? { verdict: verdict('MAD', mad) } : {}) };
  // HKA: exact signed angle between the femoral (H -> Kf) and tibial (Kt -> A) mechanical axes, positive for varus.
  const hkaMissing = needs(['femoralHeadContour', H], ['kneeCentre', Kf && Kt ? Kf : null], ['ankleCentre', A]);
  angle('HKA', hkaMissing, () => {
    if (!femDistal || !tibiaAxis || !lateral || !unit(femDistal) || !unit(tibiaAxis)) return null;
    const sign = Math.sign(cross(lateral, femDistal));
    return sign === 0 ? null : signedAngle(femDistal, tibiaAxis) * sign + 0;
  });
  // The weight-bearing line's crossing of the plateau, as a share of its width from the medial edge (Fujisawa).
  // `tibialLine` stays on the input landmarks so cut sizing and drawing never depend on the WBL rim-extension rule.
  const wbl = H && A && plateau && lateral ? intersect(H, sub(A, H), plateau[0], sub(plateau[1], plateau[0])) : null;
  const plateauMedial = plateau && lateral ? (dot(sub(plateau[1], plateau[0]), lateral) >= 0 ? plateau[0] : plateau[1]) : null;
  const plateauLateral = plateau && plateauMedial ? (plateauMedial === plateau[0] ? plateau[1] : plateau[0]) : null;
  const rimExt = input.plateauRimExtensionSpanRatio && Number.isFinite(input.plateauRimExtensionSpanRatio) && input.plateauRimExtensionSpanRatio > 0
    ? input.plateauRimExtensionSpanRatio / 2
    : 0;
  const wblMedial = plateauMedial && plateauLateral && rimExt > 0 ? sub(plateauMedial, scale(sub(plateauLateral, plateauMedial), rimExt)) : plateauMedial;
  const wblLateral = plateauMedial && plateauLateral && rimExt > 0 ? add(plateauLateral, scale(sub(plateauLateral, plateauMedial), rimExt)) : plateauLateral;
  const share = wbl && wblMedial && wblLateral ? along(wbl, wblMedial, wblLateral) : null;
  const wblMissing = needs(['femoralHeadContour', H], ['ankleCentre', A], ['tibialPlateauMedial', plateau], ['tibialPlateauLateral', plateau]);
  values.WBL = { key: 'WBL', value: share === null ? null : share * 100, unit: '%', ...(wblMissing ? { missing: wblMissing } : !lateral ? { missing: lateralMissing } : {}) };
  const span = (key: 'femurLength' | 'tibiaLength' | 'limbLength', a: Point | null, b: Point | null, missing: Missing | undefined) => {
    values[key] = { key, value: a && b ? length(sub(b, a)) : null, unit: unitName, ...(missing ? { missing } : {}) };
  };
  span('femurLength', H, Kf, needs(['femoralHeadContour', H], ['kneeCentre', Kf]));
  span('tibiaLength', Kt, A, needs(['kneeCentre', Kt], ['ankleCentre', A]));
  span('limbLength', H, A, needs(['femoralHeadContour', H], ['ankleCentre', A]));
  const foot = H && Kt && A ? (() => { const d = unit(sub(A, H)); return d ? add(H, scale(d, dot(sub(Kt, H), d))) : null; })() : null;
  const swapped = lateral ? PAIRS.flatMap(([medial, lateralName]) => {
    const m = at(medial), l = at(lateralName);
    return m && l && dot(sub(l, m), lateral) < 0 ? [medial, lateralName] : [];
  }) : [];
  const image = (p: Point | null) => p ? toImage(p) : null;
  const line = (l: [Point, Point] | null): [Point, Point] | null => l ? [toImage(l[0]), toImage(l[1])] : null;
  return {
    hip: head ? { centre: toImage(head.centre), radius: head.radius, residual: head.residual } : null,
    knee: image(Kf), tibialKnee: image(Kt), ankle: image(A), trochanter: image(GT), femoralLine: line(condyles), tibialLine: line(plateau), plafondLine: line(plafond),
    femoralShaft: line(femoralShaft), tibialShaft: line(tibialShaft), madFoot: image(foot), wblPoint: image(wbl), jointOffsetMm, values, swapped, together: [...together],
    headFitPoor: Boolean(head && head.residual > 0.02 * head.radius), unit: unitName,
  };
}

/** The plane coordinates (mm, or px without calibration) of an image point. */
export function toPlane(p: Point, mmPerPixel: readonly [number, number] | null): Point {
  return mmPerPixel ? [p[0] * mmPerPixel[0], p[1] * mmPerPixel[1]] : p;
}
export function toImage(p: Point, mmPerPixel: readonly [number, number] | null): Point {
  return mmPerPixel ? [p[0] / mmPerPixel[0], p[1] / mmPerPixel[1]] : p;
}
export { midpoint };
export const NORMAL_KEYS = Object.keys(NORMALS) as ValueKey[];
