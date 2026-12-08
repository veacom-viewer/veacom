// Reusable, domain-agnostic 3D surgical gizmo kit for VolumeView SceneLayers:
// - `point`: surface-snapping or view-plane 3D landmark handle
// - `plane`: cutting or anatomical reference plane with normal slide and tilt handles
// - `hingeArc`: 3D rotational angle arc with exact hinge-plane angular drag
// - `trajectory`: oriented 3D cylinder / axis / implant shaft with draggable endpoints
//
// Designed for 60 fps imperative Three.js updates during pointer drags with zero React re-renders per frame and
// deterministic GPU disposal.
import * as THREE from 'three';
import type { Vec3 } from '../model';
import {
  add3, dist3, dot3, norm3, projectedSignedAngle, projectOntoPlane, quatFromAxisAngle, quatRotateVec3,
  scale3, sub3, unit3,
} from '../imaging/surgical/se3';
import {
  disposeObject3D, type SceneHoverResult, type SceneLabelAnchor, type SceneLayer, type ScenePointerContext,
  type ScenePointerHandler, type ScenePointerRay,
} from './scene3d/sceneLayer';

const ARC_SEGMENTS = 36;
const RING_SEGMENTS = 48;
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const Z_AXIS = new THREE.Vector3(0, 0, 1);

export interface PointGizmoSpec {
  readonly id: string;
  readonly kind: 'point';
  readonly position: Vec3;
  readonly radiusMm?: number;
  readonly color: number;
  readonly label?: string;
  readonly labelColor?: string;
  readonly snapToSurface?: boolean;
  readonly interactive?: boolean;
  readonly selected?: boolean;
}

export interface PlaneGizmoSpec {
  readonly id: string;
  readonly kind: 'plane';
  readonly origin: Vec3;
  readonly normal: Vec3;
  readonly radiusMm: number;
  readonly color: number;
  readonly label?: string;
  readonly labelColor?: string;
  readonly interactive?: boolean;
}

export interface HingeArcGizmoSpec {
  readonly id: string;
  readonly kind: 'hingeArc';
  readonly pivot: Vec3;
  readonly axis: Vec3;
  readonly zeroDir: Vec3;
  readonly angleDeg: number;
  readonly radiusMm: number;
  readonly color: number;
  readonly label?: string;
  readonly labelColor?: string;
  readonly interactive?: boolean;
}

export interface TrajectoryGizmoSpec {
  readonly id: string;
  readonly kind: 'trajectory';
  readonly start: Vec3;
  readonly end: Vec3;
  readonly radiusMm: number;
  readonly color: number;
  readonly label?: string;
  readonly labelColor?: string;
  readonly snapEndpoints?: boolean;
  readonly showShaft?: boolean;
  readonly interactive?: boolean;
}

export type GizmoSpec = PointGizmoSpec | PlaneGizmoSpec | HingeArcGizmoSpec | TrajectoryGizmoSpec;

export type GizmoDragEvent =
  | { readonly id: string; readonly kind: 'point'; readonly position: Vec3; readonly snapped: boolean }
  | { readonly id: string; readonly kind: 'plane'; readonly origin: Vec3; readonly normal: Vec3; readonly part: 'center' | 'normal' }
  | { readonly id: string; readonly kind: 'hingeArc'; readonly angleDeg: number; readonly tip: Vec3 }
  | { readonly id: string; readonly kind: 'trajectory'; readonly start: Vec3; readonly end: Vec3; readonly part: 'start' | 'end' };

/** Exact intersection of a 3D ray with a plane `(planeOrigin, planeNormal)`, or null if parallel or behind the ray. */
export function intersectRayPlane(ray: ScenePointerRay, planeOrigin: Vec3, planeNormal: Vec3): Vec3 | null {
  const n = unit3(planeNormal);
  if (!n) return null;
  const denom = dot3(ray.direction, n);
  if (Math.abs(denom) < 1e-9) return null;
  const t = dot3(sub3(planeOrigin, ray.origin), n) / denom;
  if (!(t > 0) || !Number.isFinite(t)) return null;
  return add3(ray.origin, scale3(ray.direction, t));
}

/**
 * Closest point on infinite 3D line `L(s) = lineOrigin + s * unit(lineDir)` to a ray `ray`.
 * Used for 1-DOF constrained translation along a cutting plane normal or anatomical axis.
 */
export function closestPointOnLineToRay(
  ray: ScenePointerRay,
  lineOrigin: Vec3,
  lineDir: Vec3,
): { s: number; point: Vec3; distance: number } | null {
  const u = unit3(ray.direction);
  const v = unit3(lineDir);
  if (!u || !v) return null;
  const w0 = sub3(ray.origin, lineOrigin);
  const b = dot3(u, v);
  const denom = 1 - b * b;
  if (denom < 1e-9) return null;
  const d = dot3(u, w0);
  const e = dot3(v, w0);
  const t = (b * e - d) / denom;
  const s = (e - b * d) / denom;
  if (!(t > 0) || !Number.isFinite(s)) return null;
  const pRay = add3(ray.origin, scale3(u, t));
  const pLine = add3(lineOrigin, scale3(v, s));
  return { s, point: pLine, distance: dist3(pRay, pLine) };
}

/** Perpendicular distance from a 3D point to the forward half-ray `ray(t >= 0)`. */
export function distanceRayToPoint(ray: ScenePointerRay, point: Vec3): { t: number; distance: number } {
  const u = unit3(ray.direction);
  if (!u) return { t: 0, distance: Infinity };
  const w = sub3(point, ray.origin);
  const t = Math.max(0, dot3(w, u));
  const closest = add3(ray.origin, scale3(u, t));
  return { t, distance: dist3(point, closest) };
}

/** Converts a comfortable pixel pick tolerance at a 3D point's camera depth into patient millimetres. */
export function pickRadiusAt(point: Vec3, ctx: ScenePointerContext, pixelRadius = 14, minMm = 2.5): number {
  const depth = Math.max(1, dot3(sub3(point, ctx.cameraPosition), ctx.cameraForward));
  const mmPerPx = (2 * depth * Math.tan((ctx.fovDeg * Math.PI / 180) / 2)) / Math.max(1, ctx.viewportHeight);
  return Math.max(minMm, mmPerPx * pixelRadius);
}

function hingeTipPosition(spec: HingeArcGizmoSpec): Vec3 {
  const axis = unit3(spec.axis) ?? [0, 0, 1];
  const zero = unit3(projectOntoPlane(spec.zeroDir, axis)) ?? [1, 0, 0];
  const rotated = quatRotateVec3(quatFromAxisAngle(axis, spec.angleDeg), zero);
  return add3(spec.pivot, scale3(rotated, spec.radiusMm));
}

function planeNormalTipPosition(spec: PlaneGizmoSpec): Vec3 {
  const normal = unit3(spec.normal) ?? [0, 0, 1];
  return add3(spec.origin, scale3(normal, spec.radiusMm * 0.75));
}

interface HandleTarget {
  readonly id: string;
  readonly kind: GizmoSpec['kind'];
  readonly part: 'point' | 'center' | 'normal' | 'tip' | 'start' | 'end';
  readonly position: Vec3;
  readonly radiusMm: number;
}

interface PointNode {
  kind: 'point';
  spec: PointGizmoSpec;
  group: THREE.Group;
  sphere: THREE.Mesh;
  ring: THREE.LineLoop;
  material: THREE.MeshStandardMaterial;
  ringMaterial: THREE.LineBasicMaterial;
}

interface PlaneNode {
  kind: 'plane';
  spec: PlaneGizmoSpec;
  group: THREE.Group;
  diskGroup: THREE.Group;
  disk: THREE.Mesh;
  border: THREE.LineLoop;
  normalLine: THREE.Line;
  centerHandle: THREE.Mesh;
  tipHandle: THREE.Mesh;
  centerMat: THREE.MeshStandardMaterial;
  tipMat: THREE.MeshStandardMaterial;
}

interface HingeArcNode {
  kind: 'hingeArc';
  spec: HingeArcGizmoSpec;
  group: THREE.Group;
  arcLine: THREE.Line;
  arcPositions: Float32Array;
  zeroLine: THREE.Line;
  zeroPositions: Float32Array;
  axisLine: THREE.Line;
  axisPositions: Float32Array;
  tipHandle: THREE.Mesh;
  tipMat: THREE.MeshStandardMaterial;
}

interface TrajectoryNode {
  kind: 'trajectory';
  spec: TrajectoryGizmoSpec;
  group: THREE.Group;
  shaft: THREE.Mesh;
  startHandle: THREE.Mesh;
  endHandle: THREE.Mesh;
  shaftMat: THREE.MeshStandardMaterial;
  startMat: THREE.MeshStandardMaterial;
  endMat: THREE.MeshStandardMaterial;
}

type GizmoNode = PointNode | PlaneNode | HingeArcNode | TrajectoryNode;

function unitCirclePoints(segments: number): THREE.Vector3[] {
  const pts: THREE.Vector3[] = [];
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    pts.push(new THREE.Vector3(Math.cos(a), Math.sin(a), 0));
  }
  return pts;
}

function createPointNode(spec: PointGizmoSpec): PointNode {
  const group = new THREE.Group();
  const material = new THREE.MeshStandardMaterial({
    color: spec.color,
    emissive: spec.color,
    emissiveIntensity: spec.selected ? 0.55 : 0.22,
    roughness: 0.35,
    metalness: 0.1,
  });
  const sphere = new THREE.Mesh(new THREE.SphereGeometry(1, 20, 14), material);
  const ringMaterial = new THREE.LineBasicMaterial({ color: spec.color, transparent: true, opacity: 0.85 });
  const ring = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(unitCirclePoints(28)), ringMaterial);
  ring.frustumCulled = false;
  group.add(sphere, ring);
  const node: PointNode = { kind: 'point', spec, group, sphere, ring, material, ringMaterial };
  syncPointNode(node, spec, false, false);
  return node;
}

function syncPointNode(node: PointNode, spec: PointGizmoSpec, hovered: boolean, active: boolean): void {
  const colorChanged = node.spec.color !== spec.color;
  node.spec = spec;
  const r = spec.radiusMm ?? 3.6;
  const boost = active ? 1.35 : hovered ? 1.2 : spec.selected ? 1.15 : 1.0;
  node.group.position.set(spec.position[0], spec.position[1], spec.position[2]);
  node.sphere.scale.setScalar(r * boost);
  node.ring.scale.setScalar(r * boost * 1.55);
  if (colorChanged) {
    node.material.color = new THREE.Color(spec.color);
    node.material.emissive = new THREE.Color(spec.color);
    node.ringMaterial.color = new THREE.Color(spec.color);
  }
  node.material.emissiveIntensity = active ? 0.8 : hovered || spec.selected ? 0.55 : 0.22;
  node.ring.visible = hovered || active || Boolean(spec.selected);
}

function createPlaneNode(spec: PlaneGizmoSpec): PlaneNode {
  const group = new THREE.Group();
  const diskGroup = new THREE.Group();
  const diskMat = new THREE.MeshBasicMaterial({
    color: spec.color,
    transparent: true,
    opacity: 0.18,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const disk = new THREE.Mesh(new THREE.CircleGeometry(1, RING_SEGMENTS), diskMat);
  const border = new THREE.LineLoop(
    new THREE.BufferGeometry().setFromPoints(unitCirclePoints(RING_SEGMENTS)),
    new THREE.LineBasicMaterial({ color: spec.color, transparent: true, opacity: 0.9 }),
  );
  diskGroup.add(disk, border);

  const normalGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, 1)]);
  const normalLine = new THREE.Line(normalGeo, new THREE.LineBasicMaterial({ color: spec.color }));
  const centerMat = new THREE.MeshStandardMaterial({ color: spec.color, emissive: spec.color, emissiveIntensity: 0.25, roughness: 0.35 });
  const tipMat = new THREE.MeshStandardMaterial({ color: spec.color, emissive: spec.color, emissiveIntensity: 0.35, roughness: 0.3 });
  const centerHandle = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), centerMat);
  const tipHandle = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), tipMat);
  group.add(diskGroup, normalLine, centerHandle, tipHandle);
  const node: PlaneNode = { kind: 'plane', spec, group, diskGroup, disk, border, normalLine, centerHandle, tipHandle, centerMat, tipMat };
  syncPlaneNode(node, spec, null, null);
  return node;
}

function syncPlaneNode(node: PlaneNode, spec: PlaneGizmoSpec, hoverPart: string | null, activePart: string | null): void {
  node.spec = spec;
  const n = unit3(spec.normal) ?? [0, 0, 1];
  const nVec = new THREE.Vector3(n[0], n[1], n[2]);
  node.group.position.set(spec.origin[0], spec.origin[1], spec.origin[2]);
  node.diskGroup.quaternion.setFromUnitVectors(Z_AXIS, nVec);
  node.diskGroup.scale.setScalar(spec.radiusMm);

  const tipLen = spec.radiusMm * 0.75;
  node.normalLine.quaternion.setFromUnitVectors(Z_AXIS, nVec);
  node.normalLine.scale.set(1, 1, tipLen);

  const showHandles = spec.interactive !== false;
  node.centerHandle.visible = showHandles;
  node.tipHandle.visible = showHandles;
  const handleR = Math.max(2.6, spec.radiusMm * 0.08);
  const cBoost = activePart === 'center' ? 1.35 : hoverPart === 'center' ? 1.2 : 1.0;
  const tBoost = activePart === 'normal' ? 1.35 : hoverPart === 'normal' ? 1.2 : 1.0;
  node.centerHandle.scale.setScalar(handleR * cBoost);
  node.tipHandle.position.copy(nVec).multiplyScalar(tipLen);
  node.tipHandle.scale.setScalar(handleR * tBoost);
  node.centerMat.emissiveIntensity = activePart === 'center' ? 0.8 : hoverPart === 'center' ? 0.55 : 0.25;
  node.tipMat.emissiveIntensity = activePart === 'normal' ? 0.8 : hoverPart === 'normal' ? 0.55 : 0.35;
}

function createHingeArcNode(spec: HingeArcGizmoSpec): HingeArcNode {
  const group = new THREE.Group();
  const arcPositions = new Float32Array((ARC_SEGMENTS + 1) * 3);
  const arcGeo = new THREE.BufferGeometry();
  arcGeo.setAttribute('position', new THREE.BufferAttribute(arcPositions, 3));
  const arcLine = new THREE.Line(arcGeo, new THREE.LineBasicMaterial({ color: spec.color }));
  arcLine.frustumCulled = false;

  const zeroPositions = new Float32Array(2 * 3);
  const zeroGeo = new THREE.BufferGeometry();
  zeroGeo.setAttribute('position', new THREE.BufferAttribute(zeroPositions, 3));
  const zeroLine = new THREE.Line(zeroGeo, new THREE.LineBasicMaterial({ color: spec.color, transparent: true, opacity: 0.55 }));
  zeroLine.frustumCulled = false;

  const axisPositions = new Float32Array(2 * 3);
  const axisGeo = new THREE.BufferGeometry();
  axisGeo.setAttribute('position', new THREE.BufferAttribute(axisPositions, 3));
  const axisLine = new THREE.Line(axisGeo, new THREE.LineBasicMaterial({ color: spec.color, transparent: true, opacity: 0.45 }));
  axisLine.frustumCulled = false;

  const tipMat = new THREE.MeshStandardMaterial({ color: spec.color, emissive: spec.color, emissiveIntensity: 0.3, roughness: 0.35 });
  const tipHandle = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), tipMat);
  group.add(arcLine, zeroLine, axisLine, tipHandle);
  const node: HingeArcNode = { kind: 'hingeArc', spec, group, arcLine, arcPositions, zeroLine, zeroPositions, axisLine, axisPositions, tipHandle, tipMat };
  syncHingeArcNode(node, spec, false, false);
  return node;
}

function syncHingeArcNode(node: HingeArcNode, spec: HingeArcGizmoSpec, hovered: boolean, active: boolean): void {
  node.spec = spec;
  const axis = unit3(spec.axis) ?? [0, 0, 1];
  const zero = unit3(projectOntoPlane(spec.zeroDir, axis)) ?? [1, 0, 0];
  const r = spec.radiusMm;

  for (let i = 0; i <= ARC_SEGMENTS; i++) {
    const frac = i / ARC_SEGMENTS;
    const dir = quatRotateVec3(quatFromAxisAngle(axis, spec.angleDeg * frac), zero);
    const p = add3(spec.pivot, scale3(dir, r));
    node.arcPositions[i * 3] = p[0];
    node.arcPositions[i * 3 + 1] = p[1];
    node.arcPositions[i * 3 + 2] = p[2];
  }
  node.arcLine.geometry.attributes.position.needsUpdate = true;

  const zEnd = add3(spec.pivot, scale3(zero, r));
  node.zeroPositions[0] = spec.pivot[0]; node.zeroPositions[1] = spec.pivot[1]; node.zeroPositions[2] = spec.pivot[2];
  node.zeroPositions[3] = zEnd[0]; node.zeroPositions[4] = zEnd[1]; node.zeroPositions[5] = zEnd[2];
  node.zeroLine.geometry.attributes.position.needsUpdate = true;

  const halfAx = r * 0.45;
  const a0 = add3(spec.pivot, scale3(axis, -halfAx));
  const a1 = add3(spec.pivot, scale3(axis, halfAx));
  node.axisPositions[0] = a0[0]; node.axisPositions[1] = a0[1]; node.axisPositions[2] = a0[2];
  node.axisPositions[3] = a1[0]; node.axisPositions[4] = a1[1]; node.axisPositions[5] = a1[2];
  node.axisLine.geometry.attributes.position.needsUpdate = true;

  const tip = hingeTipPosition(spec);
  node.tipHandle.visible = spec.interactive !== false;
  const handleR = Math.max(2.4, r * 0.085);
  node.tipHandle.position.set(tip[0], tip[1], tip[2]);
  node.tipHandle.scale.setScalar(handleR * (active ? 1.35 : hovered ? 1.2 : 1.0));
  node.tipMat.emissiveIntensity = active ? 0.8 : hovered ? 0.55 : 0.3;
}

function createTrajectoryNode(spec: TrajectoryGizmoSpec): TrajectoryNode {
  const group = new THREE.Group();
  const shaftMat = new THREE.MeshStandardMaterial({ color: spec.color, emissive: spec.color, emissiveIntensity: 0.18, roughness: 0.35, metalness: 0.2 });
  const shaft = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 16, 1, false), shaftMat);
  const startMat = new THREE.MeshStandardMaterial({ color: spec.color, emissive: spec.color, emissiveIntensity: 0.3, roughness: 0.3 });
  const endMat = new THREE.MeshStandardMaterial({ color: spec.color, emissive: spec.color, emissiveIntensity: 0.3, roughness: 0.3 });
  const startHandle = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), startMat);
  const endHandle = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), endMat);
  group.add(shaft, startHandle, endHandle);
  const node: TrajectoryNode = { kind: 'trajectory', spec, group, shaft, startHandle, endHandle, shaftMat, startMat, endMat };
  syncTrajectoryNode(node, spec, null, null);
  return node;
}

function syncTrajectoryNode(node: TrajectoryNode, spec: TrajectoryGizmoSpec, hoverPart: string | null, activePart: string | null): void {
  node.spec = spec;
  const delta = sub3(spec.end, spec.start);
  const len = norm3(delta);
  const mid = scale3(add3(spec.start, spec.end), 0.5);
  node.shaft.visible = spec.showShaft !== false && len > 1e-6;
  if (node.shaft.visible) {
    const dir = new THREE.Vector3(delta[0] / len, delta[1] / len, delta[2] / len);
    node.shaft.position.set(mid[0], mid[1], mid[2]);
    node.shaft.quaternion.setFromUnitVectors(Y_AXIS, dir);
    node.shaft.scale.set(spec.radiusMm, len, spec.radiusMm);
  }
  const showHandles = spec.interactive !== false;
  node.startHandle.visible = showHandles;
  node.endHandle.visible = showHandles;
  const handleR = Math.max(2.6, spec.radiusMm * 1.6);
  node.startHandle.position.set(spec.start[0], spec.start[1], spec.start[2]);
  node.startHandle.scale.setScalar(handleR * (activePart === 'start' ? 1.35 : hoverPart === 'start' ? 1.2 : 1.0));
  node.endHandle.position.set(spec.end[0], spec.end[1], spec.end[2]);
  node.endHandle.scale.setScalar(handleR * (activePart === 'end' ? 1.35 : hoverPart === 'end' ? 1.2 : 1.0));
  node.startMat.emissiveIntensity = activePart === 'start' ? 0.8 : hoverPart === 'start' ? 0.55 : 0.3;
  node.endMat.emissiveIntensity = activePart === 'end' ? 0.8 : hoverPart === 'end' ? 0.55 : 0.3;
}

interface ActiveDrag {
  readonly id: string;
  readonly kind: GizmoSpec['kind'];
  readonly part: HandleTarget['part'];
  readonly pointerId: number;
  readonly initialSpec: GizmoSpec;
  readonly startRayOrigin: Vec3;
  readonly planeNormal: Vec3;
  readonly startPlaneS: number;
  readonly startOrigin: Vec3;
  moved: boolean;
  lastEvent: GizmoDragEvent | null;
}

export interface GizmoControllerOptions {
  readonly id?: string;
  readonly boneOpacity?: number;
  readonly onDragStart?: (id: string) => void;
  readonly onDragLive?: (event: GizmoDragEvent) => void;
  readonly onCommit?: (event: GizmoDragEvent) => void;
  readonly onCancel?: (id: string) => void;
  /** Optional fallback handler invoked when a left click misses all handles (e.g. placing the next landmark). */
  readonly onBackgroundClick?: (ctx: ScenePointerContext, event: PointerEvent) => boolean;
}

/**
 * Imperative 3D gizmo manager mounted as a VolumeView `SceneLayer`. Handles hit-testing, 60 fps in-place Three.js
 * drag updates (zero React re-renders per pointer-move frame), hover highlights, and leak-free GPU disposal.
 */
export class GizmoController {
  readonly group = new THREE.Group();
  readonly layer: SceneLayer;
  private readonly nodes = new Map<string, GizmoNode>();
  private readonly options: GizmoControllerOptions;
  private hovered: { id: string; part: HandleTarget['part'] } | null = null;
  private drag: ActiveDrag | null = null;
  private disposed = false;

  constructor(options: GizmoControllerOptions = {}) {
    this.options = options;
    const interaction: ScenePointerHandler = {
      onPointerDown: (ctx, event) => this.handlePointerDown(ctx, event),
      onPointerMove: (ctx, event) => this.handlePointerMove(ctx, event),
      onPointerUp: (ctx, event) => this.handlePointerUp(ctx, event),
      onPointerCancel: (ctx, event) => this.handlePointerCancel(ctx, event),
      onPointerClick: (ctx, event) => this.handlePointerClick(ctx, event),
      onPointerHover: ctx => this.handlePointerHover(ctx),
    };
    this.layer = {
      id: options.id ?? 'gizmos-3d',
      group: this.group,
      visible: true,
      boneOpacity: options.boneOpacity,
      onBeforeRender: camera => this.orientBillboards(camera),
      labels: () => this.collectLabels(),
      interaction,
      dispose: () => this.dispose(),
    };
  }

  /** Reconciles the displayed gizmo set, reusing existing GPU meshes in place when id and kind match. */
  setSpecs(specs: readonly GizmoSpec[]): void {
    if (this.disposed) return;
    const nextIds = new Set(specs.map(s => s.id));
    if (this.drag && !nextIds.has(this.drag.id)) {
      // Silently drop an active drag if its handle was removed so pointerup/pointercancel cannot resurrect it.
      this.drag = null;
      this.hovered = null;
    }
    for (const [id, node] of this.nodes) {
      if (!nextIds.has(id)) {
        this.group.remove(node.group);
        disposeObject3D(node.group);
        this.nodes.delete(id);
      }
    }
    for (const spec of specs) this.upsertSpec(spec);
  }

  /** Updates a single gizmo imperatively in place (used during 60 fps drag). */
  upsertSpec(spec: GizmoSpec): void {
    if (this.disposed) return;
    const existing = this.nodes.get(spec.id);
    if (existing && existing.kind === spec.kind) {
      this.syncNode(existing, spec);
      return;
    }
    if (existing) {
      this.group.remove(existing.group);
      disposeObject3D(existing.group);
      this.nodes.delete(spec.id);
    }
    const created = this.createNode(spec);
    this.nodes.set(spec.id, created);
    this.group.add(created.group);
  }

  getSpec(id: string): GizmoSpec | undefined {
    return this.nodes.get(id)?.spec;
  }

  get isDragging(): boolean {
    return this.drag !== null;
  }

  private createNode(spec: GizmoSpec): GizmoNode {
    switch (spec.kind) {
      case 'point': return createPointNode(spec);
      case 'plane': return createPlaneNode(spec);
      case 'hingeArc': return createHingeArcNode(spec);
      case 'trajectory': return createTrajectoryNode(spec);
    }
  }

  private syncNode(node: GizmoNode, spec: GizmoSpec): void {
    const hoverPart = this.hovered?.id === spec.id ? this.hovered.part : null;
    const activePart = this.drag?.id === spec.id ? this.drag.part : null;
    if (node.kind === 'point' && spec.kind === 'point') {
      syncPointNode(node, spec, hoverPart !== null, activePart !== null);
    } else if (node.kind === 'plane' && spec.kind === 'plane') {
      syncPlaneNode(node, spec, hoverPart, activePart);
    } else if (node.kind === 'hingeArc' && spec.kind === 'hingeArc') {
      syncHingeArcNode(node, spec, hoverPart !== null, activePart !== null);
    } else if (node.kind === 'trajectory' && spec.kind === 'trajectory') {
      syncTrajectoryNode(node, spec, hoverPart, activePart);
    }
  }

  private orientBillboards(camera: THREE.PerspectiveCamera): void {
    for (const node of this.nodes.values()) {
      if (node.kind === 'point' && node.ring.visible) {
        node.ring.quaternion.copy(camera.quaternion);
      }
    }
  }

  private collectLabels(): SceneLabelAnchor[] {
    const anchors: SceneLabelAnchor[] = [];
    for (const node of this.nodes.values()) {
      const spec = node.spec;
      if (!spec.label) continue;
      const point: Vec3 = spec.kind === 'point' ? spec.position
        : spec.kind === 'plane' ? spec.origin
        : spec.kind === 'hingeArc' ? hingeTipPosition(spec)
        : scale3(add3(spec.start, spec.end), 0.5);
      anchors.push({ key: spec.id, point, text: spec.label, color: spec.labelColor });
    }
    return anchors;
  }

  private enumerateTargets(): HandleTarget[] {
    const targets: HandleTarget[] = [];
    for (const node of this.nodes.values()) {
      const spec = node.spec;
      if (spec.interactive === false) continue;
      if (spec.kind === 'point') {
        targets.push({ id: spec.id, kind: 'point', part: 'point', position: spec.position, radiusMm: spec.radiusMm ?? 3.6 });
      } else if (spec.kind === 'plane') {
        const r = Math.max(2.6, spec.radiusMm * 0.08);
        targets.push({ id: spec.id, kind: 'plane', part: 'normal', position: planeNormalTipPosition(spec), radiusMm: r });
        targets.push({ id: spec.id, kind: 'plane', part: 'center', position: spec.origin, radiusMm: r });
      } else if (spec.kind === 'hingeArc') {
        targets.push({ id: spec.id, kind: 'hingeArc', part: 'tip', position: hingeTipPosition(spec), radiusMm: Math.max(2.4, spec.radiusMm * 0.085) });
      } else {
        const r = Math.max(2.6, spec.radiusMm * 1.6);
        targets.push({ id: spec.id, kind: 'trajectory', part: 'start', position: spec.start, radiusMm: r });
        targets.push({ id: spec.id, kind: 'trajectory', part: 'end', position: spec.end, radiusMm: r });
      }
    }
    return targets;
  }

  /** Finds the closest interactive gizmo handle within camera-scaled pick radius of the ray. */
  hitTest(ctx: ScenePointerContext): HandleTarget | null {
    let best: { target: HandleTarget; score: number } | null = null;
    for (const target of this.enumerateTargets()) {
      const { t, distance } = distanceRayToPoint(ctx.ray, target.position);
      if (t <= 0) continue;
      const limit = Math.max(target.radiusMm * 1.8, pickRadiusAt(target.position, ctx));
      if (distance <= limit) {
        // Prefer handles closer to the ray and nearer to the camera.
        const score = distance / limit + t * 1e-5;
        if (!best || score < best.score) best = { target, score };
      }
    }
    return best?.target ?? null;
  }

  handlePointerHover(ctx: ScenePointerContext): SceneHoverResult | null {
    if (this.drag) return { cursor: 'grabbing', redraw: false };
    const hit = this.hitTest(ctx);
    const prev = this.hovered;
    const next = hit ? { id: hit.id, part: hit.part } : null;
    if (prev?.id === next?.id && prev?.part === next?.part) {
      return next ? { cursor: 'grab', redraw: false } : null;
    }
    this.hovered = next;
    if (prev) {
      const oldNode = this.nodes.get(prev.id);
      if (oldNode) this.syncNode(oldNode, oldNode.spec);
    }
    if (next) {
      const newNode = this.nodes.get(next.id);
      if (newNode) this.syncNode(newNode, newNode.spec);
    }
    return { cursor: next ? 'grab' : null, redraw: true };
  }

  handlePointerDown(ctx: ScenePointerContext, event: PointerEvent): boolean {
    if (event.button !== 0 || event.shiftKey || this.drag) return false;
    const hit = this.hitTest(ctx);
    // Never claim background presses on pointerDown so orbit drags starting on bone never place a landmark.
    if (!hit) return false;
    const node = this.nodes.get(hit.id);
    if (!node) return false;
    let startPlaneS = 0;
    let startOrigin = hit.position;
    if (node.kind === 'plane' && hit.part === 'center') {
      const lineHit = closestPointOnLineToRay(ctx.ray, node.spec.origin, node.spec.normal);
      startPlaneS = lineHit?.s ?? 0;
      startOrigin = node.spec.origin;
    }
    this.drag = {
      id: hit.id,
      kind: hit.kind,
      part: hit.part,
      pointerId: event.pointerId,
      initialSpec: node.spec,
      startRayOrigin: ctx.ray.origin,
      planeNormal: ctx.cameraForward,
      startPlaneS,
      startOrigin,
      moved: false,
      lastEvent: null,
    };
    this.hovered = { id: hit.id, part: hit.part };
    this.syncNode(node, node.spec);
    this.options.onDragStart?.(hit.id);
    return true;
  }

  handlePointerClick(ctx: ScenePointerContext, event: PointerEvent): boolean {
    if (event.button !== 0 || event.shiftKey || this.drag) return false;
    if (this.hitTest(ctx)) return false;
    return this.options.onBackgroundClick?.(ctx, event) ?? false;
  }

  handlePointerMove(ctx: ScenePointerContext, event: PointerEvent): boolean {
    const drag = this.drag;
    if (!drag) return false;
    if (event.pointerId !== drag.pointerId) return false;
    const node = this.nodes.get(drag.id);
    if (!node) return false;

    if (node.kind === 'point') {
      const surfaceHit = node.spec.snapToSurface ? ctx.pickSurface() : null;
      const nextPos = surfaceHit ?? intersectRayPlane(ctx.ray, node.spec.position, drag.planeNormal);
      if (!nextPos) return true;
      const updatedSpec: PointGizmoSpec = { ...node.spec, position: nextPos };
      syncPointNode(node, updatedSpec, true, true);
      const evt: GizmoDragEvent = { id: node.spec.id, kind: 'point', position: nextPos, snapped: surfaceHit !== null };
      drag.moved = true;
      drag.lastEvent = evt;
      this.options.onDragLive?.(evt);
      return true;
    }

    if (node.kind === 'plane') {
      if (drag.part === 'center') {
        const lineHit = closestPointOnLineToRay(ctx.ray, drag.startOrigin, node.spec.normal);
        if (!lineHit) return true;
        const n = unit3(node.spec.normal) ?? [0, 0, 1];
        const nextOrigin = add3(drag.startOrigin, scale3(n, lineHit.s - drag.startPlaneS));
        const updatedSpec: PlaneGizmoSpec = { ...node.spec, origin: nextOrigin };
        syncPlaneNode(node, updatedSpec, 'center', 'center');
        const evt: GizmoDragEvent = { id: node.spec.id, kind: 'plane', origin: nextOrigin, normal: n, part: 'center' };
        drag.moved = true;
        drag.lastEvent = evt;
        this.options.onDragLive?.(evt);
        return true;
      }
      const tip = planeNormalTipPosition(node.spec);
      const hit = intersectRayPlane(ctx.ray, tip, drag.planeNormal);
      if (!hit) return true;
      const nextNormal = unit3(sub3(hit, node.spec.origin));
      if (!nextNormal) return true;
      const updatedSpec: PlaneGizmoSpec = { ...node.spec, normal: nextNormal };
      syncPlaneNode(node, updatedSpec, 'normal', 'normal');
      const evt: GizmoDragEvent = { id: node.spec.id, kind: 'plane', origin: node.spec.origin, normal: nextNormal, part: 'normal' };
      drag.moved = true;
      drag.lastEvent = evt;
      this.options.onDragLive?.(evt);
      return true;
    }

    if (node.kind === 'hingeArc') {
      const hit = intersectRayPlane(ctx.ray, node.spec.pivot, node.spec.axis);
      if (!hit) return true;
      const dir = sub3(hit, node.spec.pivot);
      if (norm3(dir) < 1e-6) return true;
      const angleDeg = projectedSignedAngle(node.spec.zeroDir, dir, node.spec.axis);
      if (angleDeg === null) return true;
      const updatedSpec: HingeArcGizmoSpec = { ...node.spec, angleDeg };
      syncHingeArcNode(node, updatedSpec, true, true);
      const evt: GizmoDragEvent = { id: node.spec.id, kind: 'hingeArc', angleDeg, tip: hingeTipPosition(updatedSpec) };
      drag.moved = true;
      drag.lastEvent = evt;
      this.options.onDragLive?.(evt);
      return true;
    }

    const prevPt = drag.part === 'start' ? node.spec.start : node.spec.end;
    const surfaceHit = node.spec.snapEndpoints ? ctx.pickSurface() : null;
    const nextPt = surfaceHit ?? intersectRayPlane(ctx.ray, prevPt, drag.planeNormal);
    if (!nextPt) return true;
    const start = drag.part === 'start' ? nextPt : node.spec.start;
    const end = drag.part === 'end' ? nextPt : node.spec.end;
    const part: 'start' | 'end' = drag.part === 'start' ? 'start' : 'end';
    const updatedSpec: TrajectoryGizmoSpec = { ...node.spec, start, end };
    syncTrajectoryNode(node, updatedSpec, part, part);
    const evt: GizmoDragEvent = { id: node.spec.id, kind: 'trajectory', start, end, part };
    drag.moved = true;
    drag.lastEvent = evt;
    this.options.onDragLive?.(evt);
    return true;
  }

  /**
   * Aborts any active drag without firing onCommit. When `silent` is true (e.g. a programmatic Reset/Clear/Undo
   * supersedes the drag), clears drag state without restoring pre-drag geometry or invoking onCancel.
   */
  cancelDrag(options?: { silent?: boolean }): boolean {
    const drag = this.drag;
    if (!drag) return false;
    this.drag = null;
    this.hovered = null;
    if (!options?.silent) {
      const node = this.nodes.get(drag.id);
      if (node) this.syncNode(node, drag.initialSpec);
      this.options.onCancel?.(drag.id);
    }
    return true;
  }

  handlePointerCancel(_ctx: ScenePointerContext, event: PointerEvent): boolean {
    const drag = this.drag;
    if (!drag) return false;
    if (event.pointerId !== drag.pointerId) return false;
    return this.cancelDrag();
  }

  handlePointerUp(ctx: ScenePointerContext, event: PointerEvent): boolean {
    const drag = this.drag;
    if (!drag) return false;
    if (event.pointerId !== drag.pointerId) return false;
    if (event.type === 'pointercancel') return this.handlePointerCancel(ctx, event);
    this.drag = null;
    const node = this.nodes.get(drag.id);
    if (node) this.syncNode(node, node.spec);
    if (drag.moved && drag.lastEvent) {
      this.options.onCommit?.(drag.lastEvent);
    }
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.drag = null;
    this.hovered = null;
    for (const node of this.nodes.values()) {
      this.group.remove(node.group);
      disposeObject3D(node.group);
    }
    this.nodes.clear();
  }
}
