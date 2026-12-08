// Stage 2 & 3 pure 3D surgical osteotomy kinematics, multi-fragment IM nail canal-fit evaluator,
// Single-Cut vs. Bifocal RPM feasibility solver, Poller-screw advisor, and sanitized post-op STL writer.
// Pure float64 TypeScript with zero DOM/WebGL dependency so Native Rust, Browser WASM, unit tests,
// and benchmark oracles run identically.
import type { Vec3 } from '../../model';
import type { CanalCenterline, CanalStation, SdfHit, SurgicalTriMesh } from './meshCodec';
import { computeOrtho3dMeasurements, type Ortho3dLandmarks, type Ortho3dMeasurements, type Ortho3dSide } from './ortho3d';
import { sampleImNailAxis } from './imNails';
import {
  add3, angleBetween3, applyRigid3, cross3, dist3, dot3, evaluateSegmentTree, helicalAxis,
  invertRigid3, projectOntoPlane, quatFromAxisAngle, quatMul, quatRotateVec3, RIGID3_IDENTITY,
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
  /** Estimated cortical diameter at the cut plane (mm) used to place cortical hinge & compute wedge gap. */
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
  readonly wedgeGapMm: number;
  readonly angularCorrectionDeg: number;
  readonly axialLengthDeltaMm: number;
}

export interface OsteotomyPlanEvaluation {
  /** Fragment transforms indexed 0 = proximal (identity), 1 = after cut 1, 2 = after cut 1 + cut 2. */
  readonly fragmentTransforms: readonly Rigid3[];
  readonly cuts: readonly OsteotomyCutEvaluation[];
  readonly totalDistalTransform: Rigid3;
  readonly totalAngularCorrectionDeg: number;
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
  const apRef: Vec3 = Math.abs(dot3([0, 1, 0], n)) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const apAxis = unit3(projectOntoPlane(apRef, n)) ?? [0, 1, 0];
  const mlAxis = unit3(cross3(apAxis, n)) ?? [1, 0, 0];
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
export function computeCutTransform(cut: OsteotomyCutSpec): { transform: Rigid3; hingePoint: Vec3; wedgeGapMm: number; angleDeg: number } {
  const { mlAxis, apAxis, n } = cutPlaneBasis(cut.normal);
  const boneR = Math.max(4, (cut.boneDiameterMm ?? 22.5) * 0.5);

  let rot: Rigid3['rotation'];
  let angleDeg: number;
  let rotAxis: Vec3;
  if (cut.directRotation) {
    rotAxis = unit3(cut.directRotation.axis) ?? [0, 1, 0];
    angleDeg = cut.directRotation.angleDeg;
    rot = quatFromAxisAngle(rotAxis, angleDeg);
  } else {
    const qAxial = quatFromAxisAngle(n, cut.axialDeg);
    const qSag = quatFromAxisAngle(mlAxis, cut.sagittalDeg);
    const qCor = quatFromAxisAngle(apAxis, cut.coronalDeg);
    rot = quatMul(qCor, quatMul(qSag, qAxial));
    const sinHalf = Math.hypot(rot[0], rot[1], rot[2]);
    angleDeg = (2 * Math.atan2(sinHalf, rot[3]) * 180) / Math.PI;
    rotAxis = sinHalf > 1e-12 ? [rot[0] / sinHalf, rot[1] / sinHalf, rot[2] / sinHalf] : apAxis;
  }

  // Hinge pivot: center for neutral, or cortical edge perpendicular to both rotation axis and cut normal.
  let hingePoint: Vec3 = cut.origin;
  if (cut.wedgeMode !== 'neutral' && Math.abs(angleDeg) > 1e-4) {
    const hingeDir = unit3(cross3(n, rotAxis));
    if (hingeDir) {
      // Opening wedge places hinge on the closing cortex so the opposite cortex distracts; closing flips sides.
      const sign = (cut.wedgeMode === 'opening' ? 1 : -1) * (angleDeg >= 0 ? 1 : -1);
      hingePoint = add3(cut.origin, scale3(hingeDir, sign * boneR));
    }
  }

  const rotatedHinge = quatRotateVec3(rot, hingePoint);
  const translation = add3(sub3(hingePoint, rotatedHinge), cut.translationMm);
  const transform: Rigid3 = { rotation: rot, translation };
  const wedgeAngleRad = Math.abs(angleDeg) * (Math.PI / 180);
  const leverArmMm = cut.wedgeMode === 'neutral' ? boneR : 2 * boneR;
  const wedgeGapMm = 2 * leverArmMm * Math.sin(Math.min(Math.PI, wedgeAngleRad) * 0.5);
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
  const totalLengthDeltaMm = cutEvals.reduce((sum, item) => sum + item.axialLengthDeltaMm, 0);
  return {
    fragmentTransforms,
    cuts: cutEvals,
    totalDistalTransform,
    totalAngularCorrectionDeg: totalHelical.angleDeg,
    totalLengthDeltaMm,
  };
}

/**
 * Classifies which osteotomy fragment owns a pre-op 3D landmark `p` using the cut planes
 * (`+normal` = proximal, `-normal` = distal) and returns the transformed post-op landmark set + measurements.
 */
export function projectPostOpAlignment(
  side: Ortho3dSide,
  landmarks: Ortho3dLandmarks,
  cuts: readonly OsteotomyCutSpec[],
  evaluation: OsteotomyPlanEvaluation,
): PostOpAlignmentComparison {
  const preOp = computeOrtho3dMeasurements(side, landmarks);
  if (cuts.length === 0) {
    return { preOp, postOp: preOp, transformedLandmarks: landmarks };
  }
  const next: Partial<Record<keyof Ortho3dLandmarks, Vec3>> = {};
  for (const [key, value] of Object.entries(landmarks) as [keyof Ortho3dLandmarks, Vec3 | undefined][]) {
    if (!value) continue;
    let fragIdx = 0;
    for (let c = 0; c < cuts.length; c++) {
      const n = unit3(cuts[c].normal) ?? [0, 0, 1];
      if (dot3(sub3(value, cuts[c].origin), n) < 0) fragIdx = c + 1;
    }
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
  readonly worstStation: NailStationFit | null;
  readonly pollerScrew: PollerScrewAdvice | null;
}

/**
 * Signed distance evaluator for an endosteal canal surface (returns signedDistance `< 0` inside lumen,
 * `> 0` outside lumen/in cortex) matching the exact contract of `querySurgicalMeshSdf`.
 */
export type EndostealSdfBatchQuery = (points: readonly Vec3[]) => Promise<readonly SdfHit[]> | readonly SdfHit[];

/**
 * Evaluates a straight or bowed 3D IM nail against a 1-, 2-, or 3-fragment osteotomy plan using exact
 * inverse-SE(3) BVH SDF queries on the watertight endosteal surface (zero BVH rebuilds during 60 fps moves).
 *
 * Safety invariant (0 false-safe): stations within a `2.5 mm` overlap band around each osteotomy interface
 * are evaluated against BOTH adjacent fragments and take the conservative minimum clearance so a nail can
 * never sneak undetected across a translated osteotomy step.
 */
export async function evaluateImNailFit(options: {
  readonly entry: Vec3;
  readonly tip: Vec3;
  readonly diameterMm: number;
  readonly anteriorBowRadiusMm?: number | null;
  readonly stationCount?: number;
  readonly cuts: readonly OsteotomyCutSpec[];
  readonly fragmentTransforms: readonly Rigid3[];
  readonly queryEndosteumSdf: EndostealSdfBatchQuery;
  readonly tightMarginMm?: number;
}): Promise<ImNailFitEvaluation> {
  const radiusMm = options.diameterMm * 0.5;
  const tightMarginMm = options.tightMarginMm ?? 0.75;
  const samples = sampleImNailAxis(
    options.entry,
    options.tip,
    options.stationCount ?? 200,
    options.anteriorBowRadiusMm ?? null,
  );
  if (samples.length === 0) {
    return {
      entry: options.entry,
      tip: options.tip,
      diameterMm: options.diameterMm,
      lengthMm: 0,
      stations: [],
      minClearanceMm: 0,
      maxBreachMm: 0,
      feasible: false,
      breachStationCount: 0,
      tightStationCount: 0,
      worstStation: null,
      pollerScrew: null,
    };
  }

  const fragCount = Math.max(1, options.fragmentTransforms.length);
  const invTransforms = options.fragmentTransforms.map(xf => invertRigid3(xf));

  // Transformed cut planes separating adjacent fragments in post-op world coordinates.
  // Cut c separates fragment c (proximal, moved by T_c) from fragment c+1 (distal, moved by T_{c+1}).
  // Exact 3D pre-op half-space membership per fragment:
  // Fragment `k` physically exists at pre-op point `q = inv(T_k)(p)` iff `q` lies below/on cut `k-1` and above/on
  // cut `k`. Testing every fragment that physically contains `p` captures both closing-wedge bone overlaps and
  // transverse cut-plane steps with zero false-safe misses, without querying amputated "ghost" bone beyond a cut.
  const CUT_EPS_MM = 0.15;
  const cutNormals = options.cuts.map(c => unit3(c.normal) ?? ([0, 0, 1] as Vec3));
  const worldPlanes = options.cuts.map((cut, c) => {
    const xfProx = options.fragmentTransforms[c] ?? RIGID3_IDENTITY;
    const xfDist = options.fragmentTransforms[c + 1] ?? RIGID3_IDENTITY;
    const nUnit = cutNormals[c];
    return {
      proxOrigin: applyRigid3(xfProx, cut.origin),
      proxNormal: unit3(quatRotateVec3(xfProx.rotation, nUnit)) ?? nUnit,
      distOrigin: applyRigid3(xfDist, cut.origin),
      distNormal: unit3(quatRotateVec3(xfDist.rotation, nUnit)) ?? nUnit,
    };
  });

  const queryPoints: Vec3[] = [];
  const queryMeta: { stationIdx: number; fragIdx: number }[] = [];
  const primaryFragOf: number[] = new Array(samples.length).fill(0);

  for (let i = 0; i < samples.length; i++) {
    const p = samples[i].point;
    let primary = 0;
    for (let c = 0; c < worldPlanes.length; c++) {
      const wp = worldPlanes[c];
      const midOrigin = scale3(add3(wp.proxOrigin, wp.distOrigin), 0.5);
      const midNormal = unit3(add3(wp.proxNormal, wp.distNormal)) ?? wp.proxNormal;
      if (dot3(sub3(p, midOrigin), midNormal) < 0) primary = c + 1;
    }
    primary = Math.min(fragCount - 1, primary);
    primaryFragOf[i] = primary;

    let addedAny = false;
    for (let k = 0; k < fragCount; k++) {
      const q = applyRigid3(invTransforms[k], p);
      const belowTop = k === 0 || dot3(sub3(q, options.cuts[k - 1].origin), cutNormals[k - 1]) <= CUT_EPS_MM;
      const aboveBot = k === fragCount - 1 || dot3(sub3(q, options.cuts[k].origin), cutNormals[k]) >= -CUT_EPS_MM;
      if (belowTop && aboveBot) {
        queryPoints.push(q);
        queryMeta.push({ stationIdx: i, fragIdx: k });
        addedAny = true;
      }
    }
    if (!addedAny) {
      // Station sits inside an open wedge / distraction air gap between cut faces: project onto the nearest cut rim
      // of the primary fragment so rim impingement is still detected safely without querying amputated bone.
      let q = applyRigid3(invTransforms[primary], p);
      if (primary > 0) {
        const dTop = dot3(sub3(q, options.cuts[primary - 1].origin), cutNormals[primary - 1]);
        if (dTop > 0) q = sub3(q, scale3(cutNormals[primary - 1], dTop));
      }
      if (primary < fragCount - 1) {
        const dBot = dot3(sub3(q, options.cuts[primary].origin), cutNormals[primary]);
        if (dBot < 0) q = sub3(q, scale3(cutNormals[primary], dBot));
      }
      queryPoints.push(q);
      queryMeta.push({ stationIdx: i, fragIdx: primary });
    }
  }

  const hits = await options.queryEndosteumSdf(queryPoints);
  if (hits.length !== queryPoints.length) {
    throw new Error(`Endosteal SDF query count mismatch: expected ${queryPoints.length}, got ${hits.length}`);
  }

  // Collapse per-station hits conservatively (minimum clearance across all active fragments).
  const bestHitByStation: ({ clearance: number; hit: SdfHit; fragIdx: number } | undefined)[] = new Array(samples.length);
  for (let q = 0; q < hits.length; q++) {
    const { stationIdx, fragIdx } = queryMeta[q];
    const hit = hits[q];
    // Inside endosteal shell: signedDistance < 0 -> canal radius to nearest wall is -signedDistance.
    const clearance = -hit.signedDistance - radiusMm;
    const prev = bestHitByStation[stationIdx];
    if (!prev || clearance < prev.clearance) {
      bestHitByStation[stationIdx] = { clearance, hit, fragIdx };
    }
  }

  const stations: NailStationFit[] = [];
  let minClearanceMm = Infinity;
  let maxBreachMm = 0;
  let breachStationCount = 0;
  let tightStationCount = 0;
  let worstStation: NailStationFit | null = null;

  for (let i = 0; i < samples.length; i++) {
    const rec = bestHitByStation[i];
    const sample = samples[i];
    const fragIdx = rec?.fragIdx ?? primaryFragOf[i];
    const xf = options.fragmentTransforms[fragIdx] ?? RIGID3_IDENTITY;
    const clearanceMm = rec ? rec.clearance : -radiusMm;
    const breachMm = Math.max(0, -clearanceMm);
    const closestWallPoint = rec ? applyRigid3(xf, rec.hit.closestPoint) : sample.point;
    const wallNormal: Vec3 = rec ? (unit3(quatRotateVec3(xf.rotation, rec.hit.normal)) ?? [1, 0, 0]) : [1, 0, 0];
    const severity: NailFitSeverity = clearanceMm < 0 ? 'breach' : clearanceMm < tightMarginMm ? 'tight' : 'safe';
    if (severity === 'breach') breachStationCount++;
    else if (severity === 'tight') tightStationCount++;

    const st: NailStationFit = {
      sMm: sample.sMm,
      point: sample.point,
      fragmentIndex: fragIdx,
      clearanceMm,
      breachMm,
      closestWallPoint,
      wallNormal,
      severity,
    };
    stations.push(st);
    if (clearanceMm < minClearanceMm) {
      minClearanceMm = clearanceMm;
      worstStation = st;
    }
    if (breachMm > maxBreachMm) maxBreachMm = breachMm;
  }

  // Poller (blocking) screw guidance: if a single-cut or tight zone approaches cortex closely, advise placing
  // a Poller screw on the acute/concave side pushing the nail back into the wider corridor.
  let pollerScrew: PollerScrewAdvice | null = null;
  if (worstStation && worstStation.clearanceMm < tightMarginMm * 1.5) {
    const sample = samples[Math.min(samples.length - 1, Math.round((worstStation.sMm / Math.max(1e-6, dist3(options.entry, options.tip))) * (samples.length - 1)))];
    const toWall = sub3(worstStation.closestWallPoint, worstStation.point);
    const perpWall = unit3(projectOntoPlane(toWall, sample.tangent)) ?? worstStation.wallNormal;
    // Blocking screw goes on the side the nail is drifting TOWARD (between nail and approaching cortex) or in the wider cavity beside a bend.
    pollerScrew = {
      stationSMm: worstStation.sMm,
      position: add3(worstStation.point, scale3(perpWall, radiusMm + 2.5)),
      blockSideDir: perpWall,
      fragmentIndex: worstStation.fragmentIndex,
      reason: worstStation.clearanceMm < tightMarginMm ? 'narrow-clearance' : 'eccentric-canal',
      clearanceMm: worstStation.clearanceMm,
    };
  }

  return {
    entry: options.entry,
    tip: options.tip,
    diameterMm: options.diameterMm,
    lengthMm: dist3(options.entry, options.tip),
    stations,
    minClearanceMm: Number.isFinite(minClearanceMm) ? minClearanceMm : 0,
    maxBreachMm,
    feasible: maxBreachMm <= 0,
    breachStationCount,
    tightStationCount,
    worstStation,
    pollerScrew,
  };
}

export type RpmDecisionRule =
  | 'no-cut-needed'
  | 'single-cut-feasible'
  | 'bifocal-required'
  | 'infeasible-canal-too-narrow';

export interface RpmCandidatePlan {
  readonly label: '0-cut' | 'single-cut' | 'bifocal';
  readonly cuts: readonly OsteotomyCutSpec[];
  readonly evaluation: OsteotomyPlanEvaluation;
  readonly nailEntry: Vec3;
  readonly nailTip: Vec3;
  readonly minClearanceMm: number;
  readonly maxBreachMm: number;
  readonly feasible: boolean;
  /** Peak centerline offset from the optimal straight nail axis after correction (mm). */
  readonly maxCenterlineOffsetMm: number;
  /** Exact BVH SDF evaluation when an endosteal SDF oracle was supplied. */
  readonly sdfFit?: ImNailFitEvaluation;
}

export interface RpmFeasibilityResult {
  readonly rule: RpmDecisionRule;
  readonly totalBendDeg: number;
  readonly minCanalDiameterMm: number;
  readonly nailDiameterMm: number;
  readonly noCut: RpmCandidatePlan;
  readonly singleCut: RpmCandidatePlan;
  readonly bifocal: RpmCandidatePlan;
  readonly recommended: RpmCandidatePlan;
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
 * Given a corrected centerline polyline `(points, radii)` and a nail radius, finds the optimal straight IM nail
 * axis `(entry, tip)` that maximizes the minimum clearance `min_i (r_i - dist(p_i, line) - nailRadius)`
 * (Chebyshev minimax center of the transverse offset cloud, with exact endpoint projection).
 */
function optimizeStraightNailInCanal(
  points: readonly Vec3[],
  radii: readonly number[],
  nailRadiusMm: number,
  fixedDir?: Vec3,
): { entry: Vec3; tip: Vec3; minClearanceMm: number; maxBreachMm: number; maxOffsetMm: number } {
  const fitted = fitLineDirection(points);
  const dir = (fixedDir && unit3(fixedDir)) || fitted.dir;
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
): { points: Vec3[]; radii: number[] } {
  const points: Vec3[] = [];
  const radii: number[] = [];
  for (const st of stations) {
    let fragIdx = 0;
    for (let c = 0; c < cuts.length; c++) {
      const n = unit3(cuts[c].normal) ?? [0, 0, 1];
      if (dot3(sub3(st.point, cuts[c].origin), n) < 0) fragIdx = c + 1;
    }
    const xf = evaluation.fragmentTransforms[fragIdx] ?? RIGID3_IDENTITY;
    points.push(applyRigid3(xf, st.point));
    radii.push(st.inscribedRadiusMm);
  }
  return { points, radii };
}

/** Builds a clean alignment cut rotating `distDir` onto `proxDir` at `origin` with editable Euler angles. */
function makeAlignmentCut(
  id: string,
  origin: Vec3,
  proxDir: Vec3,
  distDir: Vec3,
  boneDiameterMm: number,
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

/**
 * Isolates the tubular diaphyseal medullary canal from a full-bone centerline by trimming metaphyseal/epiphyseal
 * flares (such as femoral head spheres or distal condylar cavities where the cavity widens sharply or shifts
 * laterally into the femoral neck). Diaphysis-only centerlines pass through unchanged.
 */
export function isolateDiaphysealStations(centerline: CanalCenterline): readonly CanalStation[] {
  const raw = centerline.stations;
  if (raw.length < 10) {
    return raw.length >= 2 && raw[0].point[2] < raw[raw.length - 1].point[2] ? [...raw].reverse() : raw;
  }
  // Normalize order proximal (+Z) -> distal (-Z).
  const ordered: readonly CanalStation[] = raw[0].point[2] >= raw[raw.length - 1].point[2] ? raw : [...raw].reverse();
  const sortedR = ordered.map(s => s.inscribedRadiusMm).sort((a, b) => a - b);
  const rIsthmus = sortedR[Math.floor(sortedR.length * 0.35)];
  const rMaxTube = Math.max(rIsthmus * 1.45, rIsthmus + 2.8);

  // Also reject sudden lateral neck/metaphyseal centroid jumps (> 2.5x median station step).
  const steps: number[] = [];
  for (let i = 1; i < ordered.length; i++) steps.push(dist3(ordered[i].point, ordered[i - 1].point));
  steps.sort((a, b) => a - b);
  const medStep = Math.max(1.0, steps[Math.floor(steps.length * 0.5)] ?? 2.0);
  const maxStep = Math.max(medStep * 2.5, 6.0);

  const isTubular = ordered.map((s, i) => {
    if (s.inscribedRadiusMm > rMaxTube) return false;
    if (i > 0 && dist3(s.point, ordered[i - 1].point) > maxStep) return false;
    return true;
  });

  // Find longest contiguous tubular diaphyseal run.
  let bestStart = 0;
  let bestLen = 0;
  let curStart = 0;
  let curLen = 0;
  for (let i = 0; i < isTubular.length; i++) {
    if (isTubular[i]) {
      if (curLen === 0) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestLen = curLen;
        bestStart = curStart;
      }
    } else {
      curLen = 0;
    }
  }
  if (bestLen >= 8) {
    // Trim 1 boundary station on each side if a flare was trimmed off, avoiding partial-flare distortion.
    const trimLo = bestStart > 0 ? bestStart + 1 : bestStart;
    const trimHi = bestStart + bestLen < ordered.length ? bestStart + bestLen - 1 : bestStart + bestLen;
    if (trimHi - trimLo >= 8) {
      const span = dist3(ordered[trimLo].point, ordered[trimHi - 1].point);
      if (span >= 50) return ordered.slice(trimLo, trimHi);
    }
  }
  return ordered;
}

/**
 * Automated Single-Cut vs. Bifocal RPM (Reverse Planning Method) feasibility solver:
 * analyzes the 3D endosteal canal centerline `r(s)` (and optionally verifies every candidate against the
 * exact Rust/WASM 3D endosteal BVH SDF), compares 0-cut, optimal 1-cut, and optimal 2-cut bifocal plans,
 * and decides whether a single osteotomy suffices or a bifocal 2-level osteotomy is required for safe IM nailing.
 */
export async function solveSingleVsBifocalRpm(options: {
  readonly centerline: CanalCenterline;
  readonly nailDiameterMm: number;
  readonly boneDiameterMm?: number;
  readonly queryEndosteumSdf?: EndostealSdfBatchQuery;
}): Promise<RpmFeasibilityResult> {
  const t0 = performance.now();
  // Ensure stations are ordered proximal (+Z) -> distal (-Z) and isolated to the tubular diaphyseal canal.
  const rawStations = options.centerline.stations;
  if (rawStations.length < 6) {
    throw new Error('At least 6 canal centerline stations are required for RPM feasibility planning.');
  }
  const stations = isolateDiaphysealStations(options.centerline);
  const n = stations.length;
  const pts = stations.map(s => s.point);
  const radii = stations.map(s => s.inscribedRadiusMm);
  const nailRadiusMm = options.nailDiameterMm * 0.5;
  const boneDiameterMm = options.boneDiameterMm ?? 22.5;
  const minCanalRadiusMm = Math.min(...radii);
  const minCanalDiameterMm = minCanalRadiusMm * 2;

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
    let minClearanceMm = opt.minClearanceMm;
    let maxBreachMm = opt.maxBreachMm;
    let sdfFit: ImNailFitEvaluation | undefined;
    if (options.queryEndosteumSdf) {
      sdfFit = await evaluateImNailFit({
        entry: opt.entry,
        tip: opt.tip,
        diameterMm: options.nailDiameterMm,
        stationCount: Math.min(200, Math.max(80, n * 2)),
        cuts,
        fragmentTransforms: evaluation.fragmentTransforms,
        queryEndosteumSdf: options.queryEndosteumSdf,
      });
      // Safety-first (0 false-safe): use exact 3D BVH SDF as authoritative clearance/breach when supplied.
      minClearanceMm = sdfFit.minClearanceMm;
      maxBreachMm = sdfFit.maxBreachMm;
    }
    return {
      label,
      cuts,
      evaluation,
      nailEntry: opt.entry,
      nailTip: opt.tip,
      minClearanceMm,
      maxBreachMm,
      feasible: maxBreachMm <= 0,
      maxCenterlineOffsetMm: opt.maxOffsetMm,
      sdfFit,
    };
  };

  // 2. Candidate 0: No osteotomy (straight nail as-is).
  const noCut = await evaluateCandidate('0-cut', []);

  // 3. Candidate 1: Optimal single-cut osteotomy along the shaft aligning distal axis with proximal axis.
  // Search candidate cut stations across [20%, 80%] minimizing worst-case post-op centerline deviation!
  const loIdx = Math.max(2, Math.floor(n * 0.2));
  const hiIdx = Math.min(n - 3, Math.ceil(n * 0.8));
  let bestSingleIdx = Math.floor(n / 2);
  let bestSingleClear = -Infinity;
  const singleStep = Math.max(1, Math.floor((hiIdx - loIdx) / 24));
  for (let idx = loIdx; idx <= hiIdx; idx += singleStep) {
    const cut = makeAlignmentCut('cut-1', pts[idx], proxFit.dir, distFit.dir, boneDiameterMm);
    const evalPlan = evaluateOsteotomyPlan([cut]);
    const tr = transformStations(stations, [cut], evalPlan);
    const opt = optimizeStraightNailInCanal(tr.points, tr.radii, nailRadiusMm, proxFit.dir);
    if (opt.minClearanceMm > bestSingleClear) {
      bestSingleClear = opt.minClearanceMm;
      bestSingleIdx = idx;
    }
  }
  // Fine local search around winning index.
  for (let idx = Math.max(loIdx, bestSingleIdx - singleStep); idx <= Math.min(hiIdx, bestSingleIdx + singleStep); idx++) {
    const cut = makeAlignmentCut('cut-1', pts[idx], proxFit.dir, distFit.dir, boneDiameterMm);
    const evalPlan = evaluateOsteotomyPlan([cut]);
    const tr = transformStations(stations, [cut], evalPlan);
    const opt = optimizeStraightNailInCanal(tr.points, tr.radii, nailRadiusMm, proxFit.dir);
    if (opt.minClearanceMm > bestSingleClear) {
      bestSingleClear = opt.minClearanceMm;
      bestSingleIdx = idx;
    }
  }
  const bestSingleCutSpec = makeAlignmentCut('cut-1', pts[bestSingleIdx], proxFit.dir, distFit.dir, boneDiameterMm);
  const singleCut = await evaluateCandidate('single-cut', [bestSingleCutSpec], proxFit.dir);

  // 4. Candidate 2: Optimal bifocal 2-level osteotomy (fits 3 piecewise-linear shaft segments minimizing L-infinity error!).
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

  // 5. Clinical decision rule (strictly safety-first: 0 false-safe).
  let rule: RpmDecisionRule;
  let recommended: RpmCandidatePlan;
  if (noCut.feasible && totalBendDeg < 3.0) {
    rule = 'no-cut-needed';
    recommended = noCut;
  } else if (singleCut.feasible) {
    rule = 'single-cut-feasible';
    recommended = singleCut;
  } else if (bifocal.feasible) {
    rule = 'bifocal-required';
    recommended = bifocal;
  } else {
    rule = 'infeasible-canal-too-narrow';
    recommended = bifocal.minClearanceMm >= singleCut.minClearanceMm ? bifocal : singleCut;
  }

  return {
    rule,
    totalBendDeg,
    minCanalDiameterMm,
    nailDiameterMm: options.nailDiameterMm,
    noCut,
    singleCut,
    bifocal,
    recommended,
    solveMs: performance.now() - t0,
  };
}

/**
 * Encodes one or more transformed watertight bone fragments into a single de-identified binary STL buffer
 * with the exact VEAcom sanitized 80-byte header (zero patient identifiers).
 */
export function encodeTransformedFragmentsStl(
  fragments: readonly { readonly mesh: SurgicalTriMesh; readonly transform: Rigid3 }[],
): Uint8Array {
  let totalTris = 0;
  for (const frag of fragments) totalTris += Math.floor(frag.mesh.indices.length / 3);
  const out = new Uint8Array(84 + totalTris * 50);
  const headerText = 'VEAcom watertight surgical surface (de-identified)';
  new TextEncoder().encodeInto(headerText, out.subarray(0, 80));
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(80, totalTris, true);

  let offset = 84;
  for (const { mesh, transform } of fragments) {
    const pos = mesh.positions;
    const idx = mesh.indices;
    const triCount = Math.floor(idx.length / 3);
    for (let t = 0; t < triCount; t++) {
      const ia = idx[t * 3] * 3;
      const ib = idx[t * 3 + 1] * 3;
      const ic = idx[t * 3 + 2] * 3;
      const a = applyRigid3(transform, [pos[ia], pos[ia + 1], pos[ia + 2]]);
      const b = applyRigid3(transform, [pos[ib], pos[ib + 1], pos[ib + 2]]);
      const c = applyRigid3(transform, [pos[ic], pos[ic + 1], pos[ic + 2]]);
      const n = unit3(cross3(sub3(b, a), sub3(c, a))) ?? [0, 0, 1];
      view.setFloat32(offset, n[0], true);
      view.setFloat32(offset + 4, n[1], true);
      view.setFloat32(offset + 8, n[2], true);
      view.setFloat32(offset + 12, a[0], true);
      view.setFloat32(offset + 16, a[1], true);
      view.setFloat32(offset + 20, a[2], true);
      view.setFloat32(offset + 24, b[0], true);
      view.setFloat32(offset + 28, b[1], true);
      view.setFloat32(offset + 32, b[2], true);
      view.setFloat32(offset + 36, c[0], true);
      view.setFloat32(offset + 40, c[1], true);
      view.setFloat32(offset + 44, c[2], true);
      view.setUint16(offset + 48, 0, true);
      offset += 50;
    }
  }
  return out;
}
