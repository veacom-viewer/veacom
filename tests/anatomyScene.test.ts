import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { LocalizedError } from '../src/i18n';
import type { Vec3 } from '../src/model';
import { anatomyDrawing, anatomyPalette, PALETTE_TOKENS, structureKind, structureLook } from '../src/ui/anatomyScene';
import { earView, framePoints } from '../src/ui/anatomyViews';
import { blendViews, CAMERA_EASE_MS, ease, orbit, squareUp, type CameraView } from '../src/ui/cameraView';
import type { AnatomyGroup, ExampleEar, Structure } from '../src/ui/exampleEar';

const dot = (a: readonly number[], b: readonly number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const near = (a: readonly number[], b: readonly number[], tolerance = 1e-9) => a.every((value, index) => Math.abs(value - b[index]) <= tolerance);
/** A tetrahedron at `x` along the first axis, as a structure: synthetic, no real ear's mesh. */
function structure(id: string, group: AnatomyGroup, x: number, lessCertain = false, solidTriangles = 4): Structure {
  return { id, label: id, group, shownAtStart: group !== 'vein', lessCertain, overlap: { thisEar: 0.7, median: 0.7 },
    positions: new Float32Array([x, 0, 0, x + 1, 0, 0, x, 1, 0, x, 0, 1]), indices: new Uint32Array([0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3]),
    solidTriangles, hasGaps: false };
}
function ear(change: Partial<ExampleEar> = {}): ExampleEar {
  return {
    name: 'GAMMA', side: 'left', oriented: true, cochlea: { a: 8.8, b: 7.4, firstTurn: 23.2 }, roundWindow: [0, 0, 0],
    recess: { target: [0, 0, 0], entry: [6, 0, 0], drillMm: 1.8, distances: { facial_nerve: 1.2, chorda_tympani: 1.3 },
      closest: { facial_nerve: { onLine: [3, 0, 0], onStructure: [3, 1.2, 0] }, ear_canal: { onLine: [5, 0, 0], onStructure: [5, 2, 0] } } },
    structures: [structure('scala_tympani', 'inner_ear', 0, true), structure('facial_nerve', 'nerve', 2, false, 3), structure('chorda_tympani', 'nerve', 4, true),
      structure('incus', 'ossicle', 6), structure('external_auditory_canal', 'canal', 8), structure('sinus_dura', 'vein', -6)],
    ...change,
  };
}
const theme = readFileSync(new URL('../src/theme.css', import.meta.url), 'utf8');
/** The palette as src/theme.css defines it. */
const palette = anatomyPalette(token => new RegExp(`${token}:\\s*([^;]+);`).exec(theme)?.[1] ?? '');

describe('surrounding anatomy (the example ears’ drawing)', () => {
  it('colours a structure by its kind alone, hatches a less certain one, and lets the canal and drum show through', () => {
    assert.deepEqual(Object.keys(PALETTE_TOKENS), ['ossicle', 'nerve', 'chorda', 'artery', 'vein', 'neutral', 'line']);
    for (const token of Object.values(PALETTE_TOKENS)) assert.match(theme, new RegExp(`${token}:\\s*#[0-9a-f]{6};`, 'i'), `${token} in src/theme.css`);
    assert.equal(palette.nerve, 0xc8a44e);
    assert.throws(() => anatomyPalette(token => token === '--anatomy-artery' ? '' : '#000000'),
      (error: unknown) => error instanceof LocalizedError && error.messageKey === 'anatomy.noColour', 'A missing token is an error, never another kind’s colour.');
    const [scala, nerve, chorda, incus, canal] = ear().structures;
    assert.deepEqual([scala, nerve, chorda, incus, canal].map(structureKind), ['cast', 'nerve', 'chorda', 'ossicle', 'neutral']);
    assert.deepEqual(structureLook(chorda, palette), { colour: 0xddc98f, translucent: false, hatched: true });
    assert.deepEqual(structureLook(canal, palette), { colour: palette.neutral, translucent: true, hatched: false });
    assert.equal(structureLook(scala, palette).colour, 'cast');
    assert.equal(structureLook(ear().structures[5], palette).translucent, true, 'The sinus and dura is a layer, so it buries nothing.');
  });

  it('draws a structure’s stray pieces hatched, apart from its substantial ones, whatever its certainty', () => {
    const drawing = anatomyDrawing(ear(), palette);
    drawing.setShown('facial_nerve', true);
    drawing.setShown('incus', true);
    const holders = (drawing.group as unknown as { children: Array<{ children: Array<{ material: { customProgramCacheKey: () => string } }> }> }).children;
    const [nerve, incus] = holders.slice(-2);
    assert.equal(nerve.children.length, 2, 'Three substantial triangles and one stray: two meshes.');
    assert.equal(incus.children.length, 1);
    assert.deepEqual(nerve.children.map(part => part.material.customProgramCacheKey() === 'anatomy-hatched'), [false, true]);
    assert.equal(drawing.occluders().length, 3, 'Both of the nerve’s pieces hide what lies behind them.');
    drawing.dispose();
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
    for (const id of ['incus', 'external_auditory_canal', 'sinus_dura']) drawing.setShown(id, true);
    assert.equal(drawing.occluders().length, 1, 'The translucent canal and sinus hide nothing.');
    drawing.setShown('incus', false);
    assert.equal(drawing.occluders('facial_nerve').length, 0);
    assert.deepEqual(drawing.positionsOf(['incus', 'nothing']).map(list => list[0]), [6]);
    // The drill's width, as a ring square to the line, at the level of the labelled point.
    const line = (drawing.group as unknown as { children: Array<{ children: Array<{ position: { x: number; y: number; z: number } }> }> }).children[0];
    assert.equal(line.children.length, 2, 'The target’s round end and the drill’s ring.');
    assert.deepEqual([line.children[1].position.x, line.children[1].position.y, line.children[1].position.z], [3, 0, 0]);
    drawing.dispose();
  });

  it('looks at the ear from the side of the head, down the recess line from its entry, and at the round window close up', () => {
    const box = [new Float32Array([-5, -5, -5, 5, 5, 5])];
    const whole = earView(ear(), 'whole', box), right = earView(ear({ side: 'right' }), 'whole', box);
    assert.deepEqual([whole.direction, whole.up], [[1, 0, 0], [0, 0, 1]], 'A left ear from the patient’s left, head up.');
    assert.deepEqual(right.direction, [-1, 0, 0]);
    const recess = earView(ear(), 'recess', box), close = earView(ear({ roundWindow: [0.5, 0, 0] }), 'roundWindow', box, 1.5);
    assert.deepEqual([recess.target, recess.direction, recess.distance], [[0, 0, 0], [1, 0, 0], 12]);
    assert.ok(Math.abs(dot(recess.up, recess.direction)) < 1e-12);
    // The round window, about 12 mm across the screen's narrower side.
    assert.deepEqual(close.target, [0.5, 0, 0]);
    assert.ok(Math.abs(2 * close.distance * Math.tan(17.5 * Math.PI / 180) - 12) < 1e-9);
    assert.ok(Math.abs(2 * earView(ear(), 'roundWindow', box, 0.5).distance * Math.tan(17.5 * Math.PI / 180) * 0.5 - 12) < 1e-9, 'A tall canvas: 12 mm across its width.');
    // Without the patient's frame nothing claims the head: up is only square to the line of sight.
    const loose = earView(ear({ oriented: false }), 'whole', box);
    assert.deepEqual(loose.direction, [1, 0, 0]);
    assert.ok(Math.abs(dot(loose.up, loose.direction)) < 1e-12);
  });

  it('frames what shows: every point in view, centred, and filling the frame but for a small margin', () => {
    const points = [new Float32Array([-2, -1, -3, 4, 1, 3, 1, 0.5, 0]), new Float32Array([3, -1, 2])], direction: Vec3 = [0, -1, 0], up: Vec3 = [0, 0, 1], aspect = 1.5;
    const view = framePoints(points, direction, up, aspect), half = Math.tan(17.5 * Math.PI / 180), right: Vec3 = [1, 0, 0];
    assert.deepEqual(view.target, [1, 0, 0], 'Centred across and up.');
    let fullest = 0;
    for (const list of points) for (let at = 0; at < list.length; at += 3) {
      const offset = [list[at] - view.target[0], list[at + 1] - view.target[1], list[at + 2] - view.target[2]], depth = view.distance - dot(offset, direction);
      const used = Math.max(Math.abs(dot(offset, up)) / (depth * half), Math.abs(dot(offset, right)) / (depth * half * aspect));
      assert.ok(used <= 1, 'A point out of view.');
      fullest = Math.max(fullest, used);
    }
    assert.ok(fullest > 0.9, `The frame is ${fullest.toFixed(2)} full.`);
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
