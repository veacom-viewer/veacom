import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vectors from './fixtures/inner-ear-mesh-vectors.json';
import normalVectors from './fixtures/inner-ear-normal-vectors.json';
import { closedManifold, fieldNormals, marchingTetrahedra, surfaceVolume, taubin } from '../src/imaging/innerEarMesh';

// mesh_vectors.json from cochlea-autoresearch view3d (make_handover_vectors.py), shipped unchanged: mesh.py's marching
// tetrahedra and Taubin smoothing on a 14³ ellipsoid field with one mirrored axis.
const expected = vectors.expected;
const shape = vectors.field_shape as [number, number, number];

describe('inner ear surface (mesh.py port)', () => {
  const surface = marchingTetrahedra(vectors.field_c_order, shape, vectors.affine, vectors.level, 0);

  it('gives mesh.py’s vertices, in its order, and its triangles', () => {
    assert.equal(surface.positions.length / 3, expected.vertices);
    assert.equal(surface.indices.length / 3, expected.triangles);
    expected.verts_raw.forEach((vertex, index) => {
      for (let axis = 0; axis < 3; axis++) assert.ok(Math.abs(surface.positions[3 * index + axis] - vertex[axis]) < 1e-6, `vertex ${index}`);
    });
    expected.faces.forEach((face, index) => assert.deepEqual([...surface.indices.subarray(3 * index, 3 * index + 3)], face, `triangle ${index}`));
  });

  it('is closed, 2-manifold and faces out, with mesh.py’s volume', () => {
    assert.equal(closedManifold(surface.indices), expected.closed_manifold);
    assert.ok(Math.abs(surfaceVolume(surface.positions, surface.indices) - expected.volume_raw_mm3) < 1e-6);
  });

  it('smooths as mesh.py does, no vertex moving more than 0.125 mm', () => {
    const smooth = taubin(surface, 0.5, 0.52, 20, 0.125);
    expected.verts_smooth.forEach((vertex, index) => {
      for (let axis = 0; axis < 3; axis++) assert.ok(Math.abs(smooth[3 * index + axis] - vertex[axis]) < 1e-6, `vertex ${index}`);
    });
    assert.ok(Math.abs(surfaceVolume(smooth, surface.indices) - expected.volume_smooth_mm3) < 1e-6);
    for (let vertex = 0; vertex < expected.vertices; vertex++) {
      const moved = Math.hypot(...[0, 1, 2].map(axis => smooth[3 * vertex + axis] - surface.positions[3 * vertex + axis]));
      assert.ok(moved <= 0.125 + 1e-9, `vertex ${vertex} moved ${moved}`);
    }
  });

  it('gives nothing for a field with no surface, and refuses one that does not fill its grid', () => {
    const empty = marchingTetrahedra(new Float32Array(27), [3, 3, 3], vectors.affine);
    assert.equal(empty.indices.length, 0);
    assert.throws(() => marchingTetrahedra(new Float32Array(26), [3, 3, 3], vectors.affine), /does not fill/);
  });
});

// inner-ear-normal-vectors.json: view3d/make_examples.py field_normals, before its int8 rounding, on a synthetic ellipsoid
// field over an oblique, mirrored grid, at 24 points inside and beyond it (made locally with the research function).
describe('shading normals (view3d/make_examples.py field_normals)', () => {
  it('match the research function, edges held, mirrored grid turned right', () => {
    const shape: [number, number, number] = [normalVectors.shape[0], normalVectors.shape[1], normalVectors.shape[2]];
    const normals = fieldNormals(normalVectors.field, shape, normalVectors.affine, normalVectors.points.flat());
    normalVectors.normals.forEach((wanted, point) => wanted.forEach((value, axis) => assert.ok(Math.abs(normals[3 * point + axis] - value) < 1e-5, `point ${point} axis ${axis}: ${normals[3 * point + axis]}, not ${value}`)));
  });
});
