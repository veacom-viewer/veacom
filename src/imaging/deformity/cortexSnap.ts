// Film-intensity cortex snapping for the automatic tibial osteotomy cut (HTO).
// Starting from the ratio-placed medial opening end and lateral hinge, samples a ±2 mm brightness band across the bone,
// smooths with a 0.5 mm Gaussian, and takes the outer cortex as the first local peak of the 1.5 mm outward brightness
// fall reaching half the window's maximum fall. Keeps a snap only within its guard (10 mm medial open end, 8 mm
// lateral hinge-side cortex); otherwise the ratio default stands. Pure float64 math, no DOM or Node dependencies.
import { DEFAULT_AUTOPLAN_RULES, type AutoPlanRules } from './autoplanRules';
import { toImage, toPlane } from './measure';
import { acrossAxis, add, distance, midpoint, type Point, scale, sub, unit } from './plane';

export const CORTEX_SNAP = {
  stepMm: 0.15,
  winMm: 1.5,
  bandMm: 2.0,
  bandSamples: 9,
  gaussianSigmaMm: 0.5,
  tau: 0.5,
  openInMm: 10.0,
  openOutMm: 14.0,
  openGuardMm: 10.0,
  hingeInMm: 4.0,
  hingeOutMm: 18.0,
  hingeGuardMm: 8.0,
} as const;

export interface TibialCortexSnap {
  /** Medial tibial cortex point at the medial cut level, in image pixels. */
  medial: Point;
  /** Outer lateral tibial cortex point at the hinge level, in image pixels (hinge sits inset inside this cortex). */
  lateral: Point;
  /** True when the film snap replaced the ratio default at the medial wedge end. */
  snappedMedial: boolean;
  /** True when the film snap replaced the ratio default at the lateral hinge-side cortex. */
  snappedLateral: boolean;
}

export interface TibialCortexSnapInput {
  pixels: ArrayLike<number>;
  columns: number;
  rows: number;
  mmPerPixel: readonly [number, number];
  /** True for MONOCHROME1 films where bone is dark and soft tissue is bright. */
  invert?: boolean;
  plateauMedial: Point;
  plateauLateral: Point;
  ankle: Point;
  /** Optional explicit proximal tibial axis origin (defaults to the plateau midpoint). */
  tibialKnee?: Point;
  /** Leg lateral direction in image pixels. */
  lateral: Point;
  rules?: AutoPlanRules;
}

function bilinear(pixels: ArrayLike<number>, columns: number, rows: number, x: number, y: number, invert: boolean): number {
  if (columns < 2 || rows < 2 || !(x >= 0 && x <= columns - 1 && y >= 0 && y <= rows - 1)) return NaN;
  const xc = Math.min(Math.max(x, 0), columns - 1.001);
  const yc = Math.min(Math.max(y, 0), rows - 1.001);
  const x0 = Math.floor(xc);
  const y0 = Math.floor(yc);
  const fx = xc - x0;
  const fy = yc - y0;
  const r0 = y0 * columns;
  const r1 = (y0 + 1) * columns;
  const v = pixels[r0 + x0] * (1 - fx) * (1 - fy)
    + pixels[r0 + x0 + 1] * fx * (1 - fy)
    + pixels[r1 + x0] * (1 - fx) * fy
    + pixels[r1 + x0 + 1] * fx * fy;
  if (!Number.isFinite(v)) return NaN;
  return invert ? -v : v;
}

function nanMedian(values: Float64Array): number {
  const finite: number[] = [];
  for (let i = 0; i < values.length; i++) {
    if (Number.isFinite(values[i])) finite.push(values[i]);
  }
  if (!finite.length) return NaN;
  finite.sort((a, b) => a - b);
  const mid = finite.length >> 1;
  return finite.length % 2 === 1 ? finite[mid] : 0.5 * (finite[mid - 1] + finite[mid]);
}

function gaussianSmooth(values: Float64Array, sigma: number): Float64Array | null {
  const med = nanMedian(values);
  if (!Number.isFinite(med)) return null;
  const radius = Math.ceil(3 * sigma);
  const kernel = new Float64Array(2 * radius + 1);
  let kSum = 0;
  for (let i = -radius; i <= radius; i++) {
    const w = Math.exp(-0.5 * (i / sigma) ** 2);
    kernel[i + radius] = w;
    kSum += w;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= kSum;
  const len = values.length;
  const filled = new Float64Array(len);
  for (let i = 0; i < len; i++) filled[i] = Number.isFinite(values[i]) ? values[i] : med;
  const out = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    let sum = 0;
    for (let k = -radius; k <= radius; k++) {
      const idx = Math.min(len - 1, Math.max(0, i + k));
      sum += filled[idx] * kernel[k + radius];
    }
    out[i] = sum;
  }
  return out;
}

/**
 * Finds the outer bone cortex position (mm across the tibial axis, positive lateral) at height `yMm` below `midImg`,
 * searching `lengthMm` from `xFromMm` in `direction` (+1 lateral, -1 medial). Returns null when no brightness fall is found.
 */
export function snapEdge(
  pixels: ArrayLike<number>,
  columns: number,
  rows: number,
  midImg: Point,
  axisPlane: Point,
  lateralPlane: Point,
  mmPerPixel: readonly [number, number],
  yMm: number,
  xFromMm: number,
  direction: 1 | -1,
  lengthMm: number,
  invert = false,
): number | null {
  const [sx, sy] = mmPerPixel;
  if (!(sx > 0 && sy > 0) || !Number.isFinite(sx) || !Number.isFinite(sy)) return null;
  const { stepMm, winMm, bandMm, bandSamples, gaussianSigmaMm, tau } = CORTEX_SNAP;
  const count = Math.floor((lengthMm + 1e-9) / stepMm) + 1;
  const winN = Math.round(winMm / stepMm);
  if (count <= 2 * winN + 1) return null;

  const xs = new Float64Array(count);
  const raw = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    const x = xFromMm + direction * i * stepMm;
    xs[i] = x;
    let sum = 0;
    let finite = 0;
    for (let b = 0; b < bandSamples; b++) {
      const t = -bandMm + (2 * bandMm * b) / (bandSamples - 1);
      const px = midImg[0] + (x * lateralPlane[0] + (yMm + t) * axisPlane[0]) / sx;
      const py = midImg[1] + (x * lateralPlane[1] + (yMm + t) * axisPlane[1]) / sy;
      const v = bilinear(pixels, columns, rows, px, py, invert);
      if (Number.isFinite(v)) {
        sum += v;
        finite += 1;
      }
    }
    raw[i] = finite > 0 ? sum / finite : NaN;
  }

  const prof = gaussianSmooth(raw, gaussianSigmaMm / stepMm);
  if (!prof) return null;
  const prefix = new Float64Array(count + 1);
  for (let i = 0; i < count; i++) prefix[i + 1] = prefix[i] + prof[i];

  const fallLen = count - 2 * winN;
  const fall = new Float64Array(fallLen);
  let top = -Infinity;
  let topIdx = 0;
  for (let j = 0; j < fallLen; j++) {
    const idx = winN + j;
    const value = (prefix[idx] - prefix[idx - winN]) / winN - (prefix[idx + winN] - prefix[idx]) / winN;
    fall[j] = value;
    if (value > top) {
      top = value;
      topIdx = j;
    }
  }
  if (!(top > 0)) return null;

  for (let j = 1; j < fallLen - 1; j++) {
    if (fall[j] >= tau * top && fall[j] >= fall[j - 1] && fall[j] >= fall[j + 1]) {
      return xs[winN + j];
    }
  }
  return xs[winN + topIdx];
}

/**
 * Snaps both ends of the automatic tibial osteotomy cut (medial opening cortex and outer lateral hinge-side cortex)
 * to the bone edges on the film, keeping the ratio default whenever an edge is missing or beyond its guard.
 */
export function snapTibialCutCortices(input: TibialCortexSnapInput): TibialCortexSnap | null {
  const { pixels, columns, rows, mmPerPixel: mm, invert = false, rules = DEFAULT_AUTOPLAN_RULES } = input;
  if (columns < 2 || rows < 2 || pixels.length < columns * rows) return null;
  if (!(mm[0] > 0 && mm[1] > 0 && Number.isFinite(mm[0]) && Number.isFinite(mm[1]))) return null;
  if (!input.plateauMedial.every(Number.isFinite) || !input.plateauLateral.every(Number.isFinite)
    || !input.ankle.every(Number.isFinite) || !input.lateral.every(Number.isFinite)) return null;

  const p0 = toPlane(input.plateauMedial, mm);
  const p1 = toPlane(input.plateauLateral, mm);
  const plateauMid = midpoint(p0, p1);
  const jointWidth = distance(p0, p1);
  const topPlane = input.tibialKnee && input.tibialKnee.every(Number.isFinite) ? toPlane(input.tibialKnee, mm) : plateauMid;
  const anklePlane = toPlane(input.ankle, mm);
  const boneLen = distance(topPlane, anklePlane);
  const axis = unit(sub(anklePlane, topPlane));
  const imageLat = unit(toPlane(input.lateral, mm));
  if (!axis || !imageLat || !(boneLen > 1e-6) || !(jointWidth > 1e-6)) return null;
  const lateralPlane = acrossAxis(axis, imageLat);
  if (!lateralPlane) return null;

  const openSpan = jointWidth * rules.tibiaOpenSpanRatio;
  const hingeOuterSpan = jointWidth * rules.tibiaHingeSpanRatio;
  const hingeInset = Math.min(rules.hingeInsetMm, hingeOuterSpan * rules.hingeInsetMaxRatio);
  const yOpen = Math.min(rules.tibiaMedialDropMm, boneLen * rules.cortexDropMaxBoneRatio);
  const yHinge = Math.min(rules.tibiaLateralDropMm, boneLen * rules.tibiaHingeDropMaxBoneRatio);

  const xOpenDefault = -openSpan;
  const xHingeDefault = hingeOuterSpan - hingeInset;
  const xFarDefault = hingeOuterSpan;

  const midImg = toImage(plateauMid, mm);
  const sOpen = snapEdge(
    pixels, columns, rows, midImg, axis, lateralPlane, mm,
    yOpen, xOpenDefault + CORTEX_SNAP.openInMm, -1,
    CORTEX_SNAP.openInMm + CORTEX_SNAP.openOutMm, invert,
  );
  const sFar = snapEdge(
    pixels, columns, rows, midImg, axis, lateralPlane, mm,
    yHinge, xHingeDefault - CORTEX_SNAP.hingeInMm, 1,
    CORTEX_SNAP.hingeInMm + CORTEX_SNAP.hingeOutMm, invert,
  );

  const snappedMedial = sOpen !== null && Math.abs(sOpen - xOpenDefault) <= CORTEX_SNAP.openGuardMm;
  const snappedLateral = sFar !== null && Math.abs(sFar - xFarDefault) <= CORTEX_SNAP.hingeGuardMm;
  const xOpen = snappedMedial ? sOpen : xOpenDefault;
  const xFar = snappedLateral ? sFar : xFarDefault;

  const medialPlane = add(add(plateauMid, scale(lateralPlane, xOpen)), scale(axis, yOpen));
  const lateralPlanePt = add(add(plateauMid, scale(lateralPlane, xFar)), scale(axis, yHinge));
  return {
    medial: toImage(medialPlane, mm),
    lateral: toImage(lateralPlanePt, mm),
    snappedMedial,
    snappedLateral,
  };
}
