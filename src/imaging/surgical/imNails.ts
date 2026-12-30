// Parametric intramedullary (IM) nail implant catalog and 3D axis sampler in patient mm.
// Pure data and float64 geometry with zero DOM or WebGL dependency so Native/Node benchmarks,
// unit tests, and the browser/desktop 3D osteotomy planner share identical implant dimensions.
import type { Vec3 } from '../../model';
import { add3, cross3, dot3, norm3, scale3, sub3, unit3 } from './se3';

export type ImNailFamily = 'femoral-antegrade' | 'femoral-bowed' | 'femoral-retrograde' | 'tibial';

export interface ImNailSpec {
  readonly id: string;
  readonly family: ImNailFamily;
  readonly bone: 'femur' | 'tibia';
  readonly labelMessage: string;
  readonly diametersMm: readonly number[];
  readonly lengthsMm: readonly number[];
  readonly defaultDiameterMm: number;
  readonly defaultLengthMm: number;
  /** Anterior radius of curvature in mm (null for straight nails). */
  readonly anteriorBowRadiusMm: number | null;
  /** Distances along the nail axis from its anatomical proximal end (mm). */
  readonly proximalLockOffsetsMm: readonly number[];
  /** Distances along the nail axis from its anatomical distal end (mm). */
  readonly distalLockOffsetsMm: readonly number[];
  /** Minimum preferred circumferential clearance before flagging tight fit (mm). */
  readonly recommendedClearanceMm: number;
}

export const IM_NAIL_CATALOG: readonly ImNailSpec[] = [
  {
    id: 'femur-straight-antegrade',
    family: 'femoral-antegrade',
    bone: 'femur',
    labelMessage: 'ortho3d.nail.femurStraight',
    diametersMm: [9, 10, 11, 12, 13],
    lengthsMm: [240, 260, 280, 300, 320, 340, 360, 380, 400],
    defaultDiameterMm: 10,
    defaultLengthMm: 280,
    anteriorBowRadiusMm: null,
    proximalLockOffsetsMm: [22, 42],
    distalLockOffsetsMm: [18, 36],
    recommendedClearanceMm: 0.75,
  },
  {
    id: 'femur-bowed-r1500',
    family: 'femoral-bowed',
    bone: 'femur',
    labelMessage: 'ortho3d.nail.femurBowed',
    diametersMm: [9, 10, 11, 12, 13],
    lengthsMm: [280, 300, 320, 340, 360, 380, 400, 420],
    defaultDiameterMm: 10,
    defaultLengthMm: 320,
    anteriorBowRadiusMm: 1500,
    proximalLockOffsetsMm: [24, 44],
    distalLockOffsetsMm: [18, 38],
    recommendedClearanceMm: 0.75,
  },
  {
    id: 'femur-retrograde',
    family: 'femoral-retrograde',
    bone: 'femur',
    labelMessage: 'ortho3d.nail.femurRetrograde',
    diametersMm: [9, 10, 11, 12],
    lengthsMm: [180, 200, 220, 240, 260, 280, 300, 320],
    defaultDiameterMm: 10,
    defaultLengthMm: 240,
    anteriorBowRadiusMm: null,
    proximalLockOffsetsMm: [20, 38],
    distalLockOffsetsMm: [18, 34],
    recommendedClearanceMm: 0.75,
  },
  {
    id: 'tibia-suprapatellar',
    family: 'tibial',
    bone: 'tibia',
    labelMessage: 'ortho3d.nail.tibiaStraight',
    diametersMm: [8, 9, 10, 11, 12],
    lengthsMm: [260, 280, 300, 320, 340, 360, 380],
    defaultDiameterMm: 10,
    defaultLengthMm: 320,
    anteriorBowRadiusMm: null,
    proximalLockOffsetsMm: [20, 36],
    distalLockOffsetsMm: [16, 30],
    recommendedClearanceMm: 0.75,
  },
];

export function findImNailSpec(id: string): ImNailSpec {
  return IM_NAIL_CATALOG.find(item => item.id === id) ?? IM_NAIL_CATALOG[0];
}

export function defaultNailForBone(bone: 'femur' | 'tibia'): ImNailSpec {
  return IM_NAIL_CATALOG.find(item => item.bone === bone) ?? IM_NAIL_CATALOG[0];
}

export interface NailAxisSample {
  readonly sMm: number;
  readonly point: Vec3;
  readonly tangent: Vec3;
}

/** Distance along the implant centreline between its two ends. */
export function imNailLengthMm(entry: Vec3, tip: Vec3, bowRadiusMm: number | null): number {
  const chord = norm3(sub3(tip, entry));
  if (bowRadiusMm === null) return chord;
  if (!(bowRadiusMm > 0 && Number.isFinite(bowRadiusMm) && chord <= 2 * bowRadiusMm)) return NaN;
  return 2 * bowRadiusMm * Math.asin(chord / (2 * bowRadiusMm));
}

export function imNailTipAtLength(entry: Vec3, toward: Vec3, lengthMm: number, bowRadiusMm: number | null): Vec3 | null {
  const direction = unit3(sub3(toward, entry));
  if (!direction || !(lengthMm > 0 && Number.isFinite(lengthMm))) return null;
  if (bowRadiusMm !== null && !(bowRadiusMm > 0 && Number.isFinite(bowRadiusMm) && lengthMm <= Math.PI * bowRadiusMm)) return null;
  const chord = bowRadiusMm === null ? lengthMm : 2 * bowRadiusMm * Math.sin(lengthMm / (2 * bowRadiusMm));
  return add3(entry, scale3(direction, chord));
}

export function catalogNailLength(spec: ImNailSpec, lengthMm: number): number | undefined {
  return spec.lengthsMm.find(size => Math.abs(size - lengthMm) < 1e-6);
}

export function changeNailModelPose(current: ImNailSpec, next: ImNailSpec, entry: Vec3, tip: Vec3) {
  const reverseEntry = (current.family === 'femoral-retrograde') !== (next.family === 'femoral-retrograde');
  const start = reverseEntry ? tip : entry;
  const end = reverseEntry ? entry : tip;
  const size = catalogNailLength(current, imNailLengthMm(entry, tip, current.anteriorBowRadiusMm));
  // Keep a selected physical length when the model's curvature changes. A free trajectory keeps its two landmarks.
  const nextTip = size === undefined ? end : imNailTipAtLength(start, end, size, next.anteriorBowRadiusMm);
  return nextTip ? { entry: start, tip: nextTip } : null;
}

/** Parameterizes the finite shaft by distance from its entry end. */
export function nailAxis(entry: Vec3, tip: Vec3, radius: number | null, anterior: Vec3 = [0, -1, 0]) {
  const chord = sub3(tip, entry);
  const direction = unit3(chord);
  const length = imNailLengthMm(entry, tip, radius);
  if (!direction || !Number.isFinite(length)) return null;
  const halfChord = norm3(chord) / 2;
  const halfAngle = radius === null ? 0 : length / (2 * radius);
  const bow = unit3(sub3(anterior, scale3(direction, dot3(anterior, direction))))
    ?? unit3(cross3(direction, Math.abs(direction[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]));
  if (!bow) return null;
  const sample = (sMm: number): NailAxisSample => {
    if (radius === null) return { sMm, point: add3(entry, scale3(direction, sMm)), tangent: direction };
    const angle = sMm / radius - halfAngle;
    const sin = Math.sin(angle);
    const cos = Math.cos(angle);
    const alongChord = halfChord + radius * sin;
    const anteriorOffset = radius * (cos - Math.cos(halfAngle));
    return {
      sMm,
      point: add3(add3(entry, scale3(direction, alongChord)), scale3(bow, anteriorOffset)),
      tangent: sub3(scale3(direction, cos), scale3(bow, sin)),
    };
  };
  return { length, sample };
}

export function sampleImNailAxis(
  entry: Vec3, tip: Vec3, count: number, anteriorBowRadiusMm: number | null = null,
  anteriorDir: Vec3 = [0, -1, 0],
): NailAxisSample[] {
  if (!Number.isFinite(count) || count < 2) return [];
  const axis = nailAxis(entry, tip, anteriorBowRadiusMm, anteriorDir);
  if (!axis) return [];
  const size = Math.round(count);
  return Array.from({ length: size }, (_, i) => axis.sample(axis.length * (i / (size - 1))));
}

export function imNailLockStations(spec: ImNailSpec, entry: Vec3, tip: Vec3): NailAxisSample[] {
  const axis = nailAxis(entry, tip, spec.anteriorBowRadiusMm, [0, -1, 0]);
  if (!axis) return [];
  const retrograde = spec.family === 'femoral-retrograde';
  const fromEntry = retrograde ? spec.distalLockOffsetsMm : spec.proximalLockOffsetsMm;
  const fromTip = retrograde ? spec.proximalLockOffsetsMm : spec.distalLockOffsetsMm;
  return [...fromEntry, ...fromTip.map(offset => axis.length - offset)]
    .filter(s => s > 0 && s < axis.length)
    .map(axis.sample);
}
