import type { Vec3 } from '../../model';
import type { SurgicalTriMesh } from './meshCodec';
import { add3, cross3, dot3, scale3, sub3 } from './se3';

export interface NailWallPlane {
  readonly origin: Vec3;
  readonly normal: Vec3;
}

interface WallHit {
  distanceMm: number;
  closestPoint: Vec3;
  normal: Vec3;
  triangleIndex: number;
}

const LEAF_SIZE = 12;

interface WallIndex {
  readonly order: Uint32Array;
  readonly bounds: Float32Array;
  readonly firstLeaf: number;
}

const indices = new WeakMap<SurgicalTriMesh, WallIndex>();

function vertex(mesh: SurgicalTriMesh, index: number): Vec3 {
  const offset = index * 3;
  return [mesh.positions[offset], mesh.positions[offset + 1], mesh.positions[offset + 2]];
}

// Group spatially nearby faces before building leaf bounds, regardless of triangle storage order.
function spreadBits(value: number): number {
  let x = value & 1023;
  x = (x | x << 16) & 0x030000ff;
  x = (x | x << 8) & 0x0300f00f;
  x = (x | x << 4) & 0x030c30c3;
  return (x | x << 2) & 0x09249249;
}

function wallIndex(mesh: SurgicalTriMesh): WallIndex {
  const existing = indices.get(mesh);
  if (existing) return existing;
  const count = mesh.indices.length / 3;
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < mesh.positions.length; i += 3) {
    for (let axis = 0; axis < 3; axis++) {
      lo[axis] = Math.min(lo[axis], mesh.positions[i + axis]);
      hi[axis] = Math.max(hi[axis], mesh.positions[i + axis]);
    }
  }
  const scale = lo.map((v, i) => hi[i] > v ? 1023 / (hi[i] - v) : 0);
  const codes = new Uint32Array(count);
  const order = new Uint32Array(count);
  for (let face = 0; face < count; face++) {
    order[face] = face;
    const a = 3 * mesh.indices[3 * face], b = 3 * mesh.indices[3 * face + 1], c = 3 * mesh.indices[3 * face + 2];
    for (let axis = 0; axis < 3; axis++) {
      const center = (mesh.positions[a + axis] + mesh.positions[b + axis] + mesh.positions[c + axis]) / 3;
      codes[face] |= spreadBits((center - lo[axis]) * scale[axis]) << axis;
    }
  }
  order.sort((a, b) => codes[a] - codes[b] || a - b);
  let firstLeaf = 1;
  while (firstLeaf * LEAF_SIZE < count) firstLeaf *= 2;
  const bounds = new Float32Array(12 * firstLeaf);
  for (let node = firstLeaf; node < 2 * firstLeaf; node++) {
    const start = (node - firstLeaf) * LEAF_SIZE;
    const n = node * 6;
    bounds.fill(Infinity, n, n + 3);
    bounds.fill(-Infinity, n + 3, n + 6);
    for (let i = start; i < Math.min(start + LEAF_SIZE, count); i++) {
      for (let corner = 0; corner < 3; corner++) {
        const offset = 3 * mesh.indices[3 * order[i] + corner];
        for (let axis = 0; axis < 3; axis++) {
          const v = mesh.positions[offset + axis];
          bounds[n + axis] = Math.min(bounds[n + axis], v);
          bounds[n + 3 + axis] = Math.max(bounds[n + 3 + axis], v);
        }
      }
    }
  }
  for (let node = firstLeaf - 1; node > 0; node--) {
    const n = node * 6, left = n * 2, right = left + 6;
    for (let axis = 0; axis < 3; axis++) {
      bounds[n + axis] = Math.min(bounds[left + axis], bounds[right + axis]);
      bounds[n + 3 + axis] = Math.max(bounds[left + 3 + axis], bounds[right + 3 + axis]);
    }
  }
  const index = { order, bounds, firstLeaf };
  indices.set(mesh, index);
  return index;
}

function planeDistance(p: Vec3, plane: NailWallPlane): number {
  return (p[0] - plane.origin[0]) * plane.normal[0] + (p[1] - plane.origin[1]) * plane.normal[1] + (p[2] - plane.origin[2]) * plane.normal[2];
}

function clip(vertices: Vec3[], plane: NailWallPlane): Vec3[] {
  const result: Vec3[] = [];
  let prev = vertices[vertices.length - 1];
  let before = planeDistance(prev, plane);
  for (const curr of vertices) {
    const after = planeDistance(curr, plane);
    if ((before < 0 && after > 0) || (before > 0 && after < 0)) {
      result.push(add3(prev, scale3(sub3(curr, prev), before / (before - after))));
    }
    if (after >= 0) result.push(curr);
    prev = curr;
    before = after;
  }
  return result;
}

/** Closest point on the original endosteal wall retained by all positive half-spaces. Cut caps are excluded. */
export function retainedWallHit(mesh: SurgicalTriMesh, point: Vec3, planes: readonly NailWallPlane[]): WallHit | null {
  if (!mesh.indices.length) return null;
  const { order, bounds, firstLeaf } = wallIndex(mesh);
  let bestSq = Infinity;
  let best: WallHit | null = null;
  function lowerBound(node: number): number {
    const n = node * 6;
    if (bounds[n] > bounds[n + 3]) return Infinity;
    for (const plane of planes) {
      let support = 0;
      for (let axis = 0; axis < 3; axis++) {
        const far = bounds[n + axis + (plane.normal[axis] >= 0 ? 3 : 0)];
        support += (far - plane.origin[axis]) * plane.normal[axis];
      }
      if (support < 0) return Infinity;
    }
    let sum = 0;
    for (let axis = 0; axis < 3; axis++) {
      const d = Math.max(bounds[n + axis] - point[axis], point[axis] - bounds[n + 3 + axis], 0);
      sum += d * d;
    }
    return sum;
  }

  function examine(face: number): void {
    const a = vertex(mesh, mesh.indices[3 * face]), b = vertex(mesh, mesh.indices[3 * face + 1]), c = vertex(mesh, mesh.indices[3 * face + 2]);
    const normal = cross3(sub3(b, a), sub3(c, a)), normSq = dot3(normal, normal);
    if (!(normSq > 0)) return;
    let polygon = [a, b, c];
    for (const plane of planes) {
      polygon = clip(polygon, plane);
      if (!polygon.length) return;
    }
    const projected = sub3(point, scale3(normal, dot3(sub3(point, a), normal) / normSq));
    // The plane projection is the nearest point if it lies in the source triangle and retained half-spaces.
    let nearest = projected;
    if (!planes.every(plane => planeDistance(projected, plane) >= 0)
      || dot3(cross3(sub3(b, a), sub3(projected, a)), normal) < 0
      || dot3(cross3(sub3(c, b), sub3(projected, b)), normal) < 0
      || dot3(cross3(sub3(a, c), sub3(projected, c)), normal) < 0) {
      let edgeBest = Infinity;
      for (let i = 0; i < polygon.length; i++) {
        const start = polygon[i], edge = sub3(polygon[(i + 1) % polygon.length], start);
        const ab = dot3(edge, edge);
        const t = ab > 0 ? Math.max(0, Math.min(1, dot3(sub3(point, start), edge) / ab)) : 0;
        const candidate = add3(start, scale3(edge, t));
        const delta = sub3(candidate, point), d = dot3(delta, delta);
        if (d < edgeBest) { nearest = candidate; edgeBest = d; }
      }
    }
    const delta = sub3(nearest, point), d = dot3(delta, delta);
    if (d < bestSq || (d === bestSq && best && face < best.triangleIndex)) {
      bestSq = d;
      best = { distanceMm: Math.sqrt(d), closestPoint: nearest, normal: scale3(normal, 1 / Math.sqrt(normSq)), triangleIndex: face };
    }
  }

  function visit(node: number, bound: number): void {
    if (!Number.isFinite(bound) || bound > bestSq) return;
    if (node >= firstLeaf) {
      const start = (node - firstLeaf) * LEAF_SIZE;
      for (let i = start; i < Math.min(start + LEAF_SIZE, order.length); i++) examine(order[i]);
      return;
    }
    const left = 2 * node, right = left + 1;
    const dl = lowerBound(left), dr = lowerBound(right);
    if (dl <= dr) { visit(left, dl); visit(right, dr); }
    else { visit(right, dr); visit(left, dl); }
  }
  visit(1, lowerBound(1));
  return best;
}
