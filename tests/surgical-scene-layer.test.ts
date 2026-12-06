import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as THREE from 'three';
import {
  disposeObject3D, projectSceneLabels, sameProjectedLabels, SceneLayerRegistry, type SceneLayer,
} from '../src/ui/scene3d/sceneLayer';
import { surgicalScene, surgicalSceneKey } from '../src/ui/scene3d/surgicalSceneStore';
import { innerEarLayer, type InnerEarDrawing } from '../src/ui/innerEarScene';

describe('SceneLayerRegistry, GPU disposal, label anti-overlap, and surgicalSceneStore', () => {
  it('replaces, updates, and disposes 3D layers across 20 cycles with zero leaked geometries, materials, or textures', () => {
    const registry = new SceneLayerRegistry(new THREE.Vector3(10, 20, 30), [0.025, 0.035, 0.045]);
    assert.equal(registry.size, 0);
    assert.equal(registry.hasVisibleLayers(), false);
    assert.equal(registry.effectiveBoneOpacity(), 1);

    let allocated = 0, disposed = 0;
    const track = <T extends { dispose: () => void }>(item: T): T => {
      allocated++;
      const orig = item.dispose.bind(item);
      item.dispose = () => { disposed++; orig(); };
      return item;
    };

    for (let i = 0; i < 20; i++) {
      const group = new THREE.Group();
      const geo = track(new THREE.BoxGeometry(5, 5, 5));
      const tex = track(new THREE.DataTexture(new Uint8Array(16), 2, 2));
      const mat = track(new THREE.MeshStandardMaterial({ map: tex }));
      const lineGeo = track(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(1, 0, 0)]));
      const lineMat = track(new THREE.LineBasicMaterial({ color: 0xffffff }));
      group.add(new THREE.Mesh(geo, [mat]), new THREE.Line(lineGeo, lineMat));
      const layer: SceneLayer = {
        id: 'ortho-test', group, visible: true, boneOpacity: 0.25,
        dispose: () => { disposeObject3D(group); },
      };
      registry.setLayer(layer);
    }

    assert.equal(registry.size, 1);
    assert.equal(registry.hasVisibleLayers(), true);
    assert.equal(registry.effectiveBoneOpacity(), 0.25);

    // Second layer with lower boneOpacity takes minimum while visible; hiding it restores previous opacity.
    const secondGroup = new THREE.Group();
    const g2 = track(new THREE.SphereGeometry(2, 8, 8));
    const m2 = track(new THREE.ShaderMaterial({ uniforms: { uTex: { value: track(new THREE.DataTexture(new Uint8Array(4), 1, 1)) } } }));
    secondGroup.add(new THREE.Mesh(g2, m2));
    registry.setLayer({
      id: 'overlay-2', group: secondGroup, visible: true, boneOpacity: 0,
      dispose: () => { disposeObject3D(secondGroup); },
    });
    assert.equal(registry.effectiveBoneOpacity(), 0);
    assert.equal(registry.updateLayer('overlay-2', { visible: false }), true);
    assert.equal(registry.effectiveBoneOpacity(), 0.25);
    assert.equal(registry.updateLayer('missing', { visible: false }), false);
    assert.equal(registry.removeLayer('missing'), false);
    assert.equal(registry.removeLayer('overlay-2'), true);
    assert.equal(registry.size, 1);

    // Exercise SceneLayerRegistry.render and projectLabels with a lightweight stub WebGLRenderer.
    const camera = new THREE.PerspectiveCamera(45, 800 / 600, 1, 1000);
    camera.position.set(0, -200, 0);
    camera.lookAt(new THREE.Vector3(0, 0, 0));
    camera.updateMatrixWorld();
    camera.updateProjectionMatrix();
    let renderCalls = 0, clearedDepth = 0, beforeRenderCalls = 0;
    registry.setLayer({
      id: 'ortho-test',
      group: new THREE.Group(),
      visible: true,
      boneOpacity: 0.4,
      onBeforeRender: () => { beforeRenderCalls++; },
      labels: () => [{ key: 'cora', point: [10, 20, 30], text: 'CORA' }],
      dispose: () => {},
    });
    const fakeRenderer = {
      autoClear: true,
      render: () => { renderCalls++; },
      clearDepth: () => { clearedDepth++; },
    };
    registry.render(fakeRenderer, camera, new THREE.Vector3(0, 0, 0), 200);
    assert.equal(beforeRenderCalls, 1);
    assert.equal(clearedDepth, 1);
    assert.equal(renderCalls, 2); // dim pass + overlay scene pass
    assert.equal(fakeRenderer.autoClear, true);
    assert.equal(registry.projectLabels(camera, 800, 600).length, 1);

    registry.dispose();
    assert.equal(registry.size, 0);
    assert.equal(disposed, allocated, `Every allocated GPU resource must be disposed (${disposed}/${allocated})`);
  });

  it('projects patient-mm labels into screen coordinates with deterministic anti-overlap culling', () => {
    const camera = new THREE.PerspectiveCamera(45, 800 / 600, 1, 1000);
    camera.position.set(0, -200, 0);
    camera.lookAt(new THREE.Vector3(0, 0, 0));
    camera.updateMatrixWorld();
    camera.updateProjectionMatrix();

    const layer: SceneLayer = {
      id: 'test',
      group: new THREE.Group(),
      visible: true,
      labels: () => [
        { key: 'first', point: [0, 0, 0], text: 'First', color: '#4dff8b' },
        // Almost identical screen coordinate -> culled by anti-overlap check!
        { key: 'overlapping', point: [0.5, 0, 0.5], text: 'Overlaps' },
        // Well-separated point -> kept!
        { key: 'far', point: [40, 0, 20], text: 'Far' },
        // Behind camera -> culled!
        { key: 'behind', point: [0, -300, 0], text: 'Behind' },
      ],
      dispose: () => {},
    };
    const projected = projectSceneLabels([layer], camera, new THREE.Vector3(0, 0, 0), 800, 600);
    assert.deepEqual(projected.map(l => l.key), ['first', 'far']);
    assert.equal(sameProjectedLabels(projected, [...projected]), true);
    assert.equal(sameProjectedLabels(projected, [projected[0]]), false);
  });

  it('adapts InnerEarDrawing onto SceneLayer preserving glass-mode label filtering and disposal', () => {
    let glassState = false, disposed = false;
    const fakeDrawing: InnerEarDrawing = {
      group: new THREE.Group(),
      anchors: {
        roundWindow: [1, 2, 3],
        A: [4, 5, 6],
        B: [7, 8, 9],
        wall: { 90: [10, 0, 0], 180: [0, 10, 0] },
      },
      setGlass: g => { glassState = g; },
      dispose: () => { disposed = true; },
    };
    const layer = innerEarLayer(fakeDrawing, { boneOpacity: 0.3, glass: false });
    assert.equal(layer.id, 'inner-ear');
    assert.equal(glassState, false);
    // Opaque cast hides interior A and B labels, keeps roundWindow + wall marks.
    assert.deepEqual(layer.labels?.().map(a => a.key), ['roundWindow', 'wall90', 'wall180']);
    // Glass mode reveals interior A and B labels.
    layer.setGlass(true);
    assert.equal(glassState, true);
    assert.deepEqual(layer.labels?.().map(a => a.key), ['roundWindow', 'A', 'B', 'wall90', 'wall180']);
    layer.dispose();
    assert.equal(disposed, true);
  });

  it('tracks and clears 3D surgical primitives per frame-of-reference scope in surgicalSceneStore', () => {
    surgicalScene.clearAll();
    const key = surgicalSceneKey({ id: 's1', uid: '1.2.3', frameOfReferenceUid: '9.9.9' });
    assert.equal(key, '9.9.9');
    assert.equal(surgicalSceneKey({ id: 's2', uid: '1.2.4' }), '1.2.4');

    let notifications = 0;
    const unsub = surgicalScene.subscribe(() => { notifications++; });
    surgicalScene.setLayerPrimitives(key, 'cut-1', [{ id: 'p1', kind: 'point', point: [0, 0, 0], color: '#fff' }]);
    assert.equal(surgicalScene.hasAny(), true);
    assert.equal(surgicalScene.getPrimitives(key).length, 1);
    surgicalScene.setLayerPrimitives(key, 'cut-2', [{ id: 'p2', kind: 'point', point: [1, 1, 1], color: '#fff' }]);
    assert.equal(surgicalScene.getPrimitives(key).length, 2);
    surgicalScene.clearLayerPrimitives(key, 'cut-1');
    assert.equal(surgicalScene.getPrimitives(key).length, 1);
    // Setting empty primitives clears that layer cleanly; clearing the last layer removes the scope.
    surgicalScene.setLayerPrimitives(key, 'cut-2', []);
    assert.equal(surgicalScene.getPrimitives(key).length, 0);
    assert.equal(surgicalScene.hasAny(), false);
    surgicalScene.clearLayerPrimitives(key, 'nonexistent');
    surgicalScene.clearScope(key);
    assert.equal(surgicalScene.getPrimitives(key).length, 0);
    assert.equal(surgicalScene.hasAny(), false);
    assert.ok(notifications >= 4);
    unsub();
  });
});
