// Stage 2 & 3 pure 3D surgical osteotomy kinematics, multi-fragment IM nail canal-fit evaluator,
// Single-Cut vs. Bifocal RPM feasibility solver, Poller-screw advisor, and sanitized post-op STL writer.
// Pure float64 TypeScript with zero DOM/WebGL dependency so Native Rust, Browser WASM, unit tests,
// and benchmark oracles run identically.
import type { Vec3 } from '../../model';
import { evaluateImNailFit, NailFitUnverifiedError } from './nailFit';
export { evaluateImNailFit } from './nailFit';
import type { CanalCenterline, CanalStation, SdfHit, SurgicalTriMesh } from './meshCodec';
import { computeOrtho3dMeasurements, type Ortho3dLandmarkKey, type Ortho3dLandmarks, type Ortho3dMeasurements, type Ortho3dSide } from './ortho3d';
import { findImNailSpec, imNailTipAtLength } from './imNails';
import {
  add3, angleBetween3, applyRigid3, cross3, dist3, dot3, evaluateSegmentTree, helicalAxis,
  projectOntoPlane, quatConjugate, quatFromAxisAngle, quatMul, quatRotateVec3, RIGID3_IDENTITY,
  scale3, sub3, unit3, type HelicalAxis, type Quat, type Rigid3,
} from './se3';

export type OsteotomyBone = 'femur' | 'tibia';
export type OsteotomyWedgeMode = 'neutral' | 'opening' | 'closing';

export interface OsteotomyCutSpec {
  readonly id: string;
  /** Point on the osteotomy plane in original (pre-op) patient mm. */
  readonly origin: Vec3;
  /** Unit normal pointing proximally (+normal = proximal fixed side, -normal = distal moving side). */
  readonly normal: Vec3;
  /** Coronal correction in degrees (varus/valgus about patient AP axis +Y; + rotates distal laterally on R). */
  readonly coronalDeg: number;
  /** Sagittal correction in degrees (flexion/extension about patient ML axis +X). */
  readonly sagittalDeg: number;
  /** Axial derotation in degrees about the cut normal (+Z superior axis). */
  readonly axialDeg: number;
  /** Paley Rule 2 translation in mm: [medial-lateral X, anterior-posterior Y, axial/distraction Z]. */
  readonly translationMm: Vec3;
  /** Opening, closing, or neutral center-pivot hinge mode. */
  readonly wedgeMode: OsteotomyWedgeMode;
  /** Ordered outside edge of the actual patient-space section at this cut. */
  readonly corticalContour?: readonly Vec3[];
  /** Diameter for an explicitly circular analytical section. A measured contour takes precedence. */
  readonly boneDiameterMm?: number;
  /** Optional explicit 3D axis-angle correction overriding Euler sliders (used by exact RPM / helical solvers). */
  readonly directRotation?: { readonly axis: Vec3; readonly angleDeg: number };
}

export interface OsteotomyCutEvaluation {
  readonly id: string;
  readonly localTransform: Rigid3;
  readonly worldTransform: Rigid3;
  readonly hingePoint: Vec3;
  readonly helical: HelicalAxis;
  readonly wedgeGapMm: number | null;
  readonly angularCorrectionDeg: number;
  readonly axialLengthDeltaMm: number;
}

export interface OsteotomyPlanEvaluation {
  /** Fragment transforms indexed 0 = proximal (identity), 1 = after cut 1, 2 = after cut 1 + cut 2. */
  readonly fragmentTransforms: readonly Rigid3[];
  readonly cuts: readonly OsteotomyCutEvaluation[];
  readonly totalDistalTransform: Rigid3;
  readonly totalAngularCorrectionDeg: number;
  /** Axial shift of the distal cut centre under the composed plan, along the original proximal cut normal. */
  readonly totalLengthDeltaMm: number;
}

export interface PostOpAlignmentComparison {
  readonly preOp: Ortho3dMeasurements;
  readonly postOp: Ortho3dMeasurements;
  readonly transformedLandmarks: Ortho3dLandmarks;
}

/** Orthonormal cut-plane basis `(mlAxis, apAxis, normal)` matching `computeCutTransform` Euler conventions. */
export function cutPlaneBasis(normal: Vec3): { mlAxis: Vec3; apAxis: Vec3; n: Vec3 } {
  const n = unit3(normal) ?? [0, 0, 1];
  // Parallel transport the patient ML and AP axes by the shortest rotation taking superior onto n.
  const xy = Math.hypot(n[0], n[1]);
  const axis: Vec3 = xy === 0 ? [1, 0, 0] : [-n[1] / xy, n[0] / xy, 0];
  const q = quatFromAxisAngle(axis, Math.atan2(xy, n[2]) * 180 / Math.PI);
  const mlAxis = quatRotateVec3(q, [1, 0, 0]);
  const apAxis = quatRotateVec3(q, [0, 1, 0]);
  return { mlAxis, apAxis, n };
}

/**
 * Exact Y-X-Z Euler decomposition of a quaternion `q` in the right-handed cut basis `(mlAxis, apAxis, n)` so
 * `qCor(apAxis) * qSag(mlAxis) * qAxial(n) === q` identically, letting RPM auto-plans populate editable sliders.
 */
export function decomposeCutRotation(q: Quat, normal: Vec3): { coronalDeg: number; sagittalDeg: number; axialDeg: number } {
  const { mlAxis, apAxis, n } = cutPlaneBasis(normal);
  const r0 = quatRotateVec3(q, mlAxis);
  const r1 = quatRotateVec3(q, apAxis);
  const r2 = quatRotateVec3(q, n);
  // Express rotated basis columns in `(mlAxis, apAxis, n)`: M[row][col] = dot(e_row, r_col).
  const m02 = dot3(mlAxis, r2);
  const m10 = dot3(apAxis, r0);
  const m11 = dot3(apAxis, r1);
  const m12 = dot3(apAxis, r2);
  const m22 = dot3(n, r2);
  const RAD_TO_DEG = 180 / Math.PI;
  const sinX = Math.max(-1, Math.min(1, -m12));
  const sagittalDeg = Math.asin(sinX) * RAD_TO_DEG;
  const cosX = Math.cos(Math.asin(sinX));
  if (Math.abs(cosX) > 1e-6) {
    return {
      coronalDeg: Math.atan2(m02, m22) * RAD_TO_DEG,
      sagittalDeg,
      axialDeg: Math.atan2(m10, m11) * RAD_TO_DEG,
    };
  }
  const m00 = dot3(mlAxis, r0);
  const m20 = dot3(n, r0);
  return {
    coronalDeg: Math.atan2(-m20, m00) * RAD_TO_DEG,
    sagittalDeg,
    axialDeg: 0,
  };
}

/**
 * Computes the exact SE(3) local rigid transform for a single osteotomy cut.
 * In `opening` or `closing` wedge mode, shifts the rotational pivot onto the opposite cortex along the bend
 * plane so the wedge hinges cleanly on bone rather than pivoting through the medullary center.
 */
export function computeCutTransform(cut: OsteotomyCutSpec): { transform: Rigid3; hingePoint: Vec3; wedgeGapMm: number | null; angleDeg: number } {
  const { mlAxis, apAxis, n } = cutPlaneBasis(cut.normal);
  let rot: Rigid3['rotation'];
  let angleDeg: number;
  if (cut.directRotation) {
    const rotAxis = unit3(cut.directRotation.axis) ?? [0, 1, 0];
    angleDeg = cut.directRotation.angleDeg;
    rot = quatFromAxisAngle(rotAxis, angleDeg);
  } else {
    const qAxial = quatFromAxisAngle(n, cut.axialDeg);
    const qSag = quatFromAxisAngle(mlAxis, cut.sagittalDeg);
    const qCor = quatFromAxisAngle(apAxis, cut.coronalDeg);
    rot = quatMul(qCor, quatMul(qSag, qAxial));
    const sinHalf = Math.hypot(rot[0], rot[1], rot[2]);
    angleDeg = (2 * Math.atan2(sinHalf, rot[3]) * 180) / Math.PI;
  }

  // For any pre-op rim point, its normal displacement under rotation is linear along bendDirection.
  const inverseNormal = quatRotateVec3(quatConjugate(rot), n);
  const slope = projectOntoPlane(inverseNormal, n);
  const bendDirection = unit3(slope);
  let hingePoint: Vec3 = cut.origin;
  const shift = dot3(cut.translationMm, n);
  let wedgeGapMm: number | null = Math.abs(shift);
  if (bendDirection) {
    const radius = (cut.boneDiameterMm ?? 0) / 2;
    const rim = cut.corticalContour ?? (radius > 0 ? [
      add3(cut.origin, scale3(bendDirection, -radius)),
      add3(cut.origin, scale3(bendDirection, radius)),
    ] : []);
    if (rim.length) {
      let low = rim[0], high = rim[0];
      let lowCoord = dot3(sub3(low, cut.origin), bendDirection);
      let highCoord = lowCoord;
      for (const point of rim) {
        const coord = dot3(sub3(point, cut.origin), bendDirection);
        if (coord < lowCoord) { low = point; lowCoord = coord; }
        if (coord > highCoord) { high = point; highCoord = coord; }
      }
      if (cut.wedgeMode === 'opening') hingePoint = high;
      if (cut.wedgeMode === 'closing') hingePoint = low;
      const hingeCoord = dot3(sub3(hingePoint, cut.origin), bendDirection);
      const sinTilt = Math.hypot(...slope);
      // Measure the separation along the bisector of the cut faces (the wedge chord for a pure bend).
      const cosHalfTilt = Math.sqrt((1 + Math.abs(dot3(n, inverseNormal))) / 2);
      wedgeGapMm = Math.max(
        Math.abs(shift + (lowCoord - hingeCoord) * sinTilt),
        Math.abs(shift + (highCoord - hingeCoord) * sinTilt),
      ) / cosHalfTilt;
    } else {
      if (cut.wedgeMode !== 'neutral') throw new Error('A cortical hinge requires the cut contour.');
      wedgeGapMm = null;
    }
  }

  const rotatedHinge = quatRotateVec3(rot, hingePoint);
  const translation = add3(sub3(hingePoint, rotatedHinge), cut.translationMm);
  const transform: Rigid3 = { rotation: rot, translation };
  return { transform, hingePoint, wedgeGapMm, angleDeg: Math.abs(angleDeg) };
}

/**
 * Evaluates a 0-, 1-, or 2-level 3D osteotomy plan using the Step 1 hierarchical SE(3) segment tree.
 * Fragment 0 (proximal) stays fixed at identity; each distal fragment composes all proximal cut transforms.
 */
export function evaluateOsteotomyPlan(cuts: readonly OsteotomyCutSpec[]): OsteotomyPlanEvaluation {
  if (cuts.length === 0) {
    return {
      fragmentTransforms: [RIGID3_IDENTITY],
      cuts: [],
      totalDistalTransform: RIGID3_IDENTITY,
      totalAngularCorrectionDeg: 0,
      totalLengthDeltaMm: 0,
    };
  }
  const nodes: { id: string; parentId: string | null; localMotion: Rigid3 }[] = [
    { id: 'frag-0', parentId: null, localMotion: RIGID3_IDENTITY },
  ];
  const localDetails = cuts.map(cut => computeCutTransform(cut));
  for (let i = 0; i < cuts.length; i++) {
    nodes.push({
      id: `frag-${i + 1}`,
      parentId: `frag-${i}`,
      localMotion: localDetails[i].transform,
    });
  }
  const evaluated = evaluateSegmentTree(nodes);
  const fragmentTransforms: Rigid3[] = [];
  for (let i = 0; i <= cuts.length; i++) {
    fragmentTransforms.push(evaluated.get(`frag-${i}`)?.total ?? RIGID3_IDENTITY);
  }
  const cutEvals: OsteotomyCutEvaluation[] = cuts.map((cut, i) => {
    const local = localDetails[i];
    const world = fragmentTransforms[i + 1];
    const helical = helicalAxis(local.transform, cut.origin);
    const n = unit3(cut.normal) ?? [0, 0, 1];
    const shifted = applyRigid3(local.transform, cut.origin);
    // Moving cut origin inferiorly (-n) lengthens the limb; moving superiorly (+n) shortens it.
    const axialLengthDeltaMm = -dot3(sub3(shifted, cut.origin), n);
    return {
      id: cut.id,
      localTransform: local.transform,
      worldTransform: world,
      hingePoint: local.hingePoint,
      helical,
      wedgeGapMm: local.wedgeGapMm,
      angularCorrectionDeg: local.angleDeg,
      axialLengthDeltaMm,
    };
  });
  const totalDistalTransform = fragmentTransforms[fragmentTransforms.length - 1];
  const totalHelical = helicalAxis(totalDistalTransform, cuts[cuts.length - 1].origin);
  const distal = cuts[cuts.length - 1].origin;
  const totalLengthDeltaMm = -dot3(sub3(applyRigid3(totalDistalTransform, distal), distal), cutPlaneBasis(cuts[0].normal).n);
  return {
    fragmentTransforms,
    cuts: cutEvals,
    totalDistalTransform,
    totalAngularCorrectionDeg: totalHelical.angleDeg,
    totalLengthDeltaMm,
  };
}

/** A subsequent cut only splits the negative half produced by its parent. */
export function fragmentIndexForPoint(point: Vec3, cuts: readonly OsteotomyCutSpec[]): number {
  const proximal = cuts.findIndex(cut => dot3(sub3(point, cut.origin), cut.normal) >= 0);
  return proximal < 0 ? cuts.length : proximal;
}

const FEMORAL_LANDMARKS: ReadonlySet<Ortho3dLandmarkKey> = new Set([
  'hipCentre', 'neckBase', 'greaterTrochanter', 'kneeCentre', 'femoralCondyleMedial',
  'femoralCondyleLateral', 'posteriorCondyleMedial', 'posteriorCondyleLateral', 'trochlearGroove',
]);

export function projectPostOpAlignment(
  side: Ortho3dSide,
  landmarks: Ortho3dLandmarks,
  cuts: readonly OsteotomyCutSpec[],
  evaluation: OsteotomyPlanEvaluation,
  bone: OsteotomyBone = 'femur',
): PostOpAlignmentComparison {
  const preOp = computeOrtho3dMeasurements(side, landmarks);
  if (cuts.length === 0) {
    return { preOp, postOp: preOp, transformedLandmarks: landmarks };
  }
  const next: Partial<Record<keyof Ortho3dLandmarks, Vec3>> = {};
  for (const [key, value] of Object.entries(landmarks) as [keyof Ortho3dLandmarks, Vec3 | undefined][]) {
    if (!value) continue;
    // The femur stays fixed in a tibial operation. The entire lower leg follows the distal femur.
    const landmarkBone = FEMORAL_LANDMARKS.has(key) ? 'femur' : 'tibia';
    const fragIdx = bone === landmarkBone ? fragmentIndexForPoint(value, cuts)
      : bone === 'tibia' ? 0 : cuts.length;
    const xf = evaluation.fragmentTransforms[fragIdx] ?? RIGID3_IDENTITY;
    next[key] = applyRigid3(xf, value);
  }
  const postOp = computeOrtho3dMeasurements(side, next);
  return { preOp, postOp, transformedLandmarks: next };
}

export type NailFitSeverity = 'safe' | 'tight' | 'breach';

export interface NailStationFit {
  readonly sMm: number;
  readonly point: Vec3;
  readonly fragmentIndex: number;
  /** Signed clearance from outer nail wall to inner endosteal wall (`> 0` safe, `< 0` cortical breach). */
  readonly clearanceMm: number;
  /** Cortical breach magnitude (`0` when safe, `> 0` when breaching cortex). */
  readonly breachMm: number;
  readonly closestWallPoint: Vec3;
  readonly wallNormal: Vec3;
  readonly severity: NailFitSeverity;
}

export interface PollerScrewAdvice {
  readonly stationSMm: number;
  readonly position: Vec3;
  /** Unit direction pointing from nail center toward the side where a blocking screw should sit. */
  readonly blockSideDir: Vec3;
  readonly fragmentIndex: number;
  readonly reason: 'narrow-clearance' | 'eccentric-canal';
  readonly clearanceMm: number;
}

export interface ImNailFitEvaluation {
  readonly entry: Vec3;
  readonly tip: Vec3;
  readonly diameterMm: number;
  readonly lengthMm: number;
  readonly stations: readonly NailStationFit[];
  readonly minClearanceMm: number;
  readonly maxBreachMm: number;
  readonly feasible: boolean;
  readonly breachStationCount: number;
  readonly tightStationCount: number;
  /** Unresolved fragment intervals omitted from a fit with a confirmed breach elsewhere. */
  readonly unverifiedIntervalCount?: number;
  readonly worstStation: NailStationFit | null;
  readonly pollerScrew: PollerScrewAdvice | null;
}

/**
 * Signed distance evaluator for an endosteal canal surface (returns signedDistance `< 0` inside lumen,
 * `> 0` outside lumen/in cortex) matching the exact contract of `querySurgicalMeshSdf`.
 */
export type EndostealSdfBatchQuery = (points: readonly Vec3[]) => Promise<readonly SdfHit[]> | readonly SdfHit[];

export type RpmDecisionRule =
  | 'no-cut-needed'
  | 'single-cut-feasible'
  | 'bifocal-feasible'
  | 'no-feasible-candidate'
  | 'verification-incomplete';

interface RpmPose {
  readonly label: '0-cut' | 'single-cut' | 'bifocal';
  readonly cuts: readonly OsteotomyCutSpec[];
  readonly evaluation: OsteotomyPlanEvaluation;
  readonly nailEntry: Vec3;
  readonly nailTip: Vec3;
  /** Peak centerline offset from the fitted straight chord after correction (mm). */
  readonly maxCenterlineOffsetMm: number;
}

export type RpmCandidatePlan = RpmPose & ({
  readonly verification: 'verified';
  readonly minClearanceMm: number;
  readonly maxBreachMm: number;
  readonly feasible: boolean;
  readonly sdfFit: ImNailFitEvaluation;
} | {
  readonly verification: 'unverified';
  readonly minClearanceMm: null;
  readonly maxBreachMm: null;
  readonly feasible: false;
  readonly sdfFit?: undefined;
});

export interface RpmFeasibilityResult {
  readonly rule: RpmDecisionRule;
  readonly totalBendDeg: number;
  readonly minCanalDiameterMm: number;
  readonly nailSpecId?: string;
  readonly nailLengthMm?: number;
  readonly nailDiameterMm: number;
  readonly noCut: RpmCandidatePlan;
  readonly singleCut: RpmCandidatePlan;
  readonly bifocal: RpmCandidatePlan;
  readonly recommended: RpmCandidatePlan | null;
  readonly solveMs: number;
}

/** Fits a unit direction vector via least-squares linear regression along a contiguous slice of 3D points. */
function fitLineDirection(pts: readonly Vec3[]): { centroid: Vec3; dir: Vec3 } {
  const n = pts.length;
  let cx = 0, cy = 0, cz = 0;
  for (const p of pts) { cx += p[0]; cy += p[1]; cz += p[2]; }
  const centroid: Vec3 = [cx / n, cy / n, cz / n];
  const endVec = sub3(pts[n - 1], pts[0]);
  // Simple power/Jacobi on 3x3 covariance of centered points, oriented from pts[0] -> pts[n-1].
  let xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, zz = 0;
  for (const p of pts) {
    const dx = p[0] - centroid[0], dy = p[1] - centroid[1], dz = p[2] - centroid[2];
    xx += dx * dx; xy += dx * dy; xz += dx * dz;
    yy += dy * dy; yz += dy * dz; zz += dz * dz;
  }
  // Exact 3x3 symmetric Jacobi eigen-decomposition (4 sweeps = machine precision).
  const a = [[xx, xy, xz], [xy, yy, yz], [xz, yz, zz]];
  const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 6; sweep++) {
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]] as const) {
      const apq = a[p][q];
      if (Math.abs(apq) < 1e-14) continue;
      const tau = (a[q][q] - a[p][p]) / (2 * apq);
      const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
      const c = 1 / Math.sqrt(1 + t * t);
      const s = t * c;
      const app = a[p][p] - t * apq;
      const aqq = a[q][q] + t * apq;
      a[p][p] = app; a[q][q] = aqq; a[p][q] = 0; a[q][p] = 0;
      for (let r = 0; r < 3; r++) {
        if (r !== p && r !== q) {
          const arp = a[r][p], arq = a[r][q];
          a[r][p] = c * arp - s * arq; a[p][r] = a[r][p];
          a[r][q] = s * arp + c * arq; a[q][r] = a[r][q];
        }
        const vrp = v[r][p], vrq = v[r][q];
        v[r][p] = c * vrp - s * vrq;
        v[r][q] = s * vrp + c * vrq;
      }
    }
  }
  let bestCol = 0;
  if (a[1][1] > a[bestCol][bestCol]) bestCol = 1;
  if (a[2][2] > a[bestCol][bestCol]) bestCol = 2;
  let dir: Vec3 = unit3([v[0][bestCol], v[1][bestCol], v[2][bestCol]]) ?? unit3(endVec) ?? [0, 0, -1];
  if (dot3(dir, endVec) < 0) dir = scale3(dir, -1);
  return { centroid, dir };
}

/**
 * Given a corrected centerline polyline `(points, radii)` and a nail radius, searches for a straight IM nail
 * axis `(entry, tip)` that maximizes the minimum clearance `min_i (r_i - dist(p_i, line) - nailRadius)`
 * (Chebyshev minimax center of the transverse offset cloud, with exact endpoint projection).
 */
function optimizeStraightNailInCanal(
  points: readonly Vec3[],
  radii: readonly number[],
  nailRadiusMm: number,
  fixedDir?: Vec3,
): { entry: Vec3; tip: Vec3; minClearanceMm: number; maxBreachMm: number; maxOffsetMm: number } {
  const dir = (fixedDir && unit3(fixedDir)) || fitLineDirection(points).dir;
  const ref: Vec3 = Math.abs(dir[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const uAxis = unit3(cross3(dir, ref)) ?? [1, 0, 0];
  const vAxis = unit3(cross3(dir, uAxis)) ?? [0, 1, 0];

  // Project all stations into `(s, u, v)` relative to `points[0]`.
  const p0 = points[0];
  const uv: [number, number][] = [];
  let sMin = Infinity, sMax = -Infinity;
  let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
  for (let i = 0; i < points.length; i++) {
    const d = sub3(points[i], p0);
    const s = dot3(d, dir);
    const u = dot3(d, uAxis);
    const v = dot3(d, vAxis);
    uv.push([u, v]);
    if (s < sMin) sMin = s;
    if (s > sMax) sMax = s;
    if (u < uMin) uMin = u;
    if (u > uMax) uMax = u;
    if (v < vMin) vMin = v;
    if (v > vMax) vMax = v;
  }

  // Start at bounding-box midpoint (exact Chebyshev center for 1D symmetric bends!) then coordinate-refine
  // `(u0, v0, du/ds, dv/ds)` to maximize worst-case clearance `min_i (r_i - offset_i - nailRadius)`.
  let u0 = 0.5 * (uMin + uMax);
  let v0 = 0.5 * (vMin + vMax);
  let su = 0;
  let sv = 0;
  const sMid = 0.5 * (sMin + sMax);
  const sSpan = Math.max(1, sMax - sMin);
  const sList = points.map(p => dot3(sub3(p, p0), dir) - sMid);

  const evalLine = (cu: number, cv: number, msu: number, msv: number) => {
    let minClear = Infinity;
    let maxOff = 0;
    for (let i = 0; i < points.length; i++) {
      const off = Math.hypot(uv[i][0] - (cu + msu * sList[i]), uv[i][1] - (cv + msv * sList[i]));
      const clear = radii[i] - off - nailRadiusMm;
      if (clear < minClear) minClear = clear;
      if (off > maxOff) maxOff = off;
    }
    return { minClear, maxOff };
  };

  let best = evalLine(u0, v0, su, sv);
  let stepPos = Math.max(0.5, Math.hypot(uMax - uMin, vMax - vMin) * 0.25);
  let stepSlope = fixedDir ? 0 : stepPos / sSpan;
  for (let iter = 0; iter < 18; iter++) {
    let improved = false;
    for (const [du, dv, dsu, dsv] of [
      [stepPos, 0, 0, 0], [-stepPos, 0, 0, 0],
      [0, stepPos, 0, 0], [0, -stepPos, 0, 0],
      ...(stepSlope > 0 ? [
        [0, 0, stepSlope, 0], [0, 0, -stepSlope, 0],
        [0, 0, 0, stepSlope], [0, 0, 0, -stepSlope],
      ] : []),
    ]) {
      const cand = evalLine(u0 + du, v0 + dv, su + dsu, sv + dsv);
      if (cand.minClear > best.minClear + 1e-6) {
        u0 += du; v0 += dv; su += dsu; sv += dsv;
        best = cand;
        improved = true;
      }
    }
    if (!improved) {
      stepPos *= 0.5;
      stepSlope *= 0.5;
      if (stepPos < 1e-3) break;
    }
  }

  const pointAt = (s: number): Vec3 => {
    const ds = s - sMid;
    return add3(
      add3(p0, scale3(dir, s)),
      add3(scale3(uAxis, u0 + su * ds), scale3(vAxis, v0 + sv * ds)),
    );
  };
  const entry = pointAt(sMin);
  const tip = pointAt(sMax);
  return {
    entry,
    tip,
    minClearanceMm: best.minClear,
    maxBreachMm: Math.max(0, -best.minClear),
    maxOffsetMm: best.maxOff,
  };
}

/** Transforms pre-op centerline stations by an osteotomy plan's fragment transforms. */
function transformStations(
  stations: readonly CanalStation[],
  cuts: readonly OsteotomyCutSpec[],
  evaluation: OsteotomyPlanEvaluation,
): { points: Vec3[]; radii: number[]; fragmentIndices: number[] } {
  const points: Vec3[] = [];
  const radii: number[] = [];
  const fragmentIndices: number[] = [];
  const append = (station: CanalStation, index: number) => {
    points.push(applyRigid3(evaluation.fragmentTransforms[index], station.point));
    radii.push(station.inscribedRadiusMm);
    fragmentIndices.push(index);
  };
  for (const station of stations) {
    const index = fragmentIndexForPoint(station.point, cuts);
    append(station, index);
    const cut = cuts[index];
    // Both cut faces contain the station. A translation gives each copy a distinct post-op position.
    if (index < cuts.length && Math.abs(dot3(sub3(station.point, cut.origin), cut.normal)) <= 1e-8) {
      append(station, index + 1);
    }
  }
  return { points, radii, fragmentIndices };
}

/** Builds a clean alignment cut rotating `distDir` onto `proxDir` at `origin` with editable Euler angles. */
function makeAlignmentCut(
  id: string,
  origin: Vec3,
  proxDir: Vec3,
  distDir: Vec3,
  boneDiameterMm: number | undefined,
  translationMm: Vec3 = [0, 0, 0],
): OsteotomyCutSpec {
  // Normal points proximally (opposite to `proxDir`, which runs proximal -> distal).
  const normal = unit3(scale3(add3(proxDir, distDir), -0.5)) ?? scale3(proxDir, -1);
  const deg = angleBetween3(distDir, proxDir) ?? 0;
  const rawAxis = cross3(distDir, proxDir);
  const axis = unit3(rawAxis) ?? [0, 1, 0];
  const q = deg > 1e-4 ? quatFromAxisAngle(axis, deg) : ([0, 0, 0, 1] as Quat);
  const euler = decomposeCutRotation(q, normal);
  return {
    id,
    origin,
    normal,
    coronalDeg: euler.coronalDeg,
    sagittalDeg: euler.sagittalDeg,
    axialDeg: euler.axialDeg,
    translationMm,
    wedgeMode: 'neutral',
    boneDiameterMm,
  };
}

/** Exact 3D closest-point CORA intersection between two fitted shaft axes `(p1, d1)` and `(p2, d2)`. */
function fitCoraIntersection(
  p1: Vec3,
  d1: Vec3,
  p2: Vec3,
  d2: Vec3,
  fallback: Vec3,
): { origin: Vec3; translationMm: Vec3 } {
  const b = dot3(d1, d2);
  const denom = 1 - b * b;
  if (denom < 1e-4) return { origin: fallback, translationMm: [0, 0, 0] };
  const w0 = sub3(p1, p2);
  const d = dot3(d1, w0);
  const e = dot3(d2, w0);
  const t = (b * e - d) / denom;
  const s = (e - b * d) / denom;
  const q1 = add3(p1, scale3(d1, t));
  const q2 = add3(p2, scale3(d2, s));
  // Guard against near-parallel noise shooting the intersection far from the shaft.
  if (dist3(q2, fallback) > 18 || dist3(q1, q2) > 12) {
    return { origin: fallback, translationMm: [0, 0, 0] };
  }
  return { origin: q2, translationMm: sub3(q1, q2) };
}

export function hasContinuousCanal(centerline: CanalCenterline): centerline is CanalCenterline & { minRadiusMm: number } {
  return centerline.continuous && centerline.missingSliceCount === 0
    && centerline.segments.length === 1 && centerline.minRadiusMm !== null;
}

/**
 * Isolates the tubular diaphyseal medullary canal from a full-bone centerline by trimming metaphyseal/epiphyseal
 * flares (such as femoral head spheres or distal condylar cavities where the cavity widens sharply or shifts
 * laterally into the femoral neck). Diaphysis-only centerlines pass through unchanged.
 */
export function isolateDiaphysealStations(centerline: CanalCenterline): readonly CanalStation[] {
  const raw = centerline.stations;
  if (raw.length < 2) return raw;
  const ordered = raw[0].point[2] >= raw[raw.length - 1].point[2] ? raw : [...raw].reverse();
  if (ordered.length < 10 || !hasContinuousCanal(centerline)) return ordered;

  const radii = ordered.map(s => s.inscribedRadiusMm).sort((a, b) => a - b);
  const shaftRadius = radii[Math.floor(radii.length * 0.35)];
  const flareRadius = Math.max(shaftRadius * 1.45, shaftRadius + 2.8);
  // Only terminal flares may be removed. Every station between the two shaft ends remains in the plan.
  let start = 0;
  let end = ordered.length;
  while (start < end && ordered[start].inscribedRadiusMm > flareRadius) start++;
  while (end > start && ordered[end - 1].inscribedRadiusMm > flareRadius) end--;
  return end - start >= 8 ? ordered.slice(start, end) : ordered;
}

/**
 * Automated Single-Cut vs. Bifocal RPM (Reverse Planning Method) feasibility solver:
 * analyzes the 3D endosteal canal centerline `r(s)` (verifying each candidate against the
 * exact Rust/WASM 3D endosteal BVH SDF), compares no cut with single-cut and bifocal candidates,
 * and reports the fewest cuts with a clearance-confirmed trajectory among those tested.
 */
export async function solveSingleVsBifocalRpm(options: {
  readonly centerline: CanalCenterline;
  readonly nailDiameterMm: number;
  readonly nailSpecId?: string;
  readonly nailLengthMm?: number;
  readonly endosteumMesh?: SurgicalTriMesh;
  readonly boneDiameterMm?: number;
  readonly queryEndosteumSdf: EndostealSdfBatchQuery;
}): Promise<RpmFeasibilityResult> {
  const t0 = performance.now();
  // Ensure stations are ordered proximal (+Z) -> distal (-Z) and isolated to the tubular diaphyseal canal.
  if (!hasContinuousCanal(options.centerline)) {
    throw new Error('RPM requires a continuous canal across the planned trajectory.');
  }
  const rawStations = options.centerline.stations;
  if (rawStations.length < 6) {
    throw new Error('At least 6 canal centerline stations are required for RPM feasibility planning.');
  }
  const stations = isolateDiaphysealStations(options.centerline);
  const n = stations.length;
  const pts = stations.map(s => s.point);
  const nailRadiusMm = options.nailDiameterMm * 0.5;
  const boneDiameterMm = options.boneDiameterMm;
  const minCanalDiameterMm = 2 * options.centerline.minRadiusMm;
  const nailSpec = options.nailSpecId ? findImNailSpec(options.nailSpecId) : null;
  if (nailSpec && nailSpec.id !== options.nailSpecId) throw new Error('Unknown IM nail model.');
  const bowRadiusMm = nailSpec?.anteriorBowRadiusMm ?? null;
  if (typeof options.queryEndosteumSdf !== 'function') throw new Error('RPM requires endosteal surface verification.');

  // 1. Fit proximal and distal shaft directions from outer ~20% end segments.
  const endSpan = Math.max(3, Math.floor(n * 0.2));
  const proxFit = fitLineDirection(pts.slice(0, endSpan));
  const distFit = fitLineDirection(pts.slice(n - endSpan));
  const totalBendDeg = angleBetween3(proxFit.dir, distFit.dir) ?? 0;

  // Helper to evaluate a candidate plan (both fast analytical centerline and optional exact BVH SDF verification).
  const evaluateCandidate = async (
    label: RpmCandidatePlan['label'],
    cuts: readonly OsteotomyCutSpec[],
    alignDir?: Vec3,
  ): Promise<RpmCandidatePlan> => {
    const evaluation = evaluateOsteotomyPlan(cuts);
    const transformed = transformStations(stations, cuts, evaluation);
    const opt = optimizeStraightNailInCanal(transformed.points, transformed.radii, nailRadiusMm, alignDir);
    const retrograde = nailSpec?.family === 'femoral-retrograde';
    const entry = retrograde ? opt.tip : opt.entry;
    const toward = retrograde ? opt.entry : opt.tip;
    const tip = options.nailLengthMm === undefined ? toward
      : imNailTipAtLength(entry, toward, options.nailLengthMm, bowRadiusMm);
    if (!tip) throw new Error('Invalid length for the selected IM nail.');
    const pose: RpmPose = { label, cuts, evaluation, nailEntry: entry, nailTip: tip, maxCenterlineOffsetMm: opt.maxOffsetMm };
    try {
      const fit = await evaluateImNailFit({
        entry, tip,
        anteriorBowRadiusMm: bowRadiusMm,
        diameterMm: options.nailDiameterMm,
        endosteumMesh: options.endosteumMesh,
        cuts,
        fragmentTransforms: evaluation.fragmentTransforms,
        queryEndosteumSdf: options.queryEndosteumSdf,
        tightMarginMm: nailSpec?.recommendedClearanceMm,
      });
      return { ...pose, verification: 'verified', feasible: fit.feasible, minClearanceMm: fit.minClearanceMm,
        maxBreachMm: fit.maxBreachMm, sdfFit: fit };
    } catch (error) {
      if (!(error instanceof NailFitUnverifiedError)) throw error;
      return { ...pose, verification: 'unverified', feasible: false, minClearanceMm: null, maxBreachMm: null };
    }
  };

  // 2. Candidate 0: No osteotomy (straight nail as-is).
  const noCut = await evaluateCandidate('0-cut', []);

  // Test pivots along the entire shaft where both pieces have enough stations to define an axis.
  // Fit each end using only stations on its side of the candidate cut.
  const loIdx = 2;
  const hiIdx = n - 3;
  type SingleCandidate = { cut: OsteotomyCutSpec; dir: Vec3; index: number; clearance: number };
  const bestSingle: [SingleCandidate | null, SingleCandidate | null] = [null, null];
  const tried = new Set<number>();
  const testSingle = (idx: number) => {
    if (tried.has(idx)) return;
    tried.add(idx);
    const dir = idx + 1 >= endSpan ? proxFit.dir : fitLineDirection(pts.slice(0, idx + 1)).dir;
    const distal = n - idx >= endSpan ? distFit.dir : fitLineDirection(pts.slice(idx)).dir;
    const cut = makeAlignmentCut('cut-1', pts[idx], dir, distal, boneDiameterMm);
    const transformed = transformStations(stations, [cut], evaluateOsteotomyPlan([cut]));
    const score = (candidate: OsteotomyCutSpec, points: readonly Vec3[], slot: 0 | 1) => {
      const { minClearanceMm } = optimizeStraightNailInCanal(points, transformed.radii, nailRadiusMm, dir);
      if (!bestSingle[slot] || minClearanceMm > bestSingle[slot].clearance) {
        bestSingle[slot] = { cut: candidate, dir, index: idx, clearance: minClearanceMm };
      }
    };
    score(cut, transformed.points, 0);

    // Align the transverse envelopes of the two fragments. This also tests translation-only
    // osteotomies when the proximal and distal axes are parallel but laterally offset.
    const { mlAxis, apAxis } = cutPlaneBasis(dir);
    const extents = [
      { minU: Infinity, maxU: -Infinity, minV: Infinity, maxV: -Infinity },
      { minU: Infinity, maxU: -Infinity, minV: Infinity, maxV: -Infinity },
    ];
    for (let i = 0; i < transformed.points.length; i++) {
      const bounds = extents[transformed.fragmentIndices[i]];
      const u = dot3(transformed.points[i], mlAxis), v = dot3(transformed.points[i], apAxis);
      bounds.minU = Math.min(bounds.minU, u);
      bounds.maxU = Math.max(bounds.maxU, u);
      bounds.minV = Math.min(bounds.minV, v);
      bounds.maxV = Math.max(bounds.maxV, v);
    }
    const [fixed, moved] = extents;
    const du = (fixed.minU + fixed.maxU - moved.minU - moved.maxU) * 0.5;
    const dv = (fixed.minV + fixed.maxV - moved.minV - moved.maxV) * 0.5;
    const shift = Math.hypot(du, dv);
    if (Number.isFinite(shift) && shift > 1e-4) {
      const translationMm = add3(scale3(mlAxis, du), scale3(apAxis, dv));
      const points = transformed.points.map((p, i) => transformed.fragmentIndices[i] === 1 ? add3(p, translationMm) : p);
      score({ ...cut, translationMm }, points, 1);
    }
  };

  const step = Math.max(1, Math.ceil((hiIdx - loIdx) / 32));
  for (let idx = loIdx; idx <= hiIdx; idx += step) testSingle(idx);
  testSingle(hiIdx);
  for (const winner of [...bestSingle]) {
    if (winner) {
      for (let idx = Math.max(loIdx, winner.index - step); idx <= Math.min(hiIdx, winner.index + step); idx++) testSingle(idx);
    }
  }
  const centered = bestSingle[0];
  if (!centered) throw new Error('Unable to fit a single-cut candidate.');
  let singleCut = await evaluateCandidate('single-cut', [centered.cut], centered.dir);
  const shifted = bestSingle[1];
  if (shifted) {
    const translated = await evaluateCandidate('single-cut', [shifted.cut], shifted.dir);
    // Among alternatives for a single cut, a verified fit wins. If none fits, one
    // unresolved alternative prevents claiming that both alternatives breached.
    if ((translated.feasible && !singleCut.feasible)
      || (!singleCut.feasible && translated.verification === 'unverified')
      || (singleCut.verification === 'verified' && translated.verification === 'verified'
        && translated.minClearanceMm > singleCut.minClearanceMm)) {
      singleCut = translated;
    }
  }

  // Fit three piecewise-linear shaft segments for a bifocal candidate.
  // For each pair of candidate apex indices `(i1, i2)`, compute maximum perpendicular error of all points to the
  // 3-segment polyline `pts[0]->pts[i1]->pts[i2]->pts[n-1]` (exact apex recovery in < 2 ms!).
  const minSeg = Math.max(3, Math.floor(n * 0.16));
  const segPointDistSq = (p: Vec3, a: Vec3, b: Vec3): number => {
    const ab = sub3(b, a);
    const lenSq = dot3(ab, ab);
    if (lenSq < 1e-12) return dot3(sub3(p, a), sub3(p, a));
    const t = Math.max(0, Math.min(1, dot3(sub3(p, a), ab) / lenSq));
    const d = sub3(p, add3(a, scale3(ab, t)));
    return dot3(d, d);
  };
  let bestI1 = Math.floor(n / 3);
  let bestI2 = Math.floor((2 * n) / 3);
  let bestBiErrSq = Infinity;
  const biStep = Math.max(1, Math.floor(n / 36));
  const searchPair = (i1Start: number, i1End: number, i2Start: number, i2End: number, step: number) => {
    for (let i1 = i1Start; i1 <= i1End; i1 += step) {
      for (let i2 = Math.max(i1 + minSeg, i2Start); i2 <= i2End; i2 += step) {
        let maxErrSq = 0;
        for (let k = 0; k < i1; k++) {
          const e = segPointDistSq(pts[k], pts[0], pts[i1]);
          if (e > maxErrSq) maxErrSq = e;
        }
        if (maxErrSq >= bestBiErrSq) continue;
        for (let k = i1; k < i2; k++) {
          const e = segPointDistSq(pts[k], pts[i1], pts[i2]);
          if (e > maxErrSq) maxErrSq = e;
        }
        if (maxErrSq >= bestBiErrSq) continue;
        for (let k = i2; k < n; k++) {
          const e = segPointDistSq(pts[k], pts[i2], pts[n - 1]);
          if (e > maxErrSq) maxErrSq = e;
        }
        if (maxErrSq < bestBiErrSq) {
          bestBiErrSq = maxErrSq;
          bestI1 = i1;
          bestI2 = i2;
        }
      }
    }
  };
  searchPair(minSeg, n - 2 * minSeg, 2 * minSeg, n - minSeg, biStep);
  if (biStep > 1) {
    searchPair(
      Math.max(minSeg, bestI1 - biStep),
      Math.min(n - 2 * minSeg, bestI1 + biStep),
      Math.max(2 * minSeg, bestI2 - biStep),
      Math.min(n - minSeg, bestI2 + biStep),
      1,
    );
  }

  const fit0 = fitLineDirection(pts.slice(0, bestI1 + 1));
  const fit1 = fitLineDirection(pts.slice(bestI1, bestI2 + 1));
  const fit2 = fitLineDirection(pts.slice(bestI2));
  const cora1 = fitCoraIntersection(fit0.centroid, fit0.dir, fit1.centroid, fit1.dir, pts[bestI1]);
  const cora2 = fitCoraIntersection(fit1.centroid, fit1.dir, fit2.centroid, fit2.dir, pts[bestI2]);
  const biCut1 = makeAlignmentCut('cut-1', cora1.origin, fit0.dir, fit1.dir, boneDiameterMm, cora1.translationMm);
  const biCut2 = makeAlignmentCut('cut-2', cora2.origin, fit1.dir, fit2.dir, boneDiameterMm, cora2.translationMm);
  const bifocal = await evaluateCandidate('bifocal', [biCut1, biCut2]);

  // Prefer the feasible tested plan with the fewest cuts. No angular correction target is specified.
  const candidates = [noCut, singleCut, bifocal];
  const recommended = candidates.find(plan => plan.feasible) ?? null;
  let rule: RpmDecisionRule;
  if (recommended === noCut) rule = 'no-cut-needed';
  else if (recommended === singleCut) rule = 'single-cut-feasible';
  else if (recommended === bifocal) rule = 'bifocal-feasible';
  else rule = candidates.some(plan => plan.verification === 'unverified') ? 'verification-incomplete' : 'no-feasible-candidate';

  return {
    rule,
    totalBendDeg,
    minCanalDiameterMm,
    nailDiameterMm: options.nailDiameterMm,
    nailSpecId: options.nailSpecId,
    nailLengthMm: options.nailLengthMm,
    noCut,
    singleCut,
    bifocal,
    recommended,
    solveMs: performance.now() - t0,
  };
}
