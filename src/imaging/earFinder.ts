// The research ear finder's steps around its network (research, not for clinical use). On a CT of the whole head, or of
// both temporal bones, it finds the two cochleae, so the inner-ear model can be pointed at either ear without a crop.
// A port of the cochlea research repository's OtoLocate-Head v5 (otoworld/prep_v5_ccby_datasets.py:
// compute_head_box_center_ras and resample_head_to_canonical_ras; otoworld/train_otolocate_head_v5.py:
// decode_bilateral_cochleae and infer_bilateral_mirror_tta). tests/earFinder.test.ts checks it against those functions'
// own output.
//
// Unlike the inner-ear model, this network learned one patient frame: RAS+, a cube whose array axes run to the patient's
// superior, anterior and right. DICOM's patient frame is LPS, so x and y change sign on the way in and on the way out.
import type { Volume } from '../model';
import { invertAffine, normalise, regionBounds, toWorld, volumeAffine, type Region, type Vec3 } from './innerEar';

/** The network's input: 128 voxels of 2 mm a side, a 256 mm cube. Its output is the same cube in 64 voxels of 4 mm. */
export const FINDER = { n: 128, mm: 2 } as const;
const OUT_N = FINDER.n / 2;
/** The finder runs on a region at least this wide from the patient's right to left, mm. The research card's rule
 * (OTOLOCATE_HEAD_V5_PROVENANCE.md): the finder only on full-head or bilateral CTs, a field of view of 120 mm or more,
 * and a volume cropped to one temporal bone, about 36 to 60 mm, straight to the inner-ear model's own locator. The card
 * names no rule for the widths between, and they go to the locator too. Such a region can still hold both ears: width
 * alone cannot tell a reconstruction of one ear from a crop of both, and the locator's cube about its middle then lies
 * between them. */
const BOTH_EARS_MM = 120;
/** Each output voxel's offset reaches at most 1.5 output voxels (1.5 tanh); the peak is the mean of the voxels within 3
 * of it, each moved by its offset, weighted by a softmax of 2.5 times its logit. */
const OFFSET_SCALE = 1.5, BETA = 2.5, WINDOW = 3;
/** A pair of cochleae as the research code accepts it: 50 to 115 mm apart, the right one at least 40 mm to the patient's
 * right of the left one, their heights within 35 mm (infer_bilateral_mirror_tta; its card's table says 125 mm). */
const PAIR = { nearMm: 50, farMm: 115, acrossMm: 40, heightMm: 35 } as const;
/** The least peak and the largest mirror disagreement of a pair VEAcom takes: two of the tests by which the research code
 * took the finder's own answers on unmarked CTs as training labels (train_otolocate_head_v5.
 * mine_high_confidence_totalseg_pseudo). Its others there, a tighter geometry and bone around each point, picked labels
 * from adult CTs and are left out. A plausible pair alone can be no pair: on a CT of the brain above the ears the finder
 * put two points 70 mm apart, at peaks of 0.31 and 0.17. */
const SURE = { confidence: 0.65, mirrorMm: 3.5 } as const;
const AIR = -1024;

/** How far the region reaches from the patient's right to left, mm: its voxels' outer edges along patient x. */
export function rightToLeftMm(volume: Volume, crop?: Region): number {
  const affine = volumeAffine(volume), { first, last } = regionBounds(volume, crop);
  let low = Infinity, high = -Infinity;
  for (let corner = 0; corner < 8; corner++) {
    const x = toWorld(affine, [0, 1, 2].map(axis => (corner >> axis) & 1 ? last[axis] + 0.5 : first[axis] - 0.5))[0];
    low = Math.min(low, x); high = Math.max(high, x);
  }
  return high - low;
}
/** Whether the region is as wide as the CTs the ear finder is for, so it looks for both ears. */
export const holdsBothEars = (volume: Volume, crop?: Region) => rightToLeftMm(volume, crop) >= BOTH_EARS_MM;

/** numpy's percentile (method 'linear'): `sorted` ascending, `q` in percent. */
function percentile(sorted: Float64Array, q: number): number {
  const at = q / 100 * (sorted.length - 1), below = Math.floor(at), above = Math.min(sorted.length - 1, below + 1), t = at - below;
  const a = sorted[below], b = sorted[above];
  return t >= 0.5 ? b - (b - a) * (1 - t) : a + (b - a) * t;
}
/** numpy's median: the middle value, or the mean of the two middle values. */
function median(values: Float64Array): number {
  const sorted = Float64Array.from(values).sort(), middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** The middle of the finder's cube, patient RAS mm (compute_head_box_center_ras). It reads every (n / 64)-th voxel on each
 * axis of the region: the bone (150 to 3500 HU), or the soft tissue when fewer than 64 of them are bone.
 * - Height: the middle of the 4 mm rows holding at least 150 mm² of it (400 mm² of tissue). When those rows span more
 *   than 236 mm, as on a scan of head and body, 108 mm under their top, so the cube holds the skull base.
 * - Left to right and front to back: the median of what lies within 107.5 mm of that height. */
export function frameCentre(volume: Volume, crop?: Region): Vec3 {
  const affine = volumeAffine(volume), { first, last } = regionBounds(volume, crop), [nx, ny] = volume.series.dimensions;
  const shape = [0, 1, 2].map(axis => last[axis] - first[axis] + 1), step = shape.map(n => Math.max(1, Math.floor(n / 64)));
  const bone: number[] = [], tissue: number[] = [];
  for (let k = 0; k < shape[2]; k += step[2]) for (let j = 0; j < shape[1]; j += step[1]) for (let i = 0; i < shape[0]; i += step[0]) {
    // Bone (150 to 3500 HU) is tissue too (-350 to 4000 HU).
    const hu = volume.data[(first[2] + k) * nx * ny + (first[1] + j) * nx + first[0] + i];
    if (!(hu > -350 && hu < 4000)) continue;
    const [x, y, z] = toWorld(affine, [first[0] + i, first[1] + j, first[2] + k]);
    tissue.push(-x, -y, z);
    if (hu > 150 && hu < 3500) bone.push(-x, -y, z);
  }
  const useBone = bone.length / 3 >= 64, points = useBone ? bone : tissue, count = points.length / 3;
  if (count < 32) {
    const [x, y, z] = toWorld(affine, [0, 1, 2].map(axis => first[axis] + (shape[axis] - 1) * 0.5));
    return [-x, -y, z];
  }
  const heights = Float64Array.from({ length: count }, (_, index) => points[index * 3 + 2]), sorted = Float64Array.from(heights).sort();
  const lowest = percentile(sorted, 0.5), highest = percentile(sorted, 99.8), bins = Math.max(4, Math.ceil((highest - lowest) / 4));
  // numpy's histogram over [lowest, max(highest, lowest + 4)]: edges from linspace, values beyond the range left out. Only
  // the rows that hold a sample are counted, as only they can pass: the heights come from the file, and a row per 4 mm of
  // a file's claimed height could take more memory than the computer has.
  const top = Math.max(highest, lowest + 4), width = (top - lowest) / bins, edge = (index: number) => index === bins ? top : index * width + lowest;
  const counts = new Map<number, number>();
  for (const height of heights) {
    if (height < lowest || height > top) continue;
    let bin = Math.min(bins - 1, Math.trunc((height - lowest) / (top - lowest) * bins));
    if (height < edge(bin)) bin--;
    else if (height >= edge(bin + 1) && bin !== bins - 1) bin++;
    counts.set(bin, (counts.get(bin) ?? 0) + 1);
  }
  const spacing = [0, 1, 2].map(column => Math.hypot(affine[0][column], affine[1][column], affine[2][column]) * step[column]);
  const sampleMm3 = spacing[0] * spacing[1] * spacing[2], least = useBone ? 150 : 400;
  const rows = [...counts].filter(([, count]) => count * sampleMm3 / Math.max(edge(1) - edge(0), 1) >= least).map(([bin]) => bin).sort((a, b) => a - b);
  const [bottom, roof] = rows.length >= 2 ? [edge(rows[0]), edge(rows[rows.length - 1] + 1)] : [percentile(sorted, 1), percentile(sorted, 99)];
  const box = FINDER.n * FINDER.mm, height = roof - bottom > box - 20 ? roof - (0.5 * box - 20) : 0.5 * (bottom + roof);
  let slab = [...heights.keys()].filter(index => Math.abs(heights[index] - height) <= 0.42 * box);
  if (slab.length < 16) slab = [...heights.keys()];
  return [median(Float64Array.from(slab, index => points[index * 3])), median(Float64Array.from(slab, index => points[index * 3 + 1])), height];
}

/** The finder's input: the region on the 128³ cube of 2 mm about `centre` (patient RAS mm), its axes superior, anterior
 * and right in C order, sampled trilinearly with no blur and normalised as the inner-ear model's inputs are
 * (resample_head_to_canonical_ras). As scipy's map_coordinates in mode 'constant' reads it, a point beyond the region's
 * outermost voxel centres is air, with no fade over the last voxel. */
export function finderInput(volume: Volume, centre: Vec3, crop?: Region): Float32Array {
  const n = FINDER.n, mm = FINDER.mm, half = (n - 1) / 2, input = new Float32Array(n ** 3);
  const inverse = invertAffine(volumeAffine(volume)), { first, last } = regionBounds(volume, crop);
  const [nx, ny] = volume.series.dimensions, data = volume.data, air = normalise(AIR);
  // Voxel (a, b, c) lies at RAS centre + ((c, b, a) - half) × 2 mm, so at LPS (-R, -A, S); each axis' step in the volume's
  // voxels is the inverse affine applied to that step in LPS.
  const step = (lps: Vec3) => [0, 1, 2].map(row => inverse[row][0] * lps[0] + inverse[row][1] * lps[1] + inverse[row][2] * lps[2]);
  const start = toWorld(inverse, [-(centre[0] - half * mm), -(centre[1] - half * mm), centre[2] - half * mm]);
  const down = step([0, 0, mm]), back = step([0, -mm, 0]), across = step([-mm, 0, 0]);
  const value = (i: number, j: number, k: number) => data[(k * ny + j) * nx + i];
  let flat = 0;
  for (let a = 0; a < n; a++) for (let b = 0; b < n; b++) for (let c = 0; c < n; c++) {
    const x = start[0] + a * down[0] + b * back[0] + c * across[0], y = start[1] + a * down[1] + b * back[1] + c * across[1];
    const z = start[2] + a * down[2] + b * back[2] + c * across[2];
    if (x < first[0] || x > last[0] || y < first[1] || y > last[1] || z < first[2] || z > last[2]) { input[flat++] = air; continue; }
    const i = Math.floor(x), j = Math.floor(y), k = Math.floor(z), fx = x - i, fy = y - j, fz = z - k;
    const i1 = Math.min(i + 1, last[0]), j1 = Math.min(j + 1, last[1]), k1 = Math.min(k + 1, last[2]);
    const plane = (kk: number) => (1 - fy) * ((1 - fx) * value(i, j, kk) + fx * value(i1, j, kk)) + fy * ((1 - fx) * value(i, j1, kk) + fx * value(i1, j1, kk));
    input[flat++] = normalise((1 - fz) * plane(k) + fz * plane(k1));
  }
  return input;
}

/** The input mirrored left to right, along its last axis: the second view of the research code's mirror check. */
export function mirrored(input: Float32Array): Float32Array {
  const n = FINDER.n, out = new Float32Array(input.length);
  for (let row = 0; row < input.length; row += n) for (let c = 0; c < n; c++) out[row + c] = input[row + n - 1 - c];
  return out;
}

/** One cochlea from one view: on the 128³ input grid (z, y, x), and its heat-map's peak (0 to 1). */
interface FinderSide { index: Vec3; confidence: number }
interface FinderPass { left: FinderSide; right: FinderSide }

/** One cochlea from the network's logits, [8, 64, 64, 64] in C order: the left and right heat-maps, then each side's
 * offsets (z, y, x). The heat-map's peak, then the softmax-weighted mean about it, each voxel moved by its offset, doubled
 * onto the input grid with no half-voxel shift, as it was trained (decode_bilateral_cochleae). */
function decodeSide(logits: Float32Array, heat: number, offsets: number): FinderSide {
  const n = OUT_N, voxels = n ** 3, at = (channel: number, z: number, y: number, x: number) => logits[channel * voxels + (z * n + y) * n + x];
  let best = 0;
  for (let flat = 1; flat < voxels; flat++) if (logits[heat * voxels + flat] > logits[heat * voxels + best]) best = flat;
  const peak = [Math.floor(best / (n * n)), Math.floor(best / n) % n, best % n], height = logits[heat * voxels + best];
  const low = peak.map(value => Math.max(0, value - WINDOW)), high = peak.map(value => Math.min(n, value + WINDOW + 1));
  let total = 0;
  const sum: Vec3 = [0, 0, 0];
  for (let z = low[0]; z < high[0]; z++) for (let y = low[1]; y < high[1]; y++) for (let x = low[2]; x < high[2]; x++) {
    const weight = Math.exp(BETA * (at(heat, z, y, x) - height));
    total += weight;
    sum[0] += weight * (z + OFFSET_SCALE * Math.tanh(at(offsets, z, y, x)));
    sum[1] += weight * (y + OFFSET_SCALE * Math.tanh(at(offsets + 1, z, y, x)));
    sum[2] += weight * (x + OFFSET_SCALE * Math.tanh(at(offsets + 2, z, y, x)));
  }
  return { index: sum.map(value => 2 * value / total) as Vec3, confidence: 1 / (1 + Math.exp(-Math.min(40, Math.max(-40, height)))) };
}
/** Both cochleae from one view's logits. */
export const decodePass = (logits: Float32Array): FinderPass => ({ left: decodeSide(logits, 0, 2), right: decodeSide(logits, 1, 5) });

/** A cochlea the finder found. */
interface FoundEar {
  /** Patient mm (LPS). */
  point: Vec3;
  /** Its heat-map's peak (0 to 1), averaged over the image and its mirror image. */
  confidence: number;
  /** How far the mirror image put it from where the image put it, mm. */
  disagreementMm: number;
}
export interface FoundEars { left: FoundEar; right: FoundEar; apartMm: number; plausible: boolean }

/** The two views joined as the research code joins them (infer_bilateral_mirror_tta). The mirror image's right cochlea is
 * the image's left one, mirrored back, and the other way round; each side is the mean of the two, weighted by their
 * peaks. `centre` is the cube's middle (patient RAS mm). */
export function joinViews(image: FinderPass, mirror: FinderPass, centre: Vec3): FoundEars {
  const half = (FINDER.n - 1) / 2, back = (index: Vec3): Vec3 => [index[0], index[1], FINDER.n - 1 - index[2]];
  const ras = (index: Vec3): Vec3 => [(index[2] - half) * FINDER.mm + centre[0], (index[1] - half) * FINDER.mm + centre[1], (index[0] - half) * FINDER.mm + centre[2]];
  const side = (own: FinderSide, other: FinderSide) => {
    const flipped = back(other.index), w0 = Math.max(own.confidence, 1e-4), w1 = Math.max(other.confidence, 1e-4);
    const index = own.index.map((value, axis) => (w0 * value + w1 * flipped[axis]) / (w0 + w1)) as Vec3, at = ras(index);
    const seen = ras(own.index), seenMirrored = ras(flipped);
    return { ras: at, ear: { point: [-at[0], -at[1], at[2]] as Vec3, confidence: 0.5 * (own.confidence + other.confidence),
      disagreementMm: Math.hypot(seen[0] - seenMirrored[0], seen[1] - seenMirrored[1], seen[2] - seenMirrored[2]) } };
  };
  const left = side(image.left, mirror.right), right = side(image.right, mirror.left);
  const apartMm = Math.hypot(...right.ras.map((value, axis) => value - left.ras[axis]));
  const plausible = apartMm >= PAIR.nearMm && apartMm <= PAIR.farMm && right.ras[0] - left.ras[0] >= PAIR.acrossMm && Math.abs(right.ras[2] - left.ras[2]) <= PAIR.heightMm;
  return { left: left.ear, right: right.ear, apartMm, plausible };
}

/** Whether the app takes the pair: plausible, and each cochlea found as surely as the research code required and found
 * again, within 3.5 mm, in the mirror image. */
export const trusted = (ears: FoundEars) => ears.plausible
  && [ears.left, ears.right].every(ear => ear.confidence >= SURE.confidence && ear.disagreementMm <= SURE.mirrorMm);

/** The farthest apart the finder's point and the inner-ear model's cochlea may lie, mm. On its 13 test patients the
 * finder lay at most 2.28 mm from the centroid of the contoured cochlea (otolocate_head_v5_results.json), and the
 * locator within 2.04 mm of Wimmer F11's point C, on the modiolus at the basal turn, down to 1 mm voxels and in any
 * voxel order (docs/cochlear-view.md). Those are two different points, so this is no strict bound. On a 1.5 mm CT, too
 * coarse for the locator, they lay 10 to 25 mm apart. */
export const AGREEMENT_MM = 5;
/** How far the inner-ear model's cochlea lies from the finder's point (both patient mm) when that is more than
 * AGREEMENT_MM, so the app measures nothing; null when the two agree. */
export function strayMm(ear: Vec3, found: Vec3): number | null {
  const apart = Math.hypot(...found.map((value, axis) => value - ear[axis]));
  return apart > AGREEMENT_MM ? apart : null;
}
