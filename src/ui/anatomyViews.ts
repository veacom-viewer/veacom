// The example ears' three views (research preview): the whole of what shows, the facial recess seen down its planned
// line from the entry, and the round window along that line, about 12 mm across. When the file gives no patient frame,
// nothing claims which way is the head or which side is lateral: up is only chosen square to the line of sight.
import type { Vec3 } from '../model';
import { squareUp, type CameraView } from './cameraView';
import type { ExampleEar } from './exampleEar';

export const EAR_VIEWS = ['whole', 'recess', 'roundWindow'] as const;
export type EarView = typeof EAR_VIEWS[number];
/** The pane's vertical field of view, degrees, as the 3D view's. */
export const EAR_FOV_DEG = 35;
const HALF = Math.tan(EAR_FOV_DEG / 2 * Math.PI / 180);
/** How far behind the entry the recess view stands, mm, and how much the round window view shows across its narrower
 * side, mm. */
const BEHIND_ENTRY_MM = 6, ROUND_WINDOW_ACROSS_MM = 12;
/** What the whole view leaves free round what shows, as a share of the frame. */
const MARGIN = 1.06;

const unit = (a: Vec3): Vec3 => { const size = Math.hypot(...a); return [a[0] / size, a[1] / size, a[2] / size]; };
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** The camera looking along `direction` (target to camera) with `up` that shows every point, centred on them as the camera
 * sees them: each point, as far off the line of sight as it is near the camera, inside the field of view. */
export function framePoints(points: readonly Float32Array[], direction: Vec3, up: Vec3, aspect: number): CameraView {
  const right = cross(up, direction), low: Vec3 = [Infinity, Infinity, Infinity], high: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const list of points) for (let at = 0; at < list.length; at += 3) for (let axis = 0; axis < 3; axis++) {
    low[axis] = Math.min(low[axis], list[at + axis]); high[axis] = Math.max(high[axis], list[at + axis]);
  }
  if (!Number.isFinite(low[0])) return { target: [0, 0, 0], direction, up, distance: 50 };
  const middle = [0, 1, 2].map(axis => (low[axis] + high[axis]) / 2) as Vec3;
  // Centre what shows on screen: the middle of its extent across and up, as seen from the line of sight.
  let left = Infinity, rightmost = -Infinity, bottom = Infinity, top = -Infinity;
  for (const list of points) for (let at = 0; at < list.length; at += 3) {
    const offset = [list[at] - middle[0], list[at + 1] - middle[1], list[at + 2] - middle[2]];
    const across = offset[0] * right[0] + offset[1] * right[1] + offset[2] * right[2], upward = offset[0] * up[0] + offset[1] * up[1] + offset[2] * up[2];
    left = Math.min(left, across); rightmost = Math.max(rightmost, across); bottom = Math.min(bottom, upward); top = Math.max(top, upward);
  }
  const shiftAcross = (left + rightmost) / 2, shiftUp = (bottom + top) / 2;
  const target = [0, 1, 2].map(axis => middle[axis] + right[axis] * shiftAcross + up[axis] * shiftUp) as Vec3;
  let distance = 1;
  for (const list of points) for (let at = 0; at < list.length; at += 3) {
    const offset = [list[at] - target[0], list[at + 1] - target[1], list[at + 2] - target[2]];
    const across = Math.abs(offset[0] * right[0] + offset[1] * right[1] + offset[2] * right[2]), upward = Math.abs(offset[0] * up[0] + offset[1] * up[1] + offset[2] * up[2]);
    const toward = offset[0] * direction[0] + offset[1] * direction[1] + offset[2] * direction[2];
    distance = Math.max(distance, MARGIN * upward / HALF + toward, MARGIN * across / (HALF * aspect) + toward);
  }
  return { target, direction, up, distance };
}

/** The camera for `view` of `ear`; `shown` holds the vertices of what shows, `aspect` is the canvas' width to height. */
export function earView(ear: ExampleEar, view: EarView, shown: readonly Float32Array[], aspect = 1.6): CameraView {
  // With the patient frame, up is the head (LPS +z); without it, up is only square to the line of sight.
  const preferred: Vec3[] = ear.oriented ? [[0, 0, 1]] : [[0, 1, 0], [1, 0, 0]];
  const line = ear.recess ? unit([ear.recess.entry[0] - ear.recess.target[0], ear.recess.entry[1] - ear.recess.target[1], ear.recess.entry[2] - ear.recess.target[2]]) : null;
  if (view === 'whole' || !ear.recess || !line) {
    // From the side of the head where the file says which that is (LPS: +x is the patient's left); else from the entry.
    const direction: Vec3 = ear.oriented ? [ear.side === 'left' ? 1 : -1, 0, 0] : line ?? [0, 0, -1];
    return framePoints(shown, direction, squareUp(direction, preferred), aspect);
  }
  const up = squareUp(line, preferred);
  if (view === 'recess') {
    const { entry, target } = ear.recess;
    return { target, direction: line, up, distance: Math.hypot(entry[0] - target[0], entry[1] - target[1], entry[2] - target[2]) + BEHIND_ENTRY_MM };
  }
  // The round window itself (a reference point on the scan's outline), about 12 mm across the screen's narrower side.
  return { target: ear.roundWindow ?? ear.recess.target, direction: line, up, distance: ROUND_WINDOW_ACROSS_MM / 2 / (HALF * Math.min(1, aspect)) };
}
