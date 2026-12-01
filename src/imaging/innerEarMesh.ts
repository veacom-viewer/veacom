// The inner ear's surface from the research model's outline (research, not for clinical use): marching tetrahedra on
// the outline field, its vertices shared along the grid edges (a welded mesh), then Taubin smoothing that never moves a
// vertex farther than a set distance. A port of cochlea-autoresearch view3d/lib/mesh.py, which follows volume3d.ts's
// cube and tetrahedra so the two triangulate alike; tests/innerEarMesh.test.ts checks it against mesh.py's vectors.
import { invertAffine } from './innerEar';
import { CUBE, TETRAHEDRA } from './volume3d';

/** A closed surface in patient mm: positions xyz interleaved, triangles counter-clockwise seen from outside. */
export interface Surface { positions: Float64Array; indices: Uint32Array }

/** The next float32 above `value` (numpy's nextafter towards +inf), for a positive finite value. */
function nextFloat32Up(value: number): number {
  const box = new Float32Array([value]), bits = new Uint32Array(box.buffer);
  bits[0] += value >= 0 ? 1 : -1;
  return box[0];
}

/** The surface {field >= level} of a field on a grid, in world mm. `field` is C-ordered over `shape` (the last axis
 * fastest); `affine` (4 × 4, row-major) takes an index (i, j, k) to world. With `pad`, a value below the level is put
 * around the grid so every surface closes. A value equal to the level is moved just inside, so no vertex falls on a
 * grid point. Vertices come in the order of their grid edge's key, min · N + max of its ends' flat indices. */
export function marchingTetrahedra(field: ArrayLike<number>, shape: readonly [number, number, number], affine: readonly (readonly number[])[], level = 0.5, pad: number | null = 0): Surface {
  let [nx, ny, nz] = shape;
  if (field.length !== nx * ny * nz) throw new Error('The field does not fill its grid.');
  const a = affine.map(row => [...row]);
  let f = Float32Array.from(field);
  if (pad !== null) {
    const padded = new Float32Array((nx + 2) * (ny + 2) * (nz + 2)).fill(Math.fround(pad));
    for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) {
      padded.set(f.subarray((i * ny + j) * nz, (i * ny + j + 1) * nz), ((i + 1) * (ny + 2) + j + 1) * (nz + 2) + 1);
    }
    f = padded;
    for (let row = 0; row < 3; row++) a[row][3] -= a[row][0] + a[row][1] + a[row][2];
    nx += 2; ny += 2; nz += 2;
  }
  const levelF = Math.fround(level), nudged = nextFloat32Up(levelF);
  for (let index = 0; index < f.length; index++) if (f[index] === levelF) f[index] = nudged;
  const size = f.length, strideI = ny * nz, strideJ = nz;
  const inside = (flat: number) => f[flat] >= levelF;
  const corner = CUBE.map(([di, dj, dk]) => di * strideI + dj * strideJ + dk);
  // Cubes with corners on both sides, in C order.
  const cubes: number[] = [];
  for (let i = 0; i < nx - 1; i++) for (let j = 0; j < ny - 1; j++) for (let k = 0; k < nz - 1; k++) {
    const base = i * strideI + j * strideJ + k;
    let count = 0;
    for (const offset of corner) if (inside(base + offset)) count++;
    if (count > 0 && count < 8) cubes.push(base);
  }
  const position = (flat: number): [number, number, number] => [Math.floor(flat / strideI), Math.floor(flat / strideJ) % ny, flat % nz];
  // Triangles as the grid edges their corners lie on, with an outward reference: per tetrahedron, then per case, then
  // per polygon, over every cube, as mesh.py orders them.
  const POLYGONS: Record<number, ReadonlyArray<ReadonlyArray<readonly [number, number]>>> = {
    1: [[[0, 1], [0, 2], [0, 3]]], 3: [[[0, 3], [1, 3], [2, 3]]], 2: [[[0, 2], [0, 3], [1, 3]], [[0, 2], [1, 3], [1, 2]]],
  };
  const edges: number[] = [], references: number[] = [];
  for (const tetrahedron of TETRAHEDRA) {
    const rows: Array<{ ordered: number[]; inCount: number; outward: [number, number, number] }> = [];
    for (const base of cubes) {
      const ends = tetrahedron.map(vertex => base + corner[vertex]);
      const flags = ends.map(inside), inCount = flags.filter(Boolean).length;
      if (inCount === 0 || inCount === 4) continue;
      const ordered = [...ends.filter((_, index) => flags[index]), ...ends.filter((_, index) => !flags[index])];
      const outward: [number, number, number] = [0, 0, 0];
      ends.forEach((end, index) => {
        const p = position(end), weight = flags[index] ? -1 / inCount : 1 / (4 - inCount);
        for (let axis = 0; axis < 3; axis++) outward[axis] += p[axis] * weight;
      });
      rows.push({ ordered, inCount, outward });
    }
    for (const count of [1, 3, 2]) {
      for (const polygon of POLYGONS[count]) {
        for (const row of rows) {
          if (row.inCount !== count) continue;
          for (const [from, to] of polygon) {
            const p = row.ordered[from], q = row.ordered[to];
            edges.push(Math.min(p, q), Math.max(p, q));
          }
          references.push(...row.outward);
        }
      }
    }
  }
  if (!edges.length) return { positions: new Float64Array(0), indices: new Uint32Array(0) };
  // One vertex per grid edge, in the order of its key.
  const keys = new Float64Array(edges.length / 2);
  for (let index = 0; index < keys.length; index++) keys[index] = edges[2 * index] * size + edges[2 * index + 1];
  const unique = Float64Array.from(new Set(keys)).sort();
  const vertexOf = new Map<number, number>();
  unique.forEach((key, index) => vertexOf.set(key, index));
  const indexSpace = new Float64Array(unique.length * 3);
  unique.forEach((key, index) => {
    const low = Math.floor(key / size), high = key - low * size;
    const t = (levelF - f[low]) / (f[high] - f[low]), p = position(low), q = position(high);
    for (let axis = 0; axis < 3; axis++) indexSpace[3 * index + axis] = p[axis] + t * (q[axis] - p[axis]);
  });
  const triangleCount = keys.length / 3, faces = new Uint32Array(keys.length);
  for (let index = 0; index < keys.length; index++) faces[index] = vertexOf.get(keys[index])!;
  // Each triangle faces its outward reference in index space; a mirroring affine turns them all inside out.
  const mirrored = determinant(a) < 0;
  for (let triangle = 0; triangle < triangleCount; triangle++) {
    const [p0, p1, p2] = [0, 1, 2].map(corner3 => faces[3 * triangle + corner3] * 3);
    const u = [0, 1, 2].map(axis => indexSpace[p1 + axis] - indexSpace[p0 + axis]), v = [0, 1, 2].map(axis => indexSpace[p2 + axis] - indexSpace[p0 + axis]);
    const normal = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const facing = normal[0] * references[3 * triangle] + normal[1] * references[3 * triangle + 1] + normal[2] * references[3 * triangle + 2];
    if ((facing < 0) !== mirrored) [faces[3 * triangle + 1], faces[3 * triangle + 2]] = [faces[3 * triangle + 2], faces[3 * triangle + 1]];
  }
  const world = new Float64Array(indexSpace.length);
  for (let vertex = 0; vertex < unique.length; vertex++) for (let row = 0; row < 3; row++) {
    world[3 * vertex + row] = a[row][0] * indexSpace[3 * vertex] + a[row][1] * indexSpace[3 * vertex + 1] + a[row][2] * indexSpace[3 * vertex + 2] + a[row][3];
  }
  return dropDegenerate(world, faces);
}

function determinant(a: readonly (readonly number[])[]): number {
  return a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1]) - a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0]) + a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]);
}

/** The surface without triangles that repeat a vertex, and without vertices no triangle uses (renumbered in order). */
function dropDegenerate(positions: Float64Array, faces: Uint32Array): Surface {
  const kept: number[] = [];
  for (let index = 0; index < faces.length; index += 3) {
    const [p, q, r] = [faces[index], faces[index + 1], faces[index + 2]];
    if (p !== q && q !== r && p !== r) kept.push(p, q, r);
  }
  const used = Uint32Array.from(new Set(kept)).sort(), renumber = new Map<number, number>();
  used.forEach((vertex, index) => renumber.set(vertex, index));
  const out = new Float64Array(used.length * 3);
  used.forEach((vertex, index) => out.set(positions.subarray(3 * vertex, 3 * vertex + 3), 3 * index));
  return { positions: out, indices: Uint32Array.from(kept, vertex => renumber.get(vertex)!) };
}

/** Each vertex's neighbours along the triangles' edges, each once. */
function neighbours(vertexCount: number, indices: Uint32Array): number[][] {
  const lists = Array.from({ length: vertexCount }, () => new Set<number>());
  for (let index = 0; index < indices.length; index += 3) {
    for (const [p, q] of [[0, 1], [1, 2], [2, 0]]) {
      const a = indices[index + p], b = indices[index + q];
      lists[a].add(b); lists[b].add(a);
    }
  }
  return lists.map(list => [...list]);
}

/** Taubin smoothing: even passes move each vertex `lambda` of the way to its neighbours' mean, odd passes `nu` away
 * from it. With `clampMm`, a vertex never ends farther than that from where it started. */
export function taubin(surface: Surface, lambda = 0.5, nu = 0.52, passes = 20, clampMm: number | null = null): Float64Array {
  const start = surface.positions, count = start.length / 3, around = neighbours(count, surface.indices);
  let current = Float64Array.from(start);
  for (let pass = 0; pass < passes; pass++) {
    const next = new Float64Array(current.length), weight = pass % 2 === 0 ? lambda : -nu;
    for (let vertex = 0; vertex < count; vertex++) {
      const list = around[vertex];
      for (let axis = 0; axis < 3; axis++) {
        let mean = 0;
        for (const other of list) mean += current[3 * other + axis];
        mean = list.length ? mean / list.length : 0;
        const here = current[3 * vertex + axis];
        next[3 * vertex + axis] = here + weight * (mean - here);
      }
      if (clampMm !== null) {
        const offset = [0, 1, 2].map(axis => next[3 * vertex + axis] - start[3 * vertex + axis]), distance = Math.hypot(...offset);
        if (distance > clampMm) for (let axis = 0; axis < 3; axis++) next[3 * vertex + axis] = start[3 * vertex + axis] + offset[axis] * clampMm / distance;
      }
    }
    current = next;
  }
  return current;
}

/** Signed volume, mm³: positive for a closed surface facing out. */
export function surfaceVolume(positions: Float64Array, indices: Uint32Array): number {
  let sum = 0;
  for (let index = 0; index < indices.length; index += 3) {
    const [a, b, c] = [indices[index], indices[index + 1], indices[index + 2]].map(vertex => 3 * vertex);
    const [ax, ay, az] = [positions[a], positions[a + 1], positions[a + 2]], [bx, by, bz] = [positions[b], positions[b + 1], positions[b + 2]];
    const [cx, cy, cz] = [positions[c], positions[c + 1], positions[c + 2]];
    sum += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
  }
  return sum / 6;
}

/** Closed and 2-manifold: every edge shared by exactly two triangles, each direction once. */
export function closedManifold(indices: Uint32Array): boolean {
  const directed = new Set<string>(), undirected = new Map<string, number>();
  for (let index = 0; index < indices.length; index += 3) {
    for (const [p, q] of [[0, 1], [1, 2], [2, 0]]) {
      const a = indices[index + p], b = indices[index + q], key = `${a},${b}`;
      if (directed.has(key)) return false;
      directed.add(key);
      const pair = a < b ? `${a},${b}` : `${b},${a}`;
      undirected.set(pair, (undirected.get(pair) ?? 0) + 1);
    }
  }
  return [...undirected.values()].every(count => count === 2);
}

/** Shading normals from a field's own gradient at each point, pointing outward (towards lower values), as the research
 * demo shades its inner ear (view3d/make_examples.py, field_normals). The field is padded by one zero voxel, its
 * gradient taken by central differences, sampled trilinearly with the edges held, and turned into the world by the
 * inverse affine's transpose. Shading only: the geometry stays the mesh's. `field` is C-ordered over `shape`. */
export function fieldNormals(field: ArrayLike<number>, shape: readonly [number, number, number], affine: readonly (readonly number[])[], positions: ArrayLike<number>): Float32Array {
  const [nx, ny, nz] = shape, px = nx + 2, py = ny + 2, pz = nz + 2, size = px * py * pz;
  const padded = new Float32Array(size);
  for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) for (let k = 0; k < nz; k++) padded[((i + 1) * py + j + 1) * pz + k + 1] = field[(i * ny + j) * nz + k];
  // numpy.gradient: central differences inside, one-sided at the two faces of each axis.
  const counts = [px, py, pz], strides = [py * pz, pz, 1], gradient = [new Float32Array(size), new Float32Array(size), new Float32Array(size)];
  for (let i = 0; i < px; i++) for (let j = 0; j < py; j++) for (let k = 0; k < pz; k++) {
    const at = (i * py + j) * pz + k, place = [i, j, k];
    for (let axis = 0; axis < 3; axis++) {
      const step = strides[axis], here = place[axis], last = counts[axis] - 1;
      gradient[axis][at] = here === 0 ? padded[at + step] - padded[at] : here === last ? padded[at] - padded[at - step] : (padded[at + step] - padded[at - step]) / 2;
    }
  }
  const inverse = invertAffine(affine.map(row => [...row])), normals = new Float32Array(positions.length);
  /** One gradient component at a padded index, trilinearly, beyond the edges as at them (map_coordinates' "nearest"). */
  const sample = (values: Float32Array, index: readonly number[]) => {
    const low = index.map((value, axis) => Math.floor(Math.min(Math.max(value, 0), counts[axis] - 1)));
    const fraction = index.map((value, axis) => Math.min(Math.max(value, 0), counts[axis] - 1) - low[axis]);
    let total = 0;
    for (let corner = 0; corner < 8; corner++) {
      let weight = 1, at = 0;
      for (let axis = 0; axis < 3; axis++) {
        const up = (corner >> axis) & 1, place = Math.min(low[axis] + up, counts[axis] - 1);
        weight *= up ? fraction[axis] : 1 - fraction[axis];
        at += place * strides[axis];
      }
      if (weight) total += weight * values[at];
    }
    return total;
  };
  for (let vertex = 0; vertex < positions.length; vertex += 3) {
    const point = [positions[vertex], positions[vertex + 1], positions[vertex + 2]];
    const index = [0, 1, 2].map(row => inverse[row][0] * point[0] + inverse[row][1] * point[1] + inverse[row][2] * point[2] + inverse[row][3] + 1);
    const inIndex = [0, 1, 2].map(axis => sample(gradient[axis], index));
    const world = [0, 1, 2].map(column => inIndex[0] * inverse[0][column] + inIndex[1] * inverse[1][column] + inIndex[2] * inverse[2][column]);
    const length = Math.max(Math.hypot(world[0], world[1], world[2]), 1e-9);
    normals.set([-world[0] / length, -world[1] / length, -world[2] / length], vertex);
  }
  return normals;
}
