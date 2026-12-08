import assert from 'node:assert/strict';
import { it } from 'node:test';
import * as THREE from 'three';
import type { Vec3 } from '../src/model';
import type { CanalCenterline, SurgicalTriMesh } from '../src/imaging/surgical/meshCodec';
import type { OsteotomyCutSpec } from '../src/imaging/surgical/osteotomy3d';
import { RIGID3_IDENTITY, rigid3AboutPivot } from '../src/imaging/surgical/se3';
import { OsteotomyCanal } from '../src/ui/scene3d/osteotomyCanal';

it('moves shell and line together without duplicating buffers or joining separated canal runs', () => {
  const shell: SurgicalTriMesh = {
    positions: new Float32Array([-10, -2, 0, 10, -2, 0, 0, 2, 0]),
    indices: new Uint32Array([0, 1, 2]),
  };
  const segments = [[-10, -3], [1, 10]].map(pair => ({
    stations: pair.map(x => ({ point: [x, 0, 0] as Vec3, sMm: x + 10, inscribedRadiusMm: 2, areaMm2: 12 })),
    startSMm: pair[0] + 10, endSMm: pair[1] + 10, minRadiusMm: 2, meanRadiusMm: 2, arcLengthMm: pair[1] - pair[0],
  }));
  const centerline: CanalCenterline = {
    axis: [1, 0, 0], stations: segments.flatMap(s => s.stations), segments,
    continuous: false, missingSliceCount: 1, minRadiusMm: 2, meanRadiusMm: 2, arcLengthMm: 16,
  };
  const cut: OsteotomyCutSpec = {
    id: 'one', origin: [3, 0, 0], normal: [1, 0, 0], coronalDeg: 0, axialDeg: 0, sagittalDeg: 0,
    translationMm: [0, 0, 0], wedgeMode: 'neutral',
  };
  const canal = new OsteotomyCanal();
  const distal = rigid3AboutPivot(cut.origin, [0, 0, 1], 15, [0, 9, 0]);
  canal.sync(shell, centerline, [cut], [RIGID3_IDENTITY, distal], true);
  const [proximalGroup, distalGroup] = canal.group.children;
  const [proxShell, proxLine] = proximalGroup.children;
  const [distShell, distLine] = distalGroup.children;
  assert.ok(proxShell instanceof THREE.Mesh && distShell instanceof THREE.Mesh);
  assert.ok(proxLine instanceof THREE.LineSegments && distLine instanceof THREE.LineSegments);
  assert.equal(proxShell.geometry, distShell.geometry);
  assert.equal(proxLine.geometry, distLine.geometry);
  assert.deepEqual(Array.from(proxLine.geometry.attributes.position.array), [-10, 0, 0, -3, 0, 0, 1, 0, 0, 10, 0, 0]);
  assert.deepEqual(distalGroup.position.toArray(), distal.translation);
  assert.deepEqual([distalGroup.quaternion.x, distalGroup.quaternion.y, distalGroup.quaternion.z, distalGroup.quaternion.w], distal.rotation);

  const uniforms = (mat: THREE.Material | THREE.Material[]) => {
    assert.ok(mat instanceof THREE.Material);
    const shader = { vertexShader: '#include <begin_vertex>', fragmentShader: '#include <clipping_planes_fragment>', uniforms: {} as Record<string, THREE.IUniform> };
    mat.onBeforeCompile(shader);
    return shader.uniforms;
  };
  const proximal = uniforms(proxShell.material);
  const moving = uniforms(distLine.material);
  assert.equal(proximal.canalFragment.value, 0);
  assert.equal(moving.canalFragment.value, 1);
  const planes = moving.canalCuts.value;
  assert.ok(planes instanceof Float32Array);
  assert.equal(planes, proximal.canalCuts.value);
  assert.deepEqual(Array.from(planes), [1, 0, 0, -3]);
  canal.sync(shell, centerline, [{ ...cut, origin: [4, 0, 0] }], [RIGID3_IDENTITY, RIGID3_IDENTITY], false);
  assert.equal(canal.group.visible, false);
  assert.equal(distalGroup, canal.group.children[1]);
  assert.deepEqual(distalGroup.position.toArray(), [0, 0, 0]);
  assert.deepEqual(Array.from(planes), [1, 0, 0, -4]);

  let shellDisposals = 0;
  proxShell.geometry.dispose = () => { shellDisposals++; };
  canal.dispose();
  assert.equal(shellDisposals, 1);
  assert.equal(canal.group.children.length, 0);
});
