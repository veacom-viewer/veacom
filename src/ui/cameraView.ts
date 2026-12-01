// Camera views of the research 3D panes: where the camera looks from, how far, and which way is up on screen. Going from
// one view to the next is eased over at most 150 ms and happens at once when the system asks for reduced motion (design
// guidelines, "Motion with a reason"). The inner-ear view's "Down the axis" and the example ears' views share the ease.
import type { Vec3 } from '../model';

export interface CameraView {
  target: Vec3;
  /** Unit vector from the target to the camera. */
  direction: Vec3;
  /** Unit vector that points up on screen, square to `direction`. */
  up: Vec3;
  distance: number;
}
/** The longest a camera move takes, ms (design guidelines: motion at most 150 ms). */
export const CAMERA_EASE_MS = 150;
export const easeOut = (t: number) => 1 - (1 - t) ** 3;

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const unit = (a: Vec3): Vec3 => scale(a, 1 / Math.hypot(...a));

/** The first of `preferred` that is not along `direction`, made square to it: the up a view keeps on screen. */
export function squareUp(direction: Vec3, preferred: readonly Vec3[]): Vec3 {
  const along = unit(direction);
  for (const candidate of [...preferred, [0, 0, 1], [0, 1, 0], [1, 0, 0]] as Vec3[]) {
    const square: Vec3 = [0, 1, 2].map(axis => candidate[axis] - dot(candidate, along) * along[axis]) as Vec3;
    if (Math.hypot(...square) > 0.2 * Math.hypot(...candidate)) return unit(square);
  }
  return [0, 0, 1];
}

type Quaternion = [number, number, number, number];
/** The camera's turn as a quaternion: its basis (right, up, back) as the columns of a rotation. */
function toQuaternion(view: CameraView): Quaternion {
  const back = unit(view.direction), up = unit(view.up), right = cross(up, back);
  const m = [[right[0], up[0], back[0]], [right[1], up[1], back[1]], [right[2], up[2], back[2]]], trace = m[0][0] + m[1][1] + m[2][2];
  if (trace > 0) { const s = 2 * Math.sqrt(trace + 1); return [s / 4, (m[2][1] - m[1][2]) / s, (m[0][2] - m[2][0]) / s, (m[1][0] - m[0][1]) / s]; }
  if (m[0][0] > m[1][1] && m[0][0] > m[2][2]) { const s = 2 * Math.sqrt(1 + m[0][0] - m[1][1] - m[2][2]); return [(m[2][1] - m[1][2]) / s, s / 4, (m[0][1] + m[1][0]) / s, (m[0][2] + m[2][0]) / s]; }
  if (m[1][1] > m[2][2]) { const s = 2 * Math.sqrt(1 + m[1][1] - m[0][0] - m[2][2]); return [(m[0][2] - m[2][0]) / s, (m[0][1] + m[1][0]) / s, s / 4, (m[1][2] + m[2][1]) / s]; }
  const s = 2 * Math.sqrt(1 + m[2][2] - m[0][0] - m[1][1]);
  return [(m[1][0] - m[0][1]) / s, (m[0][2] + m[2][0]) / s, (m[1][2] + m[2][1]) / s, s / 4];
}
/** The up and back columns of a quaternion's rotation. */
function fromQuaternion([w, x, y, z]: Quaternion): { up: Vec3; back: Vec3 } {
  return { up: [2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x)], back: [2 * (x * z + w * y), 2 * (y * z - w * x), 1 - 2 * (x * x + y * y)] };
}

/** The view a fraction `t` of the way from `from` to `to`: the target in a straight line, the distance evenly in ratio,
 * and the turn the shortest way round. */
export function blendViews(from: CameraView, to: CameraView, t: number): CameraView {
  if (t <= 0) return from;
  if (t >= 1) return to;
  const a = toQuaternion(from), b = toQuaternion(to);
  let cos = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const far = cos < 0 ? -1 : 1;
  cos *= far;
  const angle = Math.acos(Math.min(1, cos)), sin = Math.sin(angle);
  const [wa, wb] = sin < 1e-6 ? [1 - t, t] : [Math.sin((1 - t) * angle) / sin, Math.sin(t * angle) / sin];
  const q = [0, 1, 2, 3].map(index => wa * a[index] + far * wb * b[index]) as Quaternion, size = Math.hypot(...q);
  const { up, back } = fromQuaternion(q.map(value => value / size) as Quaternion);
  return { target: [0, 1, 2].map(axis => from.target[axis] + t * (to.target[axis] - from.target[axis])) as Vec3,
    direction: unit(back), up: unit(up), distance: from.distance * (to.distance / from.distance) ** t };
}

/** Whether the system asks for reduced motion. */
export const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Calls `step` with the eased fraction from 0 to 1 over CAMERA_EASE_MS, once a frame, or once with 1 when the system
 * asks for reduced motion. Returns what stops it. */
export function ease(step: (t: number) => void, options: { instant?: boolean; frame?: (callback: (time: number) => void) => number; cancel?: (id: number) => void; now?: () => number } = {}): () => void {
  if (options.instant ?? reducedMotion()) { step(1); return () => {}; }
  const frame = options.frame ?? requestAnimationFrame, cancel = options.cancel ?? cancelAnimationFrame, now = options.now ?? (() => performance.now());
  const start = now();
  let id = 0, stopped = false;
  const tick = () => {
    if (stopped) return;
    const t = Math.min(1, (now() - start) / CAMERA_EASE_MS);
    step(easeOut(t));
    if (t < 1) id = frame(tick);
  };
  id = frame(tick);
  return () => { stopped = true; cancel(id); };
}

/** The camera's place for a view. */
export const cameraPosition = (view: CameraView): Vec3 => [0, 1, 2].map(axis => view.target[axis] + view.direction[axis] * view.distance) as Vec3;

/** The view turned by `yaw` about its own up and `pitch` about its own right (radians): a drag on the canvas. */
export function orbit(view: CameraView, yaw: number, pitch: number): CameraView {
  const turn = (vector: Vec3, axis: Vec3, angle: number): Vec3 => {
    const c = Math.cos(angle), s = Math.sin(angle), k = unit(axis), along = dot(k, vector), side = cross(k, vector);
    return [0, 1, 2].map(index => vector[index] * c + side[index] * s + k[index] * along * (1 - c)) as Vec3;
  };
  const right = cross(view.up, view.direction);
  const direction = turn(turn(view.direction, view.up, yaw), right, pitch), up = turn(view.up, right, pitch);
  return { ...view, direction: unit(direction), up: unit(up) };
}
