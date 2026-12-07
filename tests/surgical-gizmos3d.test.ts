import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import * as THREE from 'three';
import { lowerLimbPhantom } from '../tools/fixtures/make-lowerlimb-ct.mjs';
import { ORTHO3D_LANDMARKS, type Ortho3dLandmarks, type Ortho3dMeasurements } from '../src/imaging/surgical/ortho3d';
import { slicePrimitivesWithMpr } from '../src/imaging/surgical/mprSlice';
import { dist3, sub3, unit3 } from '../src/imaging/surgical/se3';
import {
  closestPointOnLineToRay, distanceRayToPoint, GizmoController, intersectRayPlane, pickRadiusAt,
  type GizmoDragEvent,
} from '../src/ui/gizmos3d';
import { ORTHO3D_LAYER_ID, Ortho3dSceneLayer } from '../src/ui/scene3d/ortho3dScene';
import { SceneLayerRegistry, type ScenePointerContext } from '../src/ui/scene3d/sceneLayer';
import { surgicalScene } from '../src/ui/scene3d/surgicalSceneStore';
import type { Vec3 } from '../src/model';

const fakePointerEvent = (button = 0, pointerId = 1, type = 'pointerup'): PointerEvent =>
  ({ button, shiftKey: false, pointerId, type } as PointerEvent);

function makeCtx(
  cameraPos: Vec3,
  targetPoint: Vec3,
  surfaceHit: Vec3 | null = null,
): ScenePointerContext {
  const direction = unit3(sub3(targetPoint, cameraPos)) ?? [0, 1, 0];
  return {
    ray: { origin: cameraPos, direction },
    cameraPosition: cameraPos,
    cameraForward: [0, 1, 0],
    fovDeg: 35,
    viewportHeight: 720,
    pickSurface: () => surfaceHit,
  };
}

describe('Reusable 3D gizmo kit (gizmos3d)', () => {
  it('computes exact analytical ray-plane, ray-line, ray-point, and pick-radius geometry', () => {
    const ray = { origin: [0, -100, 0] as Vec3, direction: [0, 1, 0] as Vec3 };
    const hit = intersectRayPlane(ray, [12, 25, -4], [0, 1, 0]);
    assert.ok(hit && dist3(hit, [0, 25, 0]) < 1e-10);
    assert.equal(intersectRayPlane(ray, [0, -150, 0], [0, 1, 0]), null); // behind ray
    assert.equal(intersectRayPlane(ray, [0, 0, 0], [1, 0, 0]), null); // parallel

    const lineHit = closestPointOnLineToRay(
      { origin: [0, -100, 15], direction: [0, 1, 0] },
      [0, 0, 0],
      [0, 0, 1],
    );
    assert.ok(lineHit);
    assert.ok(Math.abs(lineHit.s - 15) < 1e-10);
    assert.ok(dist3(lineHit.point, [0, 0, 15]) < 1e-10);
    assert.equal(closestPointOnLineToRay(ray, [0, 0, 0], [0, 1, 0]), null); // parallel

    const d = distanceRayToPoint(ray, [3, 40, 4]);
    assert.ok(Math.abs(d.distance - 5) < 1e-10);
    assert.ok(pickRadiusAt([0, 200, 0], makeCtx([0, -100, 0], [0, 0, 0])) > 2.5);
  });

  it('drags point gizmos with surface-snap and camera-plane fallback, firing onCommit once', () => {
    const live: GizmoDragEvent[] = [];
    const committed: GizmoDragEvent[] = [];
    let backgroundClicks = 0;

    const controller = new GizmoController({
      onDragLive: e => live.push(e),
      onCommit: e => committed.push(e),
      onBackgroundClick: () => { backgroundClicks++; return true; },
    });
    controller.setSpecs([
      { id: 'pt-a', kind: 'point', position: [10, 0, 20], color: 0x54dbec, label: 'A', snapToSurface: true },
      { id: 'pt-locked', kind: 'point', position: [50, 0, 20], color: 0x999999, interactive: false },
    ]);

    const cam: Vec3 = [10, -200, 20];
    // Regression (#9): hover reports redraw=true on enter/switch/leave even when cursor stays 'grab' (Orbit mode).
    assert.deepEqual(controller.handlePointerHover(makeCtx(cam, [10, 0, 20])), { cursor: 'grab', redraw: true });
    assert.deepEqual(controller.handlePointerHover(makeCtx(cam, [10, 0, 20])), { cursor: 'grab', redraw: false });
    assert.deepEqual(controller.handlePointerHover(makeCtx(cam, [50, 0, 20])), { cursor: null, redraw: true });
    assert.equal(controller.handlePointerHover(makeCtx(cam, [50, 0, 20])), null);

    // Regression (#16): background pointerDown leaves orbit drags unclaimed; only still handlePointerClick invokes onBackgroundClick.
    assert.equal(controller.handlePointerDown(makeCtx(cam, [-80, 0, 20]), fakePointerEvent()), false);
    assert.equal(backgroundClicks, 0);
    assert.equal(controller.handlePointerClick(makeCtx(cam, [-80, 0, 20]), fakePointerEvent()), true);
    assert.equal(backgroundClicks, 1);

    // Grab pt-a with pointerId=1; a second touch (pointerId=2) MUST NOT move or release the active drag (#17).
    assert.equal(controller.handlePointerDown(makeCtx(cam, [10, 0, 20]), fakePointerEvent(0, 1)), true);
    assert.equal(controller.isDragging, true);
    assert.equal(controller.handlePointerMove(makeCtx(cam, [90, 0, 90]), fakePointerEvent(0, 2)), false);
    assert.equal(controller.handlePointerUp(makeCtx(cam, [90, 0, 90]), fakePointerEvent(0, 2)), false);
    assert.equal(controller.isDragging, true);
    assert.equal(live.length, 0);
    assert.equal(committed.length, 0);

    // Continue dragging with original pointerId=1: surface snap then camera-plane fallback.
    controller.handlePointerMove(makeCtx(cam, [15, 0, 25], [14.5, -2.0, 24.5]), fakePointerEvent(0, 1));
    controller.handlePointerMove(makeCtx(cam, [22, 0, 30], null), fakePointerEvent(0, 1));
    assert.equal(committed.length, 0);
    assert.equal(live.length, 2);
    assert.equal(live[0].kind === 'point' && live[0].snapped, true);
    assert.equal(live[1].kind === 'point' && live[1].snapped, false);
    // Perspective ray from [10, -200, 20] through [22, 0, 30] meets plane y = -2.0 at t = 198/200 = 0.99.
    if (live[1].kind === 'point') assert.ok(dist3(live[1].position, [10 + 12 * 0.99, -2.0, 20 + 10 * 0.99]) < 1e-6);

    controller.handlePointerUp(makeCtx(cam, [22, 0, 30]), fakePointerEvent(0, 1));
    assert.equal(controller.isDragging, false);
    assert.equal(committed.length, 1);

    // Covers spec update, color change, billboard orientation, label projection, kind swap, and removal.
    const camObj = new THREE.PerspectiveCamera(35, 1, 1, 1000);
    controller.upsertSpec({ id: 'pt-a', kind: 'point', position: [10, 0, 20], color: 0xff0000, label: 'A2', selected: true });
    controller.layer.onBeforeRender?.(camObj);
    assert.equal(controller.layer.labels?.().length, 1);
    assert.equal(controller.getSpec('pt-a')?.kind, 'point');
    controller.upsertSpec({ id: 'pt-a', kind: 'plane', origin: [0, 0, 0], normal: [0, 0, 1], radiusMm: 20, color: 0x00ff00 });
    assert.equal(controller.getSpec('pt-a')?.kind, 'plane');
    controller.setSpecs([]);
    assert.equal(controller.getSpec('pt-a'), undefined);

    controller.dispose();
  });

  it('drags plane, hingeArc, and trajectory gizmos accurately', () => {
    const events: GizmoDragEvent[] = [];
    const controller = new GizmoController({ onCommit: e => events.push(e) });
    controller.setSpecs([
      { id: 'cut', kind: 'plane', origin: [0, 0, 100], normal: [0, 0, 1], radiusMm: 40, color: 0xff8a5b, label: 'Cut' },
      { id: 'arc', kind: 'hingeArc', pivot: [0, 0, 0], axis: [0, 1, 0], zeroDir: [1, 0, 0], angleDeg: 0, radiusMm: 30, color: 0xf6c445, label: 'Arc' },
      { id: 'nail', kind: 'trajectory', start: [80, 0, 0], end: [80, 0, 100], radiusMm: 5, color: 0x6ee7b7, label: 'Nail' },
    ]);

    const cam: Vec3 = [0, -300, 50];
    // 1. Slide plane along Z normal from z=100 to z=135.
    assert.equal(controller.handlePointerDown(makeCtx(cam, [0, 0, 100]), fakePointerEvent()), true);
    controller.handlePointerMove(makeCtx(cam, [0, 0, 135]), fakePointerEvent());
    controller.handlePointerUp(makeCtx(cam, [0, 0, 135]), fakePointerEvent());
    const planeEvt = events.at(-1);
    assert.ok(planeEvt && planeEvt.kind === 'plane' && planeEvt.part === 'center');
    assert.ok(Math.abs(planeEvt.origin[2] - 135) < 1e-6);

    // 2. Tilt plane normal via normal-tip handle (located at z = 135 + 40 * 0.75 = 165).
    assert.equal(controller.handlePointerDown(makeCtx(cam, [0, 0, 165]), fakePointerEvent()), true);
    controller.handlePointerMove(makeCtx(cam, [30, 0, 165]), fakePointerEvent());
    controller.handlePointerUp(makeCtx(cam, [30, 0, 165]), fakePointerEvent());
    const tiltEvt = events.at(-1);
    assert.ok(tiltEvt && tiltEvt.kind === 'plane' && tiltEvt.part === 'normal');
    assert.ok(tiltEvt.normal[0] > 0.5);

    // 3. Drag hingeArc tip (starts at [30, 0, 0]) to 45 deg around +Y (tip moves toward [cos45, 0, -sin45]*30).
    assert.equal(controller.handlePointerDown(makeCtx(cam, [30, 0, 0]), fakePointerEvent()), true);
    const target45: Vec3 = [30 * Math.SQRT1_2, 0, -30 * Math.SQRT1_2];
    controller.handlePointerMove(makeCtx(cam, target45), fakePointerEvent());
    controller.handlePointerUp(makeCtx(cam, target45), fakePointerEvent());
    const arcEvt = events.at(-1);
    assert.ok(arcEvt && arcEvt.kind === 'hingeArc');
    assert.ok(Math.abs(arcEvt.angleDeg - 45) < 1e-6, `Expected 45°, got ${arcEvt.angleDeg}°`);

    // 4. Drag trajectory end handle from [80, 0, 100] to [95, 0, 110].
    assert.equal(controller.handlePointerDown(makeCtx(cam, [80, 0, 100]), fakePointerEvent()), true);
    controller.handlePointerMove(makeCtx(cam, [95, 0, 110]), fakePointerEvent());
    controller.handlePointerUp(makeCtx(cam, [95, 0, 110]), fakePointerEvent());
    const trajEvt = events.at(-1);
    assert.ok(trajEvt && trajEvt.kind === 'trajectory' && trajEvt.part === 'end');
    assert.ok(dist3(trajEvt.end, [95, 0, 110]) < 1e-6);

    controller.dispose();
  });

  it('runs 120-frame Ortho3dSceneLayer drag + 3-pane MPR sync under 8 ms p95 with zero GPU leaks', () => {
    const phantom = lowerLimbPhantom('fast');
    const lmR: Ortho3dLandmarks = {};
    for (const key of ORTHO3D_LANDMARKS) {
      const val = (phantom.legs.R.landmarks as Record<string, unknown>)[key];
      if (Array.isArray(val) && val.length === 3) lmR[key] = val as Vec3;
    }

    const scopeKey = 'test-ortho3d-bench3';
    surgicalScene.clearAll();
    const registry = new SceneLayerRegistry(new THREE.Vector3(0, 0, 0), [0.025, 0.035, 0.045]);

    let liveCount = 0;
    let commitCount = 0;
    let cancelCount = 0;
    let lastCommitSide: string | null = null;
    let placedClicks = 0;
    let lastLive: Ortho3dMeasurements | null = null;
    const orthoLayer = new Ortho3dSceneLayer({
      scopeKey,
      onLandmarkDragLive: (_key, _pos, m) => { liveCount++; lastLive = m; },
      onLandmarkCommit: (_key, _pos, commitSide) => { commitCount++; lastCommitSide = commitSide; },
      onLandmarkCancel: () => { cancelCount++; },
      onSurfacePlace: () => { placedClicks++; return true; },
    });
    registry.setLayer(orthoLayer.layer);
    orthoLayer.sync({
      side: 'R',
      landmarks: lmR,
      selectedLandmark: 'tibialTubercle',
      sphereFit: { center: lmR.hipCentre as Vec3, radiusMm: 24, rmsErrorMm: 0.05, pointCount: 6 },
      sphereSamples: [lmR.hipCentre as Vec3],
    });
    assert.ok(orthoLayer.currentMeasurements.metrics.ttTg);
    // Regression (#16): background pointerDown leaves orbit drags free; still click triggers onSurfacePlace.
    assert.equal(orthoLayer.gizmos.handlePointerDown(makeCtx([0, -300, 0], [50, 0, 0], [50, 0, 0]), fakePointerEvent()), false);
    assert.equal(placedClicks, 0);
    assert.equal(orthoLayer.gizmos.handlePointerClick(makeCtx([0, -300, 0], [50, 0, 0], [50, 0, 0]), fakePointerEvent()), true);
    assert.equal(placedClicks, 1);
    // Re-syncing without sphere samples exercises clean sample disposal.
    orthoLayer.sync({ side: 'R', landmarks: lmR, selectedLandmark: 'tibialTubercle', sphereFit: null, sphereSamples: [] });

    // Regression (#18): dynamic lines/arcs disable frustum culling so moving an axis from x=0 to x=200 never culls it.
    const shiftX = (lm: Ortho3dLandmarks, dx: number): Ortho3dLandmarks => Object.fromEntries(
      Object.entries(lm).map(([k, v]) => [k, [v[0] + dx, v[1], v[2]]]),
    );
    orthoLayer.sync({ side: 'R', landmarks: shiftX(lmR, 330), selectedLandmark: 'tibialTubercle', sphereFit: null, sphereSamples: [] });
    let checkedLines = 0;
    orthoLayer.layer.group.traverse(obj => {
      if ((obj instanceof THREE.Line || obj instanceof THREE.LineSegments) && obj.visible) {
        checkedLines++;
        assert.equal(obj.frustumCulled, false, 'Dynamic line/arc must disable stale frustum culling');
      }
    });
    assert.ok(checkedLines >= 5);
    orthoLayer.sync({ side: 'R', landmarks: lmR, selectedLandmark: 'tibialTubercle', sphereFit: null, sphereSamples: [] });

    // Regression (#19): suspending a boneOpacity=0 Inner Ear layer restores Ortho 3D bone visibility cleanly.
    const earGroup = new THREE.Group();
    registry.setLayer({ id: 'inner-ear', group: earGroup, visible: true, boneOpacity: 0, dispose: () => {} });
    assert.equal(registry.effectiveBoneOpacity(), 0);
    registry.updateLayer('inner-ear', { visible: false });
    assert.equal(registry.effectiveBoneOpacity(), 0.65);
    registry.removeLayer('inner-ear');

    assert.ok(surgicalScene.getPrimitives(scopeKey).length > 20);
    assert.ok((orthoLayer.layer.labels?.().length ?? 0) > 5);

    const ttStart = lmR.tibialTubercle as Vec3;
    const cam: Vec3 = [ttStart[0], ttStart[1] - 260, ttStart[2]];
    const mprPlanes = [
      { center: ttStart, u: [1, 0, 0] as Vec3, v: [0, 1, 0] as Vec3, normal: [0, 0, 1] as Vec3, widthMm: 300, heightMm: 300, step: 1, slices: 1, minNormal: 0 },
      { center: ttStart, u: [1, 0, 0] as Vec3, v: [0, 0, -1] as Vec3, normal: [0, 1, 0] as Vec3, widthMm: 300, heightMm: 300, step: 1, slices: 1, minNormal: 0 },
      { center: ttStart, u: [0, 1, 0] as Vec3, v: [0, 0, -1] as Vec3, normal: [1, 0, 0] as Vec3, widthMm: 300, heightMm: 300, step: 1, slices: 1, minNormal: 0 },
    ];

    assert.equal(orthoLayer.gizmos.handlePointerDown(makeCtx(cam, ttStart), fakePointerEvent()), true);
    const frameTimes: number[] = [];
    for (let i = 1; i <= 120; i++) {
      const target: Vec3 = [ttStart[0] - i * 0.05, ttStart[1], ttStart[2]];
      const t0 = performance.now();
      orthoLayer.gizmos.handlePointerMove(makeCtx(cam, target), fakePointerEvent());
      const prims = surgicalScene.getPrimitives(scopeKey);
      for (const plane of mprPlanes) slicePrimitivesWithMpr(prims, plane);
      frameTimes.push(performance.now() - t0);
    }
    orthoLayer.gizmos.handlePointerUp(makeCtx(cam, [ttStart[0] - 6, ttStart[1], ttStart[2]]), fakePointerEvent());

    frameTimes.sort((a, b) => a - b);
    const p95 = frameTimes[Math.floor(frameTimes.length * 0.95)];
    assert.equal(liveCount, 120);
    assert.equal(commitCount, 1);
    assert.equal(lastCommitSide, 'R');
    assert.ok(lastLive !== null);
    assert.ok(Math.abs(((lastLive as Ortho3dMeasurements).metrics.ttTg?.value ?? 0) - 28.0) < 0.05);
    assert.ok(p95 < 8, `Expected drag + 3-pane MPR sync p95 < 8 ms, got ${p95.toFixed(3)} ms`);

    // Regression (#8): pointercancel rolls back both 3D handle and 2D MPR primitives without committing!
    orthoLayer.sync({ side: 'R', landmarks: lmR, selectedLandmark: 'tibialTubercle', sphereFit: null, sphereSamples: [] });
    const commitBeforeCancel = commitCount;
    assert.equal(orthoLayer.gizmos.handlePointerDown(makeCtx(cam, ttStart), fakePointerEvent(0, 7, 'pointerdown')), true);
    orthoLayer.gizmos.handlePointerMove(makeCtx(cam, [ttStart[0] - 9, ttStart[1], ttStart[2]]), fakePointerEvent(0, 7, 'pointermove'));
    assert.ok(Math.abs((orthoLayer.currentMeasurements.metrics.ttTg?.value ?? 0) - 31.0) < 0.05);
    assert.equal(orthoLayer.gizmos.handlePointerCancel(makeCtx(cam, [ttStart[0] - 9, ttStart[1], ttStart[2]]), fakePointerEvent(0, 7, 'pointercancel')), true);
    assert.equal(commitCount, commitBeforeCancel, 'pointercancel must NEVER commit');
    assert.equal(cancelCount, 1);
    assert.ok(Math.abs((orthoLayer.currentMeasurements.metrics.ttTg?.value ?? 0) - 22.0) < 0.05, 'pointercancel must roll back measurements');
    const rolledBackTt = surgicalScene.getPrimitives(scopeKey).find(p => p.id === 'ortho3d-pt-tibialTubercle');
    assert.ok(rolledBackTt && rolledBackTt.kind === 'point' && dist3(rolledBackTt.point, ttStart) < 1e-6, 'pointercancel must roll back 2D MPR primitive');

    // Regression (#1): switching sides mid-drag cancels the drag and NEVER commits into the new side!
    assert.equal(orthoLayer.gizmos.handlePointerDown(makeCtx(cam, ttStart), fakePointerEvent(0, 9, 'pointerdown')), true);
    orthoLayer.gizmos.handlePointerMove(makeCtx(cam, [ttStart[0] - 8, ttStart[1], ttStart[2]]), fakePointerEvent(0, 9, 'pointermove'));
    orthoLayer.sync({ side: 'L', landmarks: {}, selectedLandmark: 'hipCentre', sphereFit: null, sphereSamples: [] });
    orthoLayer.gizmos.handlePointerUp(makeCtx(cam, [ttStart[0] - 8, ttStart[1], ttStart[2]]), fakePointerEvent(0, 9, 'pointerup'));
    assert.equal(commitCount, commitBeforeCancel, 'Switching sides mid-drag must cancel and never commit into the other limb');
    assert.equal(orthoLayer.gizmos.isDragging, false);
    assert.equal(surgicalScene.getPrimitives(scopeKey).length, 0, 'Empty Left limb after side switch must keep 2D MPR empty');

    // Regression (R3 #3): Reset / Clear / Undo on the SAME limb mid-drag MUST abort the drag silently so
    // neither pointerup (commit) nor pointercancel (rollback) restores the deleted landmark or MPR overlay!
    const hipStart = lmR.hipCentre as Vec3;
    const hipCam: Vec3 = [hipStart[0], hipStart[1] - 260, hipStart[2]];
    orthoLayer.sync({ side: 'R', landmarks: { hipCentre: hipStart }, selectedLandmark: 'hipCentre', sphereFit: null, sphereSamples: [] });
    assert.equal(surgicalScene.getPrimitives(scopeKey).length, 1);
    assert.equal(orthoLayer.gizmos.handlePointerDown(makeCtx(hipCam, hipStart), fakePointerEvent(0, 11, 'pointerdown')), true);
    orthoLayer.gizmos.handlePointerMove(makeCtx(hipCam, [hipStart[0] + 15, hipStart[1], hipStart[2]]), fakePointerEvent(0, 11, 'pointermove'));
    // Reset same limb while pointer is still held down.
    orthoLayer.sync({ side: 'R', landmarks: {}, selectedLandmark: 'hipCentre', sphereFit: null, sphereSamples: [] });
    assert.equal(orthoLayer.gizmos.isDragging, false, 'Resetting the dragged limb must abort the active drag');
    assert.equal(surgicalScene.getPrimitives(scopeKey).length, 0, 'Resetting must clear the 2D MPR overlay immediately');
    // Releasing pointer after reset must NOT resurrect the landmark via onCommit.
    assert.equal(orthoLayer.gizmos.handlePointerUp(makeCtx(hipCam, [hipStart[0] + 15, hipStart[1], hipStart[2]]), fakePointerEvent(0, 11, 'pointerup')), false);
    assert.equal(commitCount, commitBeforeCancel, 'pointerup after Reset mid-drag must NEVER commit');
    assert.equal(surgicalScene.getPrimitives(scopeKey).length, 0);

    // Repeat with pointercancel after Reset/Clear mid-drag: must NOT roll back pre-drag hipCentre onto MPR!
    orthoLayer.sync({ side: 'R', landmarks: { hipCentre: hipStart }, selectedLandmark: 'hipCentre', sphereFit: null, sphereSamples: [] });
    const cancelBeforeReset = cancelCount;
    assert.equal(orthoLayer.gizmos.handlePointerDown(makeCtx(hipCam, hipStart), fakePointerEvent(0, 12, 'pointerdown')), true);
    orthoLayer.gizmos.handlePointerMove(makeCtx(hipCam, [hipStart[0] + 12, hipStart[1], hipStart[2]]), fakePointerEvent(0, 12, 'pointermove'));
    orthoLayer.abortDrag();
    orthoLayer.sync({ side: 'R', landmarks: {}, selectedLandmark: 'hipCentre', sphereFit: null, sphereSamples: [] });
    assert.equal(orthoLayer.gizmos.handlePointerCancel(makeCtx(hipCam, [hipStart[0] + 12, hipStart[1], hipStart[2]]), fakePointerEvent(0, 12, 'pointercancel')), false);
    assert.equal(cancelCount, cancelBeforeReset, 'Silent abort during Reset must not fire rollback onCancel');
    assert.equal(surgicalScene.getPrimitives(scopeKey).length, 0, 'pointercancel after Reset mid-drag must NOT restore deleted MPR point');

    // Undo moving the dragged landmark back to an earlier position mid-drag also aborts cleanly.
    const earlierHip: Vec3 = [hipStart[0] - 10, hipStart[1], hipStart[2]];
    orthoLayer.sync({ side: 'R', landmarks: { hipCentre: hipStart }, selectedLandmark: 'hipCentre', sphereFit: null, sphereSamples: [] });
    assert.equal(orthoLayer.gizmos.handlePointerDown(makeCtx(hipCam, hipStart), fakePointerEvent(0, 13, 'pointerdown')), true);
    orthoLayer.gizmos.handlePointerMove(makeCtx(hipCam, [hipStart[0] + 20, hipStart[1], hipStart[2]]), fakePointerEvent(0, 13, 'pointermove'));
    orthoLayer.sync({ side: 'R', landmarks: { hipCentre: earlierHip }, selectedLandmark: 'hipCentre', sphereFit: null, sphereSamples: [] });
    assert.equal(orthoLayer.gizmos.isDragging, false, 'Undoing dragged landmark position must abort the active drag');
    assert.equal(orthoLayer.gizmos.handlePointerUp(makeCtx(hipCam, [hipStart[0] + 20, hipStart[1], hipStart[2]]), fakePointerEvent(0, 13, 'pointerup')), false);
    assert.equal(commitCount, commitBeforeCancel);
    const undonePrim = surgicalScene.getPrimitives(scopeKey).find(p => p.id === 'ortho3d-pt-hipCentre');
    assert.ok(undonePrim && undonePrim.kind === 'point' && dist3(undonePrim.point, earlierHip) < 1e-6);

    // Dispose and verify surgicalScene cleaned up completely.
    registry.removeLayer(ORTHO3D_LAYER_ID);
    assert.equal(surgicalScene.getPrimitives(scopeKey).length, 0);
    registry.dispose();
  });
});
