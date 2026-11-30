// What the 3D view draws besides the inner ear's surface (research, not for clinical use): the cochlear frame and its
// axis, the round window, A and B as lines, the first turn's outer wall by angle, the wall past it and the electrode
// beads. A port of cochlea-autoresearch view3d/lib/scene.py (schema "view3d-scene-v1"); its keys are kept so the scene
// can be compared with the research repository's. tests/cochleaScene.test.ts checks it against scene.py's vectors.
//
// Measured: the axis, the round window, A, B and the first turn's wall, from the measurement on the model's outline.
// Estimated: everything past 360° (clinical CT holds the first turn only) and the beads, from A and B alone.
import type { Vec3 } from '../model';
import { angleAtLength } from './cochlea';
import { electrodeTurnLength, OFFSET_MM } from './electrodes';

/** On clinical CT only the first turn is traced; past it the wall is an estimate, whatever the tracker followed. */
const MEASURED_MAX_DEG = 360;
/** The estimated wall rises at the measured slope of the last 180°, at most this, mm per degree. */
const Z_SLOPE_MAX = 0.01;
/** A bead every 2 mm of inserted length, back from the tip: a ruler, not a maker's array. */
const BEAD_STEP_MM = 2;
const LENGTHS_MM = [20, 24, 28, 31.5] as const;

/** What the measurement returns: the frame, the outer wall by whole degree from the round window, and the measures. */
export interface SceneInputs {
  frame: { origin: Vec3; x: Vec3; y: Vec3; z: Vec3; r_rw: number; ccw: boolean };
  curve: { theta: readonly number[]; r: readonly number[]; z: readonly number[]; carried: ReadonlyArray<boolean | number>; join_deg: number; end_deg: number };
  measures: { A: number | null; B: number | null; L360: number | null; end_deg: number; r_at_deg: Readonly<Record<string, number>> };
  round_window: Vec3;
}

export interface SceneLine { value_mm: number; ends: [Vec3, Vec3]; radii_mm: [number, number]; from_deg: number; to_deg: number; plane_height_mm: number; wall_points: [Vec3, Vec3]; status: 'measured' }
export interface Bead { depth_mm: number; deg: number; fit_status: 'estimate' | 'beyond_fit'; xyz: Vec3; wall: 'traced' | 'extrapolated' }
export interface CochleaScene {
  notice: 'Research only, not for clinical use';
  frame: { origin: Vec3; x: Vec3; y: Vec3; z: Vec3; ccw: boolean; r_rw_mm: number };
  axis: { ends: [Vec3, Vec3]; status: 'measured' };
  round_window: { point: Vec3; status: 'measured' };
  A: SceneLine | null; B: SceneLine | null;
  first_turn_wall: { status: 'measured'; points: Array<{ deg: number; xyz: Vec3; r: number; z: number; interpolated: boolean }> };
  wall_beyond_first_turn: { status: 'estimate'; traced_past_360: Array<{ deg: number; xyz: Vec3 }>;
    extrapolated: { from_deg: number; z_slope_mm_per_deg: number; points: Array<{ deg: number; xyz: Vec3 }> } };
  measures: { A_mm: number | null; B_mm: number | null; L360_mm: number | null; end_deg: number; status: 'measured' };
  electrode: { status: 'estimate'; offset_mm: number; electrode_turn_length_mm: number | null; unavailable?: string;
    lengths: Array<{ length_mm: number; tip_deg: number | null; tip_status: string; beads: Bead[]; left_out_before_fit_start_mm: number[] }> };
}

/** d(percentOfBasalTurn)/d(degree): the published shape of the lateral wall's length curve (Schurzig 2018, Eq. 7). */
const slope = (degrees: number) => 3 * 8.3e-8 * degrees ** 2 - 2 * 2.4e-4 * degrees + 0.34;
/** numpy's interp over a rising `xs`, held at the ends. */
function interp(at: number, xs: readonly number[], ys: readonly number[]): number {
  if (at <= xs[0]) return ys[0];
  if (at >= xs[xs.length - 1]) return ys[ys.length - 1];
  let low = 0, high = xs.length - 1;
  while (high - low > 1) { const middle = (low + high) >> 1; if (xs[middle] <= at) low = middle; else high = middle; }
  return ys[low] + (ys[high] - ys[low]) * (at - xs[low]) / (xs[high] - xs[low]);
}

/** The scene from the measurement on one outline. */
export function cochleaScene(inputs: SceneInputs): CochleaScene {
  const { frame, curve, measures } = inputs;
  const world = (degrees: number, r: number, z: number): Vec3 => {
    const theta = degrees * Math.PI / 180, c = r * Math.cos(theta), s = r * Math.sin(theta);
    return [0, 1, 2].map(axis => frame.origin[axis] + c * frame.x[axis] + s * frame.y[axis] + z * frame.z[axis]) as Vec3;
  };
  const traced = (degrees: number) => ({ r: interp(degrees, curve.theta, curve.r), z: interp(degrees, curve.theta, curve.z) });
  // The outer wall: traced to the end of the trace or 360°, whichever comes first; an estimate past it.
  const measuredTo = Math.min(curve.end_deg, MEASURED_MAX_DEG), from = Math.max(curve.join_deg, measuredTo - 180);
  const zSlope = Math.min(Z_SLOPE_MAX, Math.max(0, (traced(measuredTo).z - traced(from).z) / Math.max(measuredTo - from, 1)));
  const wallAt = (degrees: number): { r: number; z: number; where: 'traced' | 'extrapolated' } => {
    if (degrees <= measuredTo) return { ...traced(degrees), where: 'traced' };
    const end = traced(measuredTo);
    return { r: end.r * slope(degrees) / slope(measuredTo), z: end.z + zSlope * (degrees - measuredTo), where: 'extrapolated' };
  };
  // A and B: sums of radii, each drawn in one plane across the axis, at the mean height of its two wall points, so the
  // line is as long as the number it shows.
  const line = (from0: number, to: number, along: Vec3): SceneLine => {
    const r0 = measures.r_at_deg[String(from0)], r1 = measures.r_at_deg[String(to)], z0 = traced(from0).z, z1 = traced(to).z, height = (z0 + z1) / 2;
    const at = (sign: number, radius: number): Vec3 => [0, 1, 2].map(axis => frame.origin[axis] + sign * radius * along[axis] + height * frame.z[axis]) as Vec3;
    return { value_mm: r0 + r1, ends: [at(1, r0), at(-1, r1)], radii_mm: [r0, r1], from_deg: from0, to_deg: to, plane_height_mm: height,
      wall_points: [world(from0, r0, z0), world(to, r1, z1)], status: 'measured' };
  };
  const firstTurn = Array.from({ length: Math.floor(measuredTo) + 1 }, (_, degrees) => ({
    deg: degrees, xyz: world(degrees, curve.r[degrees], curve.z[degrees]), r: curve.r[degrees], z: curve.z[degrees],
    interpolated: degrees < curve.join_deg || Boolean(curve.carried[degrees]),
  }));
  const pastTurn = curve.end_deg > MEASURED_MAX_DEG
    ? Array.from({ length: curve.end_deg - MEASURED_MAX_DEG }, (_, index) => { const degrees = MEASURED_MAX_DEG + 1 + index; return { deg: degrees, xyz: world(degrees, curve.r[degrees], curve.z[degrees]) }; })
    : [];
  const electrode = beads(measures.A, measures.B, wallAt, world);
  const tips = electrode.lengths.flatMap(item => item.tip_deg === null ? [] : [item.tip_deg]);
  const until = Math.min(Math.max(...tips, 720) + 30, 1000);
  const extrapolated = [];
  for (let degrees = Math.floor(measuredTo); degrees <= Math.ceil(until); degrees++) { const at = wallAt(degrees); extrapolated.push({ deg: degrees, xyz: world(degrees, at.r, at.z) }); }
  const highest = Math.max(...curve.z);
  const along = (distance: number): Vec3 => [0, 1, 2].map(axis => frame.origin[axis] + distance * frame.z[axis]) as Vec3;
  return {
    notice: 'Research only, not for clinical use',
    frame: { origin: frame.origin, x: frame.x, y: frame.y, z: frame.z, ccw: frame.ccw, r_rw_mm: frame.r_rw },
    axis: { ends: [along(-1), along(highest + 2)], status: 'measured' },
    round_window: { point: inputs.round_window, status: 'measured' },
    A: measures.A === null ? null : line(0, 180, frame.x),
    B: measures.B === null ? null : line(90, 270, frame.y),
    first_turn_wall: { status: 'measured', points: firstTurn },
    wall_beyond_first_turn: { status: 'estimate', traced_past_360: pastTurn, extrapolated: { from_deg: measuredTo, z_slope_mm_per_deg: zSlope, points: extrapolated } },
    measures: { A_mm: measures.A, B_mm: measures.B, L360_mm: measures.L360, end_deg: measures.end_deg, status: 'measured' },
    electrode,
  };
}

/** Where a lateral-wall array of each length would reach, from A and B alone: a bead every 2 mm back from the tip, on
 * the wall at its angle, 0.35 mm towards the axis. A depth before the fit's start gets no bead. */
function beads(a: number | null, b: number | null, wallAt: (degrees: number) => { r: number; z: number; where: 'traced' | 'extrapolated' },
  world: (degrees: number, r: number, z: number) => Vec3): CochleaScene['electrode'] {
  const turn = a === null || b === null ? null : electrodeTurnLength(a, b);
  const result: CochleaScene['electrode'] = { status: 'estimate', offset_mm: OFFSET_MM, electrode_turn_length_mm: turn, lengths: [] };
  if (turn === null) { result.unavailable = a === null || b === null ? 'no A or B' : 'A and B too small for the 0.35 mm offset path'; return result; }
  for (const length of LENGTHS_MM) {
    const tip = angleAtLength(turn, length), placed: Bead[] = [], leftOut: number[] = [];
    for (let depth = length; depth > 1e-9; depth = Math.round((depth - BEAD_STEP_MM) * 1e6) / 1e6) {
      const reach = angleAtLength(turn, depth);
      if ('unavailable' in reach) { leftOut.push(depth); continue; }
      const at = wallAt(reach.degrees);
      placed.push({ depth_mm: depth, deg: reach.degrees, fit_status: reach.beyond ? 'beyond_fit' : 'estimate', xyz: world(reach.degrees, at.r - OFFSET_MM, at.z), wall: at.where });
    }
    result.lengths.push({ length_mm: length, tip_deg: 'unavailable' in tip ? null : tip.degrees,
      tip_status: 'unavailable' in tip ? 'before_fit_start' : tip.beyond ? 'beyond_fit' : 'estimate', beads: placed, left_out_before_fit_start_mm: leftOut });
  }
  return result;
}
