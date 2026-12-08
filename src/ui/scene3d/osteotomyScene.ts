// Imperative 3D SceneLayer for Stage 2 & 3 3D Osteotomy & IM Nail simulation:
// - Displays watertight extracted/split bone fragments (proximal, middle, distal) with O(1) 60 fps SE(3)
//   pose updates and optional translucent pre-op ghost reference
// - Paints a live cortical breach / clearance heatmap onto bone vertices from BVH SDF nail fit results
// - Renders the endosteal canal shell, medullary canal centerline, 3D IM nail shaft with proximal/distal
//   locking screw rings, and Poller blocking-screw marker
// - Hosts interactive 3D plane, hinge-arc, and nail-trajectory gizmos via GizmoController with zero React
//   re-renders per pointer-move frame and publishes synchronized 2D MPR primitives to surgicalSceneStore.
import * as THREE from 'three';
import type { Series, Vec3 } from '../../model';
import { indexToWorld, worldToIndex } from '../../imaging/geometry';
import type { CanalCenterline, MeshCrop, SurgicalTriMesh } from '../../imaging/surgical/meshCodec';
import type { SurgicalPrimitive3D } from '../../imaging/surgical/mprSlice';
import type { Ortho3dLandmarks, Ortho3dSide } from '../../imaging/surgical/ortho3d';
import {
  computeCutTransform, evaluateOsteotomyPlan, type ImNailFitEvaluation, type OsteotomyBone, type OsteotomyCutSpec,
  type OsteotomyPlanEvaluation,
} from '../../imaging/surgical/osteotomy3d';
import { findImNailSpec, sampleImNailAxis } from '../../imaging/surgical/imNails';
import {
  add3, applyRigid3, cross3, dist3, dot3, norm3, projectOntoPlane, quatRotateVec3, RIGID3_IDENTITY, scale3, sub3,
  unit3, type Rigid3,
} from '../../imaging/surgical/se3';
import {
  GizmoController, type GizmoDragEvent, type GizmoSpec, type HingeArcGizmoSpec, type PlaneGizmoSpec,
  type TrajectoryGizmoSpec,
} from '../gizmos3d';
import { disposeObject3D, type SceneLabelAnchor, type SceneLayer } from './sceneLayer';
import { surgicalScene } from './surgicalSceneStore';

export const OSTEOTOMY_3D_LAYER_ID = 'ortho-3d-osteotomy';
export const OSTEOTOMY_MPR_OWNER = 'ortho-3d-osteotomy';

const COLOR_CUT_1 = 0x38bdf8;
const COLOR_CUT_2 = 0xf59e0b;
const COLOR_HINGE = 0x4ade80;
const COLOR_NAIL_SAFE = 0x34d399;
const COLOR_NAIL_TIGHT = 0xfbbf24;
const COLOR_NAIL_BREACH = 0xf43f5e;
const COLOR_CANAL = 0x60a5fa;
const COLOR_POLLER = 0xc084fc;

const Y_AXIS = new THREE.Vector3(0, 1, 0);

/**
 * Computes a smart voxel-index `MeshCrop` isolating the requested `side` and `bone` (`femur` or `tibia`).
 * Uses placed Stage 1 landmarks when available, or automatically isolates the right/left half and upper/lower
 * limb segment on bilateral full-length CT scans so 1-click extraction works even with 0 landmarks placed.
 */
export function computeSmartBoneCrop(
  series: Pick<Series, 'dimensions' | 'origin' | 'spacing' | 'direction'>,
  side: Ortho3dSide,
  bone: OsteotomyBone,
  landmarks: Ortho3dLandmarks,
): MeshCrop {
  const [nx, ny, nz] = series.dimensions;
  const maxIdx: [number, number, number] = [Math.max(0, nx - 1), Math.max(0, ny - 1), Math.max(0, nz - 1)];

  const clampVoxel = (v: Vec3): [number, number, number] => [
    Math.max(0, Math.min(maxIdx[0], Math.round(v[0]))),
    Math.max(0, Math.min(maxIdx[1], Math.round(v[1]))),
    Math.max(0, Math.min(maxIdx[2], Math.round(v[2]))),
  ];

  // 1. Landmark-guided tight crop when the user placed at least 2 landmarks on the selected bone.
  const boneKeys: (keyof Ortho3dLandmarks)[] = bone === 'femur'
    ? ['hipCentre', 'neckBase', 'greaterTrochanter', 'kneeCentre', 'femoralCondyleMedial', 'femoralCondyleLateral', 'trochlearGroove']
    : ['tibialKnee', 'tibialPlateauMedial', 'tibialPlateauLateral', 'tibialTubercle', 'ankleCentre', 'medialMalleolus', 'lateralMalleolus'];
  const pts: Vec3[] = [];
  for (const key of boneKeys) {
    const pt = landmarks[key];
    if (pt) pts.push(pt);
  }
  if (pts.length >= 2) {
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const p of pts) {
      if (p[0] < minX) minX = p[0]; if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1]; if (p[1] > maxY) maxY = p[1];
      if (p[2] < minZ) minZ = p[2]; if (p[2] > maxZ) maxZ = p[2];
    }
    const corners: Vec3[] = [
      [minX - 50, minY - 50, minZ - 25],
      [maxX + 50, maxY + 50, maxZ + 25],
    ];
    const i0 = worldToIndex(series as Series, corners[0]);
    const i1 = worldToIndex(series as Series, corners[1]);
    const min = clampVoxel([Math.min(i0[0], i1[0]), Math.min(i0[1], i1[1]), Math.min(i0[2], i1[2])]);
    const max = clampVoxel([Math.max(i0[0], i1[0]), Math.max(i0[1], i1[1]), Math.max(i0[2], i1[2])]);
    if (max[0] - min[0] >= 4 && max[1] - min[1] >= 4 && max[2] - min[2] >= 4) {
      return { min, max };
    }
  }

  // 2. Automatic bilateral / full-length CT partitioning in patient LPS coordinates (+X Left, +Z Superior).
  const cornerIdx: [number, number, number][] = [
    [0, 0, 0], [maxIdx[0], 0, 0], [0, maxIdx[1], 0], [0, 0, maxIdx[2]],
    [maxIdx[0], maxIdx[1], 0], [maxIdx[0], 0, maxIdx[2]], [0, maxIdx[1], maxIdx[2]], maxIdx,
  ];
  let pMinX = Infinity, pMaxX = -Infinity, pMinY = Infinity, pMaxY = -Infinity, pMinZ = Infinity, pMaxZ = -Infinity;
  for (const ci of cornerIdx) {
    const p = indexToWorld(series as Series, ci);
    if (p[0] < pMinX) pMinX = p[0]; if (p[0] > pMaxX) pMaxX = p[0];
    if (p[1] < pMinY) pMinY = p[1]; if (p[1] > pMaxY) pMaxY = p[1];
    if (p[2] < pMinZ) pMinZ = p[2]; if (p[2] > pMaxZ) pMaxZ = p[2];
  }

  const xSpan = pMaxX - pMinX;
  const zSpan = pMaxZ - pMinZ;
  let targetMinX = pMinX, targetMaxX = pMaxX;
  if (xSpan > 340 && pMinX < -85 && pMaxX > 85) {
    // True bilateral CT (FOV > 340 mm straddling patient midline x = 0 symmetrically):
    // Right leg sits in x < 0, Left leg sits in x > 0. Unilateral single-leg CTs (~250-300 mm FOV) stay uncropped.
    const xMid = Math.abs(0.5 * (pMinX + pMaxX)) < 45 ? 0 : 0.5 * (pMinX + pMaxX);
    if (side === 'R') targetMaxX = xMid + 15;
    else targetMinX = xMid - 15;
  }
  let targetMinZ = pMinZ, targetMaxZ = pMaxZ;
  if (zSpan > 520) {
    // Full lower-limb scan covering hip to ankle: femur sits superiorly, tibia inferiorly.
    const zMid = 0.5 * (pMinZ + pMaxZ);
    if (bone === 'femur') targetMinZ = zMid - 40;
    else targetMaxZ = zMid + 30;
  }

  const targetCorners: Vec3[] = [
    [targetMinX, pMinY, targetMinZ], [targetMaxX, pMinY, targetMinZ],
    [targetMinX, pMaxY, targetMinZ], [targetMaxX, pMaxY, targetMinZ],
    [targetMinX, pMinY, targetMaxZ], [targetMaxX, pMinY, targetMaxZ],
    [targetMinX, pMaxY, targetMaxZ], [targetMaxX, pMaxY, targetMaxZ],
  ];
  let vMin: [number, number, number] = [maxIdx[0], maxIdx[1], maxIdx[2]];
  let vMax: [number, number, number] = [0, 0, 0];
  for (const tc of targetCorners) {
    const vi = clampVoxel(worldToIndex(series as Series, tc));
    vMin = [Math.min(vMin[0], vi[0]), Math.min(vMin[1], vi[1]), Math.min(vMin[2], vi[2])];
    vMax = [Math.max(vMax[0], vi[0]), Math.max(vMax[1], vi[1]), Math.max(vMax[2], vi[2])];
  }
  if (vMax[0] - vMin[0] < 4 || vMax[1] - vMin[1] < 4 || vMax[2] - vMin[2] < 4) {
    return { min: [0, 0, 0], max: maxIdx };
  }
  return { min: vMin, max: vMax };
}

/**
 * Computes per-vertex RGB colors for a bone fragment mesh combining a clean anatomical bone base tone with
 * a proximity-weighted cortical breach / clearance heatmap from the active `ImNailFitEvaluation`.
 */
export function computeBreachVertexColors(
  mesh: SurgicalTriMesh,
  fragmentIndex: number,
  transform: Rigid3,
  nailFit: ImNailFitEvaluation | null,
): Float32Array {
  const vCount = Math.floor(mesh.positions.length / 3);
  const colors = new Float32Array(vCount * 3);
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

  // Filter stations with tight clearance or breach (plus safe stations near the nail) to keep vertex painting O(V) fast.
  const hotStations = nailFit.stations.filter(st => st.severity !== 'safe');
  if (hotStations.length === 0) return colors;

  // Subsample dense hot stations along the nail so per-vertex check stays <= 40 hotspots (~1 ms for 120k verts).
  const step = Math.max(1, Math.ceil(hotStations.length / 36));
  const probes = [];
  for (let i = 0; i < hotStations.length; i += step) probes.push(hotStations[i]);
  if (nailFit.worstStation && nailFit.worstStation.severity !== 'safe') probes.push(nailFit.worstStation);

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
  readonly nail: {
    readonly visible: boolean;
    readonly specId: string;
    readonly diameterMm: number;
    readonly entry: Vec3;
    readonly tip: Vec3;
    readonly fit: ImNailFitEvaluation | null;
  } | null;
  readonly boneOpacity: number;
}

/** Builds synchronized 2D MPR surgical primitives (cut planes, moved bone fragments, IM nail cylinder, breach markers). */
export function buildOsteotomyMprPrimitives(state: OsteotomySceneSyncState): SurgicalPrimitive3D[] {
  const out: SurgicalPrimitive3D[] = [];
  for (let i = 0; i < state.cuts.length; i++) {
    const cut = state.cuts[i];
    out.push({
      id: `ost-cut-${cut.id}`,
      kind: 'plane',
      point: cut.origin,
      normal: cut.normal,
      halfExtentMm: 45,
      color: i === 0 ? '#38bdf8' : '#f59e0b',
      dashed: i === 1,
      label: `Cut ${i + 1}`,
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
  if (state.nail?.visible) {
    const fit = state.nail.fit;
    const color = !fit ? '#34d399' : !fit.feasible ? '#f43f5e' : fit.tightStationCount > 0 ? '#fbbf24' : '#34d399';
    out.push({
      id: 'ost-im-nail',
      kind: 'cylinder',
      a: state.nail.entry,
      b: state.nail.tip,
      radiusMm: state.nail.diameterMm * 0.5,
      color,
      fill: !fit?.feasible ? 'rgba(244,63,94,0.22)' : 'rgba(52,211,153,0.18)',
      label: `IM ${state.nail.diameterMm} mm`,
    });
    if (fit?.worstStation && !fit.feasible) {
      out.push({
        id: 'ost-breach-pt',
        kind: 'point',
        point: fit.worstStation.closestWallPoint,
        color: '#f43f5e',
        radiusMm: 4.5,
        label: `Breach ${fit.maxBreachMm.toFixed(1)} mm`,
      });
    }
    if (fit?.pollerScrew) {
      out.push({
        id: 'ost-poller-pt',
        kind: 'point',
        point: fit.pollerScrew.position,
        color: '#c084fc',
        radiusMm: 3.5,
        label: 'Poller',
      });
    }
  }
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

function createOrientedCylinder(a: Vec3, b: Vec3, radius: number, color: number, opacity = 0.92): THREE.Mesh {
  const geom = new THREE.CylinderGeometry(radius, radius, 1, 24, 1, false);
  const mat = new THREE.MeshStandardMaterial({
    color,
    emissive: color,
    emissiveIntensity: 0.18,
    roughness: 0.28,
    metalness: 0.55,
    transparent: opacity < 1,
    opacity,
  });
  const mesh = new THREE.Mesh(geom, mat);
  positionCylinder(mesh, a, b);
  return mesh;
}

function positionCylinder(mesh: THREE.Mesh, a: Vec3, b: Vec3): void {
  const diff = sub3(b, a);
  const len = Math.max(1e-4, norm3(diff));
  const dir = unit3(diff) ?? [0, 1, 0];
  mesh.position.set((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, (a[2] + b[2]) * 0.5);
  mesh.quaternion.setFromUnitVectors(Y_AXIS, new THREE.Vector3(dir[0], dir[1], dir[2]));
  mesh.scale.set(1, len, 1);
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
}

interface FragmentRecord {
  readonly meshRef: SurgicalTriMesh;
  readonly threeMesh: THREE.Mesh;
  readonly material: THREE.MeshStandardMaterial;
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
  private readonly canalGroup = new THREE.Group();
  private readonly nailGroup = new THREE.Group();
  private readonly gizmos: GizmoController;

  private fragmentRecords: FragmentRecord[] = [];
  private ghostMeshRef: SurgicalTriMesh | null = null;
  private endoMeshRef: SurgicalTriMesh | null = null;
  private centerlineRef: CanalCenterline | null = null;
  private state: OsteotomySceneSyncState | null = null;
  private liveLabels: SceneLabelAnchor[] = [];

  constructor(callbacks: OsteotomySceneCallbacks) {
    this.scopeKey = callbacks.scopeKey;
    this.callbacks = callbacks;
    this.gizmos = new GizmoController({
      id: `${OSTEOTOMY_3D_LAYER_ID}-gizmos`,
      onDragLive: ev => this.handleGizmoLive(ev),
      onCommit: ev => this.handleGizmoCommit(ev),
      onCancel: () => {
        if (this.state) this.applyFragmentTransforms(this.state.evaluation);
      },
    });
    this.root.add(this.ghostGroup, this.fragmentsGroup, this.canalGroup, this.nailGroup, this.gizmos.group);
    this.layer = {
      id: OSTEOTOMY_3D_LAYER_ID,
      group: this.root,
      visible: true,
      boneOpacity: callbacks.boneOpacity,
      onBeforeRender: camera => this.gizmos.layer.onBeforeRender?.(camera),
      labels: () => [...(this.gizmos.layer.labels?.() ?? []), ...this.liveLabels],
      interaction: this.gizmos.layer.interaction,
      dispose: () => this.dispose(),
    };
  }

  abortDrag(): void {
    this.gizmos.cancelDrag({ silent: true });
  }

  sync(next: OsteotomySceneSyncState): void {
    this.state = next;
    this.layer.boneOpacity = next.boneOpacity;

    // 1. Rebuild fragment geometries ONLY when the extracted/split mesh arrays actually change;
    //    otherwise update transforms in O(1) and repaint vertex colors only when nailFit changes!
    const meshesChanged = next.fragments.length !== this.fragmentRecords.length
      || next.fragments.some((f, i) => f.mesh !== this.fragmentRecords[i]?.meshRef);
    const activeFit = next.nail?.visible ? next.nail.fit : null;

    if (meshesChanged) {
      disposeObject3D(this.fragmentsGroup);
      this.fragmentsGroup.children.length = 0;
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
        return { meshRef: frag.mesh, threeMesh, material: mat, fitStamp: activeFit };
      });
    } else {
      for (let i = 0; i < next.fragments.length; i++) {
        const rec = this.fragmentRecords[i];
        const frag = next.fragments[i];
        applyRigidToObject3D(rec.threeMesh, frag.transform);
        if (rec.fitStamp !== activeFit) {
          const colors = computeBreachVertexColors(frag.mesh, i, frag.transform, activeFit);
          rec.threeMesh.geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
          rec.threeMesh.geometry.attributes.color.needsUpdate = true;
          rec.fitStamp = activeFit;
        }
      }
    }

    // 2. Optional translucent pre-op ghost shell so the surgeon can visually compare pre-op vs post-op shift.
    if (next.ghostMesh !== this.ghostMeshRef) {
      disposeObject3D(this.ghostGroup);
      this.ghostGroup.children.length = 0;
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

    // 3. Translucent endosteal canal shell & medullary centerline polyline.
    if (next.endosteumMesh !== this.endoMeshRef || next.centerline !== this.centerlineRef) {
      disposeObject3D(this.canalGroup);
      this.canalGroup.children.length = 0;
      this.endoMeshRef = next.endosteumMesh;
      this.centerlineRef = next.centerline;
      if (next.endosteumMesh && next.endosteumMesh.indices.length > 0) {
        const geom = makeTriMeshGeometry(next.endosteumMesh);
        const mat = new THREE.MeshStandardMaterial({
          color: COLOR_CANAL,
          emissive: COLOR_CANAL,
          emissiveIntensity: 0.12,
          roughness: 0.4,
          metalness: 0.05,
          transparent: true,
          opacity: 0.24,
          depthWrite: false,
        });
        const mesh = new THREE.Mesh(geom, mat);
        mesh.frustumCulled = false;
        this.canalGroup.add(mesh);
      }
      if (next.centerline) {
        for (const seg of next.centerline.segments) {
          if (seg.stations.length < 2) continue;
          const pts = seg.stations.map(st => new THREE.Vector3(st.point[0], st.point[1], st.point[2]));
          const line = new THREE.Line(
            new THREE.BufferGeometry().setFromPoints(pts),
            new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.95 }),
          );
          line.frustumCulled = false;
          this.canalGroup.add(line);
        }
      }
    }
    this.canalGroup.visible = next.showCanal;

    // 4. IM Nail shaft (straight or anterior-bowed segmented tube), locking screw rings & Poller screw marker.
    this.rebuildNailMeshes(next);

    // 5. Interactive 3D gizmos (cut plane(s), active hinge arc, optional nail trajectory handles).
    this.syncGizmos(next);

    // 6. Publish synchronized 2D MPR primitives to surgicalSceneStore.
    surgicalScene.setLayerPrimitives(this.scopeKey, OSTEOTOMY_MPR_OWNER, buildOsteotomyMprPrimitives(next));
  }

  private applyFragmentTransforms(evaluation: OsteotomyPlanEvaluation): void {
    for (let i = 0; i < this.fragmentRecords.length; i++) {
      const xf = evaluation.fragmentTransforms[i] ?? RIGID3_IDENTITY;
      applyRigidToObject3D(this.fragmentRecords[i].threeMesh, xf);
    }
  }

  private rebuildNailMeshes(next: OsteotomySceneSyncState): void {
    disposeObject3D(this.nailGroup);
    this.nailGroup.children.length = 0;
    this.liveLabels = [];
    if (!next.nail?.visible) return;

    const spec = findImNailSpec(next.nail.specId);
    const fit = next.nail.fit;
    const radius = next.nail.diameterMm * 0.5;
    const nailColor = !fit ? COLOR_NAIL_SAFE : !fit.feasible ? COLOR_NAIL_BREACH : fit.tightStationCount > 0 ? COLOR_NAIL_TIGHT : COLOR_NAIL_SAFE;
    const samples = sampleImNailAxis(next.nail.entry, next.nail.tip, spec.anteriorBowRadiusMm ? 24 : 2, spec.anteriorBowRadiusMm);
    for (let i = 0; i < samples.length - 1; i++) {
      const seg = createOrientedCylinder(samples[i].point, samples[i + 1].point, radius, nailColor, 0.94);
      this.nailGroup.add(seg);
    }

    // Proximal & distal interlocking screw cross-bolts for clear surgical realism.
    const nailLen = dist3(next.nail.entry, next.nail.tip);
    const axis = unit3(sub3(next.nail.tip, next.nail.entry));
    if (axis && nailLen > 60) {
      const mlDir = unit3(projectOntoPlane([1, 0, 0], axis)) ?? [1, 0, 0];
      const screwOffsets = [
        ...spec.proximalLockOffsetsMm,
        ...spec.distalLockOffsetsMm.map(d => nailLen - d),
      ];
      for (const s of screwOffsets) {
        if (s <= 5 || s >= nailLen - 5) continue;
        const center = add3(next.nail.entry, scale3(axis, s));
        const halfSpan = radius + 11;
        const screw = createOrientedCylinder(
          sub3(center, scale3(mlDir, halfSpan)),
          add3(center, scale3(mlDir, halfSpan)),
          2.0,
          0xe2e8f0,
          0.9,
        );
        this.nailGroup.add(screw);
      }
    }

    // Worst cortical breach marker + Poller blocking screw marker.
    if (fit?.worstStation && !fit.feasible) {
      const marker = new THREE.Mesh(
        new THREE.SphereGeometry(4.2, 18, 12),
        new THREE.MeshStandardMaterial({ color: COLOR_NAIL_BREACH, emissive: COLOR_NAIL_BREACH, emissiveIntensity: 0.65 }),
      );
      const p = fit.worstStation.closestWallPoint;
      marker.position.set(p[0], p[1], p[2]);
      this.nailGroup.add(marker);
      this.liveLabels.push({
        key: 'ost-breach',
        point: p,
        text: `Breach ${fit.maxBreachMm.toFixed(1)} mm`,
        color: '#f43f5e',
      });
    }
    if (fit?.pollerScrew) {
      const ps = fit.pollerScrew;
      const screwAxis = unit3(cross3(ps.blockSideDir, axis ?? [0, 0, -1])) ?? [0, 1, 0];
      const poller = createOrientedCylinder(
        sub3(ps.position, scale3(screwAxis, 14)),
        add3(ps.position, scale3(screwAxis, 14)),
        2.1,
        COLOR_POLLER,
        0.95,
      );
      this.nailGroup.add(poller);
      this.liveLabels.push({
        key: 'ost-poller',
        point: ps.position,
        text: 'Poller',
        color: '#c084fc',
      });
    }
  }

  private syncGizmos(next: OsteotomySceneSyncState): void {
    const specs: GizmoSpec[] = [];
    for (let i = 0; i < next.cuts.length; i++) {
      const cut = next.cuts[i];
      const planeSpec: PlaneGizmoSpec = {
        id: `cut-plane-${i}`,
        kind: 'plane',
        origin: cut.origin,
        normal: cut.normal,
        radiusMm: 26,
        color: i === 0 ? COLOR_CUT_1 : COLOR_CUT_2,
        label: `Cut ${i + 1}`,
        labelColor: i === 0 ? '#38bdf8' : '#f59e0b',
        interactive: true,
      };
      specs.push(planeSpec);
      if (i === next.selectedCutIndex) {
        const n = unit3(cut.normal) ?? [0, 0, 1];
        const apAxis = unit3(projectOntoPlane([0, 1, 0], n)) ?? [0, 1, 0];
        const cutEval = next.evaluation.cuts.at(i);
        const hingeSpec: HingeArcGizmoSpec = {
          id: `cut-hinge-${i}`,
          kind: 'hingeArc',
          pivot: cutEval ? cutEval.hingePoint : cut.origin,
          axis: apAxis,
          zeroDir: scale3(n, -1),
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
        color: 0xe2e8f0,
        interactive: true,
      };
      specs.push(trajSpec);
    }
    this.gizmos.setSpecs(specs);
  }

  private handleGizmoLive(ev: GizmoDragEvent): void {
    if (!this.state) return;
    if (ev.kind === 'plane' && ev.id.startsWith('cut-plane-')) {
      const idx = Number(ev.id.slice('cut-plane-'.length));
      this.callbacks.onCutPlaneDragLive?.(idx, ev.origin, ev.normal);
      return;
    }
    if (ev.kind === 'hingeArc' && ev.id.startsWith('cut-hinge-')) {
      const idx = Number(ev.id.slice('cut-hinge-'.length));
      const clamped = Math.max(-40, Math.min(40, ev.angleDeg));
      const previewCuts = this.state.cuts.map((c, i) => (i === idx ? { ...c, coronalDeg: clamped, directRotation: undefined } : c));
      const previewEval = evaluateOsteotomyPlan(previewCuts);
      this.applyFragmentTransforms(previewEval);
      this.callbacks.onHingeAngleDragLive?.(idx, clamped);
      return;
    }
    if (ev.kind === 'trajectory' && ev.id === 'im-nail-traj') {
      this.callbacks.onNailTrajectoryLive?.(ev.start, ev.end);
    }
  }

  private handleGizmoCommit(ev: GizmoDragEvent): void {
    if (ev.kind === 'plane' && ev.id.startsWith('cut-plane-')) {
      const idx = Number(ev.id.slice('cut-plane-'.length));
      this.callbacks.onCutPlaneCommit?.(idx, ev.origin, ev.normal);
      return;
    }
    if (ev.kind === 'hingeArc' && ev.id.startsWith('cut-hinge-')) {
      const idx = Number(ev.id.slice('cut-hinge-'.length));
      const clamped = Math.max(-40, Math.min(40, ev.angleDeg));
      this.callbacks.onHingeAngleCommit?.(idx, clamped);
      return;
    }
    if (ev.kind === 'trajectory' && ev.id === 'im-nail-traj') {
      this.callbacks.onNailTrajectoryCommit?.(ev.start, ev.end);
    }
  }

  dispose(): void {
    this.gizmos.dispose();
    disposeObject3D(this.fragmentsGroup);
    disposeObject3D(this.ghostGroup);
    disposeObject3D(this.canalGroup);
    disposeObject3D(this.nailGroup);
    this.fragmentRecords = [];
    surgicalScene.clearLayerPrimitives(this.scopeKey, OSTEOTOMY_MPR_OWNER);
  }
}

/** Convenience helper to verify a cut plane still divides a bone before requesting a split. */
export function isPointAbovePlane(p: Vec3, origin: Vec3, normal: Vec3): boolean {
  const n = unit3(normal) ?? [0, 0, 1];
  return dot3(sub3(p, origin), n) >= 0;
}

/** Helper computing the effective cut plane normal in post-op world coordinates for fragment `i`. */
export function worldCutPlane(cut: OsteotomyCutSpec, parentTransform: Rigid3): { origin: Vec3; normal: Vec3 } {
  const n = unit3(cut.normal) ?? [0, 0, 1];
  return {
    origin: applyRigid3(parentTransform, cut.origin),
    normal: unit3(quatRotateVec3(parentTransform.rotation, n)) ?? n,
  };
}

/** Exposes computeCutTransform for live drag helpers without duplicating import paths. */
export { computeCutTransform };
