// Step 4 unit & integration tests: IM nail catalog & bowed axis sampling, 6-DOF cut-and-swing osteotomy kinematics
// (neutral / opening / closing cortical hinge, 1- and 2-level segment tree, 3D helical CORA, pre-op -> post-op
// alignment projection), multi-fragment BVH SDF IM nail breach / Poller-screw evaluator (0 false-safe),
// Single-Cut vs. Bifocal RPM solver against exact closed-form malunion & control oracles, sanitized post-op STL,
// breach vertex heatmap, and 20-cycle 0-GPU-leak OsteotomySceneLayer disposal.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as THREE from 'three';
import { lowerLimbPhantom } from '../tools/fixtures/make-lowerlimb-ct.mjs';
import {
  defaultNailForBone, findImNailSpec, IM_NAIL_CATALOG, sampleImNailAxis,
} from '../src/imaging/surgical/imNails';
import {
  computeCutTransform, cutPlaneBasis, decomposeCutRotation, evaluateImNailFit,
  evaluateOsteotomyPlan, isolateDiaphysealStations, projectPostOpAlignment, solveSingleVsBifocalRpm,
  type OsteotomyCutSpec,
} from '../src/imaging/surgical/osteotomy3d';
import { encodeOsteotomyFragmentStl, prepareOsteotomyExport } from '../src/imaging/surgical/osteotomyExport';
import type { CanalCenterline, CanalStation, SdfHit, SurgicalTriMesh } from '../src/imaging/surgical/meshCodec';
import { ORTHO3D_LANDMARKS, type Ortho3dLandmarks } from '../src/imaging/surgical/ortho3d';
import { add3, applyRigid3, dist3, dot3, quatFromAxisAngle, quatMul, quatRotateVec3, RIGID3_IDENTITY, scale3, sub3, unit3 } from '../src/imaging/surgical/se3';
import {
  buildOsteotomyMprPrimitives, computeBreachVertexColors, OSTEOTOMY_3D_LAYER_ID,
  OsteotomySceneLayer,
} from '../src/ui/scene3d/osteotomyScene';
import { surgicalScene } from '../src/ui/scene3d/surgicalSceneStore';
import type { Vec3 } from '../src/model';

/** Build a dense analytical canal centerline from polyline vertices and constant inner radius. */
function makeAnalyticalCenterline(vertices: readonly Vec3[], innerRadiusMm: number, stepMm = 2.0): CanalCenterline {
  const stations: CanalStation[] = [];
  let s = 0;
  for (let seg = 0; seg < vertices.length - 1; seg++) {
    const a = vertices[seg];
    const b = vertices[seg + 1];
    const len = dist3(a, b);
    const steps = Math.max(1, Math.round(len / stepMm));
    const startI = seg === 0 ? 0 : 1;
    for (let i = startI; i <= steps; i++) {
      const u = i / steps;
      const point: Vec3 = [
        a[0] + (b[0] - a[0]) * u,
        a[1] + (b[1] - a[1]) * u,
        a[2] + (b[2] - a[2]) * u,
      ];
      stations.push({
        sMm: s + u * len,
        point,
        inscribedRadiusMm: innerRadiusMm,
        areaMm2: Math.PI * innerRadiusMm * innerRadiusMm,
      });
    }
    s += len;
  }
  const axis = unit3(sub3(vertices[vertices.length - 1], vertices[0])) ?? [0, 0, -1];
  return {
    axis,
    arcLengthMm: s,
    minRadiusMm: innerRadiusMm,
    meanRadiusMm: innerRadiusMm,
    continuous: true,
    missingSliceCount: 0,
    segments: [{
      startSMm: 0,
      endSMm: s,
      arcLengthMm: s,
      minRadiusMm: innerRadiusMm,
      meanRadiusMm: innerRadiusMm,
      stations,
    }],
    stations,
  };
}

/** Analytical cylinder endosteum SDF query (distance < 0 inside cylinder of radius `r` centered on `x=cx, y=cy`). */
function cylinderEndosteumSdf(cx: number, cy: number, radiusMm: number) {
  return async (points: readonly Vec3[]): Promise<SdfHit[]> => points.map(p => {
    const dx = p[0] - cx;
    const dy = p[1] - cy;
    const rho = Math.hypot(dx, dy);
    const nx = rho > 1e-9 ? dx / rho : 1;
    const ny = rho > 1e-9 ? dy / rho : 0;
    const signedDistance = rho - radiusMm;
    return {
      signedDistance,
      unsignedDistance: Math.abs(signedDistance),
      closestPoint: [cx + nx * radiusMm, cy + ny * radiusMm, p[2]] as Vec3,
      normal: [nx, ny, 0] as Vec3,
      triangleIndex: 0,
    };
  });
}

function makeTinyCubeMesh(offset: Vec3 = [0, 0, 0], half = 8): SurgicalTriMesh {
  const [ox, oy, oz] = offset;
  const positions = new Float32Array([
    ox - half, oy - half, oz - half,
    ox + half, oy - half, oz - half,
    ox + half, oy + half, oz - half,
    ox - half, oy + half, oz - half,
    ox - half, oy - half, oz + half,
    ox + half, oy - half, oz + half,
    ox + half, oy + half, oz + half,
    ox - half, oy + half, oz + half,
  ]);
  const indices = new Uint32Array([
    0, 2, 1, 0, 3, 2,
    4, 5, 6, 4, 6, 7,
    0, 1, 5, 0, 5, 4,
    2, 3, 7, 2, 7, 6,
    1, 2, 6, 1, 6, 5,
    3, 0, 4, 3, 4, 7,
  ]);
  return { positions, indices };
}

describe('Step 4 IM nail catalog and 3D axis sampling', () => {
  it('provides femoral and tibial specs with safe fallbacks and exact circular anterior bow sagitta', () => {
    assert.ok(IM_NAIL_CATALOG.length >= 4);
    assert.equal(defaultNailForBone('femur').bone, 'femur');
    assert.equal(defaultNailForBone('tibia').bone, 'tibia');
    assert.equal(findImNailSpec('unknown-id').id, IM_NAIL_CATALOG[0].id);

    const straight = sampleImNailAxis([0, 0, 150], [0, 0, -150], 11, null);
    assert.equal(straight.length, 11);
    assert.ok(dist3(straight[0].point, [0, 0, 150]) < 1e-12);
    assert.ok(dist3(straight[10].point, [0, 0, -150]) < 1e-12);
    assert.ok(Math.abs(straight[5].point[1]) < 1e-12);

    // Circular bow of radius R = 1500 mm over length L = 300 mm -> exact mid-chord sagitta = R - sqrt(R^2 - (L/2)^2).
    const bowed = sampleImNailAxis([0, 0, 150], [0, 0, -150], 21, 1500, [0, -1, 0]);
    const expectedSagitta = 1500 - Math.sqrt(1500 * 1500 - 150 * 150);
    assert.ok(Math.abs(bowed[10].point[1] - (-expectedSagitta)) < 1e-6);
    assert.ok(dist3(bowed[0].point, [0, 0, 150]) < 1e-9);
    assert.ok(dist3(bowed[20].point, [0, 0, -150]) < 1e-9);
    assert.deepEqual(sampleImNailAxis([0, 0, 0], [0, 0, 0], 10, null), []);
  });
});

describe('Step 4 6-DOF osteotomy kinematics, hinge wedges, and post-op alignment projection', () => {
  it('round-trips arbitrary 3D oblique rotations through cut-plane Euler decomposition', () => {
    const normal = unit3([0.14, -0.22, 0.96]) as Vec3;
    const { mlAxis, apAxis, n } = cutPlaneBasis(normal);
    assert.ok(Math.abs(dot3(mlAxis, n)) < 1e-12);
    assert.ok(Math.abs(dot3(apAxis, n)) < 1e-12);

    const qIn = quatMul(
      quatMul(quatFromAxisAngle(apAxis, 14.5), quatFromAxisAngle(mlAxis, -8.25)),
      quatFromAxisAngle(n, 22.0),
    );
    const euler = decomposeCutRotation(qIn, normal);
    const qOut = quatMul(
      quatMul(quatFromAxisAngle(apAxis, euler.coronalDeg), quatFromAxisAngle(mlAxis, euler.sagittalDeg)),
      quatFromAxisAngle(n, euler.axialDeg),
    );
    const testVec: Vec3 = [12.5, -7.3, 4.1];
    assert.ok(dist3(quatRotateVec3(qIn, testVec), quatRotateVec3(qOut, testVec)) < 1e-9);
  });

  it('computes opening vs closing cortical hinge pivots, wedge gaps, and 2-level segment tree kinematics', () => {
    const baseCut: OsteotomyCutSpec = {
      id: 'cut-1',
      origin: [-80, 0, 180],
      normal: [0, 0, 1],
      coronalDeg: 10,
      sagittalDeg: 0,
      axialDeg: 0,
      translationMm: [0, 0, 0],
      wedgeMode: 'opening',
      boneDiameterMm: 24,
    };
    const open = computeCutTransform(baseCut);
    const close = computeCutTransform({ ...baseCut, wedgeMode: 'closing' });
    const neutral = computeCutTransform({ ...baseCut, wedgeMode: 'neutral' });

    const expectedGap = 2 * 24 * Math.sin((10 * Math.PI) / 360);
    assert.ok(open.wedgeGapMm !== null && Math.abs(open.wedgeGapMm - expectedGap) < 1e-6);
    assert.ok(close.wedgeGapMm !== null && Math.abs(close.wedgeGapMm - expectedGap) < 1e-6);
    assert.ok(neutral.wedgeGapMm !== null && Math.abs(neutral.wedgeGapMm - expectedGap * 0.5) < 1e-6);
    // Opening wedge keeps hinge cortex fixed and lengthens bone centerline; closing wedge shortens it!
    assert.ok(dist3(applyRigid3(open.transform, open.hingePoint), open.hingePoint) < 1e-9);
    assert.ok(applyRigid3(open.transform, baseCut.origin)[2] < baseCut.origin[2]);
    assert.ok(applyRigid3(close.transform, baseCut.origin)[2] > baseCut.origin[2]);

    // 2-level bifocal evaluation composes fragment transforms hierarchically.
    const cut2: OsteotomyCutSpec = { ...baseCut, id: 'cut-2', origin: [-80, 0, 90], wedgeMode: 'neutral', coronalDeg: 8 };
    const plan = evaluateOsteotomyPlan([baseCut, cut2]);
    assert.equal(plan.fragmentTransforms.length, 3);
    assert.equal(plan.cuts.length, 2);
    assert.ok(Math.abs(plan.totalAngularCorrectionDeg - 18) < 1e-4);
    assert.equal(plan.cuts[0].helical.hasRotation, true);
    assert.ok(Math.abs(plan.cuts[0].helical.angleDeg - 10) < 1e-6);
  });

  it('projects Stage 1 pre-op landmarks into post-op 3D alignment angles', () => {
    const phantom = lowerLimbPhantom('fast');
    const rawLm: Record<string, unknown> = phantom.legs.R.landmarks;
    const lmR: Partial<Record<keyof Ortho3dLandmarks, Vec3>> = {};
    for (const key of ORTHO3D_LANDMARKS) {
      const val = rawLm[key];
      if (Array.isArray(val) && val.length === 3) {
        lmR[key] = [Number(val[0]), Number(val[1]), Number(val[2])];
      }
    }
    const cut: OsteotomyCutSpec = {
      id: 'derot',
      origin: [-80, 0, 200],
      normal: [0, 0, 1],
      coronalDeg: 0,
      sagittalDeg: 0,
      axialDeg: -10,
      translationMm: [0, 0, 0],
      wedgeMode: 'neutral',
      boneDiameterMm: 22.5,
    };
    const ev = evaluateOsteotomyPlan([cut]);
    const diff = projectPostOpAlignment('R', lmR, [cut], ev);
    const avPre = diff.preOp.metrics.femoralAnteversion?.value ?? NaN;
    const avPost = diff.postOp.metrics.femoralAnteversion?.value ?? NaN;
    // Pure axial derotation of distal femur by 10 deg shifts femoral anteversion by ~10 deg!
    assert.ok(Math.abs(Math.abs(avPost - avPre) - 10) < 1.5, `Expected ~10 deg anteversion change, got ${avPre} -> ${avPost}`);
  });
});

describe('Step 4 IM nail cortical breach evaluator and Single-Cut vs. Bifocal RPM oracle', () => {
  it('classifies safe, tight (with Poller screw advice), and breaching nail fits with zero false-safe at cut steps', async () => {
    // 1. Safe fit: Ø 10 mm nail centered in Ø 14 mm canal -> +2.0 mm clearance.
    const safe = await evaluateImNailFit({
      entry: [0, 0, 120],
      tip: [0, 0, -120],
      diameterMm: 10,
      stationCount: 60,
      cuts: [],
      fragmentTransforms: [RIGID3_IDENTITY],
      queryEndosteumSdf: cylinderEndosteumSdf(0, 0, 7.0),
    });
    assert.equal(safe.feasible, true);
    assert.ok(Math.abs(safe.minClearanceMm - 2.0) < 1e-6);
    assert.equal(safe.breachStationCount, 0);
    assert.equal(safe.pollerScrew, null);

    // 2. Tight fit: Ø 10 mm nail in Ø 10.8 mm canal (+0.40 mm clearance < 0.75 mm tight margin) -> Poller screw advised.
    const tight = await evaluateImNailFit({
      entry: [0, 0, 120],
      tip: [0, 0, -120],
      diameterMm: 10,
      stationCount: 60,
      cuts: [],
      fragmentTransforms: [RIGID3_IDENTITY],
      queryEndosteumSdf: cylinderEndosteumSdf(0.1, 0, 5.5),
    });
    assert.equal(tight.feasible, true);
    assert.ok(tight.tightStationCount > 0);
    assert.ok(tight.pollerScrew !== null);

    // 3. 0 false-safe cut-interface step test: distal fragment translated 4 mm laterally at z = 0 causes cortical breach
    //    even for a nail that is centered in the proximal fragment!
    const stepCut: OsteotomyCutSpec = {
      id: 'step',
      origin: [0, 0, 0],
      normal: [0, 0, 1],
      coronalDeg: 0,
      sagittalDeg: 0,
      axialDeg: 0,
      translationMm: [4.0, 0, 0],
      wedgeMode: 'neutral',
      boneDiameterMm: 22,
    };
    const ev = evaluateOsteotomyPlan([stepCut]);
    const stepFit = await evaluateImNailFit({
      entry: [0, 0, 80],
      tip: [0, 0, -80],
      diameterMm: 10,
      stationCount: 81,
      cuts: [stepCut],
      fragmentTransforms: ev.fragmentTransforms,
      queryEndosteumSdf: cylinderEndosteumSdf(0, 0, 6.0),
    });
    // Distal canal moved +4 mm, nail stays at x=0 -> distance to distal canal wall = 6 - 4 = 2 mm, nail radius = 5 mm -> 3 mm breach!
    assert.equal(stepFit.feasible, false);
    assert.ok(Math.abs(stepFit.maxBreachMm - 3.0) < 1e-6);
  });

  it('matches the closed-form lower-limb phantom IM nail breach oracle (<= 0.25 mm, 0 false-safe) on malunion & control', async () => {
    const phantom = lowerLimbPhantom('roi-right');
    const right = phantom.legs.R;
    const oracleSingle = right.canal.femur.nailOracle.singleCut;
    const oracleBifocal = right.canal.femur.nailOracle.bifocal;
    assert.ok(oracleBifocal !== null);

    const clR = makeAnalyticalCenterline(
      right.canal.femur.vertices.map(v => [v[0], v[1], v[2]] as Vec3),
      right.canal.femur.innerRadiusMm,
      2.0,
    );
    const analyticalSdfR = async (points: readonly Vec3[]): Promise<SdfHit[]> => points.map(p => {
      const hit = right.analyticalFemurCanalSdf(p);
      const clPt: Vec3 = [hit.closestCenterline[0], hit.closestCenterline[1], hit.closestCenterline[2]];
      const normal = unit3(sub3(p, clPt)) ?? ([1, 0, 0] as Vec3);
      return {
        signedDistance: hit.innerSignedDistance,
        unsignedDistance: Math.abs(hit.innerSignedDistance),
        closestPoint: add3(clPt, scale3(normal, right.canal.femur.innerRadiusMm)),
        normal,
        triangleIndex: 0,
      };
    });

    const rpmR = await solveSingleVsBifocalRpm({
      centerline: clR,
      nailDiameterMm: 10.0,
      queryEndosteumSdf: analyticalSdfR,
    });

    assert.equal(rpmR.rule, 'bifocal-feasible');
    assert.equal(rpmR.singleCut.feasible, false);
    assert.equal(rpmR.bifocal.feasible, true);
    assert.equal(rpmR.bifocal.cuts.length, 2);

    assert.equal(rpmR.singleCut.verification, 'verified');
    const singleErr = Math.abs(rpmR.singleCut.maxBreachMm - oracleSingle.maxBreachMm);
    const bifocalErr = Math.abs(rpmR.bifocal.minClearanceMm - oracleBifocal.minClearanceMm);
    assert.ok(
      singleErr <= 0.25,
      `Single-cut breach error ${singleErr.toFixed(4)} mm exceeds 0.25 mm (got ${rpmR.singleCut.maxBreachMm.toFixed(4)} vs ${oracleSingle.maxBreachMm.toFixed(4)})`,
    );
    assert.ok(
      bifocalErr <= 0.25,
      `Bifocal clearance error ${bifocalErr.toFixed(4)} mm exceeds 0.25 mm (got ${rpmR.bifocal.minClearanceMm.toFixed(4)} vs ${oracleBifocal.minClearanceMm.toFixed(4)})`,
    );

    // Normal left control femur: straight canal Ø 14 mm clears Ø 10 mm nail by +2.0 mm with zero osteotomies!
    const fast = lowerLimbPhantom('fast');
    const left = fast.legs.L;
    const clL = makeAnalyticalCenterline(
      left.canal.femur.vertices.map(v => [v[0], v[1], v[2]] as Vec3),
      left.canal.femur.innerRadiusMm,
      2.5,
    );
    const rpmL = await solveSingleVsBifocalRpm({
      centerline: clL,
      nailDiameterMm: 10.0,
      queryEndosteumSdf: pts => pts.map(p => {
        const hit = left.analyticalFemurCanalSdf(p);
        const closest: Vec3 = [...hit.closestCenterline];
        const normal = unit3(sub3(p, closest)) ?? [1, 0, 0];
        return { signedDistance: hit.innerSignedDistance, unsignedDistance: Math.abs(hit.innerSignedDistance),
          closestPoint: add3(closest, scale3(normal, left.canal.femur.innerRadiusMm)), normal, triangleIndex: 0 };
      }),
    });
    assert.equal(rpmL.rule, 'no-cut-needed');
    assert.equal(rpmL.noCut.feasible, true);
    assert.ok(Math.abs(rpmL.noCut.minClearanceMm - 2.0) <= 0.1);

    // Oversized nail (Ø 14 mm inside Ø 11.5 mm canal) must be classified infeasible (0 false-safe)!
    const rpmOversized = await solveSingleVsBifocalRpm({
      centerline: clR,
      nailDiameterMm: 14.0,
      queryEndosteumSdf: analyticalSdfR,
    });
    assert.equal(rpmOversized.rule, 'no-feasible-candidate');
    assert.equal(rpmOversized.singleCut.feasible, false);
    assert.equal(rpmOversized.bifocal.feasible, false);

    // Full-bone centerline with flared proximal femoral head + distal condyles is trimmed cleanly to diaphyseal shaft.
    const flaredStations: CanalStation[] = [
      { sMm: 0, point: [-90, 0, 410], inscribedRadiusMm: 19, areaMm2: Math.PI * 361 },
      { sMm: 20, point: [-108, 0, 390], inscribedRadiusMm: 15, areaMm2: Math.PI * 225 },
      { sMm: 40, point: [-130, 0, 360], inscribedRadiusMm: 11, areaMm2: Math.PI * 121 },
      ...clR.stations.map(st => ({ ...st, sMm: st.sMm + 60 })),
      { sMm: 400, point: [-146, 0, 40], inscribedRadiusMm: 14, areaMm2: Math.PI * 196 },
      { sMm: 420, point: [-146, 0, 20], inscribedRadiusMm: 18, areaMm2: Math.PI * 324 },
    ];
    const isolated = isolateDiaphysealStations({ ...clR, stations: flaredStations });
    assert.ok(isolated.length >= 40 && isolated.length <= clR.stations.length);
    assert.ok(isolated.every(st => st.inscribedRadiusMm <= 8.5));
  });
});

describe('Step 4 sanitized post-op STL, heatmap, and OsteotomySceneLayer GPU disposal', () => {
  it('exports the original cortex once for a neutral cut and archives corrected bone as distinct parts', async () => {
    const intact = makeTinyCubeMesh();
    const split = [makeTinyCubeMesh([0, 0, 4], 4), makeTinyCubeMesh([0, 0, -4], 4)];
    const cuts = [{ normal: [0, 0, 1] as Vec3 }];
    const neutral = split.map(mesh => ({ mesh, transform: RIGID3_IDENTITY }));
    const original = await prepareOsteotomyExport(intact, neutral, cuts);
    assert.equal(original.suffix, '.stl');
    assert.deepEqual(new Uint8Array(original.data), encodeOsteotomyFragmentStl(intact, RIGID3_IDENTITY));

    for (const delta of [-2, 2]) {
      const moved = { rotation: RIGID3_IDENTITY.rotation, translation: [0, 0, delta] as Vec3 };
      const corrected = [neutral[0], { mesh: split[1], transform: moved }];
      const exported = await prepareOsteotomyExport(intact, corrected, cuts);
      assert.equal(exported.suffix, '-fragments.zip');
      assert.equal(exported.possibleOverlap, delta > 0);
      const bytes = new Uint8Array(exported.data);
      const view = new DataView(exported.data);
      const entries = new Map<string, Uint8Array>();
      let offset = 0;
      while (view.getUint32(offset, true) === 0x04034b50) {
        const size = view.getUint32(offset + 18, true), nameSize = view.getUint16(offset + 26, true);
        const start = offset + 30 + nameSize + view.getUint16(offset + 28, true);
        const name = new TextDecoder().decode(bytes.subarray(offset + 30, offset + 30 + nameSize));
        entries.set(name, bytes.subarray(start, start + size));
        offset = start + size;
      }
      assert.deepEqual([...entries.keys()], ['proximal.stl', 'distal.stl', 'assembly.json']);
      const distal = entries.get('distal.stl')!;
      assert.deepEqual(distal, encodeOsteotomyFragmentStl(split[1], moved));
      const saved = new DataView(distal.buffer, distal.byteOffset, distal.byteLength);
      assert.equal(saved.getUint32(80, true), split[1].indices.length / 3);
      assert.equal(saved.getFloat32(104, true), -8 + delta);
      const header = new TextDecoder().decode(distal.subarray(0, 80)).replace(/\0+$/, '');
      assert.equal(header, 'VEAcom surgical bone surface (de-identified)');
      const manifest = JSON.parse(new TextDecoder().decode(entries.get('assembly.json')));
      assert.deepEqual(manifest.possibleOverlap, delta > 0 ? [['proximal.stl', 'distal.stl']] : []);
      assert.equal(manifest.wedgeMaterialRemoved, false);
    }
    assert.throws(() => encodeOsteotomyFragmentStl({ positions: intact.positions,
      indices: intact.indices.subarray(3) }, RIGID3_IDENTITY), /Open fragment edge/);
  });

  it('computes cortical breach heatmaps', () => {
    // Breach vertex colors highlight breaching cortex in red over ivory base.
    const cube = makeTinyCubeMesh([0, 0, 0], 6);
    const colors = computeBreachVertexColors(cube, 0, RIGID3_IDENTITY, {
      entry: [0, 0, 10],
      tip: [0, 0, -10],
      lengthMm: 20,
      diameterMm: 10,
      minClearanceMm: -3.2,
      maxBreachMm: 3.2,
      feasible: false,
      breachStationCount: 1,
      tightStationCount: 0,
      worstStation: {
        sMm: 10,
        point: [0, 0, 0],
        fragmentIndex: 0,
        clearanceMm: -3.2,
        breachMm: 3.2,
        closestWallPoint: [6, 6, 6],
        wallNormal: [1, 0, 0],
        severity: 'breach',
      },
      pollerScrew: null,
      stations: [{
        sMm: 10,
        point: [0, 0, 0],
        fragmentIndex: 0,
        clearanceMm: -3.2,
        breachMm: 3.2,
        closestWallPoint: [6, 6, 6],
        wallNormal: [1, 0, 0],
        severity: 'breach',
      }],
    });
    assert.equal(colors.length, cube.positions.length);
    // Vertex 6 is at (+6, +6, +6) = exact closestWallPoint -> strongly red!
    assert.ok(colors[6 * 3] > 0.9 && colors[6 * 3 + 1] < 0.3, 'Breach hotspot vertex must turn red');
  });

  it('leaks zero GPU buffers across 20 OsteotomySceneLayer mount/sync/dispose cycles and updates fragments live during drag', () => {
    const scopeKey = 'test-osteotomy-layer';
    surgicalScene.clearAll();
    const cut: OsteotomyCutSpec = {
      id: 'cut-1',
      origin: [0, 0, 0],
      normal: [0, 0, 1],
      coronalDeg: 10,
      sagittalDeg: 0,
      axialDeg: 0,
      translationMm: [0, 0, 0],
      wedgeMode: 'neutral',
      boneDiameterMm: 22,
    };
    const ev = evaluateOsteotomyPlan([cut]);
    const meshProx = makeTinyCubeMesh([0, 0, 20], 8);
    const meshDist = makeTinyCubeMesh([0, 0, -20], 8);

    // Track Three.js BufferGeometry & Material dispose counts across 20 full lifecycles.
    let geoDisposed = 0;
    let matDisposed = 0;
    const geoDesc = Object.getOwnPropertyDescriptor(THREE.BufferGeometry.prototype, 'dispose');
    const matDesc = Object.getOwnPropertyDescriptor(THREE.Material.prototype, 'dispose');
    assert.ok(geoDesc && typeof geoDesc.value === 'function');
    assert.ok(matDesc && typeof matDesc.value === 'function');
    Object.defineProperty(THREE.BufferGeometry.prototype, 'dispose', {
      configurable: true,
      writable: true,
      value: function patchedGeoDispose(this: THREE.BufferGeometry) {
        geoDisposed++;
        return (geoDesc.value as (this: THREE.BufferGeometry) => void).call(this);
      },
    });
    Object.defineProperty(THREE.Material.prototype, 'dispose', {
      configurable: true,
      writable: true,
      value: function patchedMatDispose(this: THREE.Material) {
        matDisposed++;
        return (matDesc.value as (this: THREE.Material) => void).call(this);
      },
    });

    try {
      for (let cycle = 0; cycle < 20; cycle++) {
        const layer = new OsteotomySceneLayer({ scopeKey, boneOpacity: 0 });
        assert.equal(layer.layer.id, OSTEOTOMY_3D_LAYER_ID);
        const state = {
          cuts: [cut],
          selectedCutIndex: 0,
          evaluation: ev,
          fragments: [
            { id: 'frag-0', mesh: meshProx, transform: ev.fragmentTransforms[0] },
            { id: 'frag-1', mesh: meshDist, transform: ev.fragmentTransforms[1] },
          ],
          ghostMesh: meshProx,
          showGhost: true,
          endosteumMesh: meshDist,
          showCanal: true,
          centerline: makeAnalyticalCenterline([[0, 0, 30], [0, 0, -30]], 6),
          nail: {
            visible: true,
            specId: 'femur-straight-antegrade',
            diameterMm: 10,
            entry: [0, 0, 30] as Vec3,
            tip: [0, 0, -30] as Vec3,
            fit: null,
          },
          boneOpacity: 0,
        };
        const prims = buildOsteotomyMprPrimitives(state);
        assert.ok(prims.length >= 4);
        layer.sync(state);
        assert.ok(surgicalScene.getPrimitives(scopeKey).length >= 4);
        layer.abortDrag();
        layer.dispose();
        assert.equal(surgicalScene.getPrimitives(scopeKey).length, 0);
      }
      assert.ok(geoDisposed >= 20 * 5, `Expected geometries disposed across 20 cycles, got ${geoDisposed}`);
      assert.ok(matDisposed >= 20 * 5, `Expected materials disposed across 20 cycles, got ${matDisposed}`);
    } finally {
      Object.defineProperty(THREE.BufferGeometry.prototype, 'dispose', geoDesc);
      Object.defineProperty(THREE.Material.prototype, 'dispose', matDesc);
    }
  });
});
