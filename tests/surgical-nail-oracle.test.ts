import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { it } from 'node:test';
import { lowerLimbPhantom, type PhantomLeg } from '../tools/fixtures/make-lowerlimb-ct.mjs';
import type { EndostealSdfBatchQuery, ImNailFitEvaluation } from '../src/imaging/surgical/osteotomy3d';
import type { Vec3 } from '../src/model';
import type { SurgicalTriMesh } from '../src/imaging/surgical/meshCodec';
import { RIGID3_IDENTITY, type Rigid3 } from '../src/imaging/surgical/se3';

const { evaluatePhantomNailOracle } = createRequire(import.meta.url)('../tools/surgical-nail-oracle.mjs') as {
  evaluatePhantomNailOracle: (leg: PhantomLeg, query?: EndostealSdfBatchQuery) =>
    Promise<{ single: ImNailFitEvaluation; bifocal: ImNailFitEvaluation }>;
};
const { measurePhantomMeshClearance, boundPhantomNailPenetration } = createRequire(import.meta.url)('../tools/surgical-nail-mesh-reference.mjs') as {
  measurePhantomMeshClearance: (mesh: SurgicalTriMesh, cuts: {origin: Vec3; normal: Vec3}[], transforms: Rigid3[], entry: Vec3, tip: Vec3, diameterMm: number) => number;
  boundPhantomNailPenetration: (query: EndostealSdfBatchQuery, cuts: {origin: Vec3; normal: Vec3}[], transforms: Rigid3[], entry: Vec3, tip: Vec3, diameterMm: number) =>
    Promise<{lowerMm: number; upperMm: number}>;
};

it('matches the prescribed single-cut breach and bifocal clearance for the same phantom nail', async () => {
  const leg = lowerLimbPhantom('roi-right').legs.R;
  const { single, bifocal } = await evaluatePhantomNailOracle(leg);
  const truth = leg.canal.femur.nailOracle;
  assert.equal(single.feasible, false);
  assert.equal(bifocal.feasible, true);
  assert.ok(truth.bifocal);
  assert.ok(Math.abs(single.maxBreachMm - truth.singleCut.maxBreachMm) <= 0.25);
  assert.ok(Math.abs(bifocal.minClearanceMm - truth.bifocal.minClearanceMm) <= 0.25);
  for (const fit of [single, bifocal]) {
    assert.equal(fit.diameterMm, 10);
    assert.ok(fit.entry[2] > 300 && fit.entry[2] < 315);
    assert.ok(fit.tip[2] > 95 && fit.tip[2] < 110);
  }
});

it('clips a tapered lumen to the flat shaft ends and the oblique retained cut face', () => {
  // Square lumen with radius r(z) = 6 + z/10 mm between z = -20 and 20.
  const positions = new Float32Array([-4,-4,-20, 4,-4,-20, 4,4,-20, -4,4,-20, -8,-8,20, 8,-8,20, 8,8,20, -8,8,20]);
  const indices = [0,2,1, 0,3,2, 4,5,6, 4,6,7];
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    indices.push(i, j, j + 4, i, j + 4, i + 4);
  }
  const mesh = { positions, indices: new Uint32Array(indices) };
  const entry: Vec3 = [0, 0, 5], tip: Vec3 = [0, 0, -5];
  const uncut = measurePhantomMeshClearance(mesh, [], [RIGID3_IDENTITY], entry, tip, 10);
  assert.ok(Math.abs(uncut - 0.5) < 1e-9); // The minimum radius is 5.5 mm at the flat tip.

  const cut = { origin: [0, 0, 0] as Vec3, normal: [0.2, 0, 1] as Vec3 };
  const distalPose: Rigid3 = { ...RIGID3_IDENTITY, translation: [0, 0, -20] };
  const clearance = measurePhantomMeshClearance(mesh, [cut], [RIGID3_IDENTITY, distalPose], entry, tip, 10);
  // Closest retained wall lies inside an edge at x=r, z=-0.2r, so r = 6/(1+0.02).
  assert.ok(Math.abs(clearance - (6 / 1.02 - 5)) < 1e-9);
  assert.throws(() => measurePhantomMeshClearance(mesh, [], [RIGID3_IDENTITY], [12, 0, 5], [12, 0, -5], 10), /outside/);
});

it('bounds signed penetration by both the endosteal wall and the retained cut face', async () => {
  const wall: EndostealSdfBatchQuery = points => points.map(([x, y, z]) => ({
    signedDistance: x, unsignedDistance: Math.abs(x), closestPoint: [0, y, z], normal: [1, 0, 0], triangleIndex: 0,
  }));
  // The retained slab spans x=0..0.5. Its deepest point is x=0.25, inside the nail.
  const cut = { origin: [0.5, 0, 0] as Vec3, normal: [-1, 0, 0] as Vec3 };
  const moved: Rigid3 = { ...RIGID3_IDENTITY, translation: [30, 0, 0] };
  const { lowerMm, upperMm } = await boundPhantomNailPenetration(wall, [cut], [RIGID3_IDENTITY, moved], [0, 0, -1], [0, 0, 1], 1);
  assert.ok(lowerMm <= 0.25 && upperMm >= 0.25);
  assert.ok(upperMm - lowerMm <= 0.01);
});
