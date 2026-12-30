import type { Vec3 } from '../../model';
import { nailAxis, type NailAxisSample } from './imNails';
import type { SdfHit, SurgicalTriMesh } from './meshCodec';
import type { EndostealSdfBatchQuery, ImNailFitEvaluation, NailStationFit, OsteotomyCutSpec } from './osteotomy3d';
import { retainedWallHit, type NailWallPlane } from './retainedWall';
import {
  add3,
  applyRigid3,
  cross3,
  dot3,
  invertRigid3,
  projectOntoPlane,
  quatRotateVec3,
  scale3,
  sub3,
  unit3,
  type Rigid3,
} from './se3';

export class NailFitUnverifiedError extends Error {}

const CONTACT_EPS_MM = 1e-8;

interface Fragment {
  index: number;
  transform: Rigid3;
  inverse: Rigid3;
  planes: NailWallPlane[];
  world: NailWallPlane[];
}

interface Section extends NailAxisSample {
  u: Vec3;
  v: Vec3;
}

interface Probe {
  sample: Section;
  fragment: Fragment;
  slot: number;
  point: Vec3;
}

type Cell = {
  lo: number;
  hi: number;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  slot: number;
  fragment: Fragment;
};

const planeDistance = (point: Vec3, plane: NailWallPlane) => dot3(sub3(point, plane.origin), plane.normal);
const inside = (point: Vec3, planes: readonly NailWallPlane[]) => planes.every(p => planeDistance(point, p) >= -1e-9);
const onDisk = (s: Section, x: number, y: number) => add3(s.point, add3(scale3(s.u, x), scale3(s.v, y)));

function fragments(cuts: readonly OsteotomyCutSpec[], transforms: readonly Rigid3[]): Fragment[] {
  if (transforms.length !== cuts.length + 1) throw new Error('The nail fit needs a pose for each cut fragment.');
  return transforms.map((transform, index) => {
    const planes = cuts.slice(0, index + 1).map((c, i) => {
      const n = unit3(c.normal);
      if (!n) throw new Error('Invalid cut normal.');
      return { origin: c.origin, normal: i < index ? scale3(n, -1) : n };
    });
    const world = planes.map(p => ({
      origin: applyRigid3(transform, p.origin),
      normal: quatRotateVec3(transform.rotation, p.normal),
    }));
    return { index, planes, world, transform, inverse: invertRigid3(transform) };
  });
}

/** Extreme point of the flat nail disk, restricted to the material side of every cut. */
function diskSupport(p: Probe, outward: Vec3, radius: number): Vec3 | null {
  const { sample, fragment } = p;
  const dx = dot3(sample.u, outward),
    dy = dot3(sample.v, outward);
  const d = Math.hypot(dx, dy);
  const unconstrained = d > 1e-12 ? onDisk(sample, (radius * dx) / d, (radius * dy) / d) : sample.point;
  if (inside(unconstrained, fragment.world)) return unconstrained;
  const lines = fragment.world.map(plane => ({
    a: dot3(plane.normal, sample.u),
    b: dot3(plane.normal, sample.v),
    c: -planeDistance(sample.point, plane),
  }));
  let best: Vec3 | null = null;
  let score = -Infinity;
  const consider = (x: number, y: number) => {
    if (x * x + y * y > radius * radius + 1e-8 || lines.some(l => l.a * x + l.b * y < l.c - 1e-9)) return;
    const value = dx * x + dy * y;
    if (value > score) {
      score = value;
      best = onDisk(sample, x, y);
    }
  };
  consider(0, 0);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i],
      n2 = l.a * l.a + l.b * l.b;
    if (n2 <= 1e-16) continue;
    const x = (l.c * l.a) / n2,
      y = (l.c * l.b) / n2;
    const width = radius * radius - (x * x + y * y);
    if (width >= -1e-9) {
      const f = Math.sqrt(Math.max(0, width) / n2);
      consider(x + f * l.b, y - f * l.a);
      consider(x - f * l.b, y + f * l.a);
    }
    for (const j of lines.slice(i + 1)) {
      const det = l.a * j.b - l.b * j.a;
      if (Math.abs(det) > 1e-12) consider((l.c * j.b - l.b * j.c) / det, (l.a * j.c - l.c * j.a) / det);
    }
  }
  return best;
}

async function query(probes: readonly Probe[], oracle: EndostealSdfBatchQuery): Promise<SdfHit[]> {
  const hits: SdfHit[] = [];
  for (let i = 0; i < probes.length; i += 8192) {
    const points = probes.slice(i, i + 8192).map(p => applyRigid3(p.fragment.inverse, p.point));
    const batch = await oracle(points);
    if (
      batch.length !== points.length ||
      batch.some(
        h =>
          !Number.isFinite(h.signedDistance) ||
          !h.closestPoint.every(Number.isFinite) ||
          !h.normal.every(Number.isFinite),
      )
    ) {
      throw new Error('The canal distance query returned incomplete or invalid geometry.');
    }
    hits.push(...batch);
  }
  return hits;
}

export async function evaluateImNailFit(options: {
  readonly entry: Vec3;
  readonly tip: Vec3;
  readonly diameterMm: number;
  readonly anteriorBowRadiusMm?: number | null;
  readonly stationCount?: number;
  readonly cuts: readonly OsteotomyCutSpec[];
  readonly fragmentTransforms: readonly Rigid3[];
  readonly queryEndosteumSdf: EndostealSdfBatchQuery;
  readonly endosteumMesh?: SurgicalTriMesh;
  readonly tightMarginMm?: number;
}): Promise<ImNailFitEvaluation> {
  const bowRadius = options.anteriorBowRadiusMm ?? null;
  const axis = nailAxis(options.entry, options.tip, bowRadius);
  const radius = options.diameterMm / 2,
    count = options.stationCount ?? 160,
    tightMargin = options.tightMarginMm ?? 0.75;
  if (
    !axis ||
    !Number.isFinite(radius) ||
    radius <= 0 ||
    (bowRadius !== null && bowRadius <= radius) ||
    !Number.isInteger(count) ||
    count < 2 ||
    count > 4096 ||
    !Number.isFinite(tightMargin) ||
    tightMargin < 0
  )
    throw new Error('Invalid nail dimensions or sampling interval.');
  const fragmentsInPlan = fragments(options.cuts, options.fragmentTransforms);
  // The binormal of a circular bow stays fixed. The two disk axes therefore rotate continuously along the shaft.
  const initial = axis.sample(0).tangent;
  const binormal =
    unit3(cross3(initial, axis.sample(axis.length).tangent)) ??
    unit3(cross3(initial, Math.abs(initial[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]))!;
  const section = (s: number): Section => {
    const sample = axis.sample(s);
    return { ...sample, u: binormal, v: cross3(sample.tangent, binormal) };
  };
  const step = axis.length / (count - 1);
  const worstByInterval: (NailStationFit | undefined)[] = Array.from({ length: count * fragmentsInPlan.length });
  const breachedIntervals = new Set<number>();
  const unresolved = new Set<number>();
  const cutFaceWitnesses = new WeakSet<NailStationFit>();
  let tested = 0;
  let minimumWitness = Infinity;
  const key = (slot: number, f: Fragment) => slot * fragmentsInPlan.length + f.index;

  function measure(probe: Probe, hit: SdfHit) {
    const fragment = probe.fragment;
    if (!inside(probe.point, fragment.world)) return;
    const sourcePoint = applyRigid3(fragment.inverse, probe.point);
    let clearance = Math.abs(hit.signedDistance) <= CONTACT_EPS_MM ? 0 : -hit.signedDistance;
    const sample = probe.sample;
    let onCutFace = false;
    let wall = hit.closestPoint;
    let normal = hit.normal;
    if (clearance < 0) {
      // Solid cortex is the intersection of the outside of the lumen and the kept half-spaces.
      // Leaving either the cortex through its canal or through a cut face ends penetration.
      for (const plane of fragment.planes) {
        const depth = Math.max(0, planeDistance(sourcePoint, plane));
        if (depth <= -clearance) {
          clearance = -depth;
          wall = sub3(sourcePoint, scale3(plane.normal, depth));
          normal = plane.normal;
          onCutFace = true;
        }
      }
    } else if (!inside(wall, fragment.planes)) {
      // An SDF alone can bound this sample, but it cannot locate the wall that remains after the cut.
      if (!options.endosteumMesh) return;
      const retained = retainedWallHit(options.endosteumMesh, sourcePoint, fragment.planes);
      if (!retained) {
        unresolved.add(key(probe.slot, fragment));
        return;
      }
      clearance = retained.distanceMm;
      wall = retained.closestPoint;
      normal = retained.normal;
    }
    minimumWitness = Math.min(minimumWitness, clearance);
    const interval = key(probe.slot, fragment);
    const old = worstByInterval[interval];
    if (old && old.clearanceMm <= clearance) return;
    const worldNormal = unit3(quatRotateVec3(probe.fragment.transform.rotation, normal));
    if (!worldNormal) throw new Error('The canal wall normal is unavailable.');
    const station: NailStationFit = {
      sMm: sample.sMm,
      point: sample.point,
      fragmentIndex: probe.fragment.index,
      clearanceMm: clearance,
      breachMm: Math.max(0, -clearance),
      closestWallPoint: applyRigid3(probe.fragment.transform, wall),
      wallNormal: worldNormal,
      severity: clearance < 0 ? 'breach' : clearance < tightMargin ? 'tight' : 'safe',
    };
    worstByInterval[interval] = station;
    if (onCutFace) cutFaceWitnesses.add(station);
  }
  function markContact(probe: Probe, hit: SdfHit) {
    if (hit.signedDistance <= CONTACT_EPS_MM || probe.fragment.world.some(plane => planeDistance(probe.point, plane) <= 0))
      return false;
    breachedIntervals.add(key(probe.slot, probe.fragment));
    const station = Math.round(probe.sample.sMm / step);
    if (station > 0 && Math.abs(station * step - probe.sample.sMm) < 1e-9) {
      measure({ ...probe, slot: station - 1 }, hit);
      breachedIntervals.add(key(station - 1, probe.fragment));
    }
    return true;
  }

  // Probe the end disks, stations and interval midpoints. These witnesses report actual signed
  // distances on the finite nail. A separate volume check below certifies the spaces between them.
  const axes: Probe[] = [];
  const cells: Cell[] = [];
  const rootHits = new Map<number, SdfHit>();
  for (let i = 0; i < 2 * count - 1; i++) {
    const s = (i * step) / 2,
      sample = section(s),
      slot = Math.floor(i / 2);
    for (const fragment of fragmentsInPlan) {
      const mid = i % 2 === 1;
      const h = mid ? step / 2 : 0;
      const curveError = bowRadius ? ((radius + h / 2) * h) / bowRadius : 0;
      const possible = fragment.world.every(plane => {
        const axial = dot3(sample.tangent, plane.normal);
        const reach = radius * Math.sqrt(Math.max(0, 1 - axial * axial)) + h * Math.abs(axial) + curveError;
        return planeDistance(sample.point, plane) >= -reach - 1e-9;
      });
      if (!possible) continue;
      axes.push({ sample, slot: i, fragment, point: sample.point });
      if (mid) cells.push({ lo: s - h, hi: s + h, x0: -radius, x1: radius, y0: -radius, y1: radius, slot, fragment });
    }
  }
  const axisHits = await query(axes, options.queryEndosteumSdf);
  const boundary: Probe[] = [];
  for (let i = 0; i < axes.length; i++) {
    const a = axes[i],
      hit = axisHits[i],
      mid = a.slot % 2 === 1;
    const p = { ...a, slot: Math.floor(a.slot / 2) };
    if (mid) rootHits.set(key(p.slot, p.fragment), hit);
    measure(p, hit);
    markContact(p, hit);
    const point = diskSupport(p, quatRotateVec3(p.fragment.transform.rotation, hit.normal), radius);
    if (point) boundary.push({ ...p, point });
  }
  const rimHits = await query(boundary, options.queryEndosteumSdf);
  for (let i = 0; i < boundary.length; i++) {
    const p = boundary[i],
      hit = rimHits[i];
    measure(p, hit);
    markContact(p, hit);
  }

  let pending = cells;
  let first = true;
  while (pending.length) {
    const probes: Probe[] = [],
      candidates: { cell: Cell; reach: number }[] = [];
    for (const cell of pending) {
      const { fragment, x0, x1, y0, y1, slot } = cell;
      if (breachedIntervals.has(key(slot, fragment))) continue;
      const cx = (x0 + x1) / 2,
        cy = (y0 + y1) / 2,
        halfLength = (cell.hi - cell.lo) / 2;
      const nearestX = Math.max(x0, Math.min(x1, 0)),
        nearestY = Math.max(y0, Math.min(y1, 0));
      if (Math.hypot(nearestX, nearestY) > radius) continue;
      const sample = section((cell.lo + cell.hi) / 2);
      const point = onDisk(sample, cx, cy);
      const radialReach = Math.min(Math.hypot(x1 - cx, y1 - cy), radius + Math.hypot(cx, cy));
      // The difference between an arc and its tangent line is at most h²/(2R);
      // a disk point can move a further r*halfLength/R as its normal rotates.
      const curveError = bowRadius ? ((radius + halfLength / 2) * halfLength) / bowRadius : 0;
      const reach = Math.hypot(radialReach, halfLength) + curveError;
      const outside = fragment.world.some(plane => {
        const a = dot3(sample.u, plane.normal),
          b = dot3(sample.v, plane.normal);
        const projection = Math.min(
          Math.abs(a) * (x1 - cx) + Math.abs(b) * (y1 - cy),
          radius * Math.hypot(a, b) - a * cx - b * cy,
        );
        return (
          planeDistance(point, plane) +
            projection +
            halfLength * Math.abs(dot3(sample.tangent, plane.normal)) +
            curveError <=
          0
        );
      });
      if (outside) continue;
      probes.push({ sample, point, slot, fragment });
      candidates.push({ cell, reach });
    }
    tested += probes.length;
    if (tested > 200000) {
      for (const probe of probes) unresolved.add(key(probe.slot, probe.fragment));
      break;
    }
    const hits = first
      ? probes.map(probe => rootHits.get(key(probe.slot, probe.fragment))!)
      : await query(probes, options.queryEndosteumSdf);
    first = false;
    pending = [];
    for (let i = 0; i < probes.length; i++) {
      const probe = probes[i],
        hit = hits[i],
        { cell, reach } = candidates[i],
        { lo, hi, x0, x1, y0, y1, slot, fragment } = cell;
      // Refine positive clearance to 0.2 mm where the retained wall can be measured.
      // A feasible result always requires a sign certificate for the complete finite shaft.
      const wallIsRetained = inside(hit.closestPoint, fragment.planes);
      const canMeasure = wallIsRetained || options.endosteumMesh !== undefined;
      const targetClearance = canMeasure && Number.isFinite(minimumWitness) ? Math.max(0, minimumWitness - 0.2) : 0;
      if (-hit.signedDistance > reach + targetClearance + 1e-9) continue;
      const isMaterial = inside(probe.point, fragment.world);
      if (options.endosteumMesh && isMaterial && hit.signedDistance < 0 && !wallIsRetained) {
        const clipped = retainedWallHit(
          options.endosteumMesh,
          applyRigid3(fragment.inverse, probe.point),
          fragment.planes,
        );
        // The intersection of a ball with the fragment half-spaces is convex. From an inside point,
        // reaching material outside the canal requires crossing a retained wall within the same ball.
        if (!clipped) {
          unresolved.add(key(slot, fragment));
          continue;
        }
        if (clipped.distanceMm > reach + targetClearance + 1e-9) continue;
      }
      const cx = (x0 + x1) / 2,
        cy = (y0 + y1) / 2;
      if (isMaterial && Math.hypot(cx, cy) <= radius) {
        measure(probe, hit);
        if (markContact(probe, hit)) continue;
      }
      if (reach <= 0.015) {
        if (-hit.signedDistance <= reach + 1e-9) unresolved.add(key(slot, fragment));
        continue;
      }
      const midpoint = (lo + hi) / 2;
      if (
        hi - lo >= Math.max(x1 - x0, y1 - y0) ||
        (x0 === -radius &&
          x1 === radius &&
          y0 === -radius &&
          y1 === radius &&
          -hit.signedDistance > radius + 1e-8 &&
          hi - lo > 0.03)
      ) {
        pending.push({ ...cell, hi: midpoint }, { ...cell, lo: midpoint });
      } else if (x1 - x0 >= y1 - y0) {
        pending.push({ ...cell, x1: cx }, { ...cell, x0: cx });
      } else {
        pending.push({ ...cell, y1: cy }, { ...cell, y0: cy });
      }
    }
  }
  // A proven penetration makes the complete implant infeasible even if a different piece is tangent.
  // Suppress inconclusive local readings so those fragments never receive a green heatmap marker.
  for (const interval of breachedIntervals) unresolved.delete(interval);
  for (const interval of unresolved) worstByInterval[interval] = undefined;
  const stations = worstByInterval.filter((s): s is NailStationFit => s !== undefined).sort((a, b) => a.sMm - b.sMm);
  if (!stations.length) throw new NailFitUnverifiedError('No measurable retained canal wall along the nail.');
  const worstStation = stations.reduce((a, b) => (b.clearanceMm < a.clearanceMm ? b : a));
  if (unresolved.size && worstStation.clearanceMm >= 0) {
    throw new NailFitUnverifiedError('Nail clearance could not be certified at the canal wall.');
  }
  const breachSlots = new Set<number>();
  const tightSlots = new Set<number>();
  worstByInterval.forEach((record, index) => {
    const slot = Math.floor(index / fragmentsInPlan.length);
    if (record?.severity === 'breach') breachSlots.add(slot);
    if (record?.severity === 'tight') tightSlots.add(slot);
  });
  for (const slot of breachSlots) tightSlots.delete(slot);
  const dir = unit3(projectOntoPlane(worstStation.wallNormal, axis.sample(worstStation.sMm).tangent));
  const pollerScrew =
    dir && !cutFaceWitnesses.has(worstStation) && worstStation.clearanceMm < tightMargin * 1.5
      ? {
          stationSMm: worstStation.sMm,
          position: worstStation.closestWallPoint,
          blockSideDir: dir,
          fragmentIndex: worstStation.fragmentIndex,
          reason: worstStation.clearanceMm < tightMargin ? ('narrow-clearance' as const) : ('eccentric-canal' as const),
          clearanceMm: worstStation.clearanceMm,
        }
      : null;
  return {
    entry: options.entry,
    tip: options.tip,
    diameterMm: options.diameterMm,
    lengthMm: axis.length,
    feasible: worstStation.clearanceMm >= 0,
    unverifiedIntervalCount: unresolved.size,
    minClearanceMm: worstStation.clearanceMm,
    maxBreachMm: worstStation.breachMm,
    worstStation,
    stations,
    pollerScrew,
    breachStationCount: breachSlots.size,
    tightStationCount: tightSlots.size,
  };
}
