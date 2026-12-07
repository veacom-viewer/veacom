import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as THREE from 'three';
import type { Series, ViewState } from '../src/model';
import { screenMapping } from '../src/imaging/geometry';
import { buildSurgicalOverlayShapes } from '../src/ui/scene3d/surgicalMprOverlay';
import { sliceMeshWithMpr } from '../src/imaging/surgical/mprSlice';
import {
  disposeObject3D, projectSceneLabels, sameProjectedLabels, SceneLayerRegistry, type SceneLayer,
} from '../src/ui/scene3d/sceneLayer';
import { surgicalScene, surgicalSceneKey } from '../src/ui/scene3d/surgicalSceneStore';
import { innerEarLayer, type InnerEarDrawing } from '../src/ui/innerEarScene';

function makeSeries(overrides: Partial<Series> = {}): Series {
  return {
    id: 'series-a',
    uid: '1.2.3.1',
    studyUid: '1.2.3',
    frameOfReferenceUid: '1.2.840.9999.1',
    patientKey: 'patient-key-a',
    patientId: 'SYN-A',
    patientName: 'SYNTHETIC^A',
    studyDate: '20000101',
    description: 'Synthetic CT',
    modality: 'CT',
    seriesNumber: 1,
    dimensions: [64, 64, 32],
    spacing: [1, 1, 1],
    origin: [-32, -32, 0],
    direction: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    windowCenter: 400,
    windowWidth: 2000,
    valueUnit: 'HU',
    suvFactor: null,
    canReconstruct: true,
    spacingKnown: true,
    orientationKnown: true,
    warnings: [],
    photometricInterpretation: 'MONOCHROME2',
    pixelType: 'int16',
    ...overrides,
  };
}

function makeView(slice: number): ViewState {
  return {
    plane: 'axial',
    slice,
    windowCenter: 400,
    windowWidth: 2000,
    zoom: 1,
    pan: [0, 0],
    rotation: 0,
    flipX: false,
    flipY: false,
    inverted: false,
  };
}

/** Build a concentric dual-shell open cylinder mesh (outer + inner walls) spanning z in [-10, 10]. */
function buildHollowTubeMesh(outerR: number, innerR: number, segments = 16): { positions: Float32Array; indices: Uint32Array } {
  const positions: number[] = [];
  const indices: number[] = [];
  const addCylinder = (r: number) => {
    const base = positions.length / 3;
    for (let i = 0; i < segments; i++) {
      const a = (i / segments) * Math.PI * 2;
      const x = r * Math.cos(a), y = r * Math.sin(a);
      positions.push(x, y, -10, x, y, 10);
    }
    for (let i = 0; i < segments; i++) {
      const next = (i + 1) % segments;
      const b0 = base + i * 2, t0 = b0 + 1;
      const b1 = base + next * 2, t1 = b1 + 1;
      indices.push(b0, b1, t1, b0, t1, t0);
    }
  };
  addCylinder(outerR);
  addCylinder(innerR);
  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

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

  it('isolates surgicalSceneStore by patient+frame and falls back locally when identity is incomplete (#1)', () => {
    surgicalScene.clearAll();
    const patientA1 = makeSeries({ id: 'a1', uid: '1.2.3.1', studyUid: '1.2.3', patientKey: 'pk-A', frameOfReferenceUid: '9.9.9' });
    const patientA2 = makeSeries({ id: 'a2', uid: '1.2.3.2', studyUid: '1.2.3', patientKey: 'pk-A', frameOfReferenceUid: '9.9.9' });
    const patientB = makeSeries({ id: 'b1', uid: '2.2.3.1', studyUid: '2.2.3', patientKey: 'pk-B', patientId: 'SYN-B', patientName: 'SYNTHETIC^B', frameOfReferenceUid: '9.9.9' });
    const missingPatientKey = makeSeries({ id: 'anon-1', uid: '3.2.3.1', patientKey: undefined, frameOfReferenceUid: '9.9.9' });
    const missingFrame = makeSeries({ id: 'no-for', uid: '3.2.3.2', frameOfReferenceUid: undefined });
    const unknownOrient = makeSeries({ id: 'no-orient', uid: '3.2.3.3', orientationKnown: false });

    const key = surgicalSceneKey(patientA1);
    // Same patient and same frame of reference share surgical overlays across linked series.
    assert.equal(key, surgicalSceneKey(patientA2));
    // Different patient with an identical FrameOfReferenceUID MUST NOT share surgical overlays.
    assert.notEqual(key, surgicalSceneKey(patientB));
    // Incomplete identity stays strictly local to the source series id (never shared by UID or frame).
    assert.equal(surgicalSceneKey(missingPatientKey), 'series:anon-1');
    assert.equal(surgicalSceneKey(missingFrame), 'series:no-for');
    assert.equal(surgicalSceneKey(unknownOrient), 'series:no-orient');

    let notifications = 0;
    const unsub = surgicalScene.subscribe(() => { notifications++; });
    surgicalScene.setLayerPrimitives(key, 'cut-1', [{ id: 'p1', kind: 'point', point: [0, 0, 0], color: '#fff' }]);
    assert.equal(surgicalScene.hasAny(), true);
    assert.equal(surgicalScene.getPrimitives(key).length, 1);
    assert.equal(surgicalScene.getPrimitives(surgicalSceneKey(patientB)).length, 0);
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

  it('tracks live displayed slice during fast paging (#2) and renders hollow mesh fills with evenodd (#20)', () => {
    surgicalScene.clearAll();
    const series = makeSeries({ id: 'fast-page-ct', origin: [-32, -32, 0], spacing: [1, 1, 1], dimensions: [64, 64, 32] });
    const scopeKey = surgicalSceneKey(series);
    const staleView = makeView(9);
    const dims: [number, number] = [256, 256];
    const staleMapping = screenMapping(series, staleView, ...dims);

    // Place a landmark on slice 9 (z = 9) and one on slice 15 (z = 15).
    surgicalScene.setLayerPrimitives(scopeKey, 'test-markers', [
      { id: 'lm-slice-9', kind: 'point', point: [0, 0, 9], color: '#4dff8b', label: 'S9' },
      { id: 'lm-slice-15', kind: 'point', point: [0, 0, 15], color: '#ffae42', label: 'S15' },
    ]);
    const primitives = surgicalScene.getPrimitives(scopeKey);

    const shapesAt9 = buildSurgicalOverlayShapes(series, makeView(9), primitives, staleMapping, dims, true);
    assert.deepEqual(shapesAt9.map(s => s.id), ['lm-slice-9']);

    // Fast-page live view to slice 15 while committed mapping stayed at slice 9: slice-9 marker MUST vanish.
    const shapesAt15 = buildSurgicalOverlayShapes(series, makeView(15), primitives, staleMapping, dims, true);
    assert.deepEqual(shapesAt15.map(s => s.id), ['lm-slice-15']);

    // Hollow dual-shell mesh with fill MUST emit a single compound evenodd path containing both closed loops.
    const hollow = buildHollowTubeMesh(12, 6, 16);
    const frameAt0 = {
      center: [0, 0, 0] as [number, number, number],
      u: [1, 0, 0] as [number, number, number],
      v: [0, 1, 0] as [number, number, number],
      normal: [0, 0, 1] as [number, number, number],
      widthMm: 64, heightMm: 64, slices: 32, step: 1, minNormal: 0,
    };
    const sliced = sliceMeshWithMpr(hollow.positions, hollow.indices, frameAt0, {
      id: 'dual-shell-femur', color: '#ffae42', fill: 'rgba(255,174,66,0.25)',
    });
    assert.equal(sliced.length, 2);
    assert.equal(sliced[0].groupId, 'dual-shell-femur');
    assert.equal(sliced[1].groupId, 'dual-shell-femur');

    const meshShapes = buildSurgicalOverlayShapes(
      series,
      makeView(0),
      [{ id: 'dual-shell-femur', kind: 'mesh', positions: hollow.positions, indices: hollow.indices, color: '#ffae42', fill: 'rgba(255,174,66,0.25)' }],
      staleMapping,
      dims,
      true,
    );
    assert.equal(meshShapes.length, 1);
    const shape = meshShapes[0];
    assert.equal(shape.kind, 'path');
    if (shape.kind === 'path') {
      assert.equal(shape.fillRule, 'evenodd');
      assert.equal(shape.fill, 'rgba(255,174,66,0.25)');
      assert.equal((shape.d.match(/Z/g) ?? []).length, 2, 'Compound path must contain both outer and inner closed subpaths');
    }

    surgicalScene.clearAll();
  });
});
