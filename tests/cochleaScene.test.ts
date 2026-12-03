import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vectors from './fixtures/inner-ear-scene-vectors.json';
import { angleAtLength } from '../src/imaging/cochlea';
import { cochleaScene, type SceneInputs } from '../src/imaging/cochleaScene';
import { electrodeTurnLength } from '../src/imaging/electrodes';
import type { Vec3 } from '../src/model';

// scene_vectors.json from cochlea-autoresearch view3d (make_handover_vectors.py), shipped unchanged: what scene.py
// builds from reference.py's output on the parity phantom phantom_fine_r_cochlea, written to 1e-5 mm and 1e-4°.
const MM = 1.1e-5, DEG = 1e-4;
const expected = vectors.expected;
const near = (actual: number | null, wanted: number | null, tolerance: number, what: string) => {
  if (wanted === null) { assert.equal(actual, null, what); return; }
  assert.ok(actual !== null && Math.abs(actual - wanted) <= tolerance, `${what}: ${actual}, not ${wanted}`);
};
const nearPoint = (actual: Vec3, wanted: readonly number[], what: string) => actual.forEach((value, axis) => near(value, wanted[axis], MM, `${what}[${axis}]`));
/** The vectors' inputs, their points as Vec3. */
function inputsOf(raw: typeof vectors.inputs): SceneInputs {
  const vec = (value: readonly number[]): Vec3 => [value[0], value[1], value[2]];
  const { frame } = raw;
  return { ...raw, frame: { ...frame, origin: vec(frame.origin), x: vec(frame.x), y: vec(frame.y), z: vec(frame.z) }, round_window: vec(raw.round_window) };
}

describe('cochlea scene (scene.py port)', () => {
  const scene = cochleaScene(inputsOf(vectors.inputs));

  it('draws A and B in one plane across the axis, each as long as its value', () => {
    for (const name of ['A', 'B'] as const) {
      const line = scene[name], want = expected[name];
      assert.ok(line);
      near(line.value_mm, want.value_mm, 1e-6, `${name} value`);
      line.ends.forEach((end, index) => nearPoint(end, want.ends[index], `${name} end ${index}`));
      line.wall_points.forEach((point, index) => nearPoint(point, want.wall_points[index], `${name} wall point ${index}`));
      near(line.plane_height_mm, want.plane_height_mm, 1e-6, `${name} height`);
      const span = Math.hypot(...[0, 1, 2].map(axis => line.ends[0][axis] - line.ends[1][axis]));
      near(span, line.value_mm, 1e-9, `${name}: its length is its value`);
    }
    near(scene.A?.value_mm ?? null, 9.2902, 5e-5, 'A');
    near(scene.B?.value_mm ?? null, 8.2147, 5e-5, 'B');
  });

  it('gives the axis, the round window and the 361 measured wall points', () => {
    scene.axis.ends.forEach((end, index) => nearPoint(end, expected.axis.ends[index], `axis end ${index}`));
    nearPoint(scene.round_window.point, expected.round_window.point, 'round window');
    assert.equal(scene.first_turn_wall.points.length, 361);
    scene.first_turn_wall.points.forEach((point, index) => {
      const want = expected.first_turn_wall.points[index];
      assert.equal(point.deg, want.deg);
      nearPoint(point.xyz, want.xyz, `wall ${point.deg}°`);
      assert.equal(point.interpolated, want.interpolated, `wall ${point.deg}°: interpolated`);
    });
  });

  it('marks everything past 360° an estimate, traced or extrapolated', () => {
    assert.equal(scene.wall_beyond_first_turn.status, 'estimate');
    const want = expected.wall_beyond_first_turn;
    assert.equal(scene.wall_beyond_first_turn.traced_past_360.length, want.traced_past_360.length);
    scene.wall_beyond_first_turn.traced_past_360.forEach((point, index) => nearPoint(point.xyz, want.traced_past_360[index].xyz, `traced ${point.deg}°`));
    near(scene.wall_beyond_first_turn.extrapolated.z_slope_mm_per_deg, want.extrapolated.z_slope_mm_per_deg, 1e-6, 'z slope');
    assert.equal(scene.wall_beyond_first_turn.extrapolated.points.length, want.extrapolated.points.length);
    scene.wall_beyond_first_turn.extrapolated.points.forEach((point, index) => nearPoint(point.xyz, want.extrapolated.points[index].xyz, `extrapolated ${point.deg}°`));
    assert.ok(scene.first_turn_wall.points.every(point => point.deg <= 360), 'Nothing past 360° is measured.');
  });

  it('places the beads every 2 mm on the wall at angleAtLength, 0.35 mm in', () => {
    near(scene.electrode.electrode_turn_length_mm, expected.electrode.electrode_turn_length_mm, 1e-6, 'electrode turn');
    const turn = electrodeTurnLength(scene.A!.value_mm, scene.B!.value_mm)!;
    scene.electrode.lengths.forEach((length, index) => {
      const want = expected.electrode.lengths[index];
      assert.equal(length.length_mm, want.length_mm);
      near(length.tip_deg, want.tip_deg, DEG, `${want.length_mm} mm tip`);
      assert.equal(length.beads.length, want.beads.length, `${want.length_mm} mm: beads`);
      length.beads.forEach((bead, beadIndex) => {
        const wanted = want.beads[beadIndex];
        near(bead.depth_mm, wanted.depth_mm, 1e-9, 'depth');
        near(bead.deg, wanted.deg, DEG, `${want.length_mm} mm bead ${beadIndex}`);
        nearPoint(bead.xyz, wanted.xyz, `${want.length_mm} mm bead ${beadIndex}`);
        assert.equal(bead.wall, wanted.wall);
        const reach = angleAtLength(turn, bead.depth_mm);
        assert.ok(!('unavailable' in reach) && Math.abs(reach.degrees - bead.deg) < 1e-4, 'A bead sits at angleAtLength.');
      });
      assert.deepEqual(length.left_out_before_fit_start_mm, want.left_out_before_fit_start_mm);
    });
  });

  it('draws no line for a measure that is missing', () => {
    const inputs = inputsOf(structuredClone(vectors.inputs));
    inputs.measures = { ...inputs.measures, A: null };
    const scene2 = cochleaScene(inputs);
    assert.equal(scene2.A, null);
    assert.equal(scene2.electrode.unavailable, 'no A or B');
    assert.deepEqual(scene2.electrode.lengths, []);
  });
});
