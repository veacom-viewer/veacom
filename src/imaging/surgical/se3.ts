// Universal 3D surgical rigid-body geometry in patient millimetres (DICOM LPS: +x Left, +y Posterior, +z Superior).
// Pure float64 with no DOM or WebGL dependency: unit quaternions, SE(3) composition and inversion, orthonormal
// anatomical frames, hierarchical rigid segment trees (for multi-level osteotomies and fracture fragments), and exact
// Chasles screw-axis (3D helical CORA) decomposition.
import type { Vec3 } from '../../model';

const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;

/** Unit quaternion `[x, y, z, w]` representing a right-handed 3D rotation. */
export type Quat = readonly [number, number, number, number];
export const QUAT_IDENTITY: Quat = [0, 0, 0, 1];

export const add3 = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub3 = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale3 = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot3 = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross3 = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const norm3 = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
export const dist3 = (a: Vec3, b: Vec3): number => norm3(sub3(a, b));

export function unit3(a: Vec3): Vec3 | null {
  const len = norm3(a);
  return len > 1e-12 && Number.isFinite(len) ? [a[0] / len, a[1] / len, a[2] / len] : null;
}

/** Unsigned angle in degrees `[0, 180]` between two 3D directions, or null if either is degenerate. */
export function angleBetween3(a: Vec3, b: Vec3): number | null {
  const ua = unit3(a), ub = unit3(b);
  if (!ua || !ub) return null;
  return Math.acos(Math.max(-1, Math.min(1, dot3(ua, ub)))) * DEG;
}

/** Project a 3D vector onto the plane perpendicular to unit normal `planeNormal`. */
export function projectOntoPlane(v: Vec3, planeNormal: Vec3): Vec3 {
  const n = unit3(planeNormal);
  if (!n) return v;
  return sub3(v, scale3(n, dot3(v, n)));
}

/** Signed angle in degrees `(-180, 180]` from `a` to `b` projected onto the plane with normal `planeNormal` (right-hand rule). */
export function projectedSignedAngle(a: Vec3, b: Vec3, planeNormal: Vec3): number | null {
  const n = unit3(planeNormal);
  if (!n) return null;
  const pa = unit3(projectOntoPlane(a, n));
  const pb = unit3(projectOntoPlane(b, n));
  if (!pa || !pb) return null;
  return Math.atan2(dot3(cross3(pa, pb), n), dot3(pa, pb)) * DEG;
}

export function quatNormalize(q: Quat): Quat {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!(len > 1e-15)) return QUAT_IDENTITY;
  const sign = q[3] < 0 ? -1 : 1;
  return [sign * q[0] / len, sign * q[1] / len, sign * q[2] / len, sign * q[3] / len];
}

export function quatConjugate(q: Quat): Quat {
  return [-q[0], -q[1], -q[2], q[3]];
}

export function quatMul(a: Quat, b: Quat): Quat {
  const [ax, ay, az, aw] = a, [bx, by, bz, bw] = b;
  return quatNormalize([
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ]);
}

export function quatRotateVec3(q: Quat, v: Vec3): Vec3 {
  const [qx, qy, qz, qw] = q;
  // v' = v + 2 w (q_v x v) + 2 (q_v x (q_v x v))
  const tx = 2 * (qy * v[2] - qz * v[1]);
  const ty = 2 * (qz * v[0] - qx * v[2]);
  const tz = 2 * (qx * v[1] - qy * v[0]);
  return [
    v[0] + qw * tx + (qy * tz - qz * ty),
    v[1] + qw * ty + (qz * tx - qx * tz),
    v[2] + qw * tz + (qx * ty - qy * tx),
  ];
}

export function quatFromAxisAngle(axis: Vec3, degrees: number): Quat {
  const u = unit3(axis);
  if (!u || !Number.isFinite(degrees)) return QUAT_IDENTITY;
  const half = degrees * RAD * 0.5;
  const s = Math.sin(half), c = Math.cos(half);
  return quatNormalize([u[0] * s, u[1] * s, u[2] * s, c]);
}

/** Shortest-arc unit quaternion rotating direction `from` onto `to`. */
export function quatFromTo(from: Vec3, to: Vec3): Quat {
  const u = unit3(from), v = unit3(to);
  if (!u || !v) return QUAT_IDENTITY;
  const d = dot3(u, v);
  if (d > 1 - 1e-12) return QUAT_IDENTITY;
  if (d < -1 + 1e-12) {
    const ortho = unit3(cross3(Math.abs(u[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0], u));
    return ortho ? [ortho[0], ortho[1], ortho[2], 0] : QUAT_IDENTITY;
  }
  const c = cross3(u, v);
  return quatNormalize([c[0], c[1], c[2], 1 + d]);
}

/** Unit quaternion from right-handed orthonormal columns `(ex, ey, ez)` representing rotation matrix `[ex ey ez]`. */
export function quatFromBasis(ex: Vec3, ey: Vec3, ez: Vec3): Quat {
  const m00 = ex[0], m01 = ey[0], m02 = ez[0];
  const m10 = ex[1], m11 = ey[1], m12 = ez[1];
  const m20 = ex[2], m21 = ey[2], m22 = ez[2];
  const trace = m00 + m11 + m22;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2;
    return quatNormalize([(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, 0.25 * s]);
  }
  if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    return quatNormalize([0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s]);
  }
  if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    return quatNormalize([(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s]);
  }
  const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
  return quatNormalize([(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s]);
}

/** Decomposes a unit quaternion into `(axis, angleDeg)` with `angleDeg in [0, 180]`. */
export function quatToAxisAngle(q: Quat): { axis: Vec3; angleDeg: number } {
  const n = quatNormalize(q);
  const sinHalf = Math.hypot(n[0], n[1], n[2]);
  if (sinHalf < 1e-12) return { axis: [0, 0, 1], angleDeg: 0 };
  const angleDeg = 2 * Math.atan2(sinHalf, n[3]) * DEG;
  return { axis: [n[0] / sinHalf, n[1] / sinHalf, n[2] / sinHalf], angleDeg };
}

/** Rigid motion in SE(3) in patient millimetres: `applyRigid3(m, p) = R(m.rotation) * p + m.translation`. */
export interface Rigid3 {
  readonly rotation: Quat;
  readonly translation: Vec3;
}

export const RIGID3_IDENTITY: Rigid3 = { rotation: QUAT_IDENTITY, translation: [0, 0, 0] };

export function applyRigid3(m: Rigid3, p: Vec3): Vec3 {
  return add3(quatRotateVec3(m.rotation, p), m.translation);
}

export function applyRotation3(m: Rigid3, v: Vec3): Vec3 {
  return quatRotateVec3(m.rotation, v);
}

/** Builds an SE(3) rigid motion rotating by `degrees` about `pivot` along `axis`, then translating by `shift`. */
export function rigid3AboutPivot(pivot: Vec3, axis: Vec3, degrees: number, shift: Vec3 = [0, 0, 0]): Rigid3 {
  const rotation = quatFromAxisAngle(axis, degrees);
  const rotatedPivot = quatRotateVec3(rotation, pivot);
  const translation = add3(sub3(pivot, rotatedPivot), shift);
  return { rotation, translation };
}

/** Composes two SE(3) motions so `applyRigid3(composeRigid3(outer, inner), p) === applyRigid3(outer, applyRigid3(inner, p))`. */
export function composeRigid3(outer: Rigid3, inner: Rigid3): Rigid3 {
  return {
    rotation: quatMul(outer.rotation, inner.rotation),
    translation: add3(quatRotateVec3(outer.rotation, inner.translation), outer.translation),
  };
}

/** Exact SE(3) inverse: `applyRigid3(invertRigid3(m), applyRigid3(m, p)) === p`. */
export function invertRigid3(m: Rigid3): Rigid3 {
  const invRot = quatConjugate(quatNormalize(m.rotation));
  return {
    rotation: invRot,
    translation: scale3(quatRotateVec3(invRot, m.translation), -1),
  };
}

export function isIdentityRigid3(m: Rigid3, epsMm = 1e-9, epsDeg = 1e-9): boolean {
  const { angleDeg } = quatToAxisAngle(m.rotation);
  return angleDeg < epsDeg && norm3(m.translation) < epsMm;
}

/** Column-major 4x4 matrix array directly usable by `THREE.Matrix4.fromArray(...)`. */
export function rigid3ToColumnMajor4(m: Rigid3): number[] {
  const ex = quatRotateVec3(m.rotation, [1, 0, 0]);
  const ey = quatRotateVec3(m.rotation, [0, 1, 0]);
  const ez = quatRotateVec3(m.rotation, [0, 0, 1]);
  const [tx, ty, tz] = m.translation;
  return [
    ex[0], ex[1], ex[2], 0,
    ey[0], ey[1], ey[2], 0,
    ez[0], ez[1], ez[2], 0,
    tx, ty, tz, 1,
  ];
}

/** Orthonormal patient-mm anatomical coordinate frame (always right-handed in local coordinates). */
export interface AnatomicalFrame {
  readonly origin: Vec3;
  readonly side: 'R' | 'L';
  /** Unit vector pointing laterally (`-x` for R, `+x` for L in standard LPS). */
  readonly lateral: Vec3;
  /** Unit vector pointing posteriorly (`+y` in standard LPS). */
  readonly posterior: Vec3;
  /** Unit vector pointing superiorly (`+z` in standard LPS). */
  readonly superior: Vec3;
}

/** Standard upright DICOM LPS anatomical frame centred at `origin`. */
export function lpsFrame(origin: Vec3, side: 'R' | 'L'): AnatomicalFrame {
  return {
    origin,
    side,
    lateral: side === 'R' ? [-1, 0, 0] : [1, 0, 0],
    posterior: [0, 1, 0],
    superior: [0, 0, 1],
  };
}

/** Constructs an orthonormal anatomical frame from a primary superior axis and lateral hint (Gram-Schmidt). */
export function frameFromAxes(origin: Vec3, superiorHint: Vec3, lateralHint: Vec3, side: 'R' | 'L'): AnatomicalFrame | null {
  const superior = unit3(superiorHint);
  if (!superior) return null;
  const lateral = unit3(projectOntoPlane(lateralHint, superior));
  if (!lateral) return null;
  // Keep posterior pointing toward +y in LPS regardless of side:
  // For L (lateral=+x, superior=+z), cross(superior, lateral) = (0,1,0) = +y (posterior).
  // For R (lateral=-x, superior=+z), cross(lateral, superior) = (0,1,0) = +y (posterior).
  const posterior = side === 'L' ? cross3(superior, lateral) : cross3(lateral, superior);
  return { origin, side, lateral, posterior, superior };
}

/** Express a world patient-mm point in local anatomical coordinates `[lateralMm, posteriorMm, superiorMm]`. */
export function toLocalFrame(frame: AnatomicalFrame, world: Vec3): Vec3 {
  const d = sub3(world, frame.origin);
  return [dot3(d, frame.lateral), dot3(d, frame.posterior), dot3(d, frame.superior)];
}

/** Map local anatomical coordinates `[lateralMm, posteriorMm, superiorMm]` back to world patient mm. */
export function fromLocalFrame(frame: AnatomicalFrame, local: Vec3): Vec3 {
  return add3(
    frame.origin,
    add3(
      add3(scale3(frame.lateral, local[0]), scale3(frame.posterior, local[1])),
      scale3(frame.superior, local[2]),
    ),
  );
}

/** Rigid motion mapping `from` frame exactly onto `to` frame (both having the same handedness/side). */
export function rigid3BetweenFrames(from: AnatomicalFrame, to: AnatomicalFrame): Rigid3 {
  const basisOf = (f: AnatomicalFrame): [Vec3, Vec3, Vec3] =>
    f.side === 'L' ? [f.lateral, f.posterior, f.superior] : [scale3(f.lateral, -1), f.posterior, f.superior];
  const qFrom = quatFromBasis(...basisOf(from));
  const qTo = quatFromBasis(...basisOf(to));
  const rotation = quatMul(qTo, quatConjugate(qFrom));
  const translation = sub3(to.origin, quatRotateVec3(rotation, from.origin));
  return { rotation, translation };
}

/** One node in a hierarchical 3D rigid segment tree (osteotomy levels or fracture fragments). */
export interface SegmentNode {
  readonly id: string;
  readonly parentId: string | null;
  readonly localMotion: Rigid3;
}

export interface EvaluatedSegment {
  readonly id: string;
  readonly local: Rigid3;
  readonly parent: Rigid3;
  readonly total: Rigid3;
}

/**
 * Evaluates a hierarchical rigid segment tree proximally to distally so every child composes cleanly with its
 * ancestors (`total = parent ∘ local`). Throws on missing parent IDs, duplicate IDs, or cycles.
 */
export function evaluateSegmentTree(nodes: readonly SegmentNode[]): Map<string, EvaluatedSegment> {
  const byId = new Map<string, SegmentNode>();
  for (const node of nodes) {
    if (byId.has(node.id)) throw new Error(`Duplicate segment id "${node.id}".`);
    byId.set(node.id, node);
  }
  const resolved = new Map<string, EvaluatedSegment>();
  const visiting = new Set<string>();

  const visit = (id: string): EvaluatedSegment => {
    const cached = resolved.get(id);
    if (cached) return cached;
    if (visiting.has(id)) throw new Error(`Cycle detected in segment tree at "${id}".`);
    const node = byId.get(id);
    if (!node) throw new Error(`Missing parent segment "${id}".`);
    visiting.add(id);
    const parent = node.parentId === null ? RIGID3_IDENTITY : visit(node.parentId).total;
    const total = composeRigid3(parent, node.localMotion);
    const entry: EvaluatedSegment = { id: node.id, local: node.localMotion, parent, total };
    visiting.delete(id);
    resolved.set(id, entry);
    return entry;
  };

  for (const node of nodes) visit(node.id);
  return resolved;
}

/** Exact Chasles screw-axis decomposition (3D helical CORA) of an SE(3) rigid motion. */
export interface HelicalAxis {
  /** Whether the motion has a well-defined rotation axis (false for pure translation or identity). */
  readonly hasRotation: boolean;
  /** Unit screw axis direction (right-hand rule for `angleDeg >= 0`). */
  readonly axis: Vec3;
  /** Point lying on the screw axis closest to `referencePoint` (in patient mm). */
  readonly point: Vec3;
  /** Rotation magnitude in degrees `[0, 180]`. */
  readonly angleDeg: number;
  /** Signed translation along `axis` in millimetres (screw pitch). */
  readonly pitchMm: number;
}

/**
 * Decomposes any SE(3) rigid motion into its exact 3D helical screw axis (Chasles' theorem: the 3D generalization
 * of Paley's CORA). When `referencePoint` is provided (e.g. a bone midpoint), `point` is projected along the screw
 * axis to sit closest to `referencePoint`.
 */
export function helicalAxis(motion: Rigid3, referencePoint: Vec3 = [0, 0, 0]): HelicalAxis {
  const { axis, angleDeg } = quatToAxisAngle(motion.rotation);
  const t = motion.translation;
  if (angleDeg < 1e-9) {
    const transLen = norm3(t);
    const dir = transLen > 1e-12 ? scale3(t, 1 / transLen) : [0, 0, 1] as Vec3;
    return { hasRotation: false, axis: dir, point: referencePoint, angleDeg: 0, pitchMm: transLen };
  }
  const pitchMm = dot3(t, axis);
  // Shift coordinates to `referencePoint` so large world coordinates do not lose precision:
  // In shifted coords p_rel = p - ref, motion is R * p_rel + t_ref where t_ref = applyRigid3(m, ref) - ref.
  const tRef = sub3(applyRigid3(motion, referencePoint), referencePoint);
  const tPerp = sub3(tRef, scale3(axis, dot3(tRef, axis)));
  // Solving (I - R) * p_perp = t_perp gives p_perp = 0.5 * t_perp + 0.5 * cot(theta / 2) * (axis x t_perp).
  const halfRad = angleDeg * RAD * 0.5;
  const cotHalf = Math.cos(halfRad) / Math.sin(halfRad);
  const pPerp = add3(scale3(tPerp, 0.5), scale3(cross3(axis, tPerp), 0.5 * cotHalf));
  return {
    hasRotation: true,
    axis,
    point: add3(referencePoint, pPerp),
    angleDeg,
    pitchMm,
  };
}
