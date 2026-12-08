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
  /** Axial distances from proximal entry for proximal locking screw holes (mm). */
  readonly proximalLockOffsetsMm: readonly number[];
  /** Axial distances from distal tip for distal locking screw holes (mm). */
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

/**
 * Samples `count` evenly spaced 3D stations along an IM nail from `entry` to `tip`, applying an optional circular
 * anterior bow of radius `anteriorBowRadiusMm` (sagitta offset along `anteriorDir` perpendicular to the chord).
 */
export function sampleImNailAxis(
  entry: Vec3,
  tip: Vec3,
  count: number,
  anteriorBowRadiusMm: number | null = null,
  anteriorDir: Vec3 = [0, -1, 0],
): NailAxisSample[] {
  const chord = sub3(tip, entry);
  const length = norm3(chord);
  const dir = unit3(chord);
  if (!dir || !(length > 1e-6) || count < 2) return [];

  const n = Math.max(2, Math.round(count));
  // Orthonormal bow direction perpendicular to the nail chord (anterior = -Y in DICOM LPS).
  const rawBow = sub3(anteriorDir, scale3(dir, dot3(anteriorDir, dir)));
  const bowAxis = unit3(rawBow) ?? unit3(cross3(dir, [1, 0, 0])) ?? [0, -1, 0];
  const halfLen = length * 0.5;
  const useBow = anteriorBowRadiusMm !== null && Number.isFinite(anteriorBowRadiusMm) && anteriorBowRadiusMm > halfLen * 1.05;
  const R = useBow ? anteriorBowRadiusMm : 0;
  const sagittaBase = useBow ? Math.sqrt(R * R - halfLen * halfLen) : 0;

  const samples: NailAxisSample[] = [];
  for (let i = 0; i < n; i++) {
    const u = i / (n - 1);
    const sMm = u * length;
    let point = add3(entry, scale3(dir, sMm));
    let tangent = dir;
    if (useBow) {
      const z = sMm - halfLen;
      const root = Math.sqrt(Math.max(1e-6, R * R - z * z));
      const offset = root - sagittaBase;
      point = add3(point, scale3(bowAxis, offset));
      const dOffsetDs = -z / root;
      tangent = unit3(add3(dir, scale3(bowAxis, dOffsetDs))) ?? dir;
    }
    samples.push({ sMm, point, tangent });
  }
  return samples;
}
