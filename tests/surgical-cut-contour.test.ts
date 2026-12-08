import assert from 'node:assert/strict';
import { it } from 'node:test';
import { cutCorticalContour } from '../src/imaging/surgical/cutContour';
import type { Vec3 } from '../src/model';

// Two closed square tubes. Each has a ring of mesh vertices at the transverse cut level.
function corticalTubes(secondCenter = 52) {
  const positions: number[] = [], indices: number[] = [];
  const quad = (a: number, b: number, c: number, d: number) => indices.push(a, b, c, a, c, d);
  for (const [center, radius, canal] of [[0, 6, 3], [secondCenter, 16, 10]]) {
    const base = positions.length / 3;
    for (const z of [-20, 0, 20]) {
      for (const r of [radius, canal]) {
        for (const [x, y] of [[-r, -r], [r, -r], [r, r], [-r, r]]) positions.push(x + center, y, z);
      }
    }
    for (let i = 0; i < 4; i++) {
      const a = base + i, b = base + (i + 1) % 4;
      for (const start of [0, 8]) {
        quad(a + start, b + start, b + start + 8, a + start + 8);
        quad(b + start + 4, a + start + 4, a + start + 12, b + start + 12);
      }
      quad(b, a, a + 4, b + 4);
      quad(a + 16, b + 16, b + 20, a + 20);
    }
  }
  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

it('takes the outer cortex of the bone containing the cut origin', () => {
  const mesh = corticalTubes();
  for (const z of [0, 4]) {
    for (const x of [0, 3, 6]) {
      const ring = cutCorticalContour(mesh, [x, 0, z], [0, 0, 1]);
      assert.ok(ring.length >= 4);
      assert.ok(ring.every(p => Math.abs(Math.max(Math.abs(p[0]), Math.abs(p[1])) - 6) < 1e-6));
    }
  }
  assert.deepEqual(cutCorticalContour(mesh, [20, 0, 0], [0, 0, 1]), []);
  assert.deepEqual(cutCorticalContour(mesh, [0, 0, 20], [0, 0, 1]), []);
  assert.deepEqual(cutCorticalContour(mesh, [0, 0, -20], [0, 0, 1]), []);
  assert.deepEqual(cutCorticalContour(corticalTubes(22), [6, 0, 0], [0, 0, 1]), []);
});

it('keeps the section on the actual oblique plane in patient coordinates', () => {
  const mesh = corticalTubes();
  for (const normal of [[0.5, 0, 1], [-0.5, 0, -1]] satisfies Vec3[]) {
    const ring = cutCorticalContour(mesh, [0, 0, 0], normal);
    assert.ok(ring.length >= 4);
    assert.ok(ring.every(p => Math.abs(0.5 * p[0] + p[2]) < 1e-6));
    assert.equal(Math.max(...ring.map(p => p[0])), 6);
    assert.equal(Math.min(...ring.map(p => p[0])), -6);
  }
});
