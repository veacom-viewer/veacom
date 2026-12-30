import type { Vec3 } from '../../model';
import { segmentDistanceSquared } from '../geometry';
import type { SurgicalTriMesh } from './meshCodec';
import { sliceMeshWithMpr } from './mprSlice';
import { scale3, unit3 } from './se3';

// Dropping the dominant normal component projects every ring into the same nonsingular plane.
function enclosingArea(points: readonly Vec3[], origin: Vec3, u: number, v: number) {
  let area = 0;
  let inside = false;
  let onEdge = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const ax = points[j][u] - origin[u], ay = points[j][v] - origin[v];
    const bx = points[i][u] - origin[u], by = points[i][v] - origin[v];
    const cross = ax * by - ay * bx;
    area += cross;
    if ((ay > 0) !== (by > 0) && cross / (by - ay) > 0) inside = !inside;
    const dx = bx - ax, dy = by - ay;
    if (ax * bx + ay * by <= 0 && cross * cross <= 1e-14 * (dx * dx + dy * dy)) onEdge = true;
  }
  return inside || onEdge ? { area: Math.abs(area), onEdge } : null;
}

function onBoundary(point: Vec3, ring: readonly Vec3[]): boolean {
  return ring.some((b, i) => segmentDistanceSquared(point, ring[(i + ring.length - 1) % ring.length], b) < 1e-12);
}

/** Outer cortical ring around the cut origin in patient mm. Tangencies and cuts in empty space have no hinge. */
export function cutCorticalContour(mesh: SurgicalTriMesh, origin: Vec3, normal: Vec3): readonly Vec3[] {
  const n = unit3(normal);
  if (!n) return [];
  const absolute = n.map(Math.abs);
  const axis = absolute.indexOf(Math.max(...absolute));
  const u = (axis + 1) % 3, v = (axis + 2) % 3;
  const enclosingRing = (direction: Vec3) => {
    let area = 0;
    let points: readonly Vec3[] = [];
    let onBoundaryCount = 0;
    for (const contour of sliceMeshWithMpr(mesh.positions, mesh.indices, { center: origin, normal: direction }, { id: 'cortex', color: '' })) {
      if (contour.kind !== 'polygon') continue;
      const candidate = enclosingArea(contour.points, origin, u, v);
      if (!candidate || candidate.area === 0) continue;
      if (candidate.onEdge) onBoundaryCount++;
      if (candidate.area > area) {
        points = contour.points;
        area = candidate.area;
      }
    }
    return { area, points: onBoundaryCount > 1 ? [] : points };
  };
  const front = enclosingRing(n);
  if (!front.points.length) return [];
  // The slicer assigns on-plane vertices to its positive half. A genuinely cut cortex must
  // enclose the origin on both sides, even if the plane coincides with a face of another bone.
  const back = enclosingRing(scale3(n, -1));
  if (!back.points.length || Math.abs(front.area - back.area) > 1e-6 * front.area) return [];
  // Ordinary crossings reuse the same indexed edges in both directions. Coplanar faces
  // can instead have two different rims of the same area (e.g. an abrupt offset shaft).
  const same = front.points.length === back.points.length && front.points.every((p, i) =>
    p[0] === back.points[i][0] && p[1] === back.points[i][1] && p[2] === back.points[i][2]);
  if (!same && (!front.points.every(p => onBoundary(p, back.points)) || !back.points.every(p => onBoundary(p, front.points)))) return [];
  return front.points;
}
