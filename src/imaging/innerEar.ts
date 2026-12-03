// The research model's steps around its two networks (research, not for clinical use): from a CT to what the locating
// and measuring networks take, and from what they give to the inner ear's outline and the two points the measurement
// starts from. A port of cochlea-autoresearch prepare/sim.py (locator_input, crop_to_working: blur, trilinear
// resampling, normalising) and tasks/t1_measure/t1_post.py (peak, upsample). tests/innerEar.test.ts checks it against
// those functions' own output on a formula scan with an oblique, mirrored, anisotropic grid.
//
// Everything stays in the scan's own patient frame: a grid is its values, its shape and the affine that takes an index
// (i, j, k) to world mm. Nothing assumes LPS.
import type { Volume } from '../model';

/** The window a network reads, HU: values beyond it are clamped. Outside the scan it reads air. */
const HU_LO = -1024, HU_HI = 3071, AIR = -1024;
/** The locating network's canvas: 64 voxels of 0.8 mm, a 51.2 mm cube about the scan's middle. */
export const LOCATOR = { n: 64, mm: 0.8 } as const;
/** The measuring network's crop: 96 voxels of 0.2 mm, a 19.2 mm cube about the cochlea. */
export const MEASURER = { n: 96, mm: 0.2 } as const;
/** The outline is handed on a grid twice as fine as the crop: 0.1 mm. */
const UP = 2;

export type Vec3 = [number, number, number];
export type Affine = number[][];
/** Values on a grid: `strides` say where (i, j, k) lies in `data`; `affine` (4 × 4, row-major) takes it to world mm. */
export interface Grid { data: ArrayLike<number>; shape: Vec3; strides: Vec3; affine: Affine }
/** A C-ordered grid's strides: the last axis fastest. */
export const cOrder = (shape: Vec3): Vec3 => [shape[1] * shape[2], shape[2], 1];

export const spacingOf = (affine: Affine): Vec3 => [0, 1, 2].map(column => Math.hypot(affine[0][column], affine[1][column], affine[2][column])) as Vec3;
const unitAxes = (affine: Affine) => { const spacing = spacingOf(affine); return [0, 1, 2].map(row => [0, 1, 2].map(column => affine[row][column] / spacing[column])); };

/** The affine of a grid with unit axes (the columns of `axes`), a spacing, and its middle at `centre`. */
export function makeAffine(axes: number[][], spacing: Vec3, centre: Vec3, shape: Vec3): Affine {
  const rows = [0, 1, 2].map(row => [0, 1, 2].map(column => axes[row][column] * spacing[column]));
  return [...rows.map((row, index) => [...row, centre[index] - row.reduce((sum, value, column) => sum + value * (shape[column] - 1) / 2, 0)]), [0, 0, 0, 1]];
}
/** The affine of the grid that splits every voxel in k × k × k. */
export function nestedAffine(affine: Affine, k: number): Affine {
  return [...[0, 1, 2].map(row => [affine[row][0] / k, affine[row][1] / k, affine[row][2] / k,
    affine[row][3] + (0.5 / k - 0.5) * (affine[row][0] + affine[row][1] + affine[row][2])]), [0, 0, 0, 1]];
}
export const toWorld = (affine: Affine, index: readonly number[]): Vec3 => [0, 1, 2].map(row => affine[row][0] * index[0] + affine[row][1] * index[1] + affine[row][2] * index[2] + affine[row][3]) as Vec3;
/** The inverse of an affine. */
export function invertAffine(affine: Affine): Affine {
  const m = (r: number, c: number) => affine[r][c];
  const det = m(0, 0) * (m(1, 1) * m(2, 2) - m(1, 2) * m(2, 1)) - m(0, 1) * (m(1, 0) * m(2, 2) - m(1, 2) * m(2, 0)) + m(0, 2) * (m(1, 0) * m(2, 1) - m(1, 1) * m(2, 0));
  const inverse = [
    [(m(1, 1) * m(2, 2) - m(1, 2) * m(2, 1)) / det, (m(0, 2) * m(2, 1) - m(0, 1) * m(2, 2)) / det, (m(0, 1) * m(1, 2) - m(0, 2) * m(1, 1)) / det],
    [(m(1, 2) * m(2, 0) - m(1, 0) * m(2, 2)) / det, (m(0, 0) * m(2, 2) - m(0, 2) * m(2, 0)) / det, (m(0, 2) * m(1, 0) - m(0, 0) * m(1, 2)) / det],
    [(m(1, 0) * m(2, 1) - m(1, 1) * m(2, 0)) / det, (m(0, 1) * m(2, 0) - m(0, 0) * m(2, 1)) / det, (m(0, 0) * m(1, 1) - m(0, 1) * m(1, 0)) / det],
  ];
  return [...inverse.map(row => [...row, -(row[0] * affine[0][3] + row[1] * affine[1][3] + row[2] * affine[2][3])]), [0, 0, 0, 1]];
}
const multiplyAffine = (a: Affine, b: Affine): Affine => [0, 1, 2, 3].map(r => [0, 1, 2, 3].map(c => a[r][0] * b[0][c] + a[r][1] * b[1][c] + a[r][2] * b[2][c] + a[r][3] * b[3][c]));

/** HU as the networks read them: clamped to the window and scaled to -1 … 1. */
export const normalise = (hu: number) => (Math.min(HU_HI, Math.max(HU_LO, hu)) - HU_LO) / (HU_HI - HU_LO) * 2 - 1;

/** A separable Gaussian, edge values repeated; an axis with sigma under 0.15 voxel is left alone (sim.gaussian_blur). */
export function gaussianBlur(grid: Grid, sigma: Vec3): Grid {
  const [nx, ny, nz] = grid.shape, strides = cOrder(grid.shape);
  let values = new Float32Array(nx * ny * nz);
  for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) for (let k = 0; k < nz; k++) {
    values[i * strides[0] + j * strides[1] + k] = grid.data[i * grid.strides[0] + j * grid.strides[1] + k * grid.strides[2]];
  }
  for (let axis = 0; axis < 3; axis++) {
    const s = sigma[axis];
    if (s < 0.15) continue;
    const half = Math.max(1, Math.ceil(3 * s)), weights = Float32Array.from({ length: 2 * half + 1 }, (_, index) => Math.exp(-0.5 * ((index - half) / s) ** 2));
    const total = weights.reduce((sum, value) => sum + value, 0);
    for (let index = 0; index < weights.length; index++) weights[index] /= total;
    const next = new Float32Array(values.length), length = grid.shape[axis], stride = strides[axis];
    for (let flat = 0; flat < values.length; flat++) {
      const at = Math.floor(flat / stride) % length, base = flat - at * stride;
      let sum = 0;
      for (let offset = -half; offset <= half; offset++) sum += weights[offset + half] * values[base + Math.min(length - 1, Math.max(0, at + offset)) * stride];
      next[flat] = sum;
    }
    values = next;
  }
  return { data: values, shape: grid.shape, strides, affine: grid.affine };
}

/** `grid` resampled trilinearly onto the grid (`affine`, `shape`), C-ordered. Beyond the grid's array it reads `pad`,
 * so it fades to `pad` over one voxel (sim.resample: grid_sample with zeros around the values minus `pad`). */
export function resample(grid: Grid, affine: Affine, shape: Vec3, pad: number): Float32Array {
  const m = multiplyAffine(invertAffine(grid.affine), affine), [sx, sy, sz] = grid.shape, out = new Float32Array(shape[0] * shape[1] * shape[2]);
  const value = (i: number, j: number, k: number) => i < 0 || j < 0 || k < 0 || i >= sx || j >= sy || k >= sz ? pad : grid.data[i * grid.strides[0] + j * grid.strides[1] + k * grid.strides[2]];
  let flat = 0;
  for (let a = 0; a < shape[0]; a++) for (let b = 0; b < shape[1]; b++) for (let c = 0; c < shape[2]; c++) {
    const x = m[0][0] * a + m[0][1] * b + m[0][2] * c + m[0][3], y = m[1][0] * a + m[1][1] * b + m[1][2] * c + m[1][3], z = m[2][0] * a + m[2][1] * b + m[2][2] * c + m[2][3];
    const i = Math.floor(x), j = Math.floor(y), k = Math.floor(z), fx = x - i, fy = y - j, fz = z - k;
    const plane = (kk: number, wz: number) => wz * ((1 - fy) * ((1 - fx) * value(i, j, kk) + fx * value(i + 1, j, kk)) + fy * ((1 - fx) * value(i, j + 1, kk) + fx * value(i + 1, j + 1, kk)));
    out[flat++] = plane(k, 1 - fz) + plane(k + 1, fz);
  }
  return out;
}

/** The locating network's input: the scan blurred to the canvas' coarseness, on a 51.2 mm cube of 0.8 mm voxels along
 * the scan's own array axes about `centre` (the middle of the whole scan's array), normalised (sim.locator_input). */
export function locatorInput(scan: Grid, centre: Vec3): { input: Float32Array; affine: Affine } {
  const spacing = spacingOf(scan.affine);
  const sigma = spacing.map(s => Math.sqrt(Math.max((0.5 * LOCATOR.mm) ** 2 - (0.5 * s) ** 2, 0)) / s) as Vec3;
  const affine = makeAffine(unitAxes(scan.affine), [LOCATOR.mm, LOCATOR.mm, LOCATOR.mm], centre, [LOCATOR.n, LOCATOR.n, LOCATOR.n]);
  const input = resample(gaussianBlur(scan, sigma), affine, [LOCATOR.n, LOCATOR.n, LOCATOR.n], AIR);
  for (let index = 0; index < input.length; index++) input[index] = normalise(input[index]);
  return { input, affine };
}

/** The measuring network's input: a 19.2 mm cube of 0.2 mm voxels along the scan's array axes about `centre` (world
 * mm), normalised (sim.crop_to_working). */
export function measurerInput(scan: Grid, centre: Vec3): { input: Float32Array; affine: Affine } {
  const affine = makeAffine(unitAxes(scan.affine), [MEASURER.mm, MEASURER.mm, MEASURER.mm], centre, [MEASURER.n, MEASURER.n, MEASURER.n]);
  const input = resample(scan, affine, [MEASURER.n, MEASURER.n, MEASURER.n], AIR);
  for (let index = 0; index < input.length; index++) input[index] = normalise(input[index]);
  return { input, affine };
}

/** The highest peak of a C-ordered heat-map, to a fraction of a voxel: the centre of mass of what stands above half its
 * height within 3 voxels, and its height (t1_post.peak). */
export function peak(heat: ArrayLike<number>, shape: Vec3): { index: Vec3; height: number } {
  let best = 0;
  for (let flat = 1; flat < heat.length; flat++) if (heat[flat] > heat[best]) best = flat;
  const strides = cOrder(shape), at: Vec3 = [Math.floor(best / strides[0]), Math.floor(best / strides[1]) % shape[1], best % shape[2]], height = heat[best];
  const low = at.map(value => Math.max(0, value - 3)), high = at.map((value, axis) => Math.min(shape[axis], value + 4));
  let total = 0;
  const sum: Vec3 = [0, 0, 0];
  for (let i = low[0]; i < high[0]; i++) for (let j = low[1]; j < high[1]; j++) for (let k = low[2]; k < high[2]; k++) {
    const value = heat[i * strides[0] + j * strides[1] + k];
    const weight = value >= 0.5 * height ? value - 0.5 * height : 0;
    total += weight; sum[0] += i * weight; sum[1] += j * weight; sum[2] += k * weight;
  }
  return { index: total > 0 ? sum.map(value => value / total) as Vec3 : at, height };
}

/** A C-ordered field upsampled k times along each axis, trilinearly, edge values repeated (voxel centres at
 * (i + 0.5) / k - 0.5), with its affine (t1_post.upsample). */
export function upsample(field: ArrayLike<number>, shape: Vec3, affine: Affine, k = UP): { field: Float32Array; shape: Vec3; affine: Affine } {
  const out: Vec3 = [shape[0] * k, shape[1] * k, shape[2] * k], strides = cOrder(shape), values = new Float32Array(out[0] * out[1] * out[2]);
  const coordinates = out.map((n, axis) => Array.from({ length: n }, (_, index) => {
    const position = Math.min(shape[axis] - 1, Math.max(0, (index + 0.5) / k - 0.5)), low = Math.min(shape[axis] - 2, Math.floor(position));
    return shape[axis] === 1 ? { low: 0, high: 0, fraction: 0 } : { low, high: low + 1, fraction: position - low };
  }));
  let flat = 0;
  for (const x of coordinates[0]) for (const y of coordinates[1]) for (const z of coordinates[2]) {
    const v = (i: number, j: number, kk: number) => field[i * strides[0] + j * strides[1] + kk];
    const plane = (kk: number) => (1 - y.fraction) * ((1 - x.fraction) * v(x.low, y.low, kk) + x.fraction * v(x.high, y.low, kk)) + y.fraction * ((1 - x.fraction) * v(x.low, y.high, kk) + x.fraction * v(x.high, y.high, kk));
    values[flat++] = (1 - z.fraction) * plane(z.low) + z.fraction * plane(z.high);
  }
  return { field: values, shape: out, affine: nestedAffine(affine, k) };
}

/** The mean of each k × k × k block of a C-ordered field, with the affine of the blocks' centres, (k − 1) / 2 voxels in
 * (view3d/make_round1.py average_down). It takes an upsampled outline back to the grid it was upsampled from, affine and
 * all; the values come back slightly blurred. A trailing part shorter than k is left out. */
export function averageDown(field: ArrayLike<number>, shape: Vec3, affine: Affine, k = UP): { field: Float32Array; shape: Vec3; affine: Affine } {
  const out = shape.map(n => Math.floor(n / k)) as Vec3, strides = cOrder(shape), values = new Float32Array(out[0] * out[1] * out[2]);
  let flat = 0;
  for (let i = 0; i < out[0]; i++) for (let j = 0; j < out[1]; j++) for (let l = 0; l < out[2]; l++) {
    let total = 0;
    for (let a = 0; a < k; a++) for (let b = 0; b < k; b++) for (let c = 0; c < k; c++) total += field[(i * k + a) * strides[0] + (j * k + b) * strides[1] + l * k + c];
    values[flat++] = total / k ** 3;
  }
  const shift = (k - 1) / 2;
  return { field: values, shape: out, affine: [...[0, 1, 2].map(row => [affine[row][0] * k, affine[row][1] * k, affine[row][2] * k,
    affine[row][3] + shift * (affine[row][0] + affine[row][1] + affine[row][2])]), [0, 0, 0, 1]] };
}

/** A CT volume's voxel-to-world affine (series.direction's columns are the i, j, k directions in patient mm). */
export function volumeAffine(volume: Volume): Affine {
  const { direction, spacing, origin } = volume.series;
  return [...[0, 1, 2].map(row => [direction[row * 3] * spacing[0], direction[row * 3 + 1] * spacing[1], direction[row * 3 + 2] * spacing[2], origin[row]]), [0, 0, 0, 1]];
}

/** Part of a volume: inclusive voxel bounds per axis, as the 3D view's crop. */
export interface Region { min: readonly number[]; max: readonly number[] }

/** The first and last voxel of `crop` on each axis, within the volume; without a crop, the whole volume's. */
export function regionBounds(volume: Volume, crop?: Region): { first: Vec3; last: Vec3 } {
  const shape = volume.series.dimensions;
  const first = [0, 1, 2].map(axis => Math.max(0, Math.min(shape[axis] - 1, Math.round(crop?.min[axis] ?? 0)))) as Vec3;
  const last = [0, 1, 2].map(axis => Math.max(first[axis], Math.min(shape[axis] - 1, Math.round(crop?.max[axis] ?? shape[axis] - 1)))) as Vec3;
  return { first, last };
}

/** The part of a CT the model can reach, as a grid of its own: every voxel the locator's canvas (blurred, so with the
 * blur's reach) and a measurer's crop about any point of that canvas may read, and the canvas' middle. A scan wider than
 * the canvas is cut to it: the model was made for one temporal bone. `crop` (inclusive voxel bounds, as the 3D view's
 * crop) is taken as the scan: outside it reads as air, as outside a scan does in the research code. So a reader can point
 * the model at one ear of a CT holding both. The canvas lies on the scan's middle, or on `at` (patient mm), where the
 * ear finder put an ear; the block then still holds the scan around that point (earFinder.ts). */
export function modelBlock(volume: Volume, crop?: Region, at?: Vec3): { scan: Grid; centre: Vec3 } {
  const affine = volumeAffine(volume), spacing = spacingOf(affine), { first, last } = regionBounds(volume, crop);
  const middle = at ? toWorld(invertAffine(affine), at) : [0, 1, 2].map(axis => (first[axis] + last[axis]) / 2);
  const centre = at ?? toWorld(affine, middle);
  // Half the canvas, half a crop beyond it, the blur's kernel and the trilinear neighbours, per axis in voxels.
  const reachMm = LOCATOR.n * LOCATOR.mm / 2 + MEASURER.n * MEASURER.mm / 2;
  const low: Vec3 = [0, 0, 0], high: Vec3 = [0, 0, 0];
  for (let axis = 0; axis < 3; axis++) {
    const sigma = Math.sqrt(Math.max((0.5 * LOCATOR.mm) ** 2 - (0.5 * spacing[axis]) ** 2, 0)) / spacing[axis];
    const margin = Math.ceil(reachMm / spacing[axis]) + Math.max(1, Math.ceil(3 * sigma)) + 2;
    // A point beyond the scan keeps a block of one voxel at its edge: the canvas then reads air, as beyond any scan.
    low[axis] = Math.min(last[axis], Math.max(first[axis], Math.floor(middle[axis] - margin)));
    high[axis] = Math.max(low[axis] + 1, Math.min(last[axis] + 1, Math.ceil(middle[axis] + margin) + 1));
  }
  const size: Vec3 = [high[0] - low[0], high[1] - low[1], high[2] - low[2]], data = new Float32Array(size[0] * size[1] * size[2]);
  const [nx, ny] = volume.series.dimensions;
  let flat = 0;
  for (let i = 0; i < size[0]; i++) for (let j = 0; j < size[1]; j++) for (let k = 0; k < size[2]; k++) {
    data[flat++] = volume.data[(low[2] + k) * nx * ny + (low[1] + j) * nx + low[0] + i];
  }
  const blockAffine = affine.map((row, r) => r < 3 ? [row[0], row[1], row[2], row[3] + row[0] * low[0] + row[1] * low[1] + row[2] * low[2]] : row);
  return { scan: { data, shape: size, strides: cOrder(size), affine: blockAffine }, centre };
}
