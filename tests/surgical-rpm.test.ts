import assert from 'node:assert/strict';
import test from 'node:test';
import type { Vec3 } from '../src/model';
import type { CanalCenterline, CanalStation, SdfHit } from '../src/imaging/surgical/meshCodec';
import { add3, dot3, scale3, sub3, unit3 } from '../src/imaging/surgical/se3';
import { NailFitUnverifiedError } from '../src/imaging/surgical/nailFit';
import { hasContinuousCanal, isolateDiaphysealStations, solveSingleVsBifocalRpm } from '../src/imaging/surgical/osteotomy3d';

function canal(points: Vec3[], radiusAt: (i: number) => number): CanalCenterline {
  let arcLengthMm = 0;
  const stations: CanalStation[] = points.map((point, i) => {
    if (i > 0) {
      const prev = points[i - 1];
      arcLengthMm += Math.hypot(point[0] - prev[0], point[1] - prev[1], point[2] - prev[2]);
    }
    const r = radiusAt(i);
    return { sMm: arcLengthMm, point, inscribedRadiusMm: r, areaMm2: Math.PI * r * r };
  });
  const minRadiusMm = Math.min(...stations.map(s => s.inscribedRadiusMm));
  const meanRadiusMm = stations.reduce((sum, s) => sum + s.inscribedRadiusMm, 0) / stations.length;
  const segment = { startSMm: 0, endSMm: arcLengthMm, stations, arcLengthMm, minRadiusMm, meanRadiusMm };
  return { stations, segments: [segment], axis: [0, 0, -1], continuous: true, missingSliceCount: 0, minRadiusMm, meanRadiusMm, arcLengthMm };
}

function tubeSdf(vertices: readonly Vec3[], radius: number) {
  const segments = vertices.slice(1).map((end, i) => {
    const start = vertices[i], delta = sub3(end, start);
    return { start, delta, lengthSq: dot3(delta, delta) };
  });
  return (queries: readonly Vec3[]): SdfHit[] => queries.map(point => {
    let bestSq = Infinity, center = vertices[0];
    for (const { start, delta, lengthSq } of segments) {
      const t = Math.max(0, Math.min(1, dot3(sub3(point, start), delta) / lengthSq));
      const foot = add3(start, scale3(delta, t));
      const offset = sub3(point, foot), sq = dot3(offset, offset);
      if (sq < bestSq) { bestSq = sq; center = foot; }
    }
    const normal = unit3(sub3(point, center)) ?? [0, 1, 0];
    const signedDistance = Math.sqrt(bestSq) - radius;
    return { signedDistance, unsignedDistance: Math.abs(signedDistance), normal,
      closestPoint: add3(center, scale3(normal, radius)), triangleIndex: 0 };
  });
}

test('RPM rejects an interrupted canal and preserves the distal isthmus beyond an interior flare', async () => {
  const shaft = canal(Array.from({ length: 41 }, (_, i) => [0, 0, 160 - 8 * i]), i => i === 24 ? 11 : i > 24 ? 4 : 6);
  const queryEndosteumSdf = tubeSdf([[0, 0, 185], [0, 0, -185]], 4);
  const blocked = { ...shaft, continuous: false, missingSliceCount: 20, minRadiusMm: null };
  assert.equal(hasContinuousCanal(blocked), false);
  await assert.rejects(solveSingleVsBifocalRpm({ centerline: blocked, nailDiameterMm: 10, queryEndosteumSdf }), /continuous canal/);
  assert.deepEqual(isolateDiaphysealStations(shaft), shaft.stations);
  const rpm = await solveSingleVsBifocalRpm({ centerline: shaft, nailDiameterMm: 10, queryEndosteumSdf });
  assert.equal(rpm.minCanalDiameterMm, 8);
  assert.deepEqual(rpm.noCut.nailTip, shaft.stations.at(-1)?.point);
  assert.equal(rpm.rule, 'no-feasible-candidate');
});

test('RPM finds the single pivot 40 mm from the end of a 320 mm shaft', async () => {
  const angle = 12 * Math.PI / 180;
  const points: Vec3[] = Array.from({ length: 81 }, (_, i) => {
    const s = 4 * i;
    const distal = Math.max(0, s - 40);
    return [distal * Math.sin(angle), 0, 160 - Math.min(s, 40) - distal * Math.cos(angle)];
  });
  const rpm = await solveSingleVsBifocalRpm({ centerline: canal(points, () => 5.75), nailDiameterMm: 10,
    queryEndosteumSdf: tubeSdf([points[0], points[10], points[80]], 5.75) });
  assert.equal(rpm.rule, 'single-cut-feasible');
  assert.equal(rpm.singleCut.cuts[0].boneDiameterMm, undefined);
  assert.ok(rpm.singleCut.feasible);
  assert.ok(Math.abs(rpm.singleCut.minClearanceMm - 0.75) < 0.01);
  assert.ok(Math.abs(rpm.singleCut.cuts[0].origin[2] - 120) < 0.01);
});

test('RPM tests transverse single-cut translations for parallel offset shafts', async () => {
  const points: Vec3[] = Array.from({ length: 81 }, (_, i) => {
    const z = 160 - i * 4;
    return [Math.max(0, Math.min(8, (12 - z) / 3)), 0, z];
  });
  const rpm = await solveSingleVsBifocalRpm({ centerline: canal(points, () => 7.6), nailDiameterMm: 10,
    queryEndosteumSdf: tubeSdf([points[0], points[37], points[43], points[80]], 7.8) });
  assert.equal(rpm.noCut.feasible, false);
  assert.equal(rpm.rule, 'single-cut-feasible');
  assert.ok(rpm.singleCut.feasible);
  assert.ok(rpm.singleCut.minClearanceMm > 0.45);
  assert.ok(Math.abs(rpm.singleCut.cuts[0].translationMm[0]) >= 3);
});

test('a feasible uncut trajectory wins even when the shaft ends are not parallel', async () => {
  const points: Vec3[] = Array.from({ length: 61 }, (_, i) => [3 * Math.sin(2 * Math.PI * 1.75 * i / 60 + 2), 0, 150 - 5 * i]);
  const rpm = await solveSingleVsBifocalRpm({ centerline: canal(points, () => 8.35), nailDiameterMm: 10,
    queryEndosteumSdf: tubeSdf(points, 8.35) });
  assert.ok(rpm.totalBendDeg > 10);
  assert.ok(rpm.noCut.feasible);
  assert.ok(rpm.noCut.minClearanceMm > 0);
  assert.equal(rpm.rule, 'no-cut-needed');
});

test('RPM verifies the chosen bowed or retrograde implant over its specified length', async () => {
  const shaft = canal(Array.from({ length: 41 }, (_, i) => [0, 0, 160 - i * 8]), () => 6);
  function queryEndosteumSdf(points: readonly Vec3[]): SdfHit[] {
    return points.map(p => {
      const rho = Math.hypot(p[0], p[1]);
      const normal: Vec3 = rho ? [p[0] / rho, p[1] / rho, 0] : [1, 0, 0];
      const d = rho - 6;
      return { signedDistance: d, unsignedDistance: Math.abs(d), normal, closestPoint: [6 * normal[0], 6 * normal[1], p[2]], triangleIndex: 0 };
    });
  }
  const common = { centerline: shaft, nailDiameterMm: 10, nailLengthMm: 320, queryEndosteumSdf };
  const bowed = await solveSingleVsBifocalRpm({ ...common, nailSpecId: 'femur-bowed-r1500' });
  assert.equal(bowed.nailSpecId, 'femur-bowed-r1500');
  assert.equal(bowed.nailLengthMm, 320);
  assert.equal(bowed.noCut.feasible, false);
  assert.equal(bowed.noCut.verification, 'verified');
  assert.ok(bowed.noCut.minClearanceMm < -7);
  const retro = await solveSingleVsBifocalRpm({ ...common, nailSpecId: 'femur-retrograde', nailLengthMm: 240 });
  assert.deepEqual(retro.noCut.nailEntry, [0, 0, -160]);
  assert.deepEqual(retro.noCut.nailTip, [0, 0, 80]);
  assert.ok(retro.noCut.feasible);
});


test('one unverified pose leaves other verified choices available and engine failures propagate', async () => {
  const points: Vec3[] = Array.from({ length: 12 }, (_, i) => [0, 0, 110 - 10 * i]);
  const inputs = { centerline: canal(points, () => 7), nailDiameterMm: 10 };
  const cylinder = tubeSdf([points[0], points[11]], 7);
  const missingSurface = { ...inputs, queryEndosteumSdf: cylinder };
  Reflect.deleteProperty(missingSurface, 'queryEndosteumSdf'); // A JavaScript caller can omit the required query.
  await assert.rejects(solveSingleVsBifocalRpm(missingSurface), /requires endosteal surface verification/);

  let firstBatch = true;
  const mixed = await solveSingleVsBifocalRpm({ ...inputs, queryEndosteumSdf: queries => {
    if (firstBatch) {
      firstBatch = false;
      throw new NailFitUnverifiedError('unresolved boundary');
    }
    return cylinder(queries);
  } });
  assert.equal(mixed.noCut.verification, 'unverified');
  assert.equal(mixed.noCut.minClearanceMm, null);
  assert.equal(mixed.rule, 'single-cut-feasible');
  assert.ok(mixed.recommended?.feasible);

  const unresolved = await solveSingleVsBifocalRpm({ ...inputs, queryEndosteumSdf: () => {
    throw new NailFitUnverifiedError('unresolved boundary');
  } });
  assert.equal(unresolved.rule, 'verification-incomplete');
  assert.equal(unresolved.recommended, null);
  assert.equal(unresolved.bifocal.maxBreachMm, null);

  const engineError = new Error('Engine generation expired');
  await assert.rejects(solveSingleVsBifocalRpm({ ...inputs, queryEndosteumSdf: () => {
    throw engineError;
  } }), error => error === engineError);
});
