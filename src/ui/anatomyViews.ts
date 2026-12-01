// The example ears' three views (research preview): the whole ear, the facial recess seen down its planned line from the
// entry, and the round window close up along that line. When the file gives no patient frame, nothing claims which way
// is the head or which side is lateral: up is only chosen square to the line of sight.
import type { Vec3 } from '../model';
import { squareUp, type CameraView } from './cameraView';
import type { ExampleEar } from './exampleEar';

export const EAR_VIEWS = ['whole', 'recess', 'roundWindow'] as const;
export type EarView = typeof EAR_VIEWS[number];
/** The pane's vertical field of view, degrees, as the 3D view's. */
export const EAR_FOV_DEG = 35;
/** The camera's distance along `direction` that fits the box whole in a view of this `aspect`, with a little to spare:
 * each corner, as far off the line of sight as it is near the camera, must lie inside the field of view. */
export function fitDistance(box: { low: Vec3; high: Vec3 }, direction: Vec3, up: Vec3, aspect: number): number {
  const half = Math.tan(EAR_FOV_DEG / 2 * Math.PI / 180), right: Vec3 = [up[1] * direction[2] - up[2] * direction[1], up[2] * direction[0] - up[0] * direction[2], up[0] * direction[1] - up[1] * direction[0]];
  const centre = [0, 1, 2].map(axis => (box.low[axis] + box.high[axis]) / 2);
  let distance = 1;
  for (let corner = 0; corner < 8; corner++) {
    const offset = [0, 1, 2].map(axis => ((corner >> axis) & 1 ? box.high[axis] : box.low[axis]) - centre[axis]);
    const across = Math.abs(offset[0] * right[0] + offset[1] * right[1] + offset[2] * right[2]), upward = Math.abs(offset[0] * up[0] + offset[1] * up[1] + offset[2] * up[2]);
    const toward = offset[0] * direction[0] + offset[1] * direction[1] + offset[2] * direction[2];
    distance = Math.max(distance, upward / half + toward, across / (half * aspect) + toward);
  }
  return 1.08 * distance;
}
/** How far behind the entry the recess view stands, and how far from the round window its close view, mm. */
const BEHIND_ENTRY_MM = 6, ROUND_WINDOW_MM = 9;

const unit = (a: Vec3): Vec3 => { const size = Math.hypot(...a); return [a[0] / size, a[1] / size, a[2] / size]; };

/** The camera for `view` of `ear`; `whole` is the box holding the structures shown, `aspect` the canvas' width to height. */
export function earView(ear: ExampleEar, view: EarView, whole: { low: Vec3; high: Vec3 }, aspect = 1.6): CameraView {
  // With the patient frame, up is the head (LPS +z); without it, up is only square to the line of sight.
  const preferred: Vec3[] = ear.oriented ? [[0, 0, 1]] : [[0, 1, 0], [1, 0, 0]];
  const line = ear.recess ? unit([ear.recess.entry[0] - ear.recess.target[0], ear.recess.entry[1] - ear.recess.target[1], ear.recess.entry[2] - ear.recess.target[2]]) : null;
  if (view === 'whole' || !ear.recess || !line) {
    // From the side of the head where the file says which that is (LPS: +x is the patient's left); else from the entry.
    const direction: Vec3 = ear.oriented ? [ear.side === 'left' ? 1 : -1, 0, 0] : line ?? [0, 0, -1], up = squareUp(direction, preferred);
    return { target: [0, 1, 2].map(axis => (whole.low[axis] + whole.high[axis]) / 2) as Vec3, direction, up, distance: fitDistance(whole, direction, up, aspect) };
  }
  const up = squareUp(line, preferred);
  if (view === 'recess') {
    const { entry, target } = ear.recess;
    return { target, direction: line, up, distance: Math.hypot(entry[0] - target[0], entry[1] - target[1], entry[2] - target[2]) + BEHIND_ENTRY_MM };
  }
  return { target: ear.roundWindow ?? ear.recess.target, direction: line, up, distance: ROUND_WINDOW_MM };
}
