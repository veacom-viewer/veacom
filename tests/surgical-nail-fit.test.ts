import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Vec3 } from '../src/model';
import type { SdfHit } from '../src/imaging/surgical/meshCodec';
import { evaluateImNailFit, evaluateOsteotomyPlan, type OsteotomyCutSpec } from '../src/imaging/surgical/osteotomy3d';
import { RIGID3_IDENTITY } from '../src/imaging/surgical/se3';

/** Exact signed distance to the surface of revolution of a piecewise-linear canal profile. */
function canal(profile: readonly (readonly [number, number])[]) {
  return (points: readonly Vec3[]): SdfHit[] =>
    points.map(([x, y, z]) => {
      const rho = Math.hypot(x, y);
      const ux = rho ? x / rho : 1,
        uy = rho ? y / rho : 0;
      let best = Infinity,
        wr = 0,
        wz = 0,
        index = 0;
      let inside = false;
      for (let i = 1; i < profile.length; i++) {
        const [r0, z0] = profile[i - 1],
          [r1, z1] = profile[i];
        const dr = r1 - r0,
          dz = z1 - z0;
        const t = Math.max(0, Math.min(1, ((rho - r0) * dr + (z - z0) * dz) / (dr * dr + dz * dz)));
        const r = r0 + t * dr,
          h = z0 + t * dz;
        const distance = Math.hypot(rho - r, z - h);
        if (distance < best) {
          best = distance;
          wr = r;
          wz = h;
          index = i;
        }
        if (z0 > z !== z1 > z && rho < r0 + ((z - z0) * dr) / dz) inside = !inside;
      }
      const signedDistance = inside ? -best : best;
      const normal: Vec3 = best
        ? [((rho - wr) * ux) / signedDistance, ((rho - wr) * uy) / signedDistance, (z - wz) / signedDistance]
        : [ux, uy, 0];
      return {
        signedDistance,
        unsignedDistance: best,
        closestPoint: [wr * ux, wr * uy, wz],
        normal,
        triangleIndex: index,
      };
    });
}

const initial = { diameterMm: 8, stationCount: 160, cuts: [], fragmentTransforms: [RIGID3_IDENTITY] } as const;
const cut: OsteotomyCutSpec = {
  id: 'rim',
  origin: [0, 0, 60],
  normal: [Math.SQRT1_2, 0, Math.SQRT1_2],
  coronalDeg: 0,
  sagittalDeg: 0,
  axialDeg: 0,
  translationMm: [7, 0, 0],
  wedgeMode: 'neutral',
  boneDiameterMm: 28,
};

describe('finite IM nail clearance', () => {
  it('detects cortical contact from a neighboring fragment even when every axis station is in the other half', async () => {
    const result = await evaluateImNailFit({
      ...initial,
      entry: [7, 0, 20],
      tip: [7, 0, 52],
      cuts: [cut],
      fragmentTransforms: evaluateOsteotomyPlan([cut]).fragmentTransforms,
      queryEndosteumSdf: canal([
        [0, 0],
        [8, 0],
        [8, 100],
        [0, 100],
      ]),
    });
    assert.equal(result.feasible, false);
    assert.equal(result.worstStation?.fragmentIndex, 0);
    assert.ok(result.maxBreachMm > 2);
  });

  it('fits a flat end disk near a perpendicular end cap', async () => {
    const result = await evaluateImNailFit({
      ...initial,
      entry: [0, 0, 10],
      tip: [0, 0, 29],
      queryEndosteumSdf: canal([
        [0, 0],
        [8, 0],
        [8, 30],
        [0, 30],
      ]),
    });
    assert.equal(result.feasible, true);
    assert.ok(Math.abs(result.minClearanceMm - 1) < 1e-8);
    assert.equal(result.pollerScrew, null);
  });

  it('finds a narrow radial ridge between stations and their midpoints', async () => {
    const z = 220 + 440 / 159 / 4;
    const query = canal([
      [0, -10],
      [8, -10],
      [8, z - 0.1],
      [3.97, z - 0.1],
      [3.97, z + 0.1],
      [8, z + 0.1],
      [8, 450],
      [0, 450],
    ]);
    const result = await evaluateImNailFit({
      ...initial,
      entry: [0, 0, 0],
      tip: [0, 0, 440],
      queryEndosteumSdf: query,
    });
    assert.equal(result.feasible, false);
    assert.ok(result.maxBreachMm > 0);
    assert.ok(Math.abs(result.worstStation!.sMm - z) < 0.6);
  });

  it('does not treat a moved-away stenosis as retained cortex', async () => {
    const distal = { ...cut, normal: [0, 0, 1] as Vec3, translationMm: [0, 0, -20] as Vec3 };
    const query = canal([
      [0, 0],
      [8, 0],
      [8, 58],
      [2, 58],
      [2, 58.5],
      [8, 58.5],
      [8, 100],
      [0, 100],
    ]);
    const result = await evaluateImNailFit({
      ...initial,
      entry: [0, 0, 84],
      tip: [0, 0, 60.4],
      cuts: [distal],
      fragmentTransforms: evaluateOsteotomyPlan([distal]).fragmentTransforms,
      queryEndosteumSdf: query,
    });
    assert.equal(result.feasible, true);
    assert.equal(result.maxBreachMm, 0);
  });

  it('keeps the blocking direction on the outward side as the centre crosses the same wall', async () => {
    const query = canal([
      [0, -20],
      [6, -20],
      [6, 20],
      [0, 20],
    ]);
    for (const x of [5.9, 6.1]) {
      const hit = await evaluateImNailFit({
        ...initial,
        diameterMm: 10,
        entry: [x, 0, -8],
        tip: [x, 0, 8],
        queryEndosteumSdf: query,
      });
      assert.equal(hit.feasible, false);
      assert.ok(hit.pollerScrew && hit.pollerScrew.blockSideDir[0] > 0.99);
      assert.deepEqual(hit.pollerScrew.position, hit.worstStation!.closestWallPoint);
    }
  });

  it('shows both overlapping fragments and counts each axial station once', async () => {
    const overlap = { ...cut, origin: [0, 0, 0] as Vec3, normal: [0, 0, 1] as Vec3, translationMm: [0, 0, 40] as Vec3 };
    const result = await evaluateImNailFit({
      ...initial,
      diameterMm: 1,
      stationCount: 3,
      entry: [1.2, 0, 14.8],
      tip: [1.2, 0, 15],
      cuts: [overlap],
      fragmentTransforms: evaluateOsteotomyPlan([overlap]).fragmentTransforms,
      queryEndosteumSdf: canal([
        [0, -100],
        [1, -100],
        [1, 100],
        [0, 100],
      ]),
    });
    assert.equal(result.breachStationCount, 3);
    assert.equal(result.stations.length, 6);
    for (const index of [0, 1]) {
      assert.ok(result.stations.some(s => s.fragmentIndex === index && s.breachMm > 0.69));
    }
  });

  it('retains a proven breach when another fragment is tangent and cannot be certified', async () => {
    const overlap = { ...cut, origin: [0, 0, 0] as Vec3, normal: [0, 0, 1] as Vec3, translationMm: [0, 0, 40] as Vec3 };
    const result = await evaluateImNailFit({
      ...initial,
      diameterMm: 2,
      stationCount: 3,
      entry: [0, 0, 14.8],
      tip: [0, 0, 15],
      cuts: [overlap],
      fragmentTransforms: evaluateOsteotomyPlan([overlap]).fragmentTransforms,
      queryEndosteumSdf: canal([
        [0, -100],
        [1, -100],
        [1, 0],
        [0.5, 0],
        [0.5, 100],
        [0, 100],
      ]),
    });
    assert.equal(result.feasible, false);
    assert.equal(result.maxBreachMm, 0.5);
    assert.ok(result.unverifiedIntervalCount! > 0);
  });

  it('rejects incomplete and non-finite SDF replies', async () => {
    const options = { ...initial, entry: [0, 0, 0] as Vec3, tip: [0, 0, 40] as Vec3 };
    const cylinder = canal([
      [0, -100],
      [10, -100],
      [10, 100],
      [0, 100],
    ]);
    await assert.rejects(evaluateImNailFit({ ...options, queryEndosteumSdf: () => [] }), /incomplete or invalid/);
    await assert.rejects(
      evaluateImNailFit({
        ...options,
        queryEndosteumSdf: pts => cylinder(pts).map(h => ({ ...h, signedDistance: NaN })),
      }),
      /incomplete or invalid/,
    );
  });
});
