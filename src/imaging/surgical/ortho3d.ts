// Pure float64 3D CT lower-limb alignment, rotational profile, and patellofemoral geometry engine.
// Operates strictly in DICOM LPS patient millimetres (+x Left, +y Posterior, +z Superior) using SE(3)-invariant
// anatomical frames built from each bone's own landmarks (Murphy 1987, Jend 1981, Dejour 1994, Paley 2002, Victor 2009).
import type { Vec3 } from '../../model';
import { NORMALS, type Verdict } from '../deformity/normals';
import {
  add3, angleBetween3, cross3, dist3, dot3, frameFromAxes, norm3, projectedSignedAngle, projectOntoPlane, scale3,
  sub3, unit3, type AnatomicalFrame,
} from './se3';

const DEG = 180 / Math.PI;
const EPS = 1e-9;

export type Ortho3dSide = 'R' | 'L';
export type Ortho3dWorkflow = 'all' | 'rotation' | 'knee' | 'coronal';
export type Ortho3dRegion = 'hip' | 'knee' | 'tibia' | 'ankle';

export const ORTHO3D_LANDMARKS = [
  'hipCentre',
  'neckBase',
  'greaterTrochanter',
  'kneeCentre',
  'femoralCondyleMedial',
  'femoralCondyleLateral',
  'posteriorCondyleMedial',
  'posteriorCondyleLateral',
  'trochlearGroove',
  'tibialKnee',
  'tibialPlateauMedial',
  'tibialPlateauLateral',
  'plateauAnterior',
  'plateauPosterior',
  'proximalTibialPostMedial',
  'proximalTibialPostLateral',
  'tibialTubercle',
  'ankleCentre',
  'plafondMedial',
  'plafondLateral',
  'medialMalleolus',
  'lateralMalleolus',
] as const;

export type Ortho3dLandmarkKey = typeof ORTHO3D_LANDMARKS[number];
export type Ortho3dLandmarks = Partial<Record<Ortho3dLandmarkKey, Vec3>>;

export interface Ortho3dLandmarkSpec {
  readonly id: Ortho3dLandmarkKey;
  readonly region: Ortho3dRegion;
  /** Short badge shown beside the 3D handle. */
  readonly mark: string;
  /** Whether dragging in 3D snaps onto the cortical isosurface (true) or glides in a view plane (false for joint centres). */
  readonly surfaceSnap: boolean;
  /** Workflows that include this landmark. */
  readonly workflows: readonly Exclude<Ortho3dWorkflow, 'all'>[];
}

export const ORTHO3D_LANDMARK_SPECS: readonly Ortho3dLandmarkSpec[] = [
  { id: 'hipCentre', region: 'hip', mark: 'H', surfaceSnap: false, workflows: ['rotation', 'coronal'] },
  { id: 'neckBase', region: 'hip', mark: 'NB', surfaceSnap: false, workflows: ['rotation'] },
  { id: 'greaterTrochanter', region: 'hip', mark: 'GT', surfaceSnap: true, workflows: ['coronal'] },
  { id: 'kneeCentre', region: 'knee', mark: 'K', surfaceSnap: false, workflows: ['rotation', 'coronal'] },
  { id: 'femoralCondyleMedial', region: 'knee', mark: 'FCM', surfaceSnap: true, workflows: ['coronal'] },
  { id: 'femoralCondyleLateral', region: 'knee', mark: 'FCL', surfaceSnap: true, workflows: ['coronal'] },
  { id: 'posteriorCondyleMedial', region: 'knee', mark: 'PCM', surfaceSnap: true, workflows: ['rotation', 'knee'] },
  { id: 'posteriorCondyleLateral', region: 'knee', mark: 'PCL', surfaceSnap: true, workflows: ['rotation', 'knee'] },
  { id: 'trochlearGroove', region: 'knee', mark: 'TG', surfaceSnap: true, workflows: ['knee'] },
  { id: 'tibialKnee', region: 'tibia', mark: 'TK', surfaceSnap: false, workflows: ['rotation', 'knee', 'coronal'] },
  { id: 'tibialPlateauMedial', region: 'tibia', mark: 'TPM', surfaceSnap: true, workflows: ['coronal'] },
  { id: 'tibialPlateauLateral', region: 'tibia', mark: 'TPL', surfaceSnap: true, workflows: ['coronal'] },
  { id: 'plateauAnterior', region: 'tibia', mark: 'PA', surfaceSnap: true, workflows: ['knee'] },
  { id: 'plateauPosterior', region: 'tibia', mark: 'PP', surfaceSnap: true, workflows: ['knee'] },
  { id: 'proximalTibialPostMedial', region: 'tibia', mark: 'PTM', surfaceSnap: true, workflows: ['rotation', 'knee'] },
  { id: 'proximalTibialPostLateral', region: 'tibia', mark: 'PTL', surfaceSnap: true, workflows: ['rotation', 'knee'] },
  { id: 'tibialTubercle', region: 'tibia', mark: 'TT', surfaceSnap: true, workflows: ['knee'] },
  { id: 'ankleCentre', region: 'ankle', mark: 'A', surfaceSnap: false, workflows: ['rotation', 'knee', 'coronal'] },
  { id: 'plafondMedial', region: 'ankle', mark: 'PM', surfaceSnap: true, workflows: ['coronal'] },
  { id: 'plafondLateral', region: 'ankle', mark: 'PL', surfaceSnap: true, workflows: ['coronal'] },
  { id: 'medialMalleolus', region: 'ankle', mark: 'MM', surfaceSnap: true, workflows: ['rotation'] },
  { id: 'lateralMalleolus', region: 'ankle', mark: 'LM', surfaceSnap: true, workflows: ['rotation'] },
];

export function landmarksForWorkflow(workflow: Ortho3dWorkflow): readonly Ortho3dLandmarkSpec[] {
  if (workflow === 'all') return ORTHO3D_LANDMARK_SPECS;
  return ORTHO3D_LANDMARK_SPECS.filter(spec => spec.workflows.includes(workflow));
}

export type Ortho3dMetricKey =
  | 'femoralAnteversion'
  | 'tibialTorsion'
  | 'posteriorTibialSlope'
  | 'ttTg'
  | 'hka'
  | 'mLDFA'
  | 'MPTA'
  | 'LDTA';

export interface Ortho3dNormal {
  readonly typical: number;
  readonly low: number;
  readonly high: number;
  readonly unit: '°' | 'mm';
  readonly source: string;
}

/** Reference normal ranges for 3D CT lower-limb alignment, reusing 2D coronal normals where identical. */
export const ORTHO3D_NORMALS: Record<Ortho3dMetricKey, Ortho3dNormal> = {
  // Murphy et al., JBJS Am 1987; Yoshioka et al., JBJS Am 1987.
  femoralAnteversion: { typical: 15, low: 10, high: 20, unit: '°', source: 'Murphy 1987: 10-20°' },
  // Jend et al., Radiology 1981; Strecker et al., JBJS Br 1997 (external torsion positive).
  tibialTorsion: { typical: 25, low: 20, high: 35, unit: '°', source: 'Strecker 1997: 20-35° ext' },
  // Dejour & Bonnin, JBJS Br 1994 (posterior downward tilt positive).
  posteriorTibialSlope: { typical: 7, low: 5, high: 10, unit: '°', source: 'Dejour & Bonnin 1994: 5-10°' },
  // Dejour et al., KSSTA 1994; Schoettle et al., AJSM 2006 (lateral positive, > 20 mm pathological).
  ttTg: { typical: 12, low: 9, high: 15, unit: 'mm', source: 'Schoettle 2006: 9-15 mm' },
  hka: { typical: NORMALS.HKA.typical, low: NORMALS.HKA.low, high: NORMALS.HKA.high, unit: '°', source: NORMALS.HKA.source },
  mLDFA: { typical: NORMALS.mLDFA.typical, low: NORMALS.mLDFA.low, high: NORMALS.mLDFA.high, unit: '°', source: NORMALS.mLDFA.source },
  MPTA: { typical: NORMALS.MPTA.typical, low: NORMALS.MPTA.low, high: NORMALS.MPTA.high, unit: '°', source: NORMALS.MPTA.source },
  LDTA: { typical: NORMALS.LDTA.typical, low: NORMALS.LDTA.low, high: NORMALS.LDTA.high, unit: '°', source: NORMALS.LDTA.source },
};

export function ortho3dVerdict(key: Ortho3dMetricKey, value: number): Verdict {
  const range = ORTHO3D_NORMALS[key];
  return value < range.low ? 'low' : value > range.high ? 'high' : 'normal';
}

export interface Ortho3dMetricResult {
  readonly id: Ortho3dMetricKey;
  readonly value: number;
  readonly unit: '°' | 'mm';
  readonly verdict: Verdict;
  readonly normal: Ortho3dNormal;
  /** Whether rotational projection used the bone's 3D mechanical axis or fell back to the CT axial (+z) axis. */
  readonly referenceAxis?: 'mechanical' | 'axial-ct';
}

export interface AngleArcGeometry {
  readonly pivot: Vec3;
  readonly axis: Vec3;
  readonly zeroDir: Vec3;
  readonly angleDeg: number;
  readonly radiusMm: number;
}

export interface TtTgGeometry {
  readonly trochlearGroove: Vec3;
  readonly tibialTubercle: Vec3;
  readonly grooveOnPcl: Vec3;
  readonly tubercleOnPcl: Vec3;
  readonly pclDirection: Vec3;
}

export interface Ortho3dMeasurements {
  readonly side: Ortho3dSide;
  readonly metrics: Partial<Record<Ortho3dMetricKey, Ortho3dMetricResult>>;
  readonly lengths: {
    readonly femurMm: number | null;
    readonly tibiaMm: number | null;
    readonly limbMm: number | null;
  };
  readonly frames: {
    readonly femur: AnatomicalFrame | null;
    readonly tibia: AnatomicalFrame | null;
    readonly limb: AnatomicalFrame | null;
  };
  readonly resolved: {
    readonly tibialKnee: Vec3 | null;
    readonly ankleCentre: Vec3 | null;
  };
  readonly arcs: {
    readonly femoralAnteversion: AngleArcGeometry | null;
    readonly tibialTorsion: AngleArcGeometry | null;
    readonly posteriorTibialSlope: AngleArcGeometry | null;
  };
  readonly ttTgGeometry: TtTgGeometry | null;
}

export interface SphereFitResult {
  readonly center: Vec3;
  readonly radiusMm: number;
  readonly rmsErrorMm: number;
  readonly pointCount: number;
}

/** Eigenvalues (descending) of a 3x3 symmetric matrix via cyclic Jacobi rotations (exact to ~1e-14). */
function symmetric3x3Eigenvalues(
  a00: number, a01: number, a02: number,
  a11: number, a12: number,
  a22: number,
): [number, number, number] {
  const m = [
    [a00, a01, a02],
    [a01, a11, a12],
    [a02, a12, a22],
  ];
  for (let sweep = 0; sweep < 24; sweep++) {
    let p = 0, q = 1;
    let maxOff = Math.abs(m[0][1]);
    if (Math.abs(m[0][2]) > maxOff) { maxOff = Math.abs(m[0][2]); p = 0; q = 2; }
    if (Math.abs(m[1][2]) > maxOff) { maxOff = Math.abs(m[1][2]); p = 1; q = 2; }
    if (maxOff <= 1e-14) break;
    const app = m[p][p], aqq = m[q][q], apq = m[p][q];
    const tau = (aqq - app) / (2 * apq);
    const t = tau >= 0 ? 1 / (tau + Math.hypot(1, tau)) : -1 / (-tau + Math.hypot(1, tau));
    const c = 1 / Math.hypot(1, t);
    const s = t * c;
    const r = 3 - p - q;
    const arp = m[r][p], arq = m[r][q];
    m[p][p] = app - t * apq;
    m[q][q] = aqq + t * apq;
    m[p][q] = 0;
    m[q][p] = 0;
    m[r][p] = c * arp - s * arq;
    m[p][r] = m[r][p];
    m[r][q] = s * arp + c * arq;
    m[q][r] = m[r][q];
  }
  const vals = [m[0][0], m[1][1], m[2][2]].sort((x, y) => y - x);
  return [vals[0], vals[1], vals[2]];
}

/**
 * Algebraic least-squares 3D sphere fit from `>= 4` well-distributed patient-mm cortical points (e.g. femoral head
 * subchondral cortex). Shifts coordinates to the centroid before solving the 4x4 normal equations and rejects
 * nearly coplanar / shallow point clouds whose out-of-plane depth cannot constrain a stable 3D centre.
 */
export function fitSphere3D(points: readonly Vec3[]): SphereFitResult | null {
  const n = points.length;
  if (n < 4) return null;
  let mx = 0, my = 0, mz = 0;
  for (const p of points) { mx += p[0]; my += p[1]; mz += p[2]; }
  mx /= n; my /= n; mz /= n;

  // Check 3D spatial conditioning via principal spread of centered points before solving normal equations.
  let c00 = 0, c01 = 0, c02 = 0, c11 = 0, c12 = 0, c22 = 0;
  let maxDistFromMean = 0;
  for (const p of points) {
    const qx = p[0] - mx, qy = p[1] - my, qz = p[2] - mz;
    c00 += qx * qx; c01 += qx * qy; c02 += qx * qz;
    c11 += qy * qy; c12 += qy * qz; c22 += qz * qz;
    const d = Math.hypot(qx, qy, qz);
    if (d > maxDistFromMean) maxDistFromMean = d;
  }
  const [eMax, , eMin] = symmetric3x3Eigenvalues(c00 / n, c01 / n, c02 / n, c11 / n, c12 / n, c22 / n);
  const sigmaMax = Math.sqrt(Math.max(0, eMax));
  const sigmaMin = Math.sqrt(Math.max(0, eMin));
  if (!(sigmaMax > 1e-6) || sigmaMin < 1.5 || sigmaMin / sigmaMax < 0.10) return null;

  // Normal equations A^T A x = A^T b where row i of A is [2 qx, 2 qy, 2 qz, 1], b_i = |q_i|^2,
  // and x = [cx, cy, cz, r^2 - |c|^2].
  const M: number[][] = [
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
  ];
  for (const p of points) {
    const qx = p[0] - mx, qy = p[1] - my, qz = p[2] - mz;
    const row = [2 * qx, 2 * qy, 2 * qz, 1];
    const rhs = qx * qx + qy * qy + qz * qz;
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 5; c++) {
        if (c < 4) M[r][c] += row[r] * row[c];
        else M[r][4] += row[r] * rhs;
      }
    }
  }

  // Gaussian elimination with partial pivoting.
  for (let col = 0; col < 4; col++) {
    let pivotRow = col;
    let pivotAbs = Math.abs(M[col][col]);
    for (let r = col + 1; r < 4; r++) {
      const candidate = Math.abs(M[r][col]);
      if (candidate > pivotAbs) { pivotAbs = candidate; pivotRow = r; }
    }
    if (!(pivotAbs > 1e-10)) return null;
    if (pivotRow !== col) {
      const tmp = M[col]; M[col] = M[pivotRow]; M[pivotRow] = tmp;
    }
    const diag = M[col][col];
    for (let c = col; c < 5; c++) M[col][c] /= diag;
    for (let r = 0; r < 4; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let c = col; c < 5; c++) M[r][c] -= factor * M[col][c];
    }
  }

  const cx = M[0][4], cy = M[1][4], cz = M[2][4], d = M[3][4];
  const rSq = d + cx * cx + cy * cy + cz * cz;
  if (!Number.isFinite(rSq) || rSq <= 1e-6) return null;
  const radiusMm = Math.sqrt(rSq);
  // Reject geometrically runaway spheres whose fitted radius far exceeds the sampled point cloud span.
  if (radiusMm > maxDistFromMean * 4.0) return null;
  const center: Vec3 = [mx + cx, my + cy, mz + cz];
  let errSqSum = 0;
  for (const p of points) {
    const radialErr = dist3(p, center) - radiusMm;
    errSqSum += radialErr * radialErr;
  }
  return { center, radiusMm, rmsErrorMm: Math.sqrt(errSqSum / n), pointCount: n };
}

function midpoint(a: Vec3 | undefined, b: Vec3 | undefined): Vec3 | null {
  return a && b ? scale3(add3(a, b), 0.5) : null;
}

function metricResult(
  id: Ortho3dMetricKey,
  value: number,
  referenceAxis?: 'mechanical' | 'axial-ct',
): Ortho3dMetricResult {
  const normal = ORTHO3D_NORMALS[id];
  return {
    id,
    value,
    unit: normal.unit,
    verdict: ortho3dVerdict(id, value),
    normal,
    ...(referenceAxis ? { referenceAxis } : {}),
  };
}

/**
 * Computes all available 3D CT lower-limb rotational, sagittal, patellofemoral, and coronal measurements from the
 * supplied patient-mm landmarks. Every metric that lacks required landmarks or has degenerate collinear vectors is
 * omitted rather than approximated.
 */
export function computeOrtho3dMeasurements(side: Ortho3dSide, lm: Ortho3dLandmarks): Ortho3dMeasurements {
  const defaultUp: Vec3 = [0, 0, 1];

  const pclVec = lm.posteriorCondyleMedial && lm.posteriorCondyleLateral
    ? sub3(lm.posteriorCondyleLateral, lm.posteriorCondyleMedial)
    : null;
  const femCondyleVec = lm.femoralCondyleMedial && lm.femoralCondyleLateral
    ? sub3(lm.femoralCondyleLateral, lm.femoralCondyleMedial)
    : null;
  const proxTibPostVec = lm.proximalTibialPostMedial && lm.proximalTibialPostLateral
    ? sub3(lm.proximalTibialPostLateral, lm.proximalTibialPostMedial)
    : null;
  const plateauCorVec = lm.tibialPlateauMedial && lm.tibialPlateauLateral
    ? sub3(lm.tibialPlateauLateral, lm.tibialPlateauMedial)
    : null;
  const plafondCorVec = lm.plafondMedial && lm.plafondLateral
    ? sub3(lm.plafondLateral, lm.plafondMedial)
    : null;

  const tibialKnee = lm.tibialKnee ?? midpoint(lm.tibialPlateauMedial, lm.tibialPlateauLateral);
  const ankleCentre = lm.ankleCentre ?? midpoint(lm.plafondMedial, lm.plafondLateral);

  const femMechUp = lm.hipCentre && lm.kneeCentre ? unit3(sub3(lm.hipCentre, lm.kneeCentre)) : null;
  const tibMechUp = tibialKnee && ankleCentre ? unit3(sub3(tibialKnee, ankleCentre)) : null;
  const limbMechUp = lm.hipCentre && ankleCentre ? unit3(sub3(lm.hipCentre, ankleCentre)) : null;

  // Mechanical anatomical frames MUST come from that bone's own anatomical medial-lateral landmarks (never CT-table
  // axes, and never a femoral or distal-ankle reference for the proximal tibial frame) so tibial slope is strictly
  // independent of both femur rotation and ankle/plafond torsion.
  const femLatHint = pclVec ?? femCondyleVec;
  const tibLatHint = proxTibPostVec ?? plateauCorVec;
  const limbLatHint = pclVec ?? femCondyleVec ?? plateauCorVec ?? proxTibPostVec;

  const femFrame = femMechUp && femLatHint && lm.kneeCentre
    ? frameFromAxes(lm.kneeCentre, femMechUp, femLatHint, side)
    : null;
  const tibFrame = tibMechUp && tibLatHint && tibialKnee
    ? frameFromAxes(tibialKnee, tibMechUp, tibLatHint, side)
    : null;
  // Distal tibial coronal frame (for LDTA only) falls back to plafondCorVec when proximal tibial ML landmarks are absent.
  const distalTibFrame = tibFrame ?? (tibMechUp && plafondCorVec && ankleCentre
    ? frameFromAxes(ankleCentre, tibMechUp, plafondCorVec, side)
    : null);
  const limbFrame = limbMechUp && limbLatHint && (lm.kneeCentre ?? tibialKnee)
    ? frameFromAxes((lm.kneeCentre ?? tibialKnee) as Vec3, limbMechUp, limbLatHint, side)
    : null;

  const metrics: Partial<Record<Ortho3dMetricKey, Ortho3dMetricResult>> = {};
  let anteversionArc: AngleArcGeometry | null = null;
  let torsionArc: AngleArcGeometry | null = null;
  let slopeArc: AngleArcGeometry | null = null;
  let ttTgGeometry: TtTgGeometry | null = null;

  // 1. Femoral anteversion (Murphy 1987 / Victor 2009): angle between femoral neck axis (neckBase -> hipCentre)
  // and posterior femoral condylar line (medial -> lateral) projected perpendicular to femoral mechanical axis
  // (falling back to CT axial +z when kneeCentre is not placed yet). Positive = anterior neck tilt (anteversion).
  if (lm.hipCentre && lm.neckBase && pclVec) {
    const axis = femMechUp ?? defaultUp;
    const refMode: 'mechanical' | 'axial-ct' = femMechUp ? 'mechanical' : 'axial-ct';
    const frame = frameFromAxes(lm.neckBase, axis, pclVec, side);
    if (frame) {
      const neckProj = projectOntoPlane(sub3(lm.hipCentre, lm.neckBase), frame.superior);
      if (norm3(neckProj) > EPS) {
        const anteriorComp = -dot3(neckProj, frame.posterior);
        const medialComp = -dot3(neckProj, frame.lateral);
        const angle = Math.atan2(anteriorComp, medialComp) * DEG;
        metrics.femoralAnteversion = metricResult('femoralAnteversion', angle, refMode);
        // Right-hand axis rotating medial (-lateral) towards anterior (-posterior) equals cross(lateral, posterior):
        // -superior on Right, +superior on Left.
        const rotAxis = side === 'R' ? scale3(frame.superior, -1) : frame.superior;
        anteversionArc = {
          pivot: lm.neckBase,
          axis: rotAxis,
          zeroDir: scale3(frame.lateral, -1),
          angleDeg: angle,
          radiusMm: Math.min(48, Math.max(20, dist3(lm.hipCentre, lm.neckBase) * 0.85)),
        };
      }
    }
  }

  // 2. Tibial torsion (Jend 1981 / Strecker 1997 / Victor 2009): external rotation of transmalleolar axis
  // (medial -> lateral malleolus) relative to proximal posterior tibial condylar line projected perpendicular
  // to the tibial mechanical axis (or CT axial +z if tibial knee/ankle centres are not placed yet).
  if (proxTibPostVec && lm.medialMalleolus && lm.lateralMalleolus) {
    const axis = tibMechUp ?? defaultUp;
    const refMode: 'mechanical' | 'axial-ct' = tibMechUp ? 'mechanical' : 'axial-ct';
    const pivot = ankleCentre ?? midpoint(lm.medialMalleolus, lm.lateralMalleolus) ?? lm.medialMalleolus;
    const frame = frameFromAxes(pivot, axis, proxTibPostVec, side);
    if (frame) {
      const mallProj = projectOntoPlane(sub3(lm.lateralMalleolus, lm.medialMalleolus), frame.superior);
      if (norm3(mallProj) > EPS) {
        // External tibial torsion rotates lateral malleolus posteriorly (+frame.posterior).
        const angle = Math.atan2(dot3(mallProj, frame.posterior), dot3(mallProj, frame.lateral)) * DEG;
        metrics.tibialTorsion = metricResult('tibialTorsion', angle, refMode);
        // Right-hand axis rotating +lateral towards +posterior equals cross(lateral, posterior):
        // -superior on Right, +superior on Left.
        const rotAxis = side === 'R' ? scale3(frame.superior, -1) : frame.superior;
        torsionArc = {
          pivot,
          axis: rotAxis,
          zeroDir: frame.lateral,
          angleDeg: angle,
          radiusMm: Math.min(40, Math.max(18, dist3(lm.medialMalleolus, lm.lateralMalleolus) * 0.55)),
        };
      }
    }
  }

  // 3. Posterior tibial slope (Dejour & Bonnin 1994): posterior downward tilt of the tibial plateau
  // (plateauAnterior -> plateauPosterior) relative to the plane perpendicular to the tibial mechanical axis
  // in the tibia's sagittal plane. Positive = slopes distally posteriorly.
  if (tibFrame && lm.plateauAnterior && lm.plateauPosterior) {
    const platAP = sub3(lm.plateauPosterior, lm.plateauAnterior);
    const postComp = dot3(platAP, tibFrame.posterior);
    const infComp = -dot3(platAP, tibFrame.superior);
    if (Math.hypot(postComp, infComp) > EPS) {
      const angle = Math.atan2(infComp, postComp) * DEG;
      metrics.posteriorTibialSlope = metricResult('posteriorTibialSlope', angle, 'mechanical');
      // Sagittal rotation axis pointing medially/laterally so positive slope rotates posterior -> inferior.
      const sagAxis = cross3(tibFrame.posterior, scale3(tibFrame.superior, -1));
      const sagAxisUnit = unit3(sagAxis);
      if (sagAxisUnit) {
        slopeArc = {
          pivot: lm.plateauAnterior,
          axis: sagAxisUnit,
          zeroDir: tibFrame.posterior,
          angleDeg: angle,
          radiusMm: Math.min(44, Math.max(18, dist3(lm.plateauAnterior, lm.plateauPosterior))),
        };
      }
    }
  }

  // 4. TT-TG distance (Dejour 1994 / Schoettle 2006): signed lateral offset (mm) from trochlear groove to
  // tibial tubercle measured in the CT axial (transverse) plane parallel to the projected posterior femoral
  // condylar line so through-plane height differences between condylar picks cannot bias the offset.
  if (pclVec && lm.posteriorCondyleMedial && lm.posteriorCondyleLateral && lm.trochlearGroove && lm.tibialTubercle) {
    const pclAxial = unit3(projectOntoPlane(pclVec, defaultUp));
    if (pclAxial) {
      const deltaAxial = projectOntoPlane(sub3(lm.tibialTubercle, lm.trochlearGroove), defaultUp);
      const ttTgMm = dot3(deltaAxial, pclAxial);
      metrics.ttTg = metricResult('ttTg', ttTgMm, 'axial-ct');
      const pclZ = (lm.posteriorCondyleMedial[2] + lm.posteriorCondyleLateral[2]) * 0.5;
      const origin: Vec3 = [lm.posteriorCondyleMedial[0], lm.posteriorCondyleMedial[1], pclZ];
      const gProj = dot3(projectOntoPlane(sub3(lm.trochlearGroove, origin), defaultUp), pclAxial);
      const tProj = dot3(projectOntoPlane(sub3(lm.tibialTubercle, origin), defaultUp), pclAxial);
      ttTgGeometry = {
        trochlearGroove: lm.trochlearGroove,
        tibialTubercle: lm.tibialTubercle,
        grooveOnPcl: add3(origin, scale3(pclAxial, gProj)),
        tubercleOnPcl: add3(origin, scale3(pclAxial, tProj)),
        pclDirection: pclAxial,
      };
    }
  }

  // 5. 3D Coronal mLDFA: lateral angle between femoral mechanical axis (distal -> proximal) and distal femoral
  // joint line (medial -> lateral) projected into the femoral coronal plane.
  if (femFrame && femCondyleVec) {
    const jointLat = projectOntoPlane(femCondyleVec, femFrame.posterior);
    const angle = angleBetween3(femFrame.superior, jointLat);
    if (angle !== null) metrics.mLDFA = metricResult('mLDFA', angle, 'mechanical');
  }

  // 6. 3D Coronal MPTA: medial angle between tibial mechanical axis (proximal -> distal) and proximal tibial
  // plateau (lateral -> medial) projected into the tibial coronal plane.
  if (tibFrame && lm.tibialPlateauMedial && lm.tibialPlateauLateral) {
    const platMed = projectOntoPlane(sub3(lm.tibialPlateauMedial, lm.tibialPlateauLateral), tibFrame.posterior);
    const angle = angleBetween3(scale3(tibFrame.superior, -1), platMed);
    if (angle !== null) metrics.MPTA = metricResult('MPTA', angle, 'mechanical');
  }

  // 7. 3D Coronal LDTA: lateral angle between tibial mechanical axis (distal -> proximal) and distal tibial
  // plafond (medial -> lateral) projected into the distal tibial coronal plane.
  if (distalTibFrame && lm.plafondMedial && lm.plafondLateral) {
    const plafLat = projectOntoPlane(sub3(lm.plafondLateral, lm.plafondMedial), distalTibFrame.posterior);
    const angle = angleBetween3(distalTibFrame.superior, plafLat);
    if (angle !== null) metrics.LDTA = metricResult('LDTA', angle, 'mechanical');
  }

  // 8. 3D Coronal HKA (varus positive): signed deviation between hip -> knee and tibialKnee -> ankle vectors
  // projected into the limb's anatomical coronal plane (normal = limbFrame.posterior).
  if (limbFrame && lm.hipCentre && lm.kneeCentre && tibialKnee && ankleCentre) {
    const femDist = sub3(lm.kneeCentre, lm.hipCentre);
    const tibDist = sub3(ankleCentre, tibialKnee);
    const signed = projectedSignedAngle(femDist, tibDist, limbFrame.posterior);
    if (signed !== null) {
      // With lateral=(-x for R, +x for L) and posterior=+y, varus tilts ankle medially:
      // cross(femDist, tibDist) points toward -posterior for R and +posterior for L.
      const hka = side === 'R' ? -signed : signed;
      metrics.hka = metricResult('hka', Math.abs(hka) < 1e-6 ? 0 : hka, 'mechanical');
    }
  }

  return {
    side,
    metrics,
    lengths: {
      femurMm: lm.hipCentre && lm.kneeCentre ? dist3(lm.hipCentre, lm.kneeCentre) : null,
      tibiaMm: tibialKnee && ankleCentre ? dist3(tibialKnee, ankleCentre) : null,
      limbMm: lm.hipCentre && ankleCentre ? dist3(lm.hipCentre, ankleCentre) : null,
    },
    frames: { femur: femFrame, tibia: tibFrame, limb: limbFrame },
    resolved: { tibialKnee, ankleCentre },
    arcs: {
      femoralAnteversion: anteversionArc,
      tibialTorsion: torsionArc,
      posteriorTibialSlope: slopeArc,
    },
    ttTgGeometry,
  };
}

/** De-identified plain-text summary of computed 3D CT measurements (contains zero patient identifiers). */
export function formatOrtho3dSummary(
  result: Ortho3dMeasurements,
  labels: {
    header: string;
    sideName: string;
    metricNames: Record<Ortho3dMetricKey, string>;
    femurLength: string;
    tibiaLength: string;
    limbLength: string;
    normalWord: string;
    outOfRangeWord: string;
    axialReferenceLabel?: string;
    emptyNotice: string;
  },
): string {
  const lines: string[] = [`${labels.header} (${labels.sideName})`];
  const order: readonly Ortho3dMetricKey[] = [
    'femoralAnteversion', 'tibialTorsion', 'posteriorTibialSlope', 'ttTg', 'hka', 'mLDFA', 'MPTA', 'LDTA',
  ];
  let count = 0;
  for (const key of order) {
    const item = result.metrics[key];
    if (!item) continue;
    count++;
    const status = item.verdict === 'normal' ? labels.normalWord : labels.outOfRangeWord;
    const range = `${item.normal.low}-${item.normal.high}${item.unit === '°' ? '°' : ' mm'}`;
    const valueText = item.unit === '°' ? `${item.value.toFixed(1)}°` : `${item.value.toFixed(1)} mm`;
    const refTag = item.referenceAxis === 'axial-ct' && labels.axialReferenceLabel
      ? `, ${labels.axialReferenceLabel}`
      : '';
    lines.push(`- ${labels.metricNames[key]}: ${valueText} (${range}, ${status}${refTag})`);
  }
  if (result.lengths.femurMm !== null) { count++; lines.push(`- ${labels.femurLength}: ${result.lengths.femurMm.toFixed(1)} mm`); }
  if (result.lengths.tibiaMm !== null) { count++; lines.push(`- ${labels.tibiaLength}: ${result.lengths.tibiaMm.toFixed(1)} mm`); }
  if (result.lengths.limbMm !== null) { count++; lines.push(`- ${labels.limbLength}: ${result.lengths.limbMm.toFixed(1)} mm`); }
  if (count === 0) lines.push(labels.emptyNotice);
  return lines.join('\n');
}
