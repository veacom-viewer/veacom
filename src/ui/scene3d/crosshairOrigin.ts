// Tracks patient-mm crosshair tuples that originated from a 3D bone-surface pick (3D Pick / Burr / surface-snapped
// landmark) rather than a 2D MPR slice click. Storing origin on the point reference via WeakSet survives VolumeView
// unmounts (Escape -> reopen 3D) and same-frame series switches without leaking memory or bloating the main bundle.
import type { Vec3 } from '../../model';

const SURFACE_PICKED_POINTS = new WeakSet<readonly [number, number, number]>();

/** Marks a patient-mm crosshair tuple as coming from a 3D surface pick and returns it. */
export function markSurfacePickedPoint(point: Vec3): Vec3 {
  SURFACE_PICKED_POINTS.add(point);
  return point;
}

/** True when `point` was produced by a 3D surface pick rather than a 2D MPR slice click. */
export function isSurfacePickedPoint(point: Vec3 | null | undefined): boolean {
  return point !== null && point !== undefined && SURFACE_PICKED_POINTS.has(point);
}
