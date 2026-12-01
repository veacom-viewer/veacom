import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Vec3 } from '../src/model';
import { anatomyDrawing, anatomyPalette, PALETTE_TOKENS, structureKind, structureLook } from '../src/ui/anatomyScene';
import { earView, fitDistance } from '../src/ui/anatomyViews';
import { blendViews, CAMERA_EASE_MS, ease, orbit, squareUp, type CameraView } from '../src/ui/cameraView';
import type { AnatomyGroup, ExampleEar, Structure } from '../src/ui/exampleEar';

const dot = (a: readonly number[], b: readonly number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const near = (a: readonly number[], b: readonly number[], tolerance = 1e-9) => a.every((value, index) => Math.abs(value - b[index]) <= tolerance);
/** A tetrahedron at `x` along the first axis, as a structure: synthetic, no real ear's mesh. */
function structure(id: string, group: AnatomyGroup, x: number, lessCertain = false): Structure {
  return { id, label: id, group, shownAtStart: group !== 'vein', lessCertain, overlap: { thisEar: 0.7, median: 0.7 },
    positions: new Float32Array([x, 0, 0, x + 1, 0, 0, x, 1, 0, x, 0, 1]), indices: new Uint32Array([0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3]) };
}
function ear(change: Partial<ExampleEar> = {}): ExampleEar {
  return {
    name: 'GAMMA', side: 'left', oriented: true, cochlea: { a: 8.8, b: 7.4, firstTurn: 23.2 }, roundWindow: [0, 0, 0],
    recess: { target: [0, 0, 0], entry: [6, 0, 0], drillMm: 1.8, distances: { facial_nerve: 1.2, chorda_tympani: 1.3 },
      closest: { facial_nerve: { onLine: [3, 0, 0], onStructure: [3, 1.2, 0] }, ear_canal: { onLine: [5, 0, 0], onStructure: [5, 2, 0] } } },
    structures: [structure('scala_tympani', 'inner_ear', 0, true), structure('facial_nerve', 'nerve', 2), structure('chorda_tympani', 'nerve', 4, true),
      structure('incus', 'ossicle', 6), structure('external_auditory_canal', 'canal', 8), structure('sinus_dura', 'vein', -6)],
    ...change,
  };
}
const palette = anatomyPalette(token => ({ '--anatomy-nerve': '#c8a44e', '--anatomy-chorda': '#ddc98f' } as Record<string, string>)[token] ?? '');

describe('surrounding anatomy (the example ears’ drawing)', () => {
  it('colours a structure by its kind alone, hatches a less certain one, and lets the canal and drum show through', () => {
    assert.deepEqual(Object.keys(PALETTE_TOKENS), ['ossicle', 'nerve', 'chorda', 'artery', 'vein', 'neutral', 'line']);
    assert.equal(palette.nerve, 0xc8a44e);
    assert.equal(palette.artery, 0x9ba1ab, 'A missing token reads as the neutral grey.');
    const [scala, nerve, chorda, incus, canal] = ear().structures;
    assert.deepEqual([scala, nerve, chorda, incus, canal].map(structureKind), ['cast', 'nerve', 'chorda', 'ossicle', 'neutral']);
    assert.deepEqual(structureLook(chorda, palette), { colour: 0xddc98f, translucent: false, hatched: true });
    assert.deepEqual(structureLook(canal, palette), { colour: palette.neutral, translucent: true, hatched: false });
    assert.equal(structureLook(scala, palette).colour, 'cast');
  });

  it('builds a mesh only when it first shows, and hides what it no longer shows', () => {
    const drawing = anatomyDrawing(ear(), palette), meshes = () => (drawing.group as unknown as { children: unknown[] }).children.length;
    const built = meshes();
    assert.equal(built, 1, 'Only the recess line before anything shows.');
    drawing.setShown('sinus_dura', false);
    assert.equal(meshes(), built, 'Hiding what never showed builds nothing.');
    drawing.setShown('sinus_dura', true);
    assert.equal(meshes(), built + 1);
    assert.equal(drawing.isShown('sinus_dura'), true);
    drawing.setShown('sinus_dura', false);
    assert.equal(drawing.isShown('sinus_dura'), false);
    assert.equal(meshes(), built + 1, 'Hidden, not thrown away.');
    drawing.dispose();
  });

  it('puts the recess words at the file’s points and counts only solid meshes in front of them', () => {
    const drawing = anatomyDrawing(ear(), palette);
    assert.deepEqual(drawing.recessAnchors, [{ neighbour: 'facial_nerve', at: [3, 1.2, 0] }], 'The chorda has a distance but no points: no word.');
    for (const id of ['facial_nerve', 'incus', 'external_auditory_canal']) drawing.setShown(id, true);
    assert.equal(drawing.occluders().length, 2, 'The translucent canal hides nothing.');
    assert.equal(drawing.occluders('facial_nerve').length, 1, 'A word is never hidden by its own structure.');
    assert.deepEqual(drawing.bounds(['facial_nerve', 'incus']), { low: [2, 0, 0], high: [7, 1, 1] });
    assert.equal(drawing.bounds(['nothing']), null);
    drawing.dispose();
  });

  it('looks at the ear from the side of the head, down the recess line from its entry, and at the round window close up', () => {
    const box = { low: [-5, -5, -5] as Vec3, high: [5, 5, 5] as Vec3 };
    const whole = earView(ear(), 'whole', box), right = earView(ear({ side: 'right' }), 'whole', box);
    assert.deepEqual([whole.direction, whole.up], [[1, 0, 0], [0, 0, 1]], 'A left ear from the patient’s left, head up.');
    assert.deepEqual(right.direction, [-1, 0, 0]);
    const recess = earView(ear(), 'recess', box), close = earView(ear({ roundWindow: [0.5, 0, 0] }), 'roundWindow', box);
    assert.deepEqual([recess.target, recess.direction, recess.distance], [[0, 0, 0], [1, 0, 0], 12]);
    assert.ok(Math.abs(dot(recess.up, recess.direction)) < 1e-12);
    assert.deepEqual([close.target, close.distance], [[0.5, 0, 0], 9]);
    // Without the patient's frame nothing claims the head: up is only square to the line of sight.
    const loose = earView(ear({ oriented: false }), 'whole', box);
    assert.deepEqual(loose.direction, [1, 0, 0]);
    assert.ok(Math.abs(dot(loose.up, loose.direction)) < 1e-12);
  });

  it('stands far enough back that every corner of the box is in view', () => {
    const box = { low: [-2, -1, -3] as Vec3, high: [4, 1, 3] as Vec3 }, direction: Vec3 = [0, -1, 0], up: Vec3 = [0, 0, 1], aspect = 1.5;
    const distance = fitDistance(box, direction, up, aspect), half = Math.tan(17.5 * Math.PI / 180);
    for (let corner = 0; corner < 8; corner++) {
      const at = [0, 1, 2].map(axis => ((corner >> axis) & 1 ? box.high[axis] : box.low[axis]) - (box.low[axis] + box.high[axis]) / 2);
      const depth = distance - dot(at, direction);
      assert.ok(Math.abs(at[2]) / depth <= half && Math.abs(at[0]) / depth <= half * aspect, `corner ${corner} out of view`);
    }
  });
});

describe('camera views (the research 3D panes)', () => {
  const from: CameraView = { target: [0, 0, 0], direction: [1, 0, 0], up: [0, 0, 1], distance: 10 };
  const to: CameraView = { target: [2, 0, 0], direction: [0, 1, 0], up: [0, 0, 1], distance: 40 };

  it('keeps up square to the line of sight, whatever is preferred', () => {
    assert.deepEqual(squareUp([0, 0, 1], [[0, 0, 1], [0, 1, 0]]), [0, 1, 0]);
    const up = squareUp([1, 1, 0], [[0.2, 0, 1]]);
    assert.ok(Math.abs(dot(up, [1, 1, 0])) < 1e-12 && Math.abs(Math.hypot(...up) - 1) < 1e-12);
  });

  it('blends two views: target in a line, distance by ratio, the turn the short way', () => {
    assert.equal(blendViews(from, to, 0), from);
    assert.equal(blendViews(from, to, 1), to);
    const half = blendViews(from, to, 0.5);
    assert.ok(near(half.target, [1, 0, 0]));
    assert.ok(Math.abs(half.distance - 20) < 1e-9, 'Half way in ratio: the geometric mean.');
    assert.ok(near(half.direction, [Math.SQRT1_2, Math.SQRT1_2, 0], 1e-9));
    assert.ok(near(half.up, [0, 0, 1], 1e-9));
  });

  it('eases over at most 150 ms, at once when asked for less motion, and stops when told', () => {
    const instant: number[] = [];
    ease(t => instant.push(t), { instant: true });
    assert.deepEqual(instant, [1]);
    let clock = 0;
    const queue: Array<(time: number) => void> = [], steps: number[] = [];
    const run = () => { const next = queue.shift(); next?.(clock); };
    ease(t => steps.push(t), { instant: false, frame: callback => queue.push(callback), cancel: () => {}, now: () => clock });
    for (const time of [50, 100, 150, 200]) { clock = time; run(); }
    assert.equal(CAMERA_EASE_MS, 150);
    assert.equal(steps.at(-1), 1);
    assert.equal(steps.length, 3, 'Done at 150 ms: nothing after.');
    assert.ok(steps[0] > 0 && steps[0] < steps[1]);
    const stopped: number[] = [];
    const stop = ease(t => stopped.push(t), { instant: false, frame: callback => queue.push(callback), cancel: () => {}, now: () => clock });
    stop(); run();
    assert.deepEqual(stopped, []);
  });

  it('turns a view by a drag without bending its frame', () => {
    const turned = orbit(from, 0.4, -0.3);
    assert.ok(Math.abs(Math.hypot(...turned.direction) - 1) < 1e-12 && Math.abs(Math.hypot(...turned.up) - 1) < 1e-12);
    assert.ok(Math.abs(dot(turned.direction, turned.up)) < 1e-12);
  });
});
