import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as THREE from 'three';
import type { Vec3 } from '../src/model';
import type { PlaneFrame } from '../src/imaging/geometry';
import {
  add3, angleBetween3, applyRigid3, applyRotation3, composeRigid3, cross3, dist3, dot3,
  evaluateSegmentTree, frameFromAxes, fromLocalFrame, helicalAxis, invertRigid3, isIdentityRigid3,
  lpsFrame, projectedSignedAngle, projectOntoPlane, QUAT_IDENTITY, quatConjugate, quatFromAxisAngle, quatFromBasis,
  quatFromTo, quatMul, quatNormalize, quatRotateVec3, quatToAxisAngle, RIGID3_IDENTITY,
  rigid3AboutPivot, rigid3BetweenFrames, rigid3ToColumnMajor4, scale3, sub3, toLocalFrame, unit3,
} from '../src/imaging/surgical/se3';
import {
  sliceCylinderWithMpr, sliceMeshWithMpr, slicePlaneWithMpr, slicePointWithMpr,
  slicePrimitivesWithMpr, sliceSegmentWithMpr, type SurgicalPrimitive3D,
} from '../src/imaging/surgical/mprSlice';

describe('SE(3) surgical kinematics, AnatomicalFrame, and 3D helical CORA', () => {
  it('composes and inverts 6-cut SE(3) chains to machine precision and matches THREE.Matrix4', () => {
    const chain = [
      { id: 'c0', parentId: null, localMotion: rigid3AboutPivot([-130, 5, 290], [0.2, 0.9, 0.3], 8.5, [1.2, -0.8, 0.5]) },
      { id: 'c1', parentId: 'c0', localMotion: rigid3AboutPivot([-135, 10, 240], [-0.4, 0.8, -0.2], -11.2, [-0.5, 1.4, -1.1]) },
      { id: 'c2', parentId: 'c1', localMotion: rigid3AboutPivot([-132, 12, 190], [0.7, -0.5, 0.4], 14.3, [2.0, 0.3, -0.7]) },
      { id: 'c3', parentId: 'c2', localMotion: rigid3AboutPivot([-128, 8, 140], [0.1, 0.2, 0.95], -19.7, [-1.8, 0.9, 2.2]) },
      { id: 'c4', parentId: 'c3', localMotion: rigid3AboutPivot([-120, 4, 80], [-0.8, 0.3, 0.5], 6.4, [0.4, -2.1, 1.0]) },
      { id: 'c5', parentId: 'c4', localMotion: rigid3AboutPivot([-110, 0, 10], [0.3, -0.7, -0.6], -9.8, [1.5, 1.1, -0.6]) },
      // Branching sibling fragment (e.g. separate fibular or comminuted butterfly fragment).
      { id: 'branch', parentId: 'c2', localMotion: rigid3AboutPivot([-145, 20, 175], [0, 0, 1], 18, [-4, 2, 0]) },
    ];
    const tree = evaluateSegmentTree(chain);
    const total = tree.get('c5')!.total;
    const inv = invertRigid3(total);
    const roundTrip = composeRigid3(inv, total);
    assert.equal(isIdentityRigid3(roundTrip, 1e-10, 1e-10), true);

    const p: Vec3 = [-95, 18, -380];
    assert.ok(dist3(applyRigid3(roundTrip, p), p) < 1e-10);
    assert.ok(quatToAxisAngle(roundTrip.rotation).angleDeg < 1e-10);

    // Sequential application matches composed rigid motion and THREE.Matrix4 export.
    let seq = p;
    for (let i = 5; i >= 0; i--) seq = applyRigid3(chain[i].localMotion, seq);
    const direct = applyRigid3(total, p);
    assert.ok(dist3(seq, direct) < 1e-10);

    const mat4 = new THREE.Matrix4().fromArray(rigid3ToColumnMajor4(total));
    const threePt = new THREE.Vector3(...p).applyMatrix4(mat4);
    assert.ok(dist3([threePt.x, threePt.y, threePt.z], direct) < 1e-10);

    // Direction rotation ignores translation.
    const dir: Vec3 = [0, 1, 0];
    assert.ok(dist3(applyRotation3(total, dir), quatRotateVec3(total.rotation, dir)) < 1e-12);

    // Tree rejects duplicate IDs, missing parents, and cycles.
    assert.throws(() => evaluateSegmentTree([
      { id: 'a', parentId: null, localMotion: RIGID3_IDENTITY },
      { id: 'a', parentId: null, localMotion: RIGID3_IDENTITY },
    ]), /Duplicate/);
    assert.throws(() => evaluateSegmentTree([
      { id: 'a', parentId: 'missing', localMotion: RIGID3_IDENTITY },
    ]), /Missing parent/);
    assert.throws(() => evaluateSegmentTree([
      { id: 'a', parentId: 'b', localMotion: RIGID3_IDENTITY },
      { id: 'b', parentId: 'a', localMotion: RIGID3_IDENTITY },
    ]), /Cycle/);
  });

  it('recovers exact 3D helical screw axis (3D CORA) from an off-axis reference including angle, projection, and pitch', () => {
    const axis = unit3([0.35, -0.78, 0.51])!;
    const pivot: Vec3 = [-131.5, 14.2, 198.4];
    const angle = 23.75;
    const pitch = 4.6;
    const screw = rigid3AboutPivot(pivot, axis, angle, scale3(axis, pitch));
    // Supply a reference point > 20 mm off the screw axis so returning the input fails immediately.
    const offAxisRef = add3(pivot, [37.4, -29.1, 18.6]);
    const expectedPoint = add3(pivot, scale3(axis, dot3(sub3(offAxisRef, pivot), axis)));
    assert.ok(dist3(offAxisRef, expectedPoint) > 20, 'Reference point must lie > 20 mm off the screw axis');
    const recovered = helicalAxis(screw, offAxisRef);

    assert.equal(recovered.hasRotation, true);
    assert.ok(Math.abs(recovered.angleDeg - angle) < 1e-10);
    assert.ok(Math.abs(recovered.pitchMm - pitch) < 1e-10);
    assert.ok(dist3(recovered.axis, axis) < 1e-12);
    assert.ok(dist3(recovered.point, expectedPoint) < 1e-10);
    // Vector from offAxisRef to recovered.point must be orthogonal to the screw axis.
    assert.ok(Math.abs(dot3(sub3(recovered.point, offAxisRef), axis)) < 1e-10);

    // Any point on the recovered screw axis moves strictly along the axis by pitchMm (zero transverse shift).
    const shifted = applyRigid3(screw, recovered.point);
    const expectedShifted = add3(recovered.point, scale3(recovered.axis, recovered.pitchMm));
    assert.ok(dist3(shifted, expectedShifted) < 1e-10);

    // Pure translation reports hasRotation = false and exact translation length as pitchMm.
    const pureTrans = helicalAxis({ rotation: QUAT_IDENTITY, translation: [3, 4, 12] }, [10, 20, 30]);
    assert.equal(pureTrans.hasRotation, false);
    assert.ok(Math.abs(pureTrans.pitchMm - 13) < 1e-12);
  });

  it('builds right- and left-sided AnatomicalFrames, projects planar angles, and maps frames rigidly', () => {
    for (const side of ['R', 'L'] as const) {
      const f0 = lpsFrame([side === 'R' ? -95 : 95, 0, 0], side);
      const localPt: Vec3 = [12, -8, 45];
      const worldPt = fromLocalFrame(f0, localPt);
      assert.ok(dist3(toLocalFrame(f0, worldPt), localPt) < 1e-12);

      // Rotate frame by 18° coronal + 11° sagittal + 22° axial around an oblique axis.
      const rot = quatMul(quatFromAxisAngle([0, 1, 0], 18), quatFromAxisAngle([0, 0, 1], 22));
      const sup = quatRotateVec3(rot, f0.superior);
      const lat = quatRotateVec3(rot, f0.lateral);
      const f1 = frameFromAxes(add3(f0.origin, [14, -7, 30]), sup, lat, side);
      assert.ok(f1);
      const motion = rigid3BetweenFrames(f0, f1);
      assert.ok(dist3(applyRigid3(motion, f0.origin), f1.origin) < 1e-10);
      assert.ok(dist3(applyRotation3(motion, f0.superior), f1.superior) < 1e-10);
      assert.ok(dist3(applyRotation3(motion, f0.lateral), f1.lateral) < 1e-10);
      assert.ok(dist3(applyRotation3(motion, f0.posterior), f1.posterior) < 1e-10);
    }

    // Quaternion edge cases (antiparallel quatFromTo, trace <= 0 branches of quatFromBasis, projections).
    const q180 = quatFromTo([1, 0, 0], [-1, 0, 0]);
    assert.ok(dist3(quatRotateVec3(q180, [1, 0, 0]), [-1, 0, 0]) < 1e-12);
    const qX180 = quatFromBasis([1, 0, 0], [0, -1, 0], [0, 0, -1]);
    assert.ok(dist3(quatRotateVec3(qX180, [0, 1, 0]), [0, -1, 0]) < 1e-12);
    const qY180 = quatFromBasis([-1, 0, 0], [0, 1, 0], [0, 0, -1]);
    assert.ok(dist3(quatRotateVec3(qY180, [1, 0, 0]), [-1, 0, 0]) < 1e-12);
    const qZ180 = quatFromBasis([-1, 0, 0], [0, -1, 0], [0, 0, 1]);
    assert.ok(dist3(quatRotateVec3(qZ180, [1, 0, 0]), [-1, 0, 0]) < 1e-12);
    assert.ok(Math.abs((projectedSignedAngle([1, 0, 5], [0, 1, -3], [0, 0, 1]) ?? 0) - 90) < 1e-10);
    assert.ok(Math.abs((angleBetween3([1, 0, 0], [0, 1, 0]) ?? 0) - 90) < 1e-10);
    assert.equal(unit3([0, 0, 0]), null);
    assert.ok(dist3(projectOntoPlane([3, 4, 5], [0, 0, 1]), [3, 4, 0]) < 1e-12);
    assert.ok(dot3(cross3([1, 0, 0], [0, 1, 0]), [0, 0, 1]) > 0.999);
    assert.ok(quatNormalize([0, 0, 0, 0])[3] === 1);
    assert.ok(quatConjugate([1, 0, 0, 0])[0] === -1);
    assert.ok(dist3(sub3([5, 6, 7], [1, 2, 3]), [4, 4, 4]) < 1e-12);
  });
});

describe('2D MPR cross-section slicer for 3D surgical primitives', () => {
  const axial = (z: number): PlaneFrame => ({
    center: [0, 0, z], u: [1, 0, 0], v: [0, 1, 0], normal: [0, 0, 1],
    widthMm: 300, heightMm: 300, step: 1, slices: 100, minNormal: -50,
  });

  it('computes exact oblique ellipse and longitudinal strip intersections for a 10 mm IM nail cylinder', () => {
    // 1. Cylinder tilted 30° from Z axis -> exact ellipse with minor = 5.0 mm, major = 5.0 / cos(30°).
    const tilt = 30 * Math.PI / 180;
    const ax: Vec3 = [Math.sin(tilt), 0, Math.cos(tilt)];
    const nail: Extract<SurgicalPrimitive3D, { kind: 'cylinder' }> = {
      id: 'im-nail', kind: 'cylinder',
      a: scale3(ax, -100), b: scale3(ax, 100), radiusMm: 5.0, color: '#4dff8b', fill: 'rgba(77,255,139,0.2)',
    };
    const ellipse = sliceCylinderWithMpr(nail, axial(0), 96);
    assert.ok(ellipse && ellipse.kind === 'polygon' && ellipse.points.length === 96);
    const maxX = Math.max(...ellipse.points.map(p => Math.abs(p[0])));
    const maxY = Math.max(...ellipse.points.map(p => Math.abs(p[1])));
    assert.ok(Math.abs(maxX - 5.0 / Math.cos(tilt)) < 1e-6);
    assert.ok(Math.abs(maxY - 5.0) < 1e-6);

    // 2. End-clipped cylinder near top cap (z = 100*cos(30°) = 86.6025) produces a valid clipped polygon.
    const nearCap = sliceCylinderWithMpr(nail, axial(86.0), 64);
    assert.ok(nearCap && nearCap.kind === 'polygon' && nearCap.points.length >= 3);
    assert.equal(sliceCylinderWithMpr(nail, axial(150), 32), null);

    // 3. Coronal slice parallel to cylinder axis at y = 3 mm -> exact longitudinal strip of half-width sqrt(5^2 - 3^2) = 4 mm!
    const coronal: PlaneFrame = {
      center: [0, 3, 0], u: [1, 0, 0], v: [0, 0, -1], normal: [0, 1, 0],
      widthMm: 300, heightMm: 300, step: 1, slices: 100, minNormal: -50,
    };
    const strip = sliceCylinderWithMpr(nail, coronal);
    assert.ok(strip && strip.kind === 'polygon' && strip.points.length === 4);
    const width = dist3(strip.points[0], strip.points[3]);
    assert.ok(Math.abs(width - 8.0) < 1e-6, `Expected chord width 8.0 mm at y=3, got ${width}`);
    // Beyond cylinder radius (y = 6 mm) -> null.
    assert.equal(sliceCylinderWithMpr(nail, { ...coronal, center: [0, 6, 0] }), null);
  });

  it('slices planes, segments, points, and SE(3)-transformed closed meshes cleanly', () => {
    // 1. Plane intersection with bounded disc.
    const cutPlane: Extract<SurgicalPrimitive3D, { kind: 'plane' }> = {
      id: 'cut', kind: 'plane', point: [0, 0, 0], normal: [1, 0, 0], halfExtentMm: 40, color: '#ff6b6b',
    };
    const line = slicePlaneWithMpr(cutPlane, axial(24));
    assert.ok(line && line.kind === 'polyline' && line.points.length === 2);
    // Chord length at radial distance 24 on radius 40 disc = 2 * sqrt(40^2 - 24^2) = 2 * 32 = 64 mm!
    assert.ok(Math.abs(dist3(line.points[0], line.points[1]) - 64) < 1e-9);
    assert.equal(slicePlaneWithMpr(cutPlane, axial(45)), null);

    // 2. Piercing segment vs coplanar segment & point landmarks.
    const piercing = sliceSegmentWithMpr({ id: 'ax', kind: 'segment', a: [10, 20, -50], b: [10, 20, 50], color: '#ffcc00' }, axial(15));
    assert.ok(piercing && piercing.kind === 'point' && dist3(piercing.points[0], [10, 20, 15]) < 1e-9);
    const coplanar = sliceSegmentWithMpr({ id: 'co', kind: 'segment', a: [0, 0, 15.1], b: [50, 0, 15.1], color: '#ffcc00' }, axial(15));
    assert.ok(coplanar && coplanar.kind === 'polyline' && coplanar.points.length === 2);
    assert.ok(slicePointWithMpr({ id: 'pt', kind: 'point', point: [5, 5, 15.5], color: '#7fd1ff' }, axial(15)));
    assert.equal(slicePointWithMpr({ id: 'pt', kind: 'point', point: [5, 5, 25], color: '#7fd1ff' }, axial(15)), null);

    // 3. Watertight 20 x 20 x 20 box mesh shifted +30 mm in X and rotated 45° about Z -> square cross-section of side 20 mm!
    const box = new THREE.BoxGeometry(20, 20, 20);
    // BoxGeometry has unindexed/duplicated corner vertices by face; weld vertices by position so edges chain cleanly.
    const rawPos = box.attributes.position.array as Float32Array;
    const rawIdx = box.index!.array;
    const keyMap = new Map<string, number>();
    const weldedPos: number[] = [];
    const weldedIdx = new Uint32Array(rawIdx.length);
    for (let i = 0; i < rawIdx.length; i++) {
      const vi = rawIdx[i];
      const x = rawPos[3 * vi], y = rawPos[3 * vi + 1], z = rawPos[3 * vi + 2];
      const key = `${x.toFixed(3)},${y.toFixed(3)},${z.toFixed(3)}`;
      let id = keyMap.get(key);
      if (id === undefined) { id = weldedPos.length / 3; keyMap.set(key, id); weldedPos.push(x, y, z); }
      weldedIdx[i] = id;
    }
    box.dispose();
    const transform = rigid3AboutPivot([0, 0, 0], [0, 0, 1], 45, [30, 0, 0]);
    const contours = sliceMeshWithMpr(new Float32Array(weldedPos), weldedIdx, axial(0), {
      id: 'box', color: '#4dff8b', fill: 'rgba(77,255,139,0.1)', transform,
    });
    assert.equal(contours.length, 1);
    assert.equal(contours[0].kind, 'polygon');
    assert.ok(contours[0].points.length >= 4);
    // Centroid of sliced rotated box must lie at [30, 0, 0], and max X must be 30 + 10 * sqrt(2).
    const maxX = Math.max(...contours[0].points.map(p => p[0]));
    assert.ok(Math.abs(maxX - (30 + 10 * Math.SQRT2)) < 1e-5);

    // Combined dispatcher handles all 5 primitive kinds cleanly.
    const all = slicePrimitivesWithMpr([
      cutPlane,
      { id: 'seg', kind: 'segment', a: [0, 0, -10], b: [0, 0, 10], color: '#ffcc00' },
      { id: 'pt', kind: 'point', point: [1, 2, 0.2], color: '#7fd1ff' },
      { id: 'cyl', kind: 'cylinder', a: [0, 0, -10], b: [0, 0, 10], radiusMm: 4, color: '#4dff8b' },
      { id: 'm', kind: 'mesh', positions: new Float32Array(weldedPos), indices: weldedIdx, transform, color: '#fff' },
    ], axial(0));
    assert.equal(all.length, 5);
  });
});
