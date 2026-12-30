import * as THREE from 'three';
import type { Vec3 } from '../../model';
import { t } from '../../i18n';
import type { SurgicalPrimitive3D } from '../../imaging/surgical/mprSlice';
import type { ImNailFitEvaluation } from '../../imaging/surgical/osteotomy3d';
import { findImNailSpec, imNailLockStations, sampleImNailAxis, type NailAxisSample } from '../../imaging/surgical/imNails';
import { add3, norm3, projectOntoPlane, scale3, sub3, unit3 } from '../../imaging/surgical/se3';
import type { SceneLabelAnchor } from './sceneLayer';

export interface OsteotomyNailState {
  readonly visible: boolean;
  readonly specId: string;
  readonly diameterMm: number;
  readonly entry: Vec3;
  readonly tip: Vec3;
  readonly fit: ImNailFitEvaluation | null;
}

const Y_AXIS = new THREE.Vector3(0, 1, 0);
const FIT_COLORS = {
  unknown: { hex: 0x94a3b8, stroke: '#94a3b8', fill: 'rgba(148,163,184,0.18)' },
  safe: { hex: 0x34d399, stroke: '#34d399', fill: 'rgba(52,211,153,0.18)' },
  tight: { hex: 0xfbbf24, stroke: '#fbbf24', fill: 'rgba(251,191,36,0.18)' },
  breach: { hex: 0xf43f5e, stroke: '#f43f5e', fill: 'rgba(244,63,94,0.22)' },
};

function fitColor(fit: ImNailFitEvaluation | null) {
  if (!fit) return FIT_COLORS.unknown;
  if (!fit.feasible) return FIT_COLORS.breach;
  return fit.tightStationCount > 0 ? FIT_COLORS.tight : FIT_COLORS.safe;
}

export function displayedNailAxis(nail: OsteotomyNailState): NailAxisSample[] {
  const bow = findImNailSpec(nail.specId).anteriorBowRadiusMm;
  return sampleImNailAxis(nail.entry, nail.tip, bow ? 33 : 2, bow);
}

export function nailMprPrimitives(nail: OsteotomyNailState, axis = displayedNailAxis(nail)): SurgicalPrimitive3D[] {
  const out: SurgicalPrimitive3D[] = [];
  const { stroke, fill } = fitColor(nail.fit);
  for (let i = 1; i < axis.length; i++) {
    out.push({
      id: i === 1 ? 'ost-im-nail' : `ost-im-nail-${i}`,
      kind: 'cylinder', a: axis[i - 1].point, b: axis[i].point, radiusMm: nail.diameterMm / 2,
      color: stroke, fill, label: i === Math.floor(axis.length / 2) ? `IM ${nail.diameterMm} mm` : undefined,
    });
  }
  const worst = nail.fit?.worstStation;
  if (worst && worst.severity === 'breach') {
    out.push({ id: 'ost-breach-pt', kind: 'point', point: worst.closestWallPoint, radiusMm: 4.5,
      color: FIT_COLORS.breach.stroke, label: t('ortho3d.ost.breachMarker', { mm: worst.breachMm.toFixed(1) }) });
  }
  if (nail.fit?.pollerScrew) {
    out.push({ id: 'ost-poller-pt', kind: 'point', point: nail.fit.pollerScrew.position,
      color: '#c084fc', radiusMm: 3.5, label: t('ortho3d.ost.wallSideMarker') });
  }
  return out;
}

function alignCylinder(mesh: THREE.Mesh, a: Vec3, b: Vec3, radius: number): void {
  const v = sub3(b, a);
  const axis = unit3(v);
  mesh.visible = Boolean(axis);
  if (!axis) return;
  mesh.position.set(...scale3(add3(a, b), 0.5));
  mesh.quaternion.setFromUnitVectors(Y_AXIS, new THREE.Vector3(...axis));
  mesh.scale.set(radius, norm3(v), radius);
}

function metal(color: number): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.18, roughness: 0.28, metalness: 0.55 });
}

export class OsteotomyNail {
  readonly group = new THREE.Group();
  readonly labels: SceneLabelAnchor[] = [];
  private readonly cylinder = new THREE.CylinderGeometry(1, 1, 1, 24, 1, false);
  private readonly shaftMaterial = metal(FIT_COLORS.unknown.hex);
  private readonly lockMaterial = metal(0xe2e8f0);
  private readonly breachMaterial = metal(FIT_COLORS.breach.hex);
  private readonly pollerMaterial = metal(0xc084fc);
  private readonly marker = new THREE.Mesh(new THREE.SphereGeometry(4.2, 18, 12), this.breachMaterial);
  private readonly poller = new THREE.Mesh(this.marker.geometry, this.pollerMaterial);
  private readonly shaft: THREE.Mesh[] = [];
  private readonly locks: THREE.Mesh[] = [];
  private color = FIT_COLORS.unknown.hex;

  constructor() {
    this.group.add(this.marker, this.poller);
  }

  private segments(pool: THREE.Mesh[], count: number, material: THREE.MeshStandardMaterial) {
    while (pool.length < count) {
      const mesh = new THREE.Mesh(this.cylinder, material);
      pool.push(mesh);
      this.group.add(mesh);
    }
    for (let i = count; i < pool.length; i++) pool[i].visible = false;
  }

  sync(nail: OsteotomyNailState | null, axis: readonly NailAxisSample[]): void {
    this.labels.length = 0;
    this.group.visible = Boolean(nail?.visible && axis.length >= 2);
    if (!nail || !this.group.visible) return;
    const radius = nail.diameterMm / 2;
    const color = fitColor(nail.fit).hex;
    if (color !== this.color) {
      this.shaftMaterial.color = new THREE.Color(color);
      this.shaftMaterial.emissive = new THREE.Color(color);
      this.color = color;
    }
    this.segments(this.shaft, axis.length - 1, this.shaftMaterial);
    for (let i = 1; i < axis.length; i++) alignCylinder(this.shaft[i - 1], axis[i - 1].point, axis[i].point, radius);
    const stations = imNailLockStations(findImNailSpec(nail.specId), nail.entry, nail.tip);
    this.segments(this.locks, stations.length, this.lockMaterial);
    for (const [i, station] of stations.entries()) {
      const transverse = unit3(projectOntoPlane([1, 0, 0], station.tangent)) ?? unit3(projectOntoPlane([0, 1, 0], station.tangent));
      if (!transverse) { this.locks[i].visible = false; continue; }
      const half = scale3(transverse, radius + 11);
      alignCylinder(this.locks[i], sub3(station.point, half), add3(station.point, half), 2);
    }
    const fit = nail.fit;
    const worst = fit?.worstStation;
    this.marker.visible = worst?.severity === 'breach';
    if (worst && this.marker.visible) {
      this.marker.position.set(...worst.closestWallPoint);
      this.labels.push({ key: 'ost-breach', point: worst.closestWallPoint, text: t('ortho3d.ost.breachMarker', { mm: worst.breachMm.toFixed(1) }), color: FIT_COLORS.breach.stroke });
    }
    const advice = fit?.pollerScrew;
    this.poller.visible = Boolean(advice);
    if (advice) {
      this.poller.position.set(...advice.position);
      this.labels.push({ key: 'ost-poller', point: advice.position, text: t('ortho3d.ost.wallSideMarker'), color: '#c084fc' });
    }
  }

  dispose(): void {
    this.marker.geometry.dispose();
    this.cylinder.dispose();
    this.shaftMaterial.dispose();
    this.lockMaterial.dispose();
    this.breachMaterial.dispose();
    this.pollerMaterial.dispose();
  }
}
