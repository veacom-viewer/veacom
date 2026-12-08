import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SurgicalTriMesh } from '../src/imaging/surgical/meshCodec';
import { retainedWallHit, type NailWallPlane } from '../src/imaging/surgical/retainedWall';

const triangle: SurgicalTriMesh = {
  positions: Float32Array.of(0, 0, 0, 8, 0, 0, 0, 8, 0),
  indices: Uint32Array.of(0, 1, 2),
};
const right: NailWallPlane = { origin: [2, 0, 0], normal: [1, 0, 0] };
const upper: NailWallPlane = { origin: [0, 3, 0], normal: [0, 1, 0] };

test('queries the triangle interior, its cut rim and a corner made by two planes', () => {
  const free = retainedWallHit(triangle, [1, 1, 4], []);
  assert.deepEqual(free?.closestPoint, [1, 1, 0]);
  assert.deepEqual(free?.normal, [0, 0, 1]);
  const cut = retainedWallHit(triangle, [0, 4, 3], [right]);
  assert.deepEqual(cut?.closestPoint, [2, 4, 0]);
  assert.equal(cut?.distanceMm, Math.sqrt(13));
  const corner = retainedWallHit(triangle, [0, 0, 1], [right, upper]);
  assert.deepEqual(corner?.closestPoint, [2, 3, 0]);
  assert.equal(corner?.distanceMm, Math.sqrt(14));
  assert.equal(corner.triangleIndex, 0);
});

test('keeps an on-plane edge or vertex and returns no wall for a fully removed mesh', () => {
  const edge = retainedWallHit(triangle, [3, 1, 4], [{ origin: [0, 0, 0], normal: [0, -1, 0] }]);
  assert.deepEqual(edge?.closestPoint, [3, 0, 0]);
  const vertex = retainedWallHit(triangle, [0, 0, 0], [{ origin: [8, 0, 0], normal: [1, 0, 0] }]);
  assert.deepEqual(vertex?.closestPoint, [8, 0, 0]);
  assert.equal(retainedWallHit(triangle, [0, 0, 0], [{ origin: [9, 0, 0], normal: [1, 0, 0] }]), null);
});

test('searches another source face when the closest uncut face is discarded', () => {
  const positions: number[] = [];
  const indices: number[] = [];
  for (let i = 0; i < 30; ++i) {
    const z = (i * 13) % 30;
    positions.push(0, 0, z, 8, 0, z, 0, 8, z);
    indices.push(3 * i, 3 * i + 1, 3 * i + 2);
  }
  const mesh = { positions: Float32Array.from(positions), indices: Uint32Array.from(indices) };
  const hit = retainedWallHit(mesh, [1, 1, 0], [{ origin: [0, 0, 23.5], normal: [0, 0, 1] }]);
  assert.deepEqual(hit?.closestPoint, [1, 1, 24]);
  assert.equal(hit?.distanceMm, 24);
  const otherCut = retainedWallHit(mesh, [1, 1, 0], [{ origin: [0, 0, 9.5], normal: [0, 0, 1] }]);
  assert.deepEqual(otherCut?.closestPoint, [1, 1, 10]);
});
