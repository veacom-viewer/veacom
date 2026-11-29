// Film-intensity cortex snapping for the automatic tibial osteotomy cut (HTO).
// Medial opening end: samples a ±2 mm brightness band across the bone, smooths with a 0.5 mm Gaussian, and takes the
// outer cortex as the first local peak of the 1.5 mm outward brightness fall reaching half the window's maximum fall.
// Lateral hinge side: tracks a continuous inward-tapering 2D contour from just below the lateral plateau to the lateral
// tibial shaft cortex by dynamic programming, using saturating outward fall, tibial-axis connectedness and a soft-tissue
// skin-to-air cliff mask so the contour follows the lateral tibia rather than jumping onto the fibular head or skin.
// Keeps a snap only within its guard (10 mm medial open end, 14 mm lateral hinge-side cortex); otherwise the ratio
// default stands. Pure float64 math, no DOM or Node dependencies.
import { DEFAULT_AUTOPLAN_RULES, type AutoPlanRules } from './autoplanRules';
import { toImage, toPlane } from './measure';
import { acrossAxis, add, distance, dot, midpoint, type Point, scale, sub, unit } from './plane';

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
  hingeGuardMm: 14.0,
} as const;

export const LATERAL_CONTOUR = {
  dyMm: 1.5,
  dxMm: 0.5,
  bandOffsetsMm: [-0.75, 0.0, 0.75] as const,
  gaussianSigmaMm: 0.5,
  winMm: 1.5,
  inMm: 1.5,
  outMm: 3.0,
  skinOutMm: 2.0,
  skinPadMm: 3.0,
  yStartBelowPlateauMm: 3.0,
  yStartAboveHingeMm: 4.0,
  yEndMaxMm: 46.0,
  yEndMinBelowHingeMm: 20.0,
  yEndBoneRatio: 0.13,
  xMinMm: 9.0,
  xMinJointRatio: 0.20,
  xMaxExtraMm: 22.0,
  xMaxJointRatio: 1.35,
  xSampleStartMm: -2.0,
  xSamplePadMm: 5.5,
  coreEndMinMm: 10.0,
  coreEndJointRatio: 0.30,
  startMinJointRatio: 0.45,
  endMaxJointRatio: 0.52,
  endMinExtraMm: 4.0,
  contrastFloor: 1e-6,
  fallHalfSatRatio: 0.12,
  connFloor: 0.35,
  connSpan: 0.30,
  outDropWeight: 0.35,
  skinInsideMax: 0.55,
  skinPadInsideMax: 0.70,
  skinOutsideMax: 0.20,
  skinMinDrop: 0.05,
  rimDepthMm: 8.0,
  maxInStepMm: 5.0,
  maxOutStepMm: 0.5,
  rimMaxOutStepMm: 1.0,
  freeInStepMm: 0.75,
  inStepPenalty: 0.05,
  outStepPenalty: 2.5,
  rimOutStepPenalty: 0.25,
  minMeanScore: 0.05,
  maxGridRows: 256,
  maxGridColumns: 2048,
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

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function nanPercentileSlice(values: Float64Array, start: number, end: number, q: number): number {
  const finite: number[] = [];
  for (let i = start; i < end; i++) {
    const v = values[i];
    if (Number.isFinite(v)) finite.push(v);
  }
  if (!finite.length) return NaN;
  finite.sort((a, b) => a - b);
  const pos = q * (finite.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return finite[lo] + (finite[hi] - finite[lo]) * (pos - lo);
}

function nanMedian(values: Float64Array): number {
  return nanPercentileSlice(values, 0, values.length, 0.5);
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
 * Tracks the outer lateral tibial cortex from just below the lateral plateau down to the proximal lateral shaft by 2D
 * dynamic programming, returning the cortex offset (mm lateral of `midImg`) interpolated at `yHingeMm`, or null when
 * no connected tibial cortex signal is present or the geometry/bounds are invalid. Affine-invariant in brightness
 * while bone-to-soft-tissue contrast stays above `contrastFloor` (below that floor the tracker abstains), and exact
 * under MONOCHROME1 inversion.
 */
export function snapLateralTibialCortex(
  pixels: ArrayLike<number>,
  columns: number,
  rows: number,
  midImg: Point,
  axisPlane: Point,
  lateralPlane: Point,
  mmPerPixel: readonly [number, number],
  yPlateauLateralMm: number,
  yHingeMm: number,
  jointWidthMm: number,
  boneLenMm: number,
  xFarDefaultMm: number,
  invert = false,
): number | null {
  const [sx, sy] = mmPerPixel;
  if (columns < 2 || rows < 2 || pixels.length < columns * rows) return null;
  if (!(sx > 0 && sy > 0 && Number.isFinite(sx) && Number.isFinite(sy))) return null;
  if (!Number.isFinite(yPlateauLateralMm) || !Number.isFinite(yHingeMm)
    || !(jointWidthMm > 0 && Number.isFinite(jointWidthMm))
    || !(boneLenMm > 0 && Number.isFinite(boneLenMm))
    || !Number.isFinite(xFarDefaultMm)) return null;

  const cfg = LATERAL_CONTOUR;
  const dy = cfg.dyMm;
  const dx = cfg.dxMm;
  const yStart = Math.min(yPlateauLateralMm + cfg.yStartBelowPlateauMm, yHingeMm - cfg.yStartAboveHingeMm);
  const yEnd = Math.min(cfg.yEndMaxMm, Math.max(yHingeMm + cfg.yEndMinBelowHingeMm, boneLenMm * cfg.yEndBoneRatio));
  const ny = Math.floor((yEnd - yStart + 1e-6) / dy) + 1;
  if (!Number.isFinite(ny) || ny < 2 || ny > cfg.maxGridRows) return null;

  const xMin = Math.max(cfg.xMinMm, cfg.xMinJointRatio * jointWidthMm);
  const xMax = Math.max(xFarDefaultMm + cfg.xMaxExtraMm, cfg.xMaxJointRatio * jointWidthMm);
  const xSampleStart = cfg.xSampleStartMm;
  const winN = Math.round(cfg.winMm / dx);
  const inN = Math.round(cfg.inMm / dx);
  const outN = Math.round(cfg.outMm / dx);
  const out2N = Math.round(cfg.skinOutMm / dx);
  const padN = Math.round(cfg.skinPadMm / dx);

  const nFull = Math.floor((xMax + cfg.xSamplePadMm - xSampleStart + 1e-6) / dx) + 1;
  const i0 = Math.round((xMin - xSampleStart) / dx);
  const i1 = Math.round((xMax - xSampleStart) / dx) + 1;
  const nx = i1 - i0;
  if (!Number.isFinite(nFull) || !Number.isFinite(nx)
    || i0 < winN || i1 + winN > nFull || nx < 2 || nFull > cfg.maxGridColumns) return null;

  const ys = new Float64Array(ny);
  for (let r = 0; r < ny; r++) ys[r] = yStart + r * dy;

  const iZero = Math.round((0.0 - xSampleStart) / dx);
  const iCoreEnd = Math.min(
    nFull,
    Math.max(iZero + 2, Math.round((Math.max(cfg.coreEndMinMm, cfg.coreEndJointRatio * jointWidthMm) - xSampleStart) / dx)),
  );

  const xsFull = new Float64Array(nFull);
  for (let k = 0; k < nFull; k++) xsFull[k] = xSampleStart + k * dx;
  const xsGrid = new Float64Array(nx);
  for (let j = 0; j < nx; j++) xsGrid[j] = xsFull[i0 + j];

  const falls = new Float64Array(ny * nx);
  const profs: (Float64Array | null)[] = new Array(ny).fill(null);
  const iBone = new Float64Array(ny);
  const iSoft = new Float64Array(ny);
  const iAir = new Float64Array(ny);
  const validRow = new Uint8Array(ny);
  const raw = new Float64Array(nFull);
  const prefix = new Float64Array(nFull + 1);
  const rowContrasts: number[] = [];

  for (let r = 0; r < ny; r++) {
    const yy = ys[r];
    let anyFinite = false;
    for (let k = 0; k < nFull; k++) {
      const x = xsFull[k];
      let sum = 0;
      let finite = 0;
      for (let b = 0; b < cfg.bandOffsetsMm.length; b++) {
        const t = cfg.bandOffsetsMm[b];
        const px = midImg[0] + (x * lateralPlane[0] + (yy + t) * axisPlane[0]) / sx;
        const py = midImg[1] + (x * lateralPlane[1] + (yy + t) * axisPlane[1]) / sy;
        const v = bilinear(pixels, columns, rows, px, py, invert);
        if (Number.isFinite(v)) {
          sum += v;
          finite += 1;
        }
      }
      if (finite > 0) {
        raw[k] = sum / finite;
        anyFinite = true;
      } else {
        raw[k] = NaN;
      }
    }
    if (!anyFinite) continue;
    const prof = gaussianSmooth(raw, cfg.gaussianSigmaMm / dx);
    if (!prof) continue;
    validRow[r] = 1;
    profs[r] = prof;
    const bone = nanPercentileSlice(prof, iZero, iCoreEnd, 0.75);
    const soft = nanPercentileSlice(prof, i0, nFull, 0.15);
    const air = nanPercentileSlice(prof, i0, nFull, 0.05);
    iBone[r] = bone;
    iSoft[r] = soft;
    iAir[r] = air;
    rowContrasts.push(Math.max(0, bone - soft));

    prefix[0] = 0;
    for (let k = 0; k < nFull; k++) prefix[k + 1] = prefix[k] + prof[k];
    const rowOff = r * nx;
    for (let j = 0; j < nx; j++) {
      const idx = i0 + j;
      falls[rowOff + j] = (prefix[idx] - prefix[idx - winN]) / winN - (prefix[idx + winN] - prefix[idx]) / winN;
    }
  }

  if (!rowContrasts.length) return null;
  const rH = Math.min(ny - 2, Math.max(0, Math.floor((yHingeMm - yStart) / dy)));
  if (!validRow[rH] && !validRow[rH + 1]) return null;

  rowContrasts.sort((a, b) => a - b);
  const midC = rowContrasts.length >> 1;
  const contrast = rowContrasts.length % 2 === 1
    ? rowContrasts[midC]
    : 0.5 * (rowContrasts[midC - 1] + rowContrasts[midC]);
  if (!(contrast > cfg.contrastFloor)) return null;
  const f0 = cfg.fallHalfSatRatio * contrast;

  const score = new Float64Array(ny * nx);
  const masked = new Uint8Array(ny * nx);
  const xCliff = new Float64Array(ny);
  xCliff.fill(xMax + 10.0);
  const cmin = new Float64Array(nFull - iZero);

  for (let r = 0; r < ny; r++) {
    const prof = profs[r];
    if (!validRow[r] || !prof) continue;
    const bone = iBone[r];
    const soft = iSoft[r];
    const air = iAir[r];
    const rowC = Math.max(cfg.contrastFloor, bone - soft);
    const airC = Math.max(cfg.contrastFloor, bone - air);

    prefix[0] = 0;
    for (let k = 0; k < nFull; k++) prefix[k + 1] = prefix[k] + prof[k];

    let runMin = prof[iZero];
    cmin[0] = runMin;
    for (let m = 1; m < cmin.length; m++) {
      const v = prof[iZero + m];
      if (v < runMin) runMin = v;
      cmin[m] = runMin;
    }

    // Locate the first soft-tissue-to-air cliff whose inward shoulder (skinPadMm inside) is not solid bone.
    let cliff = xMax + 10.0;
    for (let j = 0; j < nx; j++) {
      const idx = i0 + j;
      const iIn = (prefix[idx] - prefix[idx - inN]) / inN;
      const e2 = Math.min(nFull, idx + out2N);
      const iOut2 = (prefix[e2] - prefix[idx]) / Math.max(1, e2 - idx);
      const finAir = (iIn - air) / airC;
      const foutAir = (iOut2 - air) / airC;
      const padAir = (prof[Math.max(0, idx - padN)] - air) / airC;
      if (finAir < cfg.skinInsideMax && padAir < cfg.skinPadInsideMax
        && foutAir < cfg.skinOutsideMax && finAir > foutAir + cfg.skinMinDrop) {
        cliff = xsGrid[j];
        break;
      }
    }
    xCliff[r] = cliff;

    const cliffLimit = cliff - cfg.skinPadMm;
    const rowOff = r * nx;
    for (let j = 0; j < nx; j++) {
      if (xsGrid[j] >= cliffLimit) {
        masked[rowOff + j] = 1;
        continue;
      }
      const idx = i0 + j;
      const iIn = (prefix[idx] - prefix[idx - inN]) / inN;
      const e2 = Math.min(nFull, idx + out2N);
      const iOut2 = (prefix[e2] - prefix[idx]) / Math.max(1, e2 - idx);
      const finAir = (iIn - air) / airC;
      const foutAir = (iOut2 - air) / airC;
      if (finAir < cfg.skinInsideMax && foutAir < cfg.skinOutsideMax) {
        masked[rowOff + j] = 1;
        continue;
      }

      const cminBefore = cmin[Math.max(0, (idx - iZero) - inN)];
      const wConn = clamp01(((cminBefore - soft) / rowC - cfg.connFloor) / cfg.connSpan);
      const e3 = Math.min(nFull, idx + outN);
      const iOut = (prefix[e3] - prefix[idx]) / Math.max(1, e3 - idx);
      const dropBelowBone = clamp01((bone - iOut) / rowC);
      const fPos = Math.max(0, falls[rowOff + j]);
      score[rowOff + j] = wConn * (fPos / (fPos + f0)) * ((1 - cfg.outDropWeight) + cfg.outDropWeight * dropBelowBone);
    }
  }

  const NEG_INF = -1e18;
  const dp = new Float64Array(ny * nx);
  dp.fill(NEG_INF);
  const back = new Int32Array(ny * nx);

  const initMin = cfg.startMinJointRatio * jointWidthMm;
  const initMax = xCliff[0] - cfg.skinPadMm;
  let anyInit = false;
  for (let j = 0; j < nx; j++) {
    if (!masked[j] && xsGrid[j] >= initMin && xsGrid[j] < initMax) {
      dp[j] = score[j];
      anyInit = true;
    }
  }
  if (!anyInit) {
    for (let j = 0; j < nx; j++) {
      if (!masked[j] && xsGrid[j] >= initMin) {
        dp[j] = score[j];
        anyInit = true;
      }
    }
  }
  if (!anyInit) return null;

  const maxInK = Math.round(cfg.maxInStepMm / dx);
  const maxOutK = Math.round(cfg.maxOutStepMm / dx);
  const rimOutK = Math.max(maxOutK, Math.round(cfg.rimMaxOutStepMm / dx));

  for (let r = 1; r < ny; r++) {
    const inRim = (ys[r] - yPlateauLateralMm) < cfg.rimDepthMm;
    const outK = inRim ? rimOutK : maxOutK;
    const curWOut = inRim ? cfg.rimOutStepPenalty : cfg.outStepPenalty;
    const prevOff = (r - 1) * nx;
    const curOff = r * nx;

    for (let j = 0; j < nx; j++) {
      // Masked skin-to-air states remain unreachable (NEG_INF) so the contour cannot bridge across skin.
      if (masked[curOff + j]) continue;
      let bestVal = NEG_INF;
      let bestPrev = 0;
      for (let k = -maxInK; k <= outK; k++) {
        const pj = j - k;
        if (pj < 0 || pj >= nx) continue;
        const prevVal = dp[prevOff + pj];
        if (prevVal <= NEG_INF * 0.5) continue;
        const sm = k * dx;
        let pen = 0;
        if (sm <= 0) {
          const excess = Math.max(0, -sm - cfg.freeInStepMm);
          pen = cfg.inStepPenalty * excess * excess;
        } else {
          pen = curWOut * sm * sm;
        }
        const cand = prevVal - pen;
        if (cand > bestVal) {
          bestVal = cand;
          bestPrev = pj;
        }
      }
      dp[curOff + j] = bestVal > NEG_INF * 0.5 ? score[curOff + j] + bestVal : NEG_INF;
      back[curOff + j] = bestPrev;
    }
  }

  const endMax = Math.max(xMin + cfg.endMinExtraMm, cfg.endMaxJointRatio * jointWidthMm);
  const lastOff = (ny - 1) * nx;
  let bestEnd = NEG_INF;
  let bestJ = -1;
  for (let j = 0; j < nx; j++) {
    if (xsGrid[j] > endMax) break;
    const val = dp[lastOff + j];
    if (val > bestEnd) {
      bestEnd = val;
      bestJ = j;
    }
  }
  if (bestJ < 0 || bestEnd <= NEG_INF * 0.5) return null;

  const pathIdx = new Int32Array(ny);
  pathIdx[ny - 1] = bestJ;
  for (let r = ny - 1; r > 0; r--) {
    bestJ = back[r * nx + bestJ];
    pathIdx[r - 1] = bestJ;
  }

  let scoreSum = 0;
  for (let r = 0; r < ny; r++) scoreSum += score[r * nx + pathIdx[r]];
  if (!(scoreSum / ny > cfg.minMeanScore)) return null;

  let xInterp: number;
  if (yHingeMm <= ys[0]) {
    xInterp = xsGrid[pathIdx[0]];
  } else if (yHingeMm >= ys[ny - 1]) {
    xInterp = xsGrid[pathIdx[ny - 1]];
  } else {
    const t = (yHingeMm - ys[rH]) / (ys[rH + 1] - ys[rH]);
    xInterp = xsGrid[pathIdx[rH]] * (1 - t) + xsGrid[pathIdx[rH + 1]] * t;
  }
  // Subtract half a grid step to place the Haar step response at the exact midpoint between inner and outer windows.
  const xHinge = xInterp - 0.5 * dx;
  const hingePx = midImg[0] + (xHinge * lateralPlane[0] + yHingeMm * axisPlane[0]) / sx;
  const hingePy = midImg[1] + (xHinge * lateralPlane[1] + yHingeMm * axisPlane[1]) / sy;
  if (!(hingePx >= 0 && hingePx <= columns - 1 && hingePy >= 0 && hingePy <= rows - 1)) return null;
  return xHinge;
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
  const yOpen = Math.min(rules.tibiaMedialDropMm, boneLen * rules.cortexDropMaxBoneRatio);
  const yHinge = Math.min(rules.tibiaLateralDropMm, boneLen * rules.tibiaHingeDropMaxBoneRatio);
  const yPlateauLateral = dot(sub(p1, plateauMid), axis);

  const xOpenDefault = -openSpan;
  const xFarDefault = hingeOuterSpan;

  const midImg = toImage(plateauMid, mm);
  const sOpen = snapEdge(
    pixels, columns, rows, midImg, axis, lateralPlane, mm,
    yOpen, xOpenDefault + CORTEX_SNAP.openInMm, -1,
    CORTEX_SNAP.openInMm + CORTEX_SNAP.openOutMm, invert,
  );
  const sFar = snapLateralTibialCortex(
    pixels, columns, rows, midImg, axis, lateralPlane, mm,
    yPlateauLateral, yHinge, jointWidth, boneLen, xFarDefault, invert,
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
