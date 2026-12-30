import type { Vec3, Volume } from '../../model';
import { indexToWorld } from '../geometry';
import type { BoneComponent } from './boneComponents';
import { findLegBone, type LegPart } from './legBones';
import { fitSphere3D, type Ortho3dLandmarks, type Ortho3dSide } from './ortho3d';
import { add3, cross3, dist3, dot3, projectOntoPlane, scale3, sub3, unit3 } from './se3';

// Suggests the Ortho 3D landmarks from the surfaces of the segmented femur, tibia and fibula, with the definitions the
// measurements cite. A point whose own check fails is left out for the user to place.
const DEFAULT_THRESHOLD_HU = 325;

/** Lateral, posterior and superior unit vectors of one bone. */
interface Frame { l: Vec3; p: Vec3; u: Vec3 }
/** A surface point in a bone's own frame, in millimetres. */
type Local = [l: number, p: number, u: number];

/** The threshold that separates two bones across a joint also wears away their thin cortex. The bone is grown back to
 * SURFACE_HU, at most REACH_MM from where it stood, while its neighbours grow back too and stop it at the joint. */
const SURFACE_HU = 250;
const REACH_MM = 5;
/** A detached piece of the bone's own cortex is a short thin sheet. A solid piece is another bone, and a long one is a
 * contrast-filled artery. */
const MAX_SHEET_MM = 40;
const SOLID_RADIUS_MM = 1.5;
const MAX_SOLID_SHARE = 0.05;

/** A light Gaussian blur, so image noise does not move the surface. */
const BLUR_SIGMA_MM = 0.6;

function blur(hu: Float32Array, size: readonly number[], spacing: readonly number[]): Float32Array {
  const step = [1, size[0], size[0] * size[1]];
  for (let axis = 0; axis < 3; axis++) {
    const side = Math.exp(-(spacing[axis] ** 2) / (2 * BLUR_SIGMA_MM ** 2)), s = step[axis], line = s * size[axis];
    if (side < 0.01) continue;
    const from = hu.slice();
    for (let i = 0; i < hu.length; i++) {
      const at = i % line;
      if (at >= s && at < line - s) hu[i] = (from[i] + side * (from[i - s] + from[i + s])) / (1 + 2 * side);
    }
  }
  return hu;
}

/** Points where the bone's surface crosses SURFACE_HU, between a bone voxel and its neighbour. */
export function boneSurface(volume: Volume, bone: BoneComponent, thresholdHu: number): Vec3[] {
  const { series, data } = volume, [nx, ny] = series.dimensions, spacing = series.spacing;
  const lo = bone.indexMin.map((v, i) => Math.max(0, Math.floor(v - REACH_MM / spacing[i])));
  const size = bone.indexMax.map((v, i) => Math.min(series.dimensions[i] - 1, Math.ceil(v + REACH_MM / spacing[i])) - lo[i] + 1);
  const [w, h, d] = size, total = w * h * d;
  const hu = new Float32Array(total);
  for (let z = 0, i = 0; z < d; z++) for (let y = 0; y < h; y++) {
    const row = ((z + lo[2]) * ny + y + lo[1]) * nx + lo[0];
    for (let x = 0; x < w; x++) hu[i++] = data[row + x];
  }
  const smooth = blur(hu.slice(), size, spacing);
  const step = [1, w, w * h];
  const each = (i: number, visit: (j: number, axis: number, sign: number) => void) => {
    const at = [i % w, Math.floor(i / w) % h, Math.floor(i / (w * h))];
    for (let axis = 0; axis < 3; axis++) {
      if (at[axis] > 0) visit(i - step[axis], axis, -1);
      if (at[axis] < size[axis] - 1) visit(i + step[axis], axis, 1);
    }
  };
  // 1 is the bone, 2 a neighbour, 3 a thin detached piece that whichever bone reaches it takes over.
  const label = new Uint8Array(total);
  const flood = (start: number, value: number): number[] => {
    const found = [start];
    label[start] = value;
    for (let n = 0; n < found.length; n++) each(found[n], j => {
      if (label[j] !== value && hu[j] >= thresholdHu && (label[j] === 0 || value !== 3)) { label[j] = value; found.push(j); }
    });
    return found;
  };
  const own = flood(((bone.seed[2] - lo[2]) * h + bone.seed[1] - lo[1]) * w + bone.seed[0] - lo[0], 1);
  let queue = own.slice();
  const rx = Math.max(1, Math.round(SOLID_RADIUS_MM / spacing[0])), ry = Math.max(1, Math.round(SOLID_RADIUS_MM / spacing[1]));
  const inside = (i: number) => {
    const x = i % w, y = Math.floor(i / w) % h;
    if (x < rx || y < ry || x >= w - rx || y >= h - ry) return false;
    for (let dy = -ry; dy <= ry; dy++) for (let dx = -rx; dx <= rx; dx++) if (hu[i + dy * w + dx] < thresholdHu) return false;
    return true;
  };
  for (let i = 0; i < total; i++) {
    if (label[i] !== 0 || hu[i] < thresholdHu) continue;
    const piece = flood(i, 3);
    let top = 0;
    for (const j of piece) top = Math.max(top, j);
    // The scan runs upwards, so the piece starts at its lowest slice.
    const tall = (Math.floor(top / (w * h)) - Math.floor(i / (w * h))) * spacing[2];
    if (tall <= MAX_SHEET_MM && piece.filter(inside).length <= piece.length * MAX_SOLID_SHARE) continue;
    for (const j of piece) { label[j] = 2; queue.push(j); }
  }
  const reach = new Float32Array(total);
  while (queue.length) {
    const next: number[] = [];
    for (const i of queue) each(i, (j, axis) => {
      if (label[j] === 3) { for (const k of flood(j, label[i])) { reach[k] = reach[i]; next.push(k); } return; }
      const mm = reach[i] + spacing[axis];
      if (label[j] !== 0 || smooth[j] < SURFACE_HU || mm > REACH_MM) return;
      label[j] = label[i]; reach[j] = mm; next.push(j);
    });
    queue = next;
  }
  const points: Vec3[] = [];
  for (let i = 0; i < total; i++) {
    if (label[i] !== 1) continue;
    each(i, (j, axis, sign) => {
      if (label[j] === 1 || (label[j] !== 2 && smooth[j] >= SURFACE_HU)) return;
      const index: Vec3 = [i % w + lo[0], Math.floor(i / w) % h + lo[1], Math.floor(i / (w * h)) + lo[2]];
      index[axis] += sign * (label[j] === 2 ? 0.5 : Math.max(0, smooth[i] - SURFACE_HU) / Math.max(1, smooth[i] - smooth[j]));
      points.push(indexToWorld(series, index));
    });
  }
  return points;
}

const toLocal = (points: readonly Vec3[], f: Frame): Local[] => points.map(q => [dot3(q, f.l), dot3(q, f.p), dot3(q, f.u)]);
const toWorld = ([l, p, u]: Local, f: Frame): Vec3 => add3(add3(scale3(f.l, l), scale3(f.p, p)), scale3(f.u, u));

function frameFrom(up: Vec3, lateralHint: Vec3): Frame | null {
  const u = unit3(up), l = u && unit3(projectOntoPlane(lateralHint, u));
  if (!u || !l) return null;
  // Posterior is +Y in LPS on both sides.
  const across = cross3(u, l);
  return { u, l, p: across[1] >= 0 ? across : scale3(across, -1) };
}

function range(points: readonly Local[], axis: number): [number, number] {
  let min = Infinity, max = -Infinity;
  for (const q of points) { min = Math.min(min, q[axis]); max = Math.max(max, q[axis]); }
  return [min, max];
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/** The outermost point along one axis: the mean of the points within half a millimetre of it, so one noisy voxel weighs little. */
function outermost(points: readonly Local[], axis: number, sign: 1 | -1): Local | null {
  if (points.length < 10) return null;
  let best = -Infinity;
  for (const q of points) best = Math.max(best, q[axis] * sign);
  const near = points.filter(q => q[axis] * sign >= best - 0.5);
  return [0, 1, 2].map(i => near.reduce((sum, q) => sum + q[i], 0) / near.length) as Local;
}

/** Highest (or lowest) surface point of every 2 mm cell seen along the bone's axis. */
function jointSurface(points: readonly Local[], sign: 1 | -1): Local[] {
  const cells = new Map<string, Local>();
  for (const q of points) {
    const key = `${Math.round(q[0] / 2)},${Math.round(q[1] / 2)}`, old = cells.get(key);
    if (!old || q[2] * sign > old[2] * sign) cells.set(key, q);
  }
  return [...cells.values()];
}

/** Least-squares plane u = a + b l + c p, refitted without the cells more than 2 mm off it. */
function fitPlane(cells: readonly Local[]): ((l: number, p: number) => number) | null {
  let kept = cells.slice();
  const middle = median(kept.map(q => q[2]));
  kept = kept.filter(q => Math.abs(q[2] - middle) < 8);
  let plane: ((l: number, p: number) => number) | null = null;
  for (let pass = 0; pass < 4; pass++) {
    if (kept.length < 12) return null;
    const n = kept.length, [ml, mp, mu] = [0, 1, 2].map(i => kept.reduce((s, q) => s + q[i], 0) / n);
    let ll = 0, lp = 0, pp = 0, lu = 0, pu = 0;
    for (const q of kept) {
      const l = q[0] - ml, p = q[1] - mp, u = q[2] - mu;
      ll += l * l; lp += l * p; pp += p * p; lu += l * u; pu += p * u;
    }
    const det = ll * pp - lp * lp;
    if (!(det > 1e-6)) return null;
    const b = (lu * pp - pu * lp) / det, c = (pu * ll - lu * lp) / det;
    const fitted = (l: number, p: number) => mu + b * (l - ml) + c * (p - mp);
    plane = fitted;
    kept = cells.filter(q => Math.abs(q[2] - fitted(q[0], q[1])) < 2);
  }
  return kept.length >= cells.length * 0.4 ? plane : null;
}

/** Centre of the outer contour of one slice, from its farthest point in each of 36 directions. */
function sliceCentre(points: readonly Local[]): [number, number] | null {
  if (points.length < 20) return null;
  const [l0, l1] = range(points, 0), [p0, p1] = range(points, 1);
  let cl = (l0 + l1) / 2, cp = (p0 + p1) / 2;
  for (let pass = 0; pass < 5; pass++) {
    const far = new Map<number, [number, number, number]>();
    for (const [l, p] of points) {
      const r = Math.hypot(l - cl, p - cp), bin = Math.floor((Math.atan2(p - cp, l - cl) / Math.PI + 1) * 17.999);
      if (r > (far.get(bin)?.[2] ?? 0)) far.set(bin, [l, p, r]);
    }
    if (far.size < 24) return null;
    const ring = [...far].sort((a, b) => a[0] - b[0]).map(([, q]) => q);
    let area = 0, sl = 0, sp = 0;
    ring.forEach(([l, p], i) => {
      const [m, q] = ring[(i + 1) % ring.length], k = (l - cl) * (q - cp) - (m - cl) * (p - cp);
      area += k; sl += (l + m - 2 * cl) * k; sp += (p + q - 2 * cp) * k;
    });
    if (!(Math.abs(area) > 1)) return null;
    cl += sl / (3 * area); cp += sp / (3 * area);
  }
  return [cl, cp];
}

/** Sphere through the medial and superior surface of the femoral head, which the neck does not reach. */
function femoralHead(points: readonly Vec3[], medial: Vec3): Vec3 | null {
  let top = -Infinity;
  for (const q of points) top = Math.max(top, q[2]);
  const proximal = points.filter(q => q[2] > top - 80);
  let pole = proximal[0];
  for (const q of proximal) if (dot3(q, medial) > dot3(pole, medial)) pole = q;
  let centre = add3(pole, scale3(medial, -24)), radius = 24, fit = null;
  const facing = unit3(add3(scale3(medial, 0.7), [0, 0, 0.7]))!;
  for (let pass = 0; pass < 12; pass++) {
    const far = new Map<number, { q: Vec3; r: number }>();
    for (const q of proximal) {
      const v = sub3(q, centre), r = Math.hypot(...v);
      if (r > radius + 6 || r < radius - 8 || dot3(v, facing) < 0.1 * r) continue;
      const bin = Math.floor(Math.acos(v[2] / r) * 12) * 100 + Math.floor((Math.atan2(v[1], v[0]) + Math.PI) * 6);
      if (r > (far.get(bin)?.r ?? 0)) far.set(bin, { q, r });
    }
    let shell = [...far.values()].map(v => v.q);
    fit = fitSphere3D(shell);
    if (!fit) return null;
    const first = fit;
    // The fovea and osteophytes leave the sphere.
    shell = shell.filter(q => Math.abs(dist3(q, first.center) - first.radiusMm) < 2);
    fit = fitSphere3D(shell);
    if (!fit) return null;
    centre = fit.center; radius = fit.radiusMm;
  }
  return fit && fit.pointCount >= 60 && radius >= 17 && radius <= 32 && fit.rmsErrorMm <= 1 ? centre : null;
}

function femurLandmarks(points: readonly Vec3[], lateral: Vec3): Ortho3dLandmarks {
  const hip = femoralHead(points, scale3(lateral, -1));
  let frame = frameFrom([0, 0, 1], lateral)!;
  const out: Ortho3dLandmarks = hip ? { hipCentre: hip } : {};
  let local: Local[] = [], knee: Local | null = null, half = 0;
  for (let pass = 0; pass < 5; pass++) {
    local = toLocal(points, frame);
    const bottom = range(local, 2)[0];
    // The centre of the condylar width; the usual definitions of the knee centre lie close together (Moreland 1987).
    const [l0, l1] = range(local.filter(q => q[2] > bottom + 15 && q[2] < bottom + 35), 0);
    const mid = (l0 + l1) / 2;
    half = (l1 - l0) / 2;
    if (!(half > 25 && half < 60)) return out;
    const condyle = (sign: 1 | -1, height: number) => local.filter(q => q[2] < bottom + height && (q[0] - mid) * sign > half * 0.2);
    const distalM = outermost(condyle(-1, 20), 2, -1), distalL = outermost(condyle(1, 20), 2, -1);
    const backM = outermost(condyle(-1, 45), 1, 1), backL = outermost(condyle(1, 45), 1, 1);
    if (!distalM || !distalL || !backM || !backL) return out;
    const [p0, p1] = range(local.filter(q => q[2] > bottom + 15 && q[2] < bottom + 35), 1);
    knee = [mid, (p0 + p1) / 2, distalM[2] + (distalL[2] - distalM[2]) * (mid - distalM[0]) / (distalL[0] - distalM[0])];
    out.kneeCentre = toWorld(knee, frame);
    out.femoralCondyleMedial = toWorld(distalM, frame); out.femoralCondyleLateral = toWorld(distalL, frame);
    out.posteriorCondyleMedial = toWorld(backM, frame); out.posteriorCondyleLateral = toWorld(backL, frame);
    if (!hip || pass === 4) break;
    const next = frameFrom(sub3(hip, out.kneeCentre), sub3(out.posteriorCondyleLateral, out.posteriorCondyleMedial));
    if (!next) return out;
    frame = next;
  }
  if (!knee) return out;

  // Trochlear groove: the deepest point between the two anterior ridges, on the slice where it is deepest (Dejour 1994).
  let groove: Local | null = null, depth = 2;
  for (let u = knee[2] + 14; u <= knee[2] + 40; u += 2) {
    const front = new Map<number, Local>();
    for (const q of local) {
      if (Math.abs(q[2] - u) > 1.5) continue;
      const bin = Math.round(q[0] - knee[0]), old = front.get(bin);
      if (!old || q[1] < old[1]) front.set(bin, q);
    }
    const ridge = (sign: 1 | -1) => [...front].filter(([bin]) => bin * sign > 6 && bin * sign < half).map(([, q]) => q).sort((a, b) => a[1] - b[1]).at(0);
    const medial = ridge(-1), lateralRidge = ridge(1);
    if (!medial || !lateralRidge) continue;
    const floor = [...front.values()].filter(q => q[0] > medial[0] && q[0] < lateralRidge[0]).sort((a, b) => b[1] - a[1]).at(0);
    if (!floor) continue;
    const across = (floor[0] - medial[0]) / (lateralRidge[0] - medial[0]);
    const here = floor[1] - (medial[1] + across * (lateralRidge[1] - medial[1]));
    if (here > depth && here < 15) { depth = here; groove = floor; }
  }
  if (groove) out.trochlearGroove = toWorld(groove, frame);

  if (!hip) return out;
  // Base of the neck: the centre of the shaft just above the lesser trochanter (Murphy 1987). The lesser trochanter is
  // where the posteromedial surface stands out most from a straight line down the shaft.
  const hipU = dot3(hip, frame.u);
  const reach = (u: number) => {
    let best = -Infinity;
    for (const q of local) if (Math.abs(q[2] - u) <= 1.5) best = Math.max(best, q[1] * 0.8 - q[0] * 0.6);
    return best;
  };
  const from = hipU - 40, to = hipU - 100, a = reach(from), b = reach(to);
  let lesser = from, stand = 3;
  for (let u = from - 4; u > to; u -= 2) {
    const out3 = reach(u) - (a + (b - a) * (from - u) / (from - to));
    if (out3 > stand) { stand = out3; lesser = u; }
  }
  if (lesser === from) return out;
  const base = sliceCentre(local.filter(q => Math.abs(q[2] - (lesser + 15)) <= 1.5));
  if (base) {
    out.neckBase = toWorld([base[0], base[1], lesser + 15], frame);
    const tip = outermost(local.filter(q => q[0] > base[0] && q[2] > lesser), 2, 1);
    if (tip) out.greaterTrochanter = toWorld(tip, frame);
  }
  return out;
}

function tibiaLandmarks(points: readonly Vec3[], fibula: readonly Vec3[] | null, lateral: Vec3): Ortho3dLandmarks {
  let frame = frameFrom([0, 0, 1], lateral)!;
  let out: Ortho3dLandmarks = {}, local: Local[] = [], kneeU = 0, kneeL = 0;
  for (let pass = 0; pass < 5; pass++) {
    out = {};
    local = toLocal(points, frame);
    const [bottom, top] = range(local, 2);
    const rim = local.filter(q => q[2] > top - 28 && q[2] < top - 12);
    const [l0, l1] = range(rim, 0), [p0, p1] = range(rim, 1);
    kneeL = (l0 + l1) / 2;
    const half = (l1 - l0) / 2, midP = (p0 + p1) / 2, depth = p1 - p0;
    if (!(half > 25 && half < 60)) return {};
    // Each compartment between the tibial spines and the rim. The plane through it is the plateau.
    const surface = jointSurface(local.filter(q => q[2] > top - 28), 1);
    const compartment = (sign: 1 | -1) => fitPlane(surface.filter(q => {
      const l = (q[0] - kneeL) * sign / half;
      return l > 0.3 && l < 0.85 && Math.abs(q[1] - midP) < depth * 0.28;
    }));
    const medial = compartment(-1), lateralPlane = compartment(1);
    if (medial && lateralPlane) {
      const m: Local = [kneeL - half * 0.55, midP, medial(kneeL - half * 0.55, midP)];
      const l: Local = [kneeL + half * 0.55, midP, lateralPlane(kneeL + half * 0.55, midP)];
      out.tibialPlateauMedial = toWorld(m, frame); out.tibialPlateauLateral = toWorld(l, frame);
      kneeU = (m[2] + l[2]) / 2;
      out.tibialKnee = toWorld([kneeL, midP, kneeU], frame);
      // Slope is read on the medial plateau (Dejour & Bonnin 1994).
      out.plateauAnterior = toWorld([m[0], midP - depth * 0.28, medial(m[0], midP - depth * 0.28)], frame);
      out.plateauPosterior = toWorld([m[0], midP + depth * 0.28, medial(m[0], midP + depth * 0.28)], frame);
    } else return {};
    const back = (sign: 1 | -1) => outermost(local.filter(q => q[2] < kneeU - 5 && q[2] > kneeU - 20 && (q[0] - kneeL) * sign > half * 0.2), 1, 1);
    const backM = back(-1), backL = back(1);
    if (backM && backL) { out.proximalTibialPostMedial = toWorld(backM, frame); out.proximalTibialPostLateral = toWorld(backL, frame); }

    // The plafond lies lateral to the medial malleolus, which reaches further down.
    const distal = local.filter(q => q[2] < bottom + 45 && q[2] > bottom + 18);
    const [a0, a1] = range(distal, 0), width = a1 - a0;
    const [b0, b1] = range(distal.filter(q => q[0] > a0 + width * 0.4), 1), midB = (b0 + b1) / 2;
    const under = jointSurface(local.filter(q => q[2] < bottom + 30), -1).filter(q => Math.abs(q[1] - midB) < (b1 - b0) * 0.25);
    const plafond = fitPlane(under.filter(q => q[0] > a0 + width * 0.4 && q[0] < a1 - width * 0.12));
    if (plafond) {
      // The plafond ends where the surface leaves the plane: at the malleolus and at the lateral edge.
      const onPlane = (l: number) => {
        const strip = under.filter(q => Math.abs(q[0] - l) < 1.5);
        // The joint surface curves up a little before it turns down onto the malleolus.
        return strip.filter(q => { const off = q[2] - plafond(q[0], q[1]); return off > -2 && off < 5; }).length > strip.length * 0.6;
      };
      let m0 = a0 + width * 0.6, m1 = m0;
      while (m0 > a0 && onPlane(m0 - 1)) m0--;
      while (m1 < a1 && onPlane(m1 + 1)) m1++;
      const pm = m0 + (m1 - m0) * 0.15, pl = m1 - (m1 - m0) * 0.15, centre = (m0 + m1) / 2;
      out.plafondMedial = toWorld([pm, midB, plafond(pm, midB)], frame);
      out.plafondLateral = toWorld([pl, midB, plafond(pl, midB)], frame);
      const level = (q: Local) => Math.abs(q[2] - plafond(centre, midB)) < 8;
      const inner = outermost(local.filter(level), 0, -1), outer = fibula && outermost(toLocal(fibula, frame).filter(level), 0, 1);
      if (inner) out.medialMalleolus = toWorld(inner, frame);
      if (outer) out.lateralMalleolus = toWorld(outer, frame);
      // Halfway between the malleoli, or the middle of the plafond when the fibula was not found.
      const ankleL = inner && outer ? (inner[0] + outer[0]) / 2 : centre;
      out.ankleCentre = toWorld([ankleL, midB, plafond(ankleL, midB)], frame);
    }
    if (pass === 4 || !out.ankleCentre || !backM || !backL) break;
    const next = frameFrom(sub3(out.tibialKnee, out.ankleCentre), sub3(out.proximalTibialPostLateral!, out.proximalTibialPostMedial!));
    if (!next) return {};
    frame = next;
  }
  // Tibial tubercle: where the front stands out most from a straight line between the plateau rim and the shaft below.
  const front = (u: number) => outermost(local.filter(q => Math.abs(q[2] - u) <= 1.5), 1, -1);
  const above = front(kneeU - 14), below = front(kneeU - 80);
  let tubercle: Local | null = null, stand = 1.5;
  if (above && below) for (let u = kneeU - 22; u > kneeU - 62; u -= 2) {
    const here = front(u);
    if (!here) continue;
    const line = above[1] + (below[1] - above[1]) * (kneeU - 14 - u) / 66;
    if (line - here[1] > stand) { stand = line - here[1]; tubercle = here; }
  }
  if (tubercle) out.tibialTubercle = toWorld(tubercle, frame);
  return out;
}

/** Landmarks of one leg on a CT that shows both. A bone that cannot be told apart from its neighbours gets none. */
export async function suggestOrtho3dLandmarks(volume: Volume, side: Ortho3dSide, isCurrent?: () => boolean): Promise<Ortho3dLandmarks> {
  const lateral: Vec3 = [side === 'R' ? -1 : 1, 0, 0];
  const surfaceOf = async (part: LegPart) => {
    const found = await findLegBone(volume, side, part, DEFAULT_THRESHOLD_HU, [], isCurrent);
    return found && boneSurface(volume, found.component, found.thresholdHu);
  };
  const femur = await surfaceOf('femur'), tibia = await surfaceOf('tibia');
  return {
    ...(femur && femurLandmarks(femur, lateral)),
    ...(tibia && tibiaLandmarks(tibia, await surfaceOf('fibula'), lateral)),
  };
}
