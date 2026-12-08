import assert from 'node:assert/strict';
import { it } from 'node:test';
import * as THREE from 'three';
import type { Vec3 } from '../src/model';
import { cutPlaneBasis, evaluateOsteotomyPlan, type ImNailFitEvaluation, type NailStationFit, type OsteotomyCutSpec } from '../src/imaging/surgical/osteotomy3d';
import { add3, applyRigid3, dist3, quatFromAxisAngle, quatRotateVec3, RIGID3_IDENTITY, scale3, sub3, unit3 } from '../src/imaging/surgical/se3';
import { computeBreachVertexColors, orientOsteotomyPlaneNormal, OsteotomySceneLayer, type OsteotomySceneSyncState } from '../src/ui/scene3d/osteotomyScene';
import type { ScenePointerContext } from '../src/ui/scene3d/sceneLayer';
import { surgicalScene } from '../src/ui/scene3d/surgicalSceneStore';
import { assertClose } from './support';

function cut(id: string, z: number, angle = 0): OsteotomyCutSpec {
  return { id, origin: [0, 0, z], normal: [0, 0, 1], coronalDeg: angle, sagittalDeg: 0, axialDeg: 0, translationMm: [0, 0, 0], wedgeMode: 'neutral' };
}

function state(cuts: OsteotomyCutSpec[]): OsteotomySceneSyncState {
  const evaluation = evaluateOsteotomyPlan(cuts);
  const fragments = evaluation.fragmentTransforms.map((transform, i) => ({
    id: String(i), transform, mesh: { positions: new Float32Array([0, 0, i, 1, 0, i, 1, 1, i]), indices: new Uint32Array([0, 1, 2]) },
  }));
  return { cuts, evaluation, fragments, selectedCutIndex: cuts.length - 1, ghostMesh: null, showGhost: false,
    endosteumMesh: null, centerline: null, showCanal: false, nail: null, boneOpacity: 0 };
}

function pointerAt(point: Vec3, direction: Vec3 = [0, 1, 0]): ScenePointerContext {
  const origin = sub3(point, scale3(direction, 200));
  return { ray: { origin, direction }, cameraPosition: origin, cameraForward: direction,
    fovDeg: 35, viewportHeight: 1200, pickSurface: () => null };
}
const pointer = (type: string): PointerEvent => ({ type, button: 0, shiftKey: false, pointerId: 7 } as PointerEvent);

it('displays the downstream plane on its moved fragment and commits its world-space drag in pre-op coordinates', t => {
  const plan = state([cut('prox', 100, 20), cut('dist', 0)]);
  const commits: { index: number; origin: Vec3; normal: Vec3 }[] = [];
  const scopeKey = 'test-bifocal-plane';
  const layer = new OsteotomySceneLayer({ scopeKey, boneOpacity: 0, onCutPlaneCommit: (index, origin, normal) => commits.push({ index, origin, normal }) });
  t.after(() => layer.dispose());
  layer.sync(plan);
  const parent = plan.evaluation.fragmentTransforms[1];
  const worldOrigin = applyRigid3(parent, [0, 0, 0]), worldNormal = quatRotateVec3(parent.rotation, [0, 0, 1]);
  const mpr = () => surgicalScene.getPrimitives(scopeKey).find(p => p.id === 'ost-cut-dist');
  const plane = mpr();
  assert.ok(plane?.kind === 'plane');
  assertClose(dist3(plane.point, worldOrigin), 0, 7);
  assertClose(dist3(plane.normal, worldNormal), 0, 7);
  const label = layer.layer.labels?.().find(l => l.key === 'cut-plane-dist');
  assert.ok(label);
  assertClose(dist3(label.point, worldOrigin), 0, 7);
  const moved = add3(worldOrigin, scale3(worldNormal, 12));
  const handler = layer.layer.interaction;
  assert.equal(handler?.onPointerDown?.(pointerAt(worldOrigin), pointer('pointerdown')), true);
  assert.equal(handler?.onPointerMove?.(pointerAt(moved), pointer('pointermove')), true);
  const preview = mpr();
  assert.ok(preview?.kind === 'plane');
  assertClose(dist3(preview.point, moved), 0, 7);
  handler?.onPointerUp?.(pointerAt(moved), pointer('pointerup'));
  assert.equal(commits.length, 1);
  assert.equal(commits[0].index, 1);
  assertClose(dist3(commits[0].origin, [0, 0, 12]), 0, 7);
  assertClose(dist3(commits[0].normal, [0, 0, 1]), 0, 7);
});

it('drags an oblique distal hinge around the same transported AP axis in 3D and MPR', t => {
  const n = unit3([0.31, 0.91, 0.28]);
  assert.ok(n);
  const distal = { ...cut('dist', 0), normal: n };
  const plan = state([cut('prox', 100, 20), distal]);
  const angles: number[] = [];
  const scopeKey = 'test-oblique-hinge';
  const layer = new OsteotomySceneLayer({ scopeKey, boneOpacity: 0, onHingeAngleCommit: (_, angle) => angles.push(angle) });
  t.after(() => layer.dispose());
  layer.sync(plan);
  const parent = plan.evaluation.fragmentTransforms[1];
  const { apAxis } = cutPlaneBasis(n);
  const worldAxis = quatRotateVec3(parent.rotation, apAxis);
  const start = scale3(n, -34);
  const swung = quatRotateVec3(quatFromAxisAngle(apAxis, 27), start);
  const from = pointerAt(applyRigid3(parent, start), worldAxis), to = pointerAt(applyRigid3(parent, swung), worldAxis);
  const handler = layer.layer.interaction;
  assert.equal(handler?.onPointerDown?.(from, pointer('pointerdown')), true);
  assert.equal(handler?.onPointerMove?.(to, pointer('pointermove')), true);
  const frag = surgicalScene.getPrimitives(scopeKey).find(p => p.id === 'ost-frag-2');
  assert.ok(frag?.kind === 'mesh' && frag.transform);
  const expected = applyRigid3(parent, swung);
  assertClose(dist3(applyRigid3(frag.transform, start), expected), 0, 7);
  layer.layer.group.updateMatrixWorld(true);
  const distalMesh: THREE.Mesh[] = [];
  layer.layer.group.traverse(obj => {
    if (obj instanceof THREE.Mesh && obj.geometry.attributes.position.array === plan.fragments[2].mesh.positions) distalMesh.push(obj);
  });
  assert.equal(distalMesh.length, 1);
  const rendered = new THREE.Vector3(...start).applyMatrix4(distalMesh[0].matrixWorld).toArray();
  assertClose(dist3(rendered, expected), 0, 7);
  handler?.onPointerUp?.(to, pointer('pointerup'));
  assert.equal(angles.length, 1);
  assertClose(angles[0], 27, 7);
});

function breachingFit(): ImNailFitEvaluation {
  const worst: NailStationFit = {
    fragmentIndex: 1, sMm: 200, point: [0, -13.39, 0], closestWallPoint: [0, -10, 0],
    wallNormal: [0, -1, 0], severity: 'breach', breachMm: 1.61, clearanceMm: -1.61,
  };
  return { entry: [0, 0, 200], tip: [0, 0, -200], diameterMm: 10, lengthMm: 400,
    feasible: false, minClearanceMm: -1.61, maxBreachMm: 1.61, breachStationCount: 1,
    tightStationCount: 0, stations: [worst], worstStation: worst, pollerScrew: null };
}

it('renders the bowed nail along its MPR cylinders, previews endpoint movement and rolls back a cancelled drag', t => {
  const scopeKey = 'test-bowed-nail';
  const fit = breachingFit();
  const commits: Vec3[] = [];
  const layer = new OsteotomySceneLayer({ scopeKey, boneOpacity: 0, onNailTrajectoryCommit: entry => commits.push(entry) });
  t.after(() => layer.dispose());
  layer.sync({ ...state([]), nail: { visible: true, entry: fit.entry, tip: fit.tip, specId: 'femur-bowed-r1500', diameterMm: fit.diameterMm, fit } });
  const pieces = () => surgicalScene.getPrimitives(scopeKey).filter(p => p.kind === 'cylinder');
  const original = pieces();
  const checkShaft = (expectedEntry: Vec3) => {
    const parts = pieces();
    assert.ok(parts.length > 1);
    assertClose(dist3(parts[0].a, expectedEntry), 0, 7);
    assertClose(dist3(parts[parts.length - 1].b, fit.tip), 0, 7);
    const shaft: THREE.Mesh[] = [];
    layer.layer.group.traverse(obj => {
      if (obj instanceof THREE.Mesh && obj.visible && obj.geometry instanceof THREE.CylinderGeometry && obj.scale.x === 5) shaft.push(obj);
    });
    assert.equal(shaft.length, parts.length);
    for (const [i, p] of parts.entries()) {
      const obj = shaft[i];
      assertClose(dist3(obj.position.toArray(), scale3(add3(p.a, p.b), 0.5)), 0, 7);
      const halfAxis = quatRotateVec3([obj.quaternion.x, obj.quaternion.y, obj.quaternion.z, obj.quaternion.w], [0, obj.scale.y / 2, 0]);
      assertClose(dist3(add3(obj.position.toArray(), halfAxis), p.b), 0, 7);
    }
  };
  checkShaft(fit.entry);
  const sagitta = 1500 - Math.sqrt(1500 ** 2 - 200 ** 2);
  assertClose(Math.min(...original.map(p => p.b[1])), -sagitta, 5);
  assert.ok(surgicalScene.getPrimitives(scopeKey).some(p => p.id === 'ost-breach-pt'));
  const handler = layer.layer.interaction, to: Vec3 = [20, 0, 200];
  assert.equal(handler?.onPointerDown?.(pointerAt(fit.entry), pointer('pointerdown')), true);
  assert.equal(handler?.onPointerMove?.(pointerAt(to), pointer('pointermove')), true);
  checkShaft(to);
  assert.ok(!surgicalScene.getPrimitives(scopeKey).some(p => p.id === 'ost-breach-pt'));
  assert.equal(pieces()[0].color, '#94a3b8');
  assert.notEqual(pieces()[0].color, original[0].color);
  handler?.onPointerCancel?.(pointerAt(to), pointer('pointercancel'));
  assert.equal(commits.length, 0);
  assert.deepEqual(pieces(), original);
  checkShaft(fit.entry);
  assert.ok(surgicalScene.getPrimitives(scopeKey).some(p => p.id === 'ost-breach-pt'));
});

it('paints a cortical breach only on the fragment that owns its wall hit', () => {
  const fit = breachingFit();
  const wall = { positions: new Float32Array([0, -10, 0]), indices: new Uint32Array() };
  const colors = (index: number, result: ImNailFitEvaluation | null) => computeBreachVertexColors(wall, index, RIGID3_IDENTITY, result);
  assert.deepEqual(colors(0, fit), colors(0, null));
  assert.notDeepEqual(colors(1, fit), colors(1, null));
});

it('keeps normals proximal and rejects a cut parallel to the shaft', () => {
  const proximal: Vec3 = [1, 0, 0], origin: Vec3 = [0, 0, 0];
  const normal = orientOsteotomyPlaneNormal([-1, 0, 0], origin, null, proximal);
  assert.ok(normal);
  assertClose(dist3(normal, proximal), 0, 7);
  assert.equal(orientOsteotomyPlaneNormal([1e-8, 1, 0], origin, null, proximal), null);
});
