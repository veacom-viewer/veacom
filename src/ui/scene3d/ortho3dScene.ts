// Imperative 3D SceneLayer for Stage 1 Ortho 3D CT alignment: combines draggable GizmoController landmark handles,
// zero-allocation 60 fps axis/arc/TT-TG geometry updates, anti-overlap 3D metric badges, and synchronized 2D MPR
// cross-section primitives via surgicalSceneStore.
import * as THREE from 'three';
import type { Vec3 } from '../../model';
import {
  computeOrtho3dMeasurements, ORTHO3D_LANDMARK_SPECS, type AngleArcGeometry, type Ortho3dLandmarkKey,
  type Ortho3dLandmarks, type Ortho3dMeasurements, type Ortho3dSide, type SphereFitResult,
} from '../../imaging/surgical/ortho3d';
import type { SurgicalPrimitive3D } from '../../imaging/surgical/mprSlice';
import { add3, dist3, projectOntoPlane, quatFromAxisAngle, quatRotateVec3, scale3, unit3 } from '../../imaging/surgical/se3';
import { GizmoController, type GizmoDragEvent, type PointGizmoSpec } from '../gizmos3d';
import { disposeObject3D, type SceneLabelAnchor, type SceneLayer, type ScenePointerContext } from './sceneLayer';
import { surgicalScene } from './surgicalSceneStore';

export const ORTHO3D_LAYER_ID = 'ortho-3d';

// Semantic clinical overlay palette matching VEAcom's dark 3D viewport background.
const COLOR_AXIS = 0x54dbec;
const COLOR_ROTATION = 0xf6c445;
const COLOR_KNEE = 0xff8a5b;
const COLOR_REFERENCE = 0x6ee7b7;
const COLOR_SELECTED = 0xffffff;

const CSS_AXIS = '#54dbec';
const CSS_ROTATION = '#f6c445';
const CSS_KNEE = '#ff8a5b';
const CSS_REFERENCE = '#6ee7b7';

const MAX_SEG_VERTS = 64;
const ARC_STEPS = 32;

const REGION_COLOR: Record<string, number> = {
  hip: COLOR_ROTATION,
  knee: COLOR_AXIS,
  tibia: COLOR_KNEE,
  ankle: COLOR_REFERENCE,
};

const REGION_CSS: Record<string, string> = {
  hip: CSS_ROTATION,
  knee: CSS_AXIS,
  tibia: CSS_KNEE,
  ankle: CSS_REFERENCE,
};

interface DynamicSegments {
  readonly line: THREE.LineSegments;
  readonly positions: Float32Array;
  count: number;
}

function createDynamicSegments(color: number, opacity = 0.95): DynamicSegments {
  const positions = new Float32Array(MAX_SEG_VERTS * 3);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setDrawRange(0, 0);
  const material = new THREE.LineBasicMaterial({ color, transparent: opacity < 1, opacity });
  const line = new THREE.LineSegments(geometry, material);
  line.frustumCulled = false;
  return { line, positions, count: 0 };
}

function resetSegments(buf: DynamicSegments): void {
  buf.count = 0;
}

function pushSegment(buf: DynamicSegments, a: Vec3, b: Vec3): void {
  if (buf.count + 2 > MAX_SEG_VERTS) return;
  const o = buf.count * 3;
  buf.positions[o] = a[0]; buf.positions[o + 1] = a[1]; buf.positions[o + 2] = a[2];
  buf.positions[o + 3] = b[0]; buf.positions[o + 4] = b[1]; buf.positions[o + 5] = b[2];
  buf.count += 2;
}

function flushSegments(buf: DynamicSegments): void {
  buf.line.geometry.setDrawRange(0, buf.count);
  buf.line.geometry.attributes.position.needsUpdate = true;
  buf.line.visible = buf.count > 0;
}

interface DynamicArc {
  readonly line: THREE.Line;
  readonly positions: Float32Array;
}

function createDynamicArc(color: number): DynamicArc {
  const positions = new Float32Array((ARC_STEPS + 1) * 3);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setDrawRange(0, 0);
  const line = new THREE.Line(geometry, new THREE.LineBasicMaterial({ color }));
  line.frustumCulled = false;
  line.visible = false;
  return { line, positions };
}

function syncArc(target: DynamicArc, arc: AngleArcGeometry | null): Vec3 | null {
  if (!arc) {
    target.line.visible = false;
    target.line.geometry.setDrawRange(0, 0);
    return null;
  }
  const axis = unit3(arc.axis) ?? [0, 0, 1];
  const zero = unit3(projectOntoPlane(arc.zeroDir, axis)) ?? [1, 0, 0];
  let midPoint: Vec3 = arc.pivot;
  for (let i = 0; i <= ARC_STEPS; i++) {
    const frac = i / ARC_STEPS;
    const dir = quatRotateVec3(quatFromAxisAngle(axis, arc.angleDeg * frac), zero);
    const p = add3(arc.pivot, scale3(dir, arc.radiusMm));
    target.positions[i * 3] = p[0];
    target.positions[i * 3 + 1] = p[1];
    target.positions[i * 3 + 2] = p[2];
    if (i === Math.floor(ARC_STEPS / 2)) midPoint = p;
  }
  target.line.geometry.setDrawRange(0, ARC_STEPS + 1);
  target.line.geometry.attributes.position.needsUpdate = true;
  target.line.visible = true;
  return midPoint;
}

/** Builds synchronized 2D MPR surgical primitives from current 3D ortho landmarks and computed geometry. */
export function buildOrtho3dMprPrimitives(
  lm: Ortho3dLandmarks,
  measured: Ortho3dMeasurements,
): SurgicalPrimitive3D[] {
  const out: SurgicalPrimitive3D[] = [];
  for (const spec of ORTHO3D_LANDMARK_SPECS) {
    const pt = lm[spec.id];
    if (!pt) continue;
    out.push({
      id: `ortho3d-pt-${spec.id}`,
      kind: 'point',
      point: pt,
      color: REGION_CSS[spec.region] ?? CSS_AXIS,
      label: spec.mark,
      radiusMm: 3.5,
    });
  }
  if (lm.hipCentre && lm.kneeCentre) {
    out.push({ id: 'ortho3d-fem-mech', kind: 'segment', a: lm.hipCentre, b: lm.kneeCentre, color: CSS_AXIS, label: 'Femur' });
  }
  if (measured.resolved.tibialKnee && measured.resolved.ankleCentre) {
    out.push({ id: 'ortho3d-tib-mech', kind: 'segment', a: measured.resolved.tibialKnee, b: measured.resolved.ankleCentre, color: CSS_AXIS, label: 'Tibia' });
  }
  if (lm.hipCentre && lm.neckBase) {
    out.push({ id: 'ortho3d-neck', kind: 'segment', a: lm.neckBase, b: lm.hipCentre, color: CSS_ROTATION, label: 'Neck' });
  }
  if (lm.posteriorCondyleMedial && lm.posteriorCondyleLateral) {
    out.push({ id: 'ortho3d-pcl', kind: 'segment', a: lm.posteriorCondyleMedial, b: lm.posteriorCondyleLateral, color: CSS_ROTATION, label: 'PCL' });
  }
  if (lm.femoralCondyleMedial && lm.femoralCondyleLateral) {
    out.push({ id: 'ortho3d-fcl', kind: 'segment', a: lm.femoralCondyleMedial, b: lm.femoralCondyleLateral, color: CSS_REFERENCE });
  }
  if (lm.tibialPlateauMedial && lm.tibialPlateauLateral) {
    out.push({ id: 'ortho3d-tpl', kind: 'segment', a: lm.tibialPlateauMedial, b: lm.tibialPlateauLateral, color: CSS_REFERENCE });
  }
  if (lm.plateauAnterior && lm.plateauPosterior) {
    out.push({ id: 'ortho3d-slope', kind: 'segment', a: lm.plateauAnterior, b: lm.plateauPosterior, color: CSS_KNEE, label: 'Slope' });
  }
  if (lm.proximalTibialPostMedial && lm.proximalTibialPostLateral) {
    out.push({ id: 'ortho3d-ptp', kind: 'segment', a: lm.proximalTibialPostMedial, b: lm.proximalTibialPostLateral, color: CSS_ROTATION });
  }
  if (lm.medialMalleolus && lm.lateralMalleolus) {
    out.push({ id: 'ortho3d-tma', kind: 'segment', a: lm.medialMalleolus, b: lm.lateralMalleolus, color: CSS_ROTATION, label: 'TMA' });
  }
  if (lm.plafondMedial && lm.plafondLateral) {
    out.push({ id: 'ortho3d-plafond', kind: 'segment', a: lm.plafondMedial, b: lm.plafondLateral, color: CSS_REFERENCE });
  }
  if (measured.ttTgGeometry) {
    const g = measured.ttTgGeometry;
    out.push(
      { id: 'ortho3d-tttg-g', kind: 'segment', a: g.trochlearGroove, b: g.grooveOnPcl, color: CSS_KNEE, dashed: true },
      { id: 'ortho3d-tttg-t', kind: 'segment', a: g.tibialTubercle, b: g.tubercleOnPcl, color: CSS_KNEE, dashed: true },
      { id: 'ortho3d-tttg-bar', kind: 'segment', a: g.grooveOnPcl, b: g.tubercleOnPcl, color: CSS_KNEE, label: `TT-TG ${measured.metrics.ttTg?.value.toFixed(1) ?? ''} mm` },
    );
  }
  return out;
}

export interface Ortho3dSceneCallbacks {
  readonly scopeKey: string;
  readonly boneOpacity?: number;
  /** Fired imperatively during 60 fps drag (no VolumeView React re-render). */
  readonly onLandmarkDragLive?: (key: Ortho3dLandmarkKey, position: Vec3, measured: Ortho3dMeasurements) => void;
  /** Fired once on pointer up after dragging a landmark handle, bound to the limb side active when the drag began. */
  readonly onLandmarkCommit?: (key: Ortho3dLandmarkKey, position: Vec3, side: Ortho3dSide) => void;
  /** Fired when an in-progress drag is cancelled (pointercancel or side switch) after rolling back the scene. */
  readonly onLandmarkCancel?: () => void;
  /** Fired when user left-clicks the bone surface while a landmark is armed for placement. */
  readonly onSurfacePlace?: (position: Vec3) => boolean;
}

/**
 * Self-contained 3D SceneLayer for lower-limb 3D CT alignment: renders draggable landmark handles, mechanical and
 * rotational axes, 3D angle arcs, TT-TG projections, and femoral head sphere fit, while syncing live cross-sections
 * to linked 2D MPR panes.
 */
export class Ortho3dSceneLayer {
  readonly layer: SceneLayer;
  readonly gizmos: GizmoController;
  private readonly group = new THREE.Group();
  private readonly axisSegs: DynamicSegments;
  private readonly rotSegs: DynamicSegments;
  private readonly kneeSegs: DynamicSegments;
  private readonly refSegs: DynamicSegments;
  private readonly avArc: DynamicArc;
  private readonly ttArc: DynamicArc;
  private readonly slopeArc: DynamicArc;
  private readonly headSphere: THREE.Mesh;
  private readonly spherePointsGroup = new THREE.Group();
  private readonly callbacks: Ortho3dSceneCallbacks;

  private side: Ortho3dSide = 'R';
  private landmarks: Ortho3dLandmarks = {};
  private sphereFit: SphereFitResult | null = null;
  private sphereSamples: readonly Vec3[] = [];
  private measurements: Ortho3dMeasurements;
  private cachedLabels: SceneLabelAnchor[] = [];
  private dragSide: Ortho3dSide | null = null;
  private dragLandmark: Ortho3dLandmarkKey | null = null;
  private dragInitialLandmarks: Ortho3dLandmarks | null = null;
  private disposed = false;

  constructor(callbacks: Ortho3dSceneCallbacks) {
    this.callbacks = callbacks;
    this.measurements = computeOrtho3dMeasurements('R', {});

    this.axisSegs = createDynamicSegments(COLOR_AXIS);
    this.rotSegs = createDynamicSegments(COLOR_ROTATION);
    this.kneeSegs = createDynamicSegments(COLOR_KNEE);
    this.refSegs = createDynamicSegments(COLOR_REFERENCE, 0.85);
    this.avArc = createDynamicArc(COLOR_ROTATION);
    this.ttArc = createDynamicArc(COLOR_ROTATION);
    this.slopeArc = createDynamicArc(COLOR_KNEE);
    this.headSphere = new THREE.Mesh(
      new THREE.SphereGeometry(1, 20, 14),
      new THREE.MeshBasicMaterial({ color: COLOR_ROTATION, wireframe: true, transparent: true, opacity: 0.35, depthWrite: false }),
    );
    this.headSphere.visible = false;

    this.gizmos = new GizmoController({
      id: `${ORTHO3D_LAYER_ID}-gizmos`,
      onDragStart: id => this.handleGizmoStart(id as Ortho3dLandmarkKey),
      onDragLive: event => this.handleGizmoLive(event),
      onCommit: event => this.handleGizmoCommit(event),
      onCancel: () => this.handleGizmoCancel(),
      onBackgroundClick: ctx => this.handleBackgroundClick(ctx),
    });

    this.group.add(
      this.axisSegs.line,
      this.rotSegs.line,
      this.kneeSegs.line,
      this.refSegs.line,
      this.avArc.line,
      this.ttArc.line,
      this.slopeArc.line,
      this.headSphere,
      this.spherePointsGroup,
      this.gizmos.group,
    );

    this.layer = {
      id: ORTHO3D_LAYER_ID,
      group: this.group,
      visible: true,
      boneOpacity: callbacks.boneOpacity ?? 0.65,
      onBeforeRender: camera => this.gizmos.layer.onBeforeRender?.(camera),
      labels: () => this.cachedLabels,
      interaction: this.gizmos.layer.interaction,
      dispose: () => this.dispose(),
    };
  }

  get currentMeasurements(): Ortho3dMeasurements {
    return this.measurements;
  }

  /** Cancels any active handle drag and rolls back the 3D scene and 2D MPR overlay cleanly. */
  cancelDrag(): boolean {
    return this.gizmos.cancelDrag();
  }

  /**
   * Silently discards an active drag when a programmatic draft edit (Reset, Clear, Undo, or side switch)
   * supersedes it so subsequent pointerup/pointercancel events cannot commit or roll back stale landmarks.
   */
  abortDrag(): boolean {
    this.dragSide = null;
    this.dragLandmark = null;
    this.dragInitialLandmarks = null;
    return this.gizmos.cancelDrag({ silent: true });
  }

  private handleGizmoStart(landmark: Ortho3dLandmarkKey): void {
    this.dragSide = this.side;
    this.dragLandmark = landmark;
    this.dragInitialLandmarks = { ...this.landmarks };
  }

  private handleGizmoLive(event: GizmoDragEvent): void {
    if (event.kind !== 'point') return;
    const key = event.id as Ortho3dLandmarkKey;
    const activeSide = this.dragSide ?? this.side;
    if (key === 'hipCentre') {
      this.headSphere.visible = false;
      this.spherePointsGroup.visible = false;
    }
    const nextLandmarks: Ortho3dLandmarks = { ...this.landmarks, [key]: event.position };
    this.landmarks = nextLandmarks;
    this.measurements = computeOrtho3dMeasurements(activeSide, nextLandmarks);
    this.rebuildGeometryAndMpr();
    this.callbacks.onLandmarkDragLive?.(key, event.position, this.measurements);
  }

  private handleGizmoCommit(event: GizmoDragEvent): void {
    if (event.kind !== 'point') return;
    const key = event.id as Ortho3dLandmarkKey;
    const commitSide = this.dragSide ?? this.side;
    this.dragSide = null;
    this.dragLandmark = null;
    this.dragInitialLandmarks = null;
    this.callbacks.onLandmarkCommit?.(key, event.position, commitSide);
  }

  private handleGizmoCancel(): void {
    const initial = this.dragInitialLandmarks;
    const cancelSide = this.dragSide ?? this.side;
    this.dragSide = null;
    this.dragLandmark = null;
    this.dragInitialLandmarks = null;
    if (initial) {
      this.landmarks = initial;
      this.measurements = computeOrtho3dMeasurements(cancelSide, initial);
      this.headSphere.visible = Boolean(this.sphereFit);
      this.spherePointsGroup.visible = true;
      this.rebuildGeometryAndMpr();
    }
    this.callbacks.onLandmarkCancel?.();
  }

  private handleBackgroundClick(ctx: ScenePointerContext): boolean {
    if (!this.callbacks.onSurfacePlace) return false;
    const hit = ctx.pickSurface();
    if (!hit) return false;
    return this.callbacks.onSurfacePlace(hit);
  }

  /** Synchronizes full state (landmarks, side, selection, sphere fit) into the 3D scene and 2D MPR store. */
  sync(state: {
    side: Ortho3dSide;
    landmarks: Ortho3dLandmarks;
    selectedLandmark: Ortho3dLandmarkKey | null;
    sphereFit: SphereFitResult | null;
    sphereSamples: readonly Vec3[];
  }): Ortho3dMeasurements {
    if (this.disposed) return this.measurements;
    if (this.gizmos.isDragging) {
      const dragged = this.dragLandmark;
      const initialPos = dragged ? this.dragInitialLandmarks?.[dragged] : undefined;
      const nextPos = dragged ? state.landmarks[dragged] : undefined;
      const sameDraggedLandmark = Boolean(initialPos && nextPos && dist3(initialPos, nextPos) <= 1e-6);
      if (state.side !== this.side || !sameDraggedLandmark) {
        this.abortDrag();
      }
    }
    this.side = state.side;
    this.landmarks = state.landmarks;
    this.sphereFit = state.sphereFit;
    this.sphereSamples = state.sphereSamples;
    this.spherePointsGroup.visible = true;
    this.measurements = computeOrtho3dMeasurements(state.side, state.landmarks);

    // Sync draggable 3D landmark handles in place (reusing GPU buffers).
    const specs: PointGizmoSpec[] = [];
    for (const spec of ORTHO3D_LANDMARK_SPECS) {
      const pos = state.landmarks[spec.id];
      if (!pos) continue;
      const isSelected = state.selectedLandmark === spec.id;
      specs.push({
        id: spec.id,
        kind: 'point',
        position: pos,
        radiusMm: isSelected ? 4.4 : 3.6,
        color: isSelected ? COLOR_SELECTED : (REGION_COLOR[spec.region] ?? COLOR_AXIS),
        snapToSurface: spec.surfaceSnap,
        interactive: true,
        selected: isSelected,
      });
    }
    this.gizmos.setSpecs(specs);
    this.syncSphereSamples();
    this.rebuildGeometryAndMpr();
    return this.measurements;
  }

  private syncSphereSamples(): void {
    if (this.spherePointsGroup.children.length > 0) {
      disposeObject3D(this.spherePointsGroup);
      while (this.spherePointsGroup.children.length > 0) {
        this.spherePointsGroup.remove(this.spherePointsGroup.children[0]);
      }
    }
    if (this.sphereSamples.length > 0) {
      const geo = new THREE.SphereGeometry(2.2, 12, 8);
      const mat = new THREE.MeshStandardMaterial({ color: COLOR_ROTATION, emissive: COLOR_ROTATION, emissiveIntensity: 0.45 });
      for (const pt of this.sphereSamples) {
        const mesh = new THREE.Mesh(geo, mat);
        mesh.position.set(pt[0], pt[1], pt[2]);
        this.spherePointsGroup.add(mesh);
      }
    }
    if (this.sphereFit) {
      this.headSphere.position.set(this.sphereFit.center[0], this.sphereFit.center[1], this.sphereFit.center[2]);
      this.headSphere.scale.setScalar(this.sphereFit.radiusMm);
      this.headSphere.visible = true;
    } else {
      this.headSphere.visible = false;
    }
  }

  private rebuildGeometryAndMpr(): void {
    const lm = this.landmarks;
    const m = this.measurements;

    resetSegments(this.axisSegs);
    resetSegments(this.rotSegs);
    resetSegments(this.kneeSegs);
    resetSegments(this.refSegs);

    if (lm.hipCentre && lm.kneeCentre) pushSegment(this.axisSegs, lm.hipCentre, lm.kneeCentre);
    if (m.resolved.tibialKnee && m.resolved.ankleCentre) pushSegment(this.axisSegs, m.resolved.tibialKnee, m.resolved.ankleCentre);
    if (lm.hipCentre && m.resolved.ankleCentre) pushSegment(this.refSegs, lm.hipCentre, m.resolved.ankleCentre);

    if (lm.hipCentre && lm.neckBase) pushSegment(this.rotSegs, lm.neckBase, lm.hipCentre);
    if (lm.posteriorCondyleMedial && lm.posteriorCondyleLateral) pushSegment(this.rotSegs, lm.posteriorCondyleMedial, lm.posteriorCondyleLateral);
    if (lm.proximalTibialPostMedial && lm.proximalTibialPostLateral) pushSegment(this.rotSegs, lm.proximalTibialPostMedial, lm.proximalTibialPostLateral);
    if (lm.medialMalleolus && lm.lateralMalleolus) pushSegment(this.rotSegs, lm.medialMalleolus, lm.lateralMalleolus);

    if (lm.femoralCondyleMedial && lm.femoralCondyleLateral) pushSegment(this.refSegs, lm.femoralCondyleMedial, lm.femoralCondyleLateral);
    if (lm.tibialPlateauMedial && lm.tibialPlateauLateral) pushSegment(this.refSegs, lm.tibialPlateauMedial, lm.tibialPlateauLateral);
    if (lm.plafondMedial && lm.plafondLateral) pushSegment(this.refSegs, lm.plafondMedial, lm.plafondLateral);

    if (lm.plateauAnterior && lm.plateauPosterior) pushSegment(this.kneeSegs, lm.plateauAnterior, lm.plateauPosterior);
    if (m.ttTgGeometry) {
      pushSegment(this.kneeSegs, m.ttTgGeometry.trochlearGroove, m.ttTgGeometry.grooveOnPcl);
      pushSegment(this.kneeSegs, m.ttTgGeometry.tibialTubercle, m.ttTgGeometry.tubercleOnPcl);
      pushSegment(this.kneeSegs, m.ttTgGeometry.grooveOnPcl, m.ttTgGeometry.tubercleOnPcl);
    }

    flushSegments(this.axisSegs);
    flushSegments(this.rotSegs);
    flushSegments(this.kneeSegs);
    flushSegments(this.refSegs);

    const avLabelPt = syncArc(this.avArc, m.arcs.femoralAnteversion);
    const ttLabelPt = syncArc(this.ttArc, m.arcs.tibialTorsion);
    const slopeLabelPt = syncArc(this.slopeArc, m.arcs.posteriorTibialSlope);

    // Build concise anti-overlap 3D projected labels (metrics first, then key landmark marks).
    const labels: SceneLabelAnchor[] = [];
    if (avLabelPt && m.metrics.femoralAnteversion) {
      labels.push({ key: 'metric-av', point: avLabelPt, text: `AV ${m.metrics.femoralAnteversion.value.toFixed(1)}°`, color: CSS_ROTATION });
    }
    if (ttLabelPt && m.metrics.tibialTorsion) {
      labels.push({ key: 'metric-tt', point: ttLabelPt, text: `TT ${m.metrics.tibialTorsion.value.toFixed(1)}°`, color: CSS_ROTATION });
    }
    if (slopeLabelPt && m.metrics.posteriorTibialSlope) {
      labels.push({ key: 'metric-slope', point: slopeLabelPt, text: `Slope ${m.metrics.posteriorTibialSlope.value.toFixed(1)}°`, color: CSS_KNEE });
    }
    if (m.ttTgGeometry && m.metrics.ttTg) {
      const mid = scale3(add3(m.ttTgGeometry.grooveOnPcl, m.ttTgGeometry.tubercleOnPcl), 0.5);
      labels.push({ key: 'metric-tttg', point: mid, text: `TT-TG ${m.metrics.ttTg.value.toFixed(1)} mm`, color: CSS_KNEE });
    }
    if (m.metrics.hka && lm.kneeCentre) {
      labels.push({ key: 'metric-hka', point: lm.kneeCentre, text: `HKA ${m.metrics.hka.value.toFixed(1)}°`, color: CSS_AXIS });
    }
    for (const spec of ORTHO3D_LANDMARK_SPECS) {
      const pt = lm[spec.id];
      if (!pt) continue;
      labels.push({ key: `lm-${spec.id}`, point: pt, text: spec.mark, color: REGION_CSS[spec.region] });
    }
    this.cachedLabels = labels;

    // Push synchronized 2D MPR cross-sections immediately (live during drag too).
    surgicalScene.setLayerPrimitives(
      this.callbacks.scopeKey,
      ORTHO3D_LAYER_ID,
      buildOrtho3dMprPrimitives(lm, m),
    );
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.gizmos.dispose();
    disposeObject3D(this.group);
    surgicalScene.clearLayerPrimitives(this.callbacks.scopeKey, ORTHO3D_LAYER_ID);
  }
}
