import * as THREE from 'three';
import type { Vec3 } from '../../model';
import { t } from '../../i18n';
import type { CanalCenterline, SurgicalTriMesh } from '../../imaging/surgical/meshCodec';
import type { SurgicalPrimitive3D } from '../../imaging/surgical/mprSlice';
import {
  computeCutTransform, cutPlaneBasis, evaluateOsteotomyPlan, type ImNailFitEvaluation, type OsteotomyCutSpec,
  type OsteotomyPlanEvaluation,
} from '../../imaging/surgical/osteotomy3d';
import { OsteotomyNail, displayedNailAxis, nailMprPrimitives, type OsteotomyNailState } from './osteotomyNail';
import { OsteotomyCanal } from './osteotomyCanal';
import {
  applyRigid3, dist3, dot3, invertRigid3, quatRotateVec3, scale3, sub3,
  unit3, type Rigid3,
} from '../../imaging/surgical/se3';
import {
  GizmoController, type GizmoDragEvent, type GizmoSpec, type HingeArcGizmoSpec, type PlaneGizmoSpec,
  type TrajectoryGizmoSpec,
} from '../gizmos3d';
import { disposeObject3D, type SceneLayer } from './sceneLayer';
import { surgicalScene } from './surgicalSceneStore';

export const OSTEOTOMY_3D_LAYER_ID = 'ortho-3d-osteotomy';
export const OSTEOTOMY_MPR_OWNER = 'ortho-3d-osteotomy';

const COLOR_CUT_1 = 0x38bdf8;
const COLOR_CUT_2 = 0xf59e0b;
const COLOR_HINGE = 0x4ade80;

/**
 * Computes per-vertex RGB colors for a bone fragment mesh combining a clean anatomical bone base tone with
 * a proximity-weighted cortical breach / clearance heatmap from the active `ImNailFitEvaluation`.
 */
export function computeBreachVertexColors(
  mesh: SurgicalTriMesh,
  fragmentIndex: number,
  transform: Rigid3,
  nailFit: ImNailFitEvaluation | null,
  colors: Float32Array = new Float32Array(mesh.positions.length),
): Float32Array {
  const vCount = mesh.positions.length / 3;
  // Warm ivory for fixed proximal fragment, cool pearl tint for moved middle/distal fragments.
  const baseR = fragmentIndex === 0 ? 0.87 : fragmentIndex === 1 ? 0.77 : 0.72;
  const baseG = fragmentIndex === 0 ? 0.83 : fragmentIndex === 1 ? 0.88 : 0.85;
  const baseB = fragmentIndex === 0 ? 0.74 : fragmentIndex === 1 ? 0.93 : 0.95;

  for (let i = 0; i < vCount; i++) {
    colors[i * 3] = baseR;
    colors[i * 3 + 1] = baseG;
    colors[i * 3 + 2] = baseB;
  }
  if (!nailFit || nailFit.stations.length === 0) return colors;

  const hotStations = nailFit.stations.filter(st => st.fragmentIndex === fragmentIndex && st.severity !== 'safe');
  if (hotStations.length === 0) return colors;

  // Limit per-vertex work, retaining the worst station on its owning fragment.
  const step = Math.max(1, Math.ceil(hotStations.length / 36));
  const probes = [];
  for (let i = 0; i < hotStations.length; i += step) probes.push(hotStations[i]);
  if (nailFit.worstStation?.fragmentIndex === fragmentIndex && nailFit.worstStation.severity !== 'safe') probes.push(nailFit.worstStation);

  const radiusInfluence = Math.max(14, nailFit.diameterMm * 1.45);
  const radiusSq = radiusInfluence * radiusInfluence;
  const pos = mesh.positions;

  for (let i = 0; i < vCount; i++) {
    const wp = applyRigid3(transform, [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]]);
    let maxHeat = 0;
    let isBreach = false;
    for (let k = 0; k < probes.length; k++) {
      const st = probes[k];
      const dx = wp[0] - st.closestWallPoint[0];
      const dy = wp[1] - st.closestWallPoint[1];
      const dz = wp[2] - st.closestWallPoint[2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 >= radiusSq) continue;
      const w = 1 - Math.sqrt(d2) / radiusInfluence;
      const weight = w * w * (st.severity === 'breach' ? 1.0 : 0.72);
      if (weight > maxHeat) {
        maxHeat = weight;
        isBreach = st.severity === 'breach';
      }
    }
    if (maxHeat > 0.02) {
      const targetR = isBreach ? 0.96 : 0.98;
      const targetG = isBreach ? 0.19 : 0.73;
      const targetB = isBreach ? 0.25 : 0.16;
      colors[i * 3] = baseR + (targetR - baseR) * maxHeat;
      colors[i * 3 + 1] = baseG + (targetG - baseG) * maxHeat;
      colors[i * 3 + 2] = baseB + (targetB - baseB) * maxHeat;
    }
  }
  return colors;
}

export interface OsteotomyFragmentView {
  readonly id: string;
  readonly mesh: SurgicalTriMesh;
  readonly transform: Rigid3;
}

export interface OsteotomySceneSyncState {
  readonly cuts: readonly OsteotomyCutSpec[];
  readonly selectedCutIndex: number;
  readonly evaluation: OsteotomyPlanEvaluation;
  readonly fragments: readonly OsteotomyFragmentView[];
  readonly ghostMesh: SurgicalTriMesh | null;
  readonly showGhost: boolean;
  readonly endosteumMesh: SurgicalTriMesh | null;
  readonly showCanal: boolean;
  readonly centerline: CanalCenterline | null;
  readonly nail: OsteotomyNailState | null;
  readonly boneOpacity: number;
}

/** Builds synchronized 2D MPR surgical primitives (cut planes, moved bone fragments, IM nail cylinder, breach markers). */
export function buildOsteotomyMprPrimitives(state: OsteotomySceneSyncState, nailAxis = state.nail?.visible ? displayedNailAxis(state.nail) : []): SurgicalPrimitive3D[] {
  const out: SurgicalPrimitive3D[] = [];
  for (let i = 0; i < state.cuts.length; i++) {
    const cut = state.cuts[i];
    const plane = worldCutPlane(cut, state.evaluation.fragmentTransforms[i]);
    out.push({
      id: `ost-cut-${cut.id}`,
      kind: 'plane',
      point: plane.origin,
      normal: plane.normal,
      halfExtentMm: 45,
      color: i === 0 ? '#38bdf8' : '#f59e0b',
      dashed: i === 1,
      label: t('ortho3d.ost.cutLabel', { index: i + 1 }),
    });
  }
  for (let i = 0; i < state.fragments.length; i++) {
    const frag = state.fragments[i];
    out.push({
      id: `ost-frag-${frag.id}`,
      kind: 'mesh',
      positions: frag.mesh.positions,
      indices: frag.mesh.indices,
      transform: frag.transform,
      color: i === 0 ? '#e5dec9' : i === 1 ? '#7dd3fc' : '#93c5fd',
    });
  }
  if (state.nail?.visible) out.push(...nailMprPrimitives(state.nail, nailAxis));
  return out;
}

function makeTriMeshGeometry(mesh: SurgicalTriMesh, colors?: Float32Array): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
  geom.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
  if (colors) geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geom.computeVertexNormals();
  return geom;
}

function applyRigidToObject3D(obj: THREE.Object3D, xf: Rigid3): void {
  obj.position.set(xf.translation[0], xf.translation[1], xf.translation[2]);
  obj.quaternion.set(xf.rotation[0], xf.rotation[1], xf.rotation[2], xf.rotation[3]);
}

export interface OsteotomySceneCallbacks {
  readonly scopeKey: string;
  readonly boneOpacity: number;
  readonly onCutPlaneDragLive?: (cutIndex: number, origin: Vec3, normal: Vec3) => void;
  readonly onCutPlaneCommit?: (cutIndex: number, origin: Vec3, normal: Vec3) => void;
  readonly onHingeAngleDragLive?: (cutIndex: number, coronalDeg: number) => void;
  readonly onHingeAngleCommit?: (cutIndex: number, coronalDeg: number) => void;
  readonly onNailTrajectoryLive?: (entry: Vec3, tip: Vec3) => void;
  readonly onNailTrajectoryCommit?: (entry: Vec3, tip: Vec3) => void;
  readonly onDragCancel?: () => void;
}

interface FragmentRecord {
  readonly meshRef: SurgicalTriMesh;
  readonly threeMesh: THREE.Mesh;
  readonly colors: Float32Array;
  fitStamp: ImNailFitEvaluation | null;
}

/**
 * Imperative 3D SceneLayer managing real cut bone fragments, cortical breach heatmaps, medullary canal
 * centerline, IM nail + locking screws, Poller screw indicator, interactive 3D gizmos, and 2D MPR sync.
 */
export class OsteotomySceneLayer {
  readonly layer: SceneLayer;
  private readonly scopeKey: string;
  private readonly callbacks: OsteotomySceneCallbacks;
  private readonly root = new THREE.Group();
  private readonly fragmentsGroup = new THREE.Group();
  private readonly ghostGroup = new THREE.Group();
  private readonly canal = new OsteotomyCanal();
  private readonly nail = new OsteotomyNail();
  private readonly gizmos: GizmoController;

  private fragmentRecords: FragmentRecord[] = [];
  private ghostMeshRef: SurgicalTriMesh | null = null;
  private state: OsteotomySceneSyncState | null = null;


  constructor(callbacks: OsteotomySceneCallbacks) {
    this.scopeKey = callbacks.scopeKey;
    this.callbacks = callbacks;
    this.gizmos = new GizmoController({
      id: `${OSTEOTOMY_3D_LAYER_ID}-gizmos`,
      onDragLive: ev => this.handleGizmoLive(ev),
      onCommit: ev => this.handleGizmoCommit(ev),
      onCancel: () => {
        if (this.state) this.renderState(this.state);
        this.callbacks.onDragCancel?.();
      },
    });
    this.root.add(this.ghostGroup, this.fragmentsGroup, this.canal.group, this.nail.group, this.gizmos.group);
    this.layer = {
      id: OSTEOTOMY_3D_LAYER_ID,
      group: this.root,
      visible: true,
      boneOpacity: callbacks.boneOpacity,
      onBeforeRender: camera => this.gizmos.layer.onBeforeRender?.(camera),
      labels: () => [...(this.gizmos.layer.labels?.() ?? []), ...this.nail.labels],
      interaction: this.gizmos.layer.interaction,
      dispose: () => this.dispose(),
    };
  }

  abortDrag(): void {
    this.gizmos.cancelDrag();
  }

  sync(next: OsteotomySceneSyncState): void {
    if (this.gizmos.cancelDrag({ silent: true })) this.callbacks.onDragCancel?.();
    this.state = next;
    this.renderState(next);
  }

  private renderState(next: OsteotomySceneSyncState, splitPlanes = next.cuts): void {
    this.layer.boneOpacity = next.boneOpacity;

    const meshesChanged = next.fragments.length !== this.fragmentRecords.length
      || next.fragments.some((f, i) => f.mesh !== this.fragmentRecords[i]?.meshRef);
    const activeFit = next.nail?.visible ? next.nail.fit : null;

    if (meshesChanged) {
      disposeObject3D(this.fragmentsGroup);
      this.fragmentsGroup.remove(...this.fragmentsGroup.children);
      this.fragmentRecords = next.fragments.map((frag, i) => {
        const colors = computeBreachVertexColors(frag.mesh, i, frag.transform, activeFit);
        const geom = makeTriMeshGeometry(frag.mesh, colors);
        const mat = new THREE.MeshStandardMaterial({
          color: 0xffffff,
          vertexColors: true,
          roughness: 0.52,
          metalness: 0.06,
          side: THREE.DoubleSide,
        });
        const threeMesh = new THREE.Mesh(geom, mat);
        threeMesh.frustumCulled = false;
        applyRigidToObject3D(threeMesh, frag.transform);
        this.fragmentsGroup.add(threeMesh);
        return { meshRef: frag.mesh, threeMesh, colors, fitStamp: activeFit };
      });
    } else {
      for (let i = 0; i < next.fragments.length; i++) {
        const rec = this.fragmentRecords[i];
        const frag = next.fragments[i];
        applyRigidToObject3D(rec.threeMesh, frag.transform);
        if (rec.fitStamp !== activeFit) {
          computeBreachVertexColors(frag.mesh, i, frag.transform, activeFit, rec.colors);
          rec.threeMesh.geometry.attributes.color.needsUpdate = true;
          rec.fitStamp = activeFit;
        }
      }
    }

    if (next.ghostMesh !== this.ghostMeshRef) {
      disposeObject3D(this.ghostGroup);
      this.ghostGroup.remove(...this.ghostGroup.children);
      this.ghostMeshRef = next.ghostMesh;
      if (next.ghostMesh && next.ghostMesh.indices.length > 0) {
        const geom = makeTriMeshGeometry(next.ghostMesh);
        const mat = new THREE.MeshStandardMaterial({
          color: 0x94a3b8,
          roughness: 0.7,
          metalness: 0,
          transparent: true,
          opacity: 0.16,
          depthWrite: false,
        });
        const mesh = new THREE.Mesh(geom, mat);
        mesh.frustumCulled = false;
        this.ghostGroup.add(mesh);
      }
    }
    this.ghostGroup.visible = next.showGhost && next.fragments.length > 1;

    this.canal.sync(next.endosteumMesh, next.centerline, splitPlanes, next.evaluation.fragmentTransforms, next.showCanal);
    const axis = next.nail?.visible ? displayedNailAxis(next.nail) : [];
    this.nail.sync(next.nail, axis);
    this.syncGizmos(next, splitPlanes);
    surgicalScene.setLayerPrimitives(this.scopeKey, OSTEOTOMY_MPR_OWNER, buildOsteotomyMprPrimitives(next, axis));
  }

  private syncGizmos(next: OsteotomySceneSyncState, splitPlanes: readonly OsteotomyCutSpec[]): void {
    const specs: GizmoSpec[] = [];
    for (let i = 0; i < next.cuts.length; i++) {
      const cut = next.cuts[i];
      const parent = next.evaluation.fragmentTransforms[i];
      const plane = worldCutPlane(cut, parent);
      const planeSpec: PlaneGizmoSpec = {
        id: `cut-plane-${cut.id}`,
        kind: 'plane',
        origin: plane.origin,
        normal: plane.normal,
        radiusMm: 26,
        color: i === 0 ? COLOR_CUT_1 : COLOR_CUT_2,
        label: t('ortho3d.ost.cutLabel', { index: i + 1 }),
        labelColor: i === 0 ? '#38bdf8' : '#f59e0b',
        interactive: true,
      };
      specs.push(planeSpec);
      const pendingPlane = splitPlanes[i] !== cut;
      if (i === next.selectedCutIndex && (!pendingPlane || cut.wedgeMode === 'neutral')) {
        const { apAxis } = cutPlaneBasis(cut.normal);
        const cutEval = next.evaluation.cuts.at(i);
        const hingeSpec: HingeArcGizmoSpec = {
          id: `cut-hinge-${cut.id}`,
          kind: 'hingeArc',
          pivot: applyRigid3(parent, pendingPlane ? cut.origin : cutEval?.hingePoint ?? cut.origin),
          axis: quatRotateVec3(parent.rotation, apAxis),
          zeroDir: scale3(plane.normal, -1),
          angleDeg: cut.coronalDeg,
          radiusMm: 34,
          color: COLOR_HINGE,
          label: `${cut.coronalDeg >= 0 ? '+' : ''}${cut.coronalDeg.toFixed(1)}°`,
          labelColor: '#4ade80',
          interactive: true,
        };
        specs.push(hingeSpec);
      }
    }
    if (next.nail?.visible) {
      const trajSpec: TrajectoryGizmoSpec = {
        id: 'im-nail-traj',
        kind: 'trajectory',
        start: next.nail.entry,
        end: next.nail.tip,
        radiusMm: 1.6,
        showShaft: false,
        color: 0xe2e8f0,
        interactive: true,
      };
      specs.push(trajSpec);
    }
    this.gizmos.setSpecs(specs);
  }

  private handleGizmoLive(ev: GizmoDragEvent): void {
    const state = this.state;
    if (!state) return;
    const nail = state.nail && { ...state.nail, fit: null };
    if (ev.kind === 'trajectory' && nail) {
      this.renderState({ ...state, nail: { ...nail, entry: ev.start, tip: ev.end } });
      this.callbacks.onNailTrajectoryLive?.(ev.start, ev.end);
    } else if (ev.kind === 'plane') {
      const idx = state.cuts.findIndex(c => ev.id === `cut-plane-${c.id}`);
      if (idx < 0) return;
      const local = worldCutPlane(ev, invertRigid3(state.evaluation.fragmentTransforms[idx]));
      const cuts = state.cuts.map((cut, i) => i === idx ? { ...cut, ...local } : cut);
      // Until the split succeeds, the old fragments and canal still belong to the committed planes.
      this.renderState({ ...state, cuts, nail }, state.cuts);
      this.callbacks.onCutPlaneDragLive?.(idx, local.origin, local.normal);
    } else if (ev.kind === 'hingeArc') {
      const idx = state.cuts.findIndex(c => ev.id === `cut-hinge-${c.id}`);
      if (idx < 0) return;
      const angle = Math.max(-35, Math.min(35, ev.angleDeg));
      const cuts = state.cuts.map((c, i) => i === idx ? { ...c, coronalDeg: angle, directRotation: undefined } : c);
      const evaluation = evaluateOsteotomyPlan(cuts);
      const fragments = state.fragments.map((fragment, i) => ({ ...fragment, transform: evaluation.fragmentTransforms[i] }));
      this.renderState({ ...state, cuts, evaluation, fragments, nail });
      this.callbacks.onHingeAngleDragLive?.(idx, angle);
    }
  }

  private handleGizmoCommit(ev: GizmoDragEvent): void {
    const state = this.state;
    if (!state) return;
    if (ev.kind === 'plane') {
      const idx = state.cuts.findIndex(c => ev.id === `cut-plane-${c.id}`);
      if (idx < 0) return;
      const local = worldCutPlane(ev, invertRigid3(state.evaluation.fragmentTransforms[idx]));
      this.renderState(state);
      this.callbacks.onCutPlaneCommit?.(idx, local.origin, local.normal);
    } else if (ev.kind === 'hingeArc') {
      const idx = state.cuts.findIndex(c => ev.id === `cut-hinge-${c.id}`);
      if (idx >= 0) this.callbacks.onHingeAngleCommit?.(idx, Math.max(-35, Math.min(35, ev.angleDeg)));
    } else if (ev.kind === 'trajectory') {
      this.callbacks.onNailTrajectoryCommit?.(ev.start, ev.end);
    }
  }

  dispose(): void {
    this.gizmos.dispose();
    disposeObject3D(this.fragmentsGroup);
    disposeObject3D(this.ghostGroup);
    this.canal.dispose();
    this.nail.dispose();
    this.fragmentRecords = [];
    surgicalScene.clearLayerPrimitives(this.scopeKey, OSTEOTOMY_MPR_OWNER);
  }
}

/** Orient a plane toward the proximal shaft so the positive split owns the fixed bone. */
export function orientOsteotomyPlaneNormal(
  normal: Vec3, origin: Vec3, centerline: CanalCenterline | null, limbDirection: Vec3 | null,
): Vec3 | null {
  const n = unit3(normal);
  if (!n) return null;
  const proximal = limbDirection ?? [0, 0, 1];
  let tangent = proximal;
  let nearest = Infinity;
  for (const segment of centerline?.segments ?? []) {
    const stations = segment.stations;
    for (let i = 1; i < stations.length; i++) {
      const a = stations[i - 1].point, b = stations[i].point;
      const midpoint: Vec3 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
      const distance = dist3(midpoint, origin);
      if (distance >= nearest) continue;
      const direction = unit3(sub3(b, a));
      if (!direction) continue;
      nearest = distance;
      tangent = dot3(direction, proximal) < 0 ? scale3(direction, -1) : direction;
    }
  }
  const alignment = dot3(n, tangent);
  if (Math.abs(alignment) < 1e-6) return null;
  return alignment > 0 ? n : scale3(n, -1);
}

/** Convenience helper to verify a cut plane still divides a bone before requesting a split. */
export function isPointAbovePlane(p: Vec3, origin: Vec3, normal: Vec3): boolean {
  const n = unit3(normal) ?? [0, 0, 1];
  return dot3(sub3(p, origin), n) >= 0;
}

/** Helper computing the effective cut plane normal in post-op world coordinates for fragment `i`. */
export function worldCutPlane(cut: Pick<OsteotomyCutSpec, 'origin' | 'normal'>, parentTransform: Rigid3): { origin: Vec3; normal: Vec3 } {
  const n = unit3(cut.normal) ?? [0, 0, 1];
  return {
    origin: applyRigid3(parentTransform, cut.origin),
    normal: unit3(quatRotateVec3(parentTransform.rotation, n)) ?? n,
  };
}

/** Exposes computeCutTransform for live drag helpers without duplicating import paths. */
export { computeCutTransform };
