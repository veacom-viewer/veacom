import type { Vec3, Volume } from '../../model';
import { dot, indexToWorld } from '../geometry';
import type { MeshCrop } from './meshCodec';

export interface BoneComponent {
  count: number;
  /** Source-grid coordinates of one foreground voxel and the inclusive bounds of the component. */
  seed: Vec3;
  indexMin: Vec3;
  indexMax: Vec3;
  /** Patient LPS coordinates in millimetres. */
  centroid: Vec3;
  boundsMin: Vec3;
  boundsMax: Vec3;
  /** Shortest distance to a voxel centre in millimetres, in landmark order. */
  distances: number[];
}

/** Find face-connected threshold components on the same source grid and at the same HU level as the mesh engine. */
function* scanComponents(volume: Volume, thresholdHu: number, crop: MeshCrop, points: readonly Vec3[], minCount: number): Generator<void, BoneComponent[]> {
  const { series, data } = volume;
  const [nx, ny, nz] = series.dimensions;
  const [x0, y0, z0] = crop.min;
  const [x1, y1, z1] = crop.max;
  const width = x1 - x0 + 1, height = y1 - y0 + 1, depth = z1 - z0 + 1;
  const plane = width * height, size = plane * depth;
  const threshold = Math.fround(thresholdHu);
  if (data.length !== nx * ny * nz || series.components === 3 || volume.sourceFrameIndex !== undefined ||
      crop.min.some((v, i) => !Number.isInteger(v) || v < 0 || v > crop.max[i]) ||
      crop.max.some((v, i) => !Number.isInteger(v) || v >= series.dimensions[i]) ||
      size > 0xffff_ffff || !Number.isFinite(threshold)) return [];

  // Store one bit per voxel. Clearing a whole run as soon as it is discovered means it enters the stack once.
  const bits = new Uint32Array(Math.ceil(size / 32));
  const float32 = data instanceof Float32Array;
  let offset = 0, work = 0;
  for (let z = z0; z <= z1; z++) {
    const range = series.frameMetadata?.[z]?.paddingRange ?? series.paddingRange;
    const a = range && float32 ? Math.fround(range[0]) : range?.[0];
    const b = range && float32 ? Math.fround(range[1]) : range?.[1];
    const padMin = a !== undefined && b !== undefined ? Math.min(a, b) : Infinity;
    const padMax = a !== undefined && b !== undefined ? Math.max(a, b) : -Infinity;
    for (let y = y0; y <= y1; y++) {
      const start = (z * ny + y) * nx + x0;
      for (let i = start; i < start + width; i++, offset++) {
        const value = data[i];
        if (Math.fround(value) >= threshold && Number.isFinite(value) && (value < padMin || value > padMax)) {
          bits[offset >>> 5] |= 1 << (offset & 31);
        }
      }
      work += width;
      if (work >= 65_536) { work = 0; yield; }
    }
  }
  const isSet = (i: number) => (bits[i >>> 5] & (1 << (i & 31))) !== 0;
  const stack: number[] = [];
  function takeRun(i: number, row: number): number {
    let lo = i, hi = i;
    while (lo > row && isSet(lo - 1)) lo--;
    while (hi + 1 < row + width && isSet(hi + 1)) hi++;
    for (let j = lo; j <= hi; j++) bits[j >>> 5] &= ~(1 << (j & 31));
    stack.push(lo, hi);
    return hi;
  }
  function visitRow(lo: number, hi: number, row: number) {
    for (let i = lo; i <= hi; i++) {
      if (isSet(i)) i = takeRun(i, row);
    }
  }

  const { direction, spacing } = series;
  const step: Vec3 = [direction[0] * spacing[0], direction[3] * spacing[0], direction[6] * spacing[0]];
  const stepSq = dot(step, step);
  const components: BoneComponent[] = [];
  for (let word = 0; word < bits.length; word++) {
    if ((word & 16_383) === 0) yield;
    while (bits[word] !== 0) {
      const first = word * 32 + 31 - Math.clz32(bits[word] & -bits[word]);
      const seed: Vec3 = [first % width + x0, Math.floor(first / width) % height + y0, Math.floor(first / plane) + z0];
      const indexMin: Vec3 = [...seed], indexMax: Vec3 = [...seed];
      const sum: Vec3 = [0, 0, 0];
      const boundsMin: Vec3 = [Infinity, Infinity, Infinity], boundsMax: Vec3 = [-Infinity, -Infinity, -Infinity];
      const distances = points.map(() => Infinity);
      let count = 0;
      takeRun(first, first - first % width);
      while (stack.length) {
        const hi = stack.pop()!, lo = stack.pop()!;
        const x = lo % width, row = lo - x;
        const y = Math.floor(row / width) % height, z = Math.floor(row / plane);
        const run = hi - lo;
        const start: Vec3 = [x0 + x, y0 + y, z0 + z];
        const position = indexToWorld(series, start);
        count += run + 1;
        for (let axis = 0; axis < 3; axis++) {
          const end = position[axis] + step[axis] * run;
          boundsMin[axis] = Math.min(boundsMin[axis], position[axis], end);
          boundsMax[axis] = Math.max(boundsMax[axis], position[axis], end);
          indexMin[axis] = Math.min(indexMin[axis], start[axis]);
          indexMax[axis] = Math.max(indexMax[axis], start[axis] + (axis === 0 ? run : 0));
          sum[axis] += (position[axis] + end) * 0.5 * (run + 1);
        }
        for (let p = 0; p < points.length; p++) {
          const dx = points[p][0] - position[0], dy = points[p][1] - position[1], dz = points[p][2] - position[2];
          const nearest = Math.max(0, Math.min(run, Math.round((dx * step[0] + dy * step[1] + dz * step[2]) / stepSq)));
          const distanceSq = (dx - nearest * step[0]) ** 2 + (dy - nearest * step[1]) ** 2 + (dz - nearest * step[2]) ** 2;
          distances[p] = Math.min(distances[p], distanceSq);
        }
        if (y > 0) visitRow(lo - width, hi - width, row - width);
        if (y + 1 < height) visitRow(lo + width, hi + width, row + width);
        if (z > 0) visitRow(lo - plane, hi - plane, row - plane);
        if (z + 1 < depth) visitRow(lo + plane, hi + plane, row + plane);
        work += 64 + run;
        if (work >= 65_536) { work = 0; yield; }
      }
      if (count >= minCount) {
        components.push({ count, seed, indexMin, indexMax, centroid: [sum[0] / count, sum[1] / count, sum[2] / count],
          boundsMin, boundsMax, distances: distances.map(Math.sqrt) });
      }
    }
  }
  return components;
}

export function boneComponents(volume: Volume, thresholdHu: number, crop: MeshCrop, points: readonly Vec3[], minCount = 1): BoneComponent[] {
  const scan = scanComponents(volume, thresholdHu, crop, points, minCount);
  let part = scan.next();
  while (!part.done) part = scan.next();
  return part.value;
}

export async function boneComponentsAsync(volume: Volume, thresholdHu: number, crop: MeshCrop, points: readonly Vec3[],
  minCount = 1, isCurrent?: () => boolean): Promise<BoneComponent[]> {
  const scan = scanComponents(volume, thresholdHu, crop, points, minCount);
  let deadline = performance.now() + 16;
  for (;;) {
    if (isCurrent && !isCurrent()) throw new DOMException('Bone selection cancelled.', 'AbortError');
    const part = scan.next();
    if (part.done) return part.value;
    if (performance.now() >= deadline) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      deadline = performance.now() + 16;
    }
  }
}
