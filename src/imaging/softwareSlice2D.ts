import type { Vec3 } from '../model';
import { displayWindowWidth } from './viewState';

const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const GRAY_RGBA = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  GRAY_RGBA[i] = LITTLE_ENDIAN
    ? (0xff000000 | (i << 16) | (i << 8) | i) >>> 0
    : ((i << 24) | (i << 16) | (i << 8) | 0xff) >>> 0;
}
const BLACK_RGBA = GRAY_RGBA[0];

export interface SoftwareSliceState {
  w: number;
  h: number;
  rgba32: Uint32Array;
  prevLeft: number;
  prevTop: number;
  prevRight: number;
  prevBottom: number;
  sourceKey: string;
  geomKey: string;
  hits: number;
  samples: Float32Array | null;
  sampleLeft: number;
  sampleTop: number;
  sampleWidth: number;
  sampleHeight: number;
}

export interface SoftwareSliceScratch {
  col0: Int32Array;
  col1: Int32Array;
  colF: Float32Array;
}

export interface SoftwareSliceParams {
  pixels: Int16Array | Uint16Array | Uint8Array;
  nx: number;
  ny: number;
  sourceKey: string;
  windowCenter: number;
  windowWidth: number;
  invert: boolean;
  topLeftIndex: Vec3;
  indexRight: Vec3;
  indexDown: Vec3;
  storedPixels: boolean;
  sampleBudget: number;
}

export interface DirtyRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function createSoftwareSliceScratch(): SoftwareSliceScratch {
  return { col0: new Int32Array(0), col1: new Int32Array(0), colF: new Float32Array(0) };
}

export function createSoftwareSliceState(w: number, h: number, rgba32: Uint32Array): SoftwareSliceState {
  rgba32.fill(BLACK_RGBA);
  return {
    w, h, rgba32,
    prevLeft: 0, prevTop: 0, prevRight: w, prevBottom: h,
    sourceKey: '', geomKey: '', hits: 0,
    samples: null, sampleLeft: 0, sampleTop: 0, sampleWidth: 0, sampleHeight: 0,
  };
}

/** Exact integer pixel span `[lo, hi)` whose float32 pixel centres `start + step * (i + 0.5)` lie within `[-0.5, dim - 0.5]`. */
export function axisBounds(start: number, step: number, len: number, dim: number): [number, number] {
  const s = Math.fround(start), d = Math.fround(step), lim = Math.fround(dim - 0.5);
  if (d === 0) return s >= -0.5 && s <= lim ? [0, len] : [0, 0];
  const a = (-0.5 - s) / d - 0.5;
  const b = (lim - s) / d - 0.5;
  let lo = Math.max(0, Math.floor(Math.min(a, b)));
  let hi = Math.min(len, Math.ceil(Math.max(a, b)) + 1);
  if (hi <= lo) return [0, 0];
  while (lo < hi) {
    const p = Math.fround(s + Math.fround(d * Math.fround(lo + 0.5)));
    if (p >= -0.5 && p <= lim) break;
    lo++;
  }
  while (hi > lo) {
    const p = Math.fround(s + Math.fround(d * Math.fround(hi - 0.5)));
    if (p >= -0.5 && p <= lim) break;
    hi--;
  }
  return lo < hi ? [lo, hi] : [0, 0];
}

function ensureColumnScratch(scratch: SoftwareSliceScratch, length: number): void {
  if (scratch.col0.length < length) {
    scratch.col0 = new Int32Array(length);
    scratch.col1 = new Int32Array(length);
    scratch.colF = new Float32Array(length);
  }
}

/** CPU 2D rasterizer for standard integer monochrome source frames on software WebGL renderers. Matches GLSL
 * pixel-centre coordinates, nearest/bilinear sampling, DICOM linear windowing (PS3.3 C.11.2.1.2) and inversion. */
export function rasterizeSoftwareSlice2D(
  state: SoftwareSliceState,
  scratch: SoftwareSliceScratch,
  params: SoftwareSliceParams,
  newBuffer: boolean,
): DirtyRect | null {
  const { w, h, rgba32 } = state;
  const { pixels, nx, ny, sourceKey, windowCenter: wc, invert, topLeftIndex, indexRight, indexDown, storedPixels, sampleBudget } = params;
  const ox = Math.fround(topLeftIndex[0]), oy = Math.fround(topLeftIndex[1]), oz = Math.fround(topLeftIndex[2]);
  const rx = Math.fround(indexRight[0]), ry = Math.fround(indexRight[1]), rz = Math.fround(indexRight[2]);
  const dx = Math.fround(indexDown[0]), dy = Math.fround(indexDown[1]), dz = Math.fround(indexDown[2]);

  const ww = displayWindowWidth(params.windowWidth, undefined);
  const thresholdMode = ww <= 1;
  const threshold = wc - 0.5;
  const hiRgba = invert ? GRAY_RGBA[0] : GRAY_RGBA[255];
  const loRgba = invert ? GRAY_RGBA[255] : GRAY_RGBA[0];
  const invW = thresholdMode ? 0 : 1 / (ww - 1);
  const scale = (invert ? -invW : invW) * 255;
  const base = 0.5 - (wc - 0.5) * invW;
  const bias = (invert ? 1 - base : base) * 255 + 0.5;

  const axisAligned = Math.abs(ry) * w < 1e-5 && Math.abs(dx) * h < 1e-5
    && Math.abs(rz) * w < 1e-5 && Math.abs(dz) * h < 1e-5 && rx !== 0 && dy !== 0;

  let left = 0, top = 0, right = w, bottom = h;
  if (axisAligned) {
    if (oz < -0.5 || oz > 0.5) {
      left = 0; top = 0; right = 0; bottom = 0;
    } else {
      [left, right] = axisBounds(ox, rx, w, nx);
      [top, bottom] = axisBounds(oy, dy, h, ny);
    }
  }
  const rw = right - left, rh = bottom - top;
  const geomKey = `${ox},${oy},${oz},${rx},${ry},${rz},${dx},${dy},${dz},${storedPixels ? 1 : 0}`;
  if (state.sourceKey === sourceKey && state.geomKey === geomKey) {
    state.hits++;
  } else {
    state.sourceKey = sourceKey;
    state.geomKey = geomKey;
    state.hits = 1;
    state.sampleWidth = 0;
    state.sampleHeight = 0;
  }

  const sampleHit = rw > 0 && rh > 0 && state.hits >= 2 && state.samples !== null
    && state.sampleLeft === left && state.sampleTop === top
    && state.sampleWidth === rw && state.sampleHeight === rh;
  // Populate the interpolated sample cache on the 2nd draw of identical slice+geometry (W/L drag), never on 1st-draw paging.
  const populateSamples = !sampleHit && rw > 0 && rh > 0 && state.hits === 2 && rw * rh * 4 <= sampleBudget;
  let samples: Float32Array | null = null;
  if (populateSamples) {
    const needed = rw * rh;
    if (!state.samples || state.samples.length < needed) state.samples = new Float32Array(needed);
    samples = state.samples;
    state.sampleLeft = left; state.sampleTop = top; state.sampleWidth = rw; state.sampleHeight = rh;
  }

  if (sampleHit) {
    const cached = state.samples!;
    if (thresholdMode) {
      for (let row = 0; row < rh; row++) {
        const dst = (top + row) * w + left, src = row * rw;
        for (let i = 0; i < rw; i++) {
          const v = cached[src + i];
          rgba32[dst + i] = v !== v ? BLACK_RGBA : v > threshold ? hiRgba : loRgba;
        }
      }
    } else {
      for (let row = 0; row < rh; row++) {
        const dst = (top + row) * w + left, src = row * rw;
        for (let i = 0; i < rw; i++) {
          const v = cached[src + i];
          if (v !== v) { rgba32[dst + i] = BLACK_RGBA; continue; }
          const tVal = v * scale + bias;
          rgba32[dst + i] = GRAY_RGBA[tVal <= 0 ? 0 : tVal >= 255 ? 255 : tVal | 0];
        }
      }
    }
  } else if (rw > 0 && rh > 0) {
    const maxX = nx - 1, maxY = ny - 1;
    if (axisAligned) {
      ensureColumnScratch(scratch, rw);
      const col0 = scratch.col0, col1 = scratch.col1, colF = scratch.colF;
      if (storedPixels) {
        for (let i = 0; i < rw; i++) {
          const px = Math.fround(ox + Math.fround(rx * Math.fround(left + i + 0.5)));
          const ix = Math.floor(Math.fround(px + 0.5));
          col0[i] = ix < 0 ? 0 : ix > maxX ? maxX : ix;
        }
        for (let row = 0; row < rh; row++) {
          const sy = top + row;
          const py = Math.fround(oy + Math.fround(dy * Math.fround(sy + 0.5)));
          const iyRaw = Math.floor(Math.fround(py + 0.5));
          const rowOff = (iyRaw < 0 ? 0 : iyRaw > maxY ? maxY : iyRaw) * nx;
          const dst = sy * w + left;
          const sampleOff = row * rw;
          if (thresholdMode) {
            for (let i = 0; i < rw; i++) {
              const v = pixels[rowOff + col0[i]];
              if (samples) samples[sampleOff + i] = v;
              rgba32[dst + i] = v > threshold ? hiRgba : loRgba;
            }
          } else {
            for (let i = 0; i < rw; i++) {
              const v = pixels[rowOff + col0[i]];
              if (samples) samples[sampleOff + i] = v;
              const tVal = v * scale + bias;
              rgba32[dst + i] = GRAY_RGBA[tVal <= 0 ? 0 : tVal >= 255 ? 255 : tVal | 0];
            }
          }
        }
      } else {
        for (let i = 0; i < rw; i++) {
          const px = Math.fround(ox + Math.fround(rx * Math.fround(left + i + 0.5)));
          const bx = Math.floor(px);
          colF[i] = Math.fround(px - bx);
          col0[i] = bx < 0 ? 0 : bx > maxX ? maxX : bx;
          const bx1 = bx + 1;
          col1[i] = bx1 < 0 ? 0 : bx1 > maxX ? maxX : bx1;
        }
        for (let row = 0; row < rh; row++) {
          const sy = top + row;
          const py = Math.fround(oy + Math.fround(dy * Math.fround(sy + 0.5)));
          const by = Math.floor(py);
          const fy = Math.fround(py - by), fy0 = 1 - fy;
          const rowOff0 = (by < 0 ? 0 : by > maxY ? maxY : by) * nx;
          const by1 = by + 1;
          const rowOff1 = (by1 < 0 ? 0 : by1 > maxY ? maxY : by1) * nx;
          const dst = sy * w + left;
          const sampleOff = row * rw;
          if (thresholdMode) {
            for (let i = 0; i < rw; i++) {
              const c0 = col0[i], c1 = col1[i], fx = colF[i];
              const v0 = pixels[rowOff0 + c0], v1 = pixels[rowOff0 + c1];
              const v2 = pixels[rowOff1 + c0], v3 = pixels[rowOff1 + c1];
              const v = Math.fround((v0 + (v1 - v0) * fx) * fy0 + (v2 + (v3 - v2) * fx) * fy);
              if (samples) samples[sampleOff + i] = v;
              rgba32[dst + i] = v > threshold ? hiRgba : loRgba;
            }
          } else if (samples) {
            for (let i = 0; i < rw; i++) {
              const c0 = col0[i], c1 = col1[i], fx = colF[i];
              const v0 = pixels[rowOff0 + c0], v1 = pixels[rowOff0 + c1];
              const v2 = pixels[rowOff1 + c0], v3 = pixels[rowOff1 + c1];
              const v = Math.fround((v0 + (v1 - v0) * fx) * fy0 + (v2 + (v3 - v2) * fx) * fy);
              samples[sampleOff + i] = v;
              const tVal = v * scale + bias;
              rgba32[dst + i] = GRAY_RGBA[tVal <= 0 ? 0 : tVal >= 255 ? 255 : tVal | 0];
            }
          } else {
            for (let i = 0; i < rw; i++) {
              const c0 = col0[i], c1 = col1[i], fx = colF[i];
              const v0 = pixels[rowOff0 + c0], v1 = pixels[rowOff0 + c1];
              const v2 = pixels[rowOff1 + c0], v3 = pixels[rowOff1 + c1];
              const v = Math.fround((v0 + (v1 - v0) * fx) * fy0 + (v2 + (v3 - v2) * fx) * fy);
              const tVal = v * scale + bias;
              rgba32[dst + i] = GRAY_RGBA[tVal <= 0 ? 0 : tVal >= 255 ? 255 : tVal | 0];
            }
          }
        }
      }
    } else {
      // Rotated 2D source frame (90/270 deg or arbitrary angle). Evaluate pixel coordinates directly in
      // float32 left-to-right order to match the WebGL2 shader (uIndexTopLeft + uIndexRight*x + uIndexDown*y).
      const limX = Math.fround(nx - 0.5), limY = Math.fround(ny - 0.5);
      for (let sy = 0; sy < h; sy++) {
        const fyStep = Math.fround(sy + 0.5);
        const dyx = Math.fround(dx * fyStep);
        const dyy = Math.fround(dy * fyStep);
        const dyz = Math.fround(dz * fyStep);
        const rowDst = sy * w;
        for (let sx = 0; sx < w; sx++) {
          const fxStep = Math.fround(sx + 0.5);
          const px = Math.fround(Math.fround(ox + Math.fround(rx * fxStep)) + dyx);
          const py = Math.fround(Math.fround(oy + Math.fround(ry * fxStep)) + dyy);
          const pz = Math.fround(Math.fround(oz + Math.fround(rz * fxStep)) + dyz);
          const dst = rowDst + sx;
          if (px < -0.5 || py < -0.5 || pz < -0.5 || px > limX || py > limY || pz > 0.5) {
            if (samples) samples[dst] = Number.NaN;
            rgba32[dst] = BLACK_RGBA;
            continue;
          }
          let v: number;
          if (storedPixels) {
            const ix = Math.floor(Math.fround(px + 0.5)), iy = Math.floor(Math.fround(py + 0.5));
            v = pixels[(iy < 0 ? 0 : iy > maxY ? maxY : iy) * nx + (ix < 0 ? 0 : ix > maxX ? maxX : ix)];
          } else {
            const bx = Math.floor(px), by = Math.floor(py);
            const fx = Math.fround(px - bx), fy = Math.fround(py - by);
            const x0 = bx < 0 ? 0 : bx > maxX ? maxX : bx;
            const x1 = bx + 1 < 0 ? 0 : bx + 1 > maxX ? maxX : bx + 1;
            const y0 = (by < 0 ? 0 : by > maxY ? maxY : by) * nx;
            const y1 = (by + 1 < 0 ? 0 : by + 1 > maxY ? maxY : by + 1) * nx;
            const v0 = pixels[y0 + x0], v1 = pixels[y0 + x1];
            const v2 = pixels[y1 + x0], v3 = pixels[y1 + x1];
            v = Math.fround((v0 + (v1 - v0) * fx) * (1 - fy) + (v2 + (v3 - v2) * fx) * fy);
          }
          if (samples) samples[dst] = v;
          if (thresholdMode) {
            rgba32[dst] = v > threshold ? hiRgba : loRgba;
          } else {
            const tVal = v * scale + bias;
            rgba32[dst] = GRAY_RGBA[tVal <= 0 ? 0 : tVal >= 255 ? 255 : tVal | 0];
          }
        }
      }
    }
  }

  if (!newBuffer && (state.prevLeft < left || state.prevTop < top || state.prevRight > right || state.prevBottom > bottom)) {
    if (state.prevTop < top) rgba32.fill(BLACK_RGBA, state.prevTop * w, Math.min(top, state.prevBottom) * w);
    if (state.prevBottom > bottom) rgba32.fill(BLACK_RGBA, Math.max(bottom, state.prevTop) * w, state.prevBottom * w);
    const midTop = Math.max(top, state.prevTop), midBottom = Math.min(bottom, state.prevBottom);
    if (state.prevLeft < left) {
      for (let sy = midTop; sy < midBottom; sy++) {
        rgba32.fill(BLACK_RGBA, sy * w + state.prevLeft, sy * w + Math.min(left, state.prevRight));
      }
    }
    if (state.prevRight > right) {
      for (let sy = midTop; sy < midBottom; sy++) {
        rgba32.fill(BLACK_RGBA, sy * w + Math.max(right, state.prevLeft), sy * w + state.prevRight);
      }
    }
  }
  const dirtyLeft = newBuffer ? 0 : Math.min(left, state.prevLeft);
  const dirtyTop = newBuffer ? 0 : Math.min(top, state.prevTop);
  const dirtyRight = newBuffer ? w : Math.max(right, state.prevRight);
  const dirtyBottom = newBuffer ? h : Math.max(bottom, state.prevBottom);
  state.prevLeft = left; state.prevTop = top; state.prevRight = right; state.prevBottom = bottom;
  return dirtyRight > dirtyLeft && dirtyBottom > dirtyTop
    ? { x: dirtyLeft, y: dirtyTop, width: dirtyRight - dirtyLeft, height: dirtyBottom - dirtyTop }
    : null;
}
