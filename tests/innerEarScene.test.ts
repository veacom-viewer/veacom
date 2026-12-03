import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as THREE from 'three';
import vectors from './fixtures/inner-ear-scene-vectors.json';
import { cochleaScene } from '../src/imaging/cochleaScene';
import type { Vec3 } from '../src/model';
import { ANGLE_STOPS, angleColour, axisView, GLASS_OPACITY, innerEarDrawing, tubeGeometry, WALL_MARKS } from '../src/ui/innerEarScene';

const vec = (value: readonly number[]): Vec3 => [value[0], value[1], value[2]];
const scene = cochleaScene({ ...vectors.inputs, frame: { ...vectors.inputs.frame, origin: vec(vectors.inputs.frame.origin), x: vec(vectors.inputs.frame.x), y: vec(vectors.inputs.frame.y), z: vec(vectors.inputs.frame.z) },
  round_window: vec(vectors.inputs.round_window) });
const sub = (a: readonly number[], b: readonly number[]) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: readonly number[], b: readonly number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: readonly number[], b: readonly number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
/** A geometry's attribute as numbers, through three's own accessor. */
const values = (geometry: THREE.BufferGeometry, name: string) => Array.from((geometry as unknown as { getAttribute(name: string): { array: ArrayLike<number> } }).getAttribute(name).array);
const indexOf = (geometry: THREE.BufferGeometry) => Array.from((geometry as unknown as { getIndex(): { array: ArrayLike<number> } }).getIndex().array);

describe('inner ear drawing (the research demo’s scene in the 3D view)', () => {
  it('colours the wall by angle with the demo’s stops, held at the ends', () => {
    const same = (actual: THREE.Color, wanted: THREE.Color) => (['r', 'g', 'b'] as const).forEach(channel => assert.ok(Math.abs(actual[channel] - wanted[channel]) < 1e-12));
    for (const [degrees, colour] of ANGLE_STOPS) same(angleColour(degrees), new THREE.Color(colour));
    same(angleColour(-20), new THREE.Color(ANGLE_STOPS[0][1]));
    same(angleColour(500), new THREE.Color(ANGLE_STOPS[ANGLE_STOPS.length - 1][1]));
    same(angleColour(45), new THREE.Color(ANGLE_STOPS[0][1]).lerp(new THREE.Color(ANGLE_STOPS[1][1]), 0.5));
  });

  it('builds a tube round its curve with outward faces and one colour per point', () => {
    const points: Vec3[] = Array.from({ length: 37 }, (_, index) => [5 * Math.cos(index / 18 * Math.PI), 5 * Math.sin(index / 18 * Math.PI), 0.1 * index]);
    const colours = points.map((_, index) => angleColour(index * 10));
    const geometry = tubeGeometry(points, 0.07, colours, 10), position = values(geometry, 'position'), normal = values(geometry, 'normal'), colour = values(geometry, 'color');
    assert.equal(position.length, 37 * 10 * 3);
    const index = indexOf(geometry);
    assert.equal(index.length, 36 * 10 * 6);
    for (let vertex = 0; vertex < 37 * 10; vertex++) {
      const at = points[Math.floor(vertex / 10)], n = normal.slice(3 * vertex, 3 * vertex + 3);
      // Each vertex lies one radius from its point, along its normal.
      sub(position.slice(3 * vertex, 3 * vertex + 3), at).forEach((value, axis) => assert.ok(Math.abs(value - 0.07 * n[axis]) < 1e-6));
    }
    for (let face = 0; face < index.length; face += 3) {
      const [a, b, c] = [index[face], index[face + 1], index[face + 2]].map(vertex => position.slice(3 * vertex, 3 * vertex + 3));
      assert.ok(dot(cross(sub(b, a), sub(c, a)), normal.slice(3 * index[face], 3 * index[face] + 3)) > 0, `face ${face / 3} turns inward`);
    }
    const last = colours.at(-1);
    assert.ok(last && Math.abs(colour[colour.length - 3] - last.r) < 1e-6);
  });

  it('looks down the axis from the apex, held short of straight up as the Top view is', () => {
    const axis: Vec3 = [0.3, -0.5, 0.2], { azimuth, elevation } = axisView(axis), length = Math.hypot(...axis);
    const eye = [Math.sin(azimuth) * Math.cos(elevation), -Math.cos(azimuth) * Math.cos(elevation), Math.sin(elevation)];
    eye.forEach((value, index) => assert.ok(Math.abs(value - axis[index] / length) < 1e-12));
    assert.equal(axisView([0, 0, 2]).elevation, 1.55);
    assert.equal(axisView([0, 0, -1]).elevation, -1.55);
  });

  it('places its words where the demo does, draws the surface as the cast or glass and no ruler', () => {
    // Normals the surface's own face would not give, so the test sees the ones passed in.
    const normals = new Float32Array([0.6, 0, 0.8, 0, 0.6, 0.8, 0, 0, 1]);
    const drawing = innerEarDrawing({ positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), normals, indices: new Uint32Array([0, 1, 2]) }, scene);
    const line = scene.A;
    assert.ok(line && drawing.anchors.A);
    drawing.anchors.A.forEach((value, axis) => assert.ok(Math.abs(value - (0.725 * line.ends[0][axis] + 0.275 * line.ends[1][axis])) < 1e-12));
    assert.deepEqual(Object.keys(drawing.anchors.wall).map(Number), [...WALL_MARKS]);
    type Material = { transparent: boolean; opacity: number; depthWrite: boolean };
    const children = (drawing.group as unknown as { children: Array<{ children: unknown[]; renderOrder: number; geometry?: THREE.BufferGeometry; material?: Material }> }).children;
    assert.equal(children.filter(child => child.children.length).length, 0, 'No ruler: where an electrode lands is the panel’s table.');
    const shell = children[0], look = () => [shell.material?.transparent, shell.material?.opacity, shell.material?.depthWrite, shell.renderOrder];
    assert.ok(shell.geometry);
    assert.deepEqual(values(shell.geometry, 'normal'), [...normals], 'Shaded by the normals given, not the faces’.');
    assert.deepEqual(look(), [false, 1, true, 0], 'The cast first: opaque.');
    drawing.setGlass(true);
    assert.deepEqual(look(), [true, GLASS_OPACITY, false, 2], 'Glass: drawn after what it holds, hiding none of it.');
    drawing.setGlass(false);
    assert.deepEqual(look(), [false, 1, true, 0]);
    drawing.dispose();
  });
});
