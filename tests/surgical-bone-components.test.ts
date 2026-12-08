import assert from 'node:assert/strict';
import { it } from 'node:test';
import { indexToWorld } from '../src/imaging/geometry';
import { boneComponents, boneComponentsAsync } from '../src/imaging/surgical/boneComponents';
import type { Series, Vec3 } from '../src/model';
import { assertClose } from './support';

const angle = 42 * Math.PI / 180;
const ct: Series = {
  id: 'ct', uid: '1', studyUid: '2', patientId: 'test', patientName: 'Synthetic', studyDate: '20000101',
  description: 'Synthetic oblique CT', modality: 'CT', seriesNumber: 1, dimensions: [40, 5, 4],
  origin: [240, -17, 51], spacing: [2, 1, 3],
  direction: [-Math.cos(angle), Math.sin(angle), 0.1, -Math.sin(angle), -Math.cos(angle), 0, 0, 0, 1],
  windowCenter: 400, windowWidth: 2000, valueUnit: 'HU', suvFactor: null, canReconstruct: true,
  warnings: [], photometricInterpretation: 'MONOCHROME2',
};
const crop = { min: [1, 1, 0] as Vec3, max: [36, 4, 3] as Vec3 };
const index = ([x, y, z]: Vec3) => (z * 5 + y) * 40 + x;

it('labels full-resolution face neighbours across runs, words and slices and measures distances in patient space', () => {
  const data = new Int16Array(40 * 5 * 4);
  const shaft: Vec3[] = [];
  for (let x = 2; x <= 35; x++) shaft.push([x, 1, 0]);
  shaft.push([35, 2, 0], [35, 2, 1], [35, 2, 2], [34, 2, 2]);
  const diagonal: Vec3 = [33, 3, 2];
  for (const pt of [...shaft, diagonal, [0, 1, 0] as Vec3]) data[index(pt)] = 325;
  const firstWorld = indexToWorld(ct, [18.4, 1, 0]);
  const secondWorld = indexToWorld(ct, diagonal);
  const targets = [firstWorld, secondWorld];
  const [a, b] = boneComponents({ series: ct, data }, 325, crop, targets);
  assert.equal(a.count, shaft.length);
  assert.deepEqual(a.seed, shaft[0]);
  assert.deepEqual(a.indexMin, [2, 1, 0]);
  assert.deepEqual(a.indexMax, [35, 2, 2]);
  assert.equal(b.count, 1);
  assert.deepEqual(b.seed, diagonal);
  const worlds = shaft.map(pt => indexToWorld(ct, pt));
  for (let axis = 0; axis < 3; axis++) {
    const coords = worlds.map(pt => pt[axis]);
    assertClose(a.boundsMin[axis], Math.min(...coords), 8);
    assertClose(a.boundsMax[axis], Math.max(...coords), 8);
    assertClose(a.centroid[axis], coords.reduce((total, n) => total + n, 0) / coords.length, 8);
  }
  targets.forEach((target, i) => {
    const nearest = Math.min(...worlds.map(pt => Math.hypot(pt[0] - target[0], pt[1] - target[1], pt[2] - target[2])));
    assertClose(a.distances[i], nearest, 8);
  });
  assertClose(a.distances[0], 0.8, 8);
  assertClose(b.distances[1], 0, 8);
  assert.equal(boneComponents({ series: ct, data }, 325, crop, [], 2).length, 1);
});

it('uses slice padding overrides, excludes non-finite pixels and matches the native f32 foreground threshold', () => {
  const series: Series = { ...ct, paddingRange: [800, 900], frameMetadata: [
    { origin: ct.origin, direction: ct.direction, spacing: ct.spacing, paddingRange: [702, 700] },
  ] };
  const data = new Float64Array(40 * 5 * 4);
  const values = [NaN, Infinity, 700, 701, 702, 800, 324.999999];
  values.forEach((v, i) => { data[index([i + 1, 1, 0])] = v; });
  data[index([6, 1, 1])] = 800;
  data[index([7, 1, 1])] = 325;
  const components = boneComponents({ series, data }, 325, crop, []);
  assert.equal(components.length, 1);
  const [component] = components;
  assert.equal(component.count, 3);
  assert.deepEqual(component.seed, [6, 1, 0]);
  assert.deepEqual(component.indexMax, [7, 1, 1]);

  const single = new Float32Array(data.length);
  single[index([20, 1, 2])] = 700.000001;
  const f32Series: Series = { ...ct, paddingRange: [700.000001, 700.000001] };
  assert.deepEqual(boneComponents({ series: f32Series, data: single }, 325, crop, []), []);
});

it('returns matching async components and stops when the selected series changes', async () => {
  const data = new Uint16Array(40 * 5 * 4).fill(325);
  const volume = { series: ct, data };
  assert.deepEqual(await boneComponentsAsync(volume, 325, crop, []), boneComponents(volume, 325, crop, []));
  let current = true;
  await assert.rejects(boneComponentsAsync(volume, 325, crop, [], 1, () => {
    const state = current;
    current = false;
    return state;
  }), { name: 'AbortError' });
});

it('discovers a small target in a source larger than the native extraction crop limit', () => {
  const dimensions: Vec3 = [512, 512, 1200];
  const data = new Uint8Array(512 * 512 * 1200);
  const index = 512 * 512 * 1198 + 123;
  data.fill(255, index, index + 16);
  const result = boneComponents({ series: { ...ct, dimensions }, data }, 200,
    { min: [0, 0, 0], max: [511, 511, 1199] }, [], 16);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].indexMin, [123, 0, 1198]);
  assert.deepEqual(result[0].indexMax, [138, 0, 1198]);
});
