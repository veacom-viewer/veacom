// Exact 3D-to-2D MPR plane intersection slicer in patient mm: projects 3D planes, line segments, landmarks,
// finite cylinders (IM nails, screws, bone shafts), and triangle SurfaceMeshes onto any axial, coronal, sagittal,
// or oblique MPR PlaneFrame so 3D surgical scenes stay synchronized across all linked 2D slices at 60 fps.
import type { Vec3 } from '../../model';
import type { PlaneFrame } from '../geometry';
import { add3, applyRigid3, cross3, dot3, norm3, scale3, sub3, unit3, type Rigid3 } from './se3';

export type SurgicalPrimitive3D =
  | { id: string; kind: 'plane'; point: Vec3; normal: Vec3; halfExtentMm?: number; color: string; dashed?: boolean; label?: string }
  | { id: string; kind: 'segment'; a: Vec3; b: Vec3; color: string; dashed?: boolean; label?: string }
  | { id: string; kind: 'point'; point: Vec3; radiusMm?: number; color: string; label?: string }
  | { id: string; kind: 'cylinder'; a: Vec3; b: Vec3; radiusMm: number; color: string; fill?: string; label?: string }
  | { id: string; kind: 'mesh'; positions: Float32Array | Float64Array; indices: Uint32Array; transform?: Rigid3; color: string; fill?: string; label?: string };

export interface MprSliceContour {
  readonly id: string;
  readonly groupId?: string;
  readonly kind: 'polyline' | 'polygon' | 'point';
  readonly points: readonly Vec3[];
  readonly color: string;
  readonly fill?: string;
  readonly dashed?: boolean;
  readonly label?: string;
  readonly radiusMm?: number;
}

/** Intersects a 3D plane primitive with an MPR PlaneFrame, returning a world-mm 2-point line segment or null. */
export function slicePlaneWithMpr(
  prim: Extract<SurgicalPrimitive3D, { kind: 'plane' }>,
  mpr: PlaneFrame,
): MprSliceContour | null {
  const n1 = unit3(mpr.normal), n2 = unit3(prim.normal);
  if (!n1 || !n2) return null;
  const lineDir = unit3(cross3(n1, n2));
  if (!lineDir) return null; // Planes are parallel.
  // Find point on the intersection line closest to `prim.point`:
  // Move from `prim.point` along direction perpendicular to `lineDir` inside `prim` plane until it hits `mpr`.
  const inPrim = cross3(n2, lineDir);
  const denom = dot3(inPrim, n1);
  if (Math.abs(denom) < 1e-12) return null;
  const t = dot3(sub3(mpr.center, prim.point), n1) / denom;
  const closest = add3(prim.point, scale3(inPrim, t));
  const half = prim.halfExtentMm ?? Math.hypot(mpr.widthMm, mpr.heightMm) * 0.6;
  // When `halfExtentMm` bounds a finite circular cutting disc, clip chord length strictly to the disc radius.
  let span = half;
  if (prim.halfExtentMm !== undefined) {
    const radialDist = Math.abs(t);
    if (radialDist >= prim.halfExtentMm) return null;
    span = Math.sqrt(prim.halfExtentMm * prim.halfExtentMm - radialDist * radialDist);
  }
  return {
    id: prim.id,
    kind: 'polyline',
    points: [sub3(closest, scale3(lineDir, span)), add3(closest, scale3(lineDir, span))],
    color: prim.color,
    dashed: prim.dashed,
    label: prim.label,
  };
}

/** Intersects a 3D line segment with an MPR PlaneFrame (piercing marker or coplanar projected line). */
export function sliceSegmentWithMpr(
  prim: Extract<SurgicalPrimitive3D, { kind: 'segment' }>,
  mpr: PlaneFrame,
): MprSliceContour | null {
  const n = unit3(mpr.normal);
  if (!n) return null;
  const da = dot3(sub3(prim.a, mpr.center), n);
  const db = dot3(sub3(prim.b, mpr.center), n);
  const slab = Math.max(0.5, Math.abs(mpr.step) * 0.75);
  // Segment lies almost inside the slice plane: project whole segment onto the slice.
  if (Math.abs(da) <= slab && Math.abs(db) <= slab) {
    return {
      id: prim.id,
      kind: 'polyline',
      points: [sub3(prim.a, scale3(n, da)), sub3(prim.b, scale3(n, db))],
      color: prim.color,
      dashed: prim.dashed,
      label: prim.label,
    };
  }
  // Segment crosses the slice plane cleanly.
  if ((da <= 0 && db >= 0) || (da >= 0 && db <= 0)) {
    const denom = da - db;
    if (Math.abs(denom) < 1e-12) return null;
    const t = da / denom;
    const hit = add3(prim.a, scale3(sub3(prim.b, prim.a), t));
    return { id: prim.id, kind: 'point', points: [hit], color: prim.color, label: prim.label, radiusMm: 1.5 };
  }
  return null;
}

/** Projects a 3D point landmark onto an MPR slice when it falls within the slice thickness tolerance. */
export function slicePointWithMpr(
  prim: Extract<SurgicalPrimitive3D, { kind: 'point' }>,
  mpr: PlaneFrame,
): MprSliceContour | null {
  const n = unit3(mpr.normal);
  if (!n) return null;
  const d = dot3(sub3(prim.point, mpr.center), n);
  const tolerance = Math.max(1.0, Math.abs(mpr.step) * 1.25);
  if (Math.abs(d) > tolerance) return null;
  return {
    id: prim.id,
    kind: 'point',
    points: [sub3(prim.point, scale3(n, d))],
    color: prim.color,
    label: prim.label,
    radiusMm: prim.radiusMm ?? 2,
  };
}

/**
 * Exact analytical intersection of a finite right circular cylinder `(a, b, radiusMm)` with an arbitrary oblique
 * MPR plane: yields an exact clipped ellipse when piercing the plane, or a longitudinal rectangle when parallel.
 */
export function sliceCylinderWithMpr(
  prim: Extract<SurgicalPrimitive3D, { kind: 'cylinder' }>,
  mpr: PlaneFrame,
  samples = 48,
): MprSliceContour | null {
  const n = unit3(mpr.normal);
  const axisVec = sub3(prim.b, prim.a);
  const cylLen = norm3(axisVec);
  const axis = unit3(axisVec);
  if (!n || !axis || !(prim.radiusMm > 0)) return null;

  const cosTheta = dot3(axis, n);
  const absCos = Math.abs(cosTheta);
  const r = prim.radiusMm;

  // Case 1: Cylinder axis is nearly parallel to the MPR plane -> longitudinal cross-section strip.
  if (absCos < 1e-4) {
    const d = dot3(sub3(prim.a, mpr.center), n);
    if (Math.abs(d) >= r) return null;
    const halfW = Math.sqrt(r * r - d * d);
    const side = unit3(cross3(axis, n));
    if (!side) return null;
    const pa = sub3(prim.a, scale3(n, d));
    const pb = sub3(prim.b, scale3(n, d));
    return {
      id: prim.id,
      kind: 'polygon',
      points: [
        add3(pa, scale3(side, halfW)),
        add3(pb, scale3(side, halfW)),
        sub3(pb, scale3(side, halfW)),
        sub3(pa, scale3(side, halfW)),
      ],
      color: prim.color,
      fill: prim.fill,
      label: prim.label,
    };
  }

  // Case 2: Cylinder axis pierces the MPR plane -> exact oblique ellipse clipped to axial range [0, cylLen].
  const tCenter = dot3(sub3(mpr.center, prim.a), n) / cosTheta;
  const centerOnPlane = add3(prim.a, scale3(axis, tCenter));
  // Minor axis of the ellipse in the MPR plane is perpendicular to both `axis` and `n`; major axis is orthogonal to minor in MPR.
  const minorDir = unit3(cross3(axis, n)) ?? unit3(mpr.u);
  if (!minorDir) return null;
  const majorDir = unit3(cross3(n, minorDir));
  if (!majorDir) return null;
  const minorR = r;
  const majorR = r / absCos;
  // Exact axial projection along the cylinder axis for any point on the ellipse: s(phi) = tCenter + (majorR * cos(phi)) * dot(majorDir, axis).
  const majorAlongAxis = dot3(majorDir, axis);
  const minS = tCenter - Math.abs(majorR * majorAlongAxis);
  const maxS = tCenter + Math.abs(majorR * majorAlongAxis);
  if (maxS < 0 || minS > cylLen) return null;

  // Build exact clipped polygon in 2D ellipse coordinates `(u_minor, v_major)` where `s = tCenter + v_major * majorAlongAxis`.
  const count = Math.max(12, samples);
  const raw: Vec3[] = [];
  for (let i = 0; i < count; i++) {
    const phi = (i / count) * 2 * Math.PI;
    const u = minorR * Math.cos(phi);
    const v = majorR * Math.sin(phi);
    raw.push(add3(centerOnPlane, add3(scale3(minorDir, u), scale3(majorDir, v))));
  }

  // If the entire ellipse lies strictly inside the finite cylinder span [0, cylLen], return directly.
  if (minS >= 0 && maxS <= cylLen) {
    return { id: prim.id, kind: 'polygon', points: raw, color: prim.color, fill: prim.fill, label: prim.label };
  }

  // Clip the ellipse polygon against both end-cap half-spaces `0 <= dot(p - a, axis) <= cylLen` (Sutherland-Hodgman).
  const clipHalfSpace = (poly: Vec3[], sign: 1 | -1, bound: number): Vec3[] => {
    const out: Vec3[] = [];
    const evalS = (p: Vec3) => sign * (dot3(sub3(p, prim.a), axis) - bound);
    for (let i = 0; i < poly.length; i++) {
      const p1 = poly[i], p2 = poly[(i + 1) % poly.length];
      const f1 = evalS(p1), f2 = evalS(p2);
      const in1 = f1 >= -1e-9, in2 = f2 >= -1e-9;
      if (in1) out.push(p1);
      if (in1 !== in2) {
        const alpha = f1 / (f1 - f2);
        out.push(add3(p1, scale3(sub3(p2, p1), alpha)));
      }
    }
    return out;
  };
  const clipped = clipHalfSpace(clipHalfSpace(raw, 1, 0), -1, cylLen);
  if (clipped.length < 3) return null;
  return { id: prim.id, kind: 'polygon', points: clipped, color: prim.color, fill: prim.fill, label: prim.label };
}

/**
 * Slices a 3D triangle mesh against an MPR plane in O(T) time and stitches crossed edges into ordered closed/open
 * contour polylines. Optional `transform` applies an SE(3) rigid motion without allocating a transformed copy of the mesh.
 */
export function sliceMeshWithMpr(
  positions: Float32Array | Float64Array,
  indices: Uint32Array,
  mpr: Pick<PlaneFrame, 'center' | 'normal'>,
  options: { id: string; color: string; fill?: string; label?: string; transform?: Rigid3 },
): MprSliceContour[] {
  const n = unit3(mpr.normal);
  if (!n) return [];
  const vertexCount = positions.length / 3;
  const triCount = indices.length / 3;
  const tx = options.transform;

  // Evaluate signed distance per vertex once (applying SE(3) transform in-plane if provided).
  const signed = new Float64Array(vertexCount);
  const cx = mpr.center[0], cy = mpr.center[1], cz = mpr.center[2];
  const nx = n[0], ny = n[1], nz = n[2];

  if (!tx) {
    for (let i = 0; i < vertexCount; i++) {
      signed[i] = (positions[3 * i] - cx) * nx + (positions[3 * i + 1] - cy) * ny + (positions[3 * i + 2] - cz) * nz;
    }
  } else {
    // Transform plane into mesh-local coordinates once: n_local = R^T * n, d_local = dot(R * p + t - c, n) = dot(p, n_local) + dot(t - c, n).
    const qx = -tx.rotation[0], qy = -tx.rotation[1], qz = -tx.rotation[2], qw = tx.rotation[3];
    const t2x = 2 * (qy * nz - qz * ny), t2y = 2 * (qz * nx - qx * nz), t2z = 2 * (qx * ny - qy * nx);
    const lnx = nx + qw * t2x + (qy * t2z - qz * t2y);
    const lny = ny + qw * t2y + (qz * t2x - qx * t2z);
    const lnz = nz + qw * t2z + (qx * t2y - qy * t2x);
    const offset = (tx.translation[0] - cx) * nx + (tx.translation[1] - cy) * ny + (tx.translation[2] - cz) * nz;
    for (let i = 0; i < vertexCount; i++) {
      signed[i] = positions[3 * i] * lnx + positions[3 * i + 1] * lny + positions[3 * i + 2] * lnz + offset;
    }
  }

  // Nudge exact zeros slightly positive so coplanar vertices split cleanly without degenerate zero-length edges.
  for (let i = 0; i < vertexCount; i++) {
    if (signed[i] === 0) signed[i] = 1e-9;
  }

  // Collect exact edge-keyed crossing segments: edge key `min * vertexCount + max` uniquely identifies welded mesh edges!
  const edgePoints = new Map<number, Vec3>();
  const adjacency = new Map<number, number[]>();

  const crossingPoint = (u: number, v: number): number => {
    const key = u < v ? u * vertexCount + v : v * vertexCount + u;
    if (!edgePoints.has(key)) {
      const du = signed[u], dv = signed[v];
      const alpha = du / (du - dv);
      const localPt: Vec3 = [
        positions[3 * u] + alpha * (positions[3 * v] - positions[3 * u]),
        positions[3 * u + 1] + alpha * (positions[3 * v + 1] - positions[3 * u + 1]),
        positions[3 * u + 2] + alpha * (positions[3 * v + 2] - positions[3 * u + 2]),
      ];
      edgePoints.set(key, tx ? applyRigid3(tx, localPt) : localPt);
    }
    return key;
  };

  for (let t = 0; t < triCount; t++) {
    const a = indices[3 * t], b = indices[3 * t + 1], c = indices[3 * t + 2];
    const da = signed[a] > 0, db = signed[b] > 0, dc = signed[c] > 0;
    if (da === db && db === dc) continue;
    let k1: number, k2: number;
    if (da !== db && da !== dc) {
      k1 = crossingPoint(a, b);
      k2 = crossingPoint(a, c);
    } else if (db !== da && db !== dc) {
      k1 = crossingPoint(b, a);
      k2 = crossingPoint(b, c);
    } else {
      k1 = crossingPoint(c, a);
      k2 = crossingPoint(c, b);
    }
    if (k1 === k2) continue;
    let list1 = adjacency.get(k1);
    if (!list1) { list1 = []; adjacency.set(k1, list1); }
    list1.push(k2);
    let list2 = adjacency.get(k2);
    if (!list2) { list2 = []; adjacency.set(k2, list2); }
    list2.push(k1);
  }

  // Chain edge-crossing keys into ordered loops and open polylines.
  const visited = new Set<number>();
  const contours: MprSliceContour[] = [];
  let loopIdx = 0;

  const traceFrom = (start: number, preferOpen: boolean) => {
    if (visited.has(start)) return;
    const neighbors = adjacency.get(start);
    if (!neighbors?.length) return;
    if (preferOpen && neighbors.length !== 1) return;
    const chain: number[] = [start];
    visited.add(start);
    let prev = -1;
    let curr = start;
    let closed = false;
    for (;;) {
      const nextList = adjacency.get(curr);
      if (!nextList) break;
      let next = -1;
      for (const candidate of nextList) {
        if (candidate === prev) continue;
        if (candidate === start && chain.length >= 3) { closed = true; break; }
        if (!visited.has(candidate)) { next = candidate; break; }
      }
      if (closed || next < 0) break;
      visited.add(next);
      chain.push(next);
      prev = curr;
      curr = next;
    }
    if (chain.length < 2) return;
    const pts: Vec3[] = [];
    for (const key of chain) {
      const pt = edgePoints.get(key);
      if (pt) pts.push(pt);
    }
    if (pts.length < 2) return;
    contours.push({
      id: `${options.id}:${loopIdx++}`,
      groupId: closed ? options.id : undefined,
      kind: closed ? 'polygon' : 'polyline',
      points: pts,
      color: options.color,
      fill: closed ? options.fill : undefined,
      label: loopIdx === 1 ? options.label : undefined,
    });
  };

  for (const key of adjacency.keys()) traceFrom(key, true);
  for (const key of adjacency.keys()) traceFrom(key, false);
  return contours;
}

/** Slices a list of 3D surgical primitives against one MPR PlaneFrame. */
export function slicePrimitivesWithMpr(primitives: readonly SurgicalPrimitive3D[], mpr: PlaneFrame): MprSliceContour[] {
  const out: MprSliceContour[] = [];
  for (const prim of primitives) {
    switch (prim.kind) {
      case 'plane': {
        const c = slicePlaneWithMpr(prim, mpr);
        if (c) out.push(c);
        break;
      }
      case 'segment': {
        const c = sliceSegmentWithMpr(prim, mpr);
        if (c) out.push(c);
        break;
      }
      case 'point': {
        const c = slicePointWithMpr(prim, mpr);
        if (c) out.push(c);
        break;
      }
      case 'cylinder': {
        const c = sliceCylinderWithMpr(prim, mpr);
        if (c) out.push(c);
        break;
      }
      case 'mesh': {
        out.push(...sliceMeshWithMpr(prim.positions, prim.indices, mpr, prim));
        break;
      }
    }
  }
  return out;
}
