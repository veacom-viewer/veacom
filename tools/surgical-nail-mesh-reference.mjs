import { add3, applyRigid3, cross3, dot3, invertRigid3, norm3, scale3, sub3, unit3 } from '../src/imaging/surgical/se3.ts';

function localShaft(cuts, index, transform, entry, tip) {
  const inv = invertRigid3(transform);
  const start = applyRigid3(inv, entry), end = applyRigid3(inv, tip);
  const axis = unit3(sub3(end, start));
  const u = unit3(cross3(axis, Math.abs(axis[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]));
  const planes = [];
  for (let i = 0; i < index; i++) planes.push([cuts[i].origin, scale3(unit3(cuts[i].normal), -1)]);
  if (index < cuts.length) planes.push([cuts[index].origin, unit3(cuts[index].normal)]);
  return { start, end, axis, u, v: cross3(axis, u), planes };
}

function clipFace(face, origin, normal) {
  const distances = face.map(p => dot3(sub3(p, origin), normal));
  if (distances.every(d => d >= 0)) return face;
  const result = [];
  for (let i = 0; i < face.length; i++) {
    const j = (i + 1) % face.length;
    const da = distances[i], db = distances[j];
    if (da >= 0) result.push(face[i]);
    if ((da > 0 && db < 0) || (da < 0 && db > 0)) {
      result.push(add3(face[i], scale3(sub3(face[j], face[i]), da / (da - db))));
    }
  }
  return result;
}

function insideAxisPoint(entry, tip, planes) {
  let lo = 0, hi = 1;
  for (const [origin, normal] of planes) {
    const a = dot3(sub3(entry, origin), normal), b = dot3(sub3(tip, origin), normal);
    if (a < 0 && b < 0) return null;
    if (a < 0) lo = Math.max(lo, a / (a - b));
    if (b < 0) hi = Math.min(hi, a / (a - b));
  }
  return lo < hi ? add3(entry, scale3(sub3(tip, entry), (lo + hi) / 2)) : null;
}

// A closed lumen encloses the point when its triangles subtend a total signed solid angle of ±4π.
function solidAngle(face, point) {
  const [a, b, c] = face.map(p => sub3(p, point));
  const la = norm3(a), lb = norm3(b), lc = norm3(c);
  return 2 * Math.atan2(dot3(a, cross3(b, c)), la * lb * lc + dot3(a, b) * lc + dot3(b, c) * la + dot3(c, a) * lb);
}

// The distance to a convex face projected across the shaft is zero inside it, or the distance to its closest edge.
function radialDistanceSquared(face, entry, u, v) {
  const xy = face.map(p => {
    const q = sub3(p, entry);
    return [dot3(q, u), dot3(q, v)];
  });
  let closest = Infinity, positive = false, negative = false;
  for (let i = 0; i < xy.length; i++) {
    const [ax, ay] = xy[i], [bx, by] = xy[(i + 1) % xy.length];
    const cross = ax * by - ay * bx;
    positive ||= cross > 0;
    negative ||= cross < 0;
    const dx = bx - ax, dy = by - ay, lengthSq = dx * dx + dy * dy;
    const t = lengthSq ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lengthSq)) : 0;
    closest = Math.min(closest, (ax + t * dx) ** 2 + (ay + t * dy) ** 2);
  }
  return positive !== negative ? 0 : closest;
}

// Brute-force reference for a straight nail whose axis remains inside each retained portion of the lumen.
export function measurePhantomMeshClearance(mesh, cuts, transforms, entry, tip, diameterMm) {
  const { positions, indices } = mesh;
  const vertex = i => [positions[3 * i], positions[3 * i + 1], positions[3 * i + 2]];
  let minRadialSq = Infinity;
  for (const [k, xf] of transforms.entries()) {
    const { start, end, axis, u, v, planes } = localShaft(cuts, k, xf, entry, tip);
    const midpoint = insideAxisPoint(start, end, planes);
    // Bound the shaft by flat ends before measuring radial distances.
    planes.push([start, axis], [end, scale3(axis, -1)]);
    let winding = 0;
    for (let i = 0; i < indices.length; i += 3) {
      let face = [vertex(indices[i]), vertex(indices[i + 1]), vertex(indices[i + 2])];
      if (midpoint) winding += solidAngle(face, midpoint);
      for (const [origin, normal] of planes) {
        face = clipFace(face, origin, normal);
        if (!face.length) break;
      }
      if (face.length) minRadialSq = Math.min(minRadialSq, radialDistanceSquared(face, start, u, v));
    }
    if (midpoint && Math.abs(winding) < 2 * Math.PI) throw new Error('Phantom nail axis lies outside the endosteal mesh');
  }
  if (!(minRadialSq > 0 && Number.isFinite(minRadialSq))) throw new Error('Phantom nail axis reaches the lumen boundary or has no retained wall');
  return Math.sqrt(minRadialSq) - diameterMm / 2;
}

// Bound the maximum signed endosteal penetration of the finite straight nail, limited by the retained cut faces.
// SDF and unit-normal cut-plane depths are 1-Lipschitz, so their minimum can grow by at most
// the distance from a cell's centre to any point in it.
export async function boundPhantomNailPenetration(query, cuts, transforms, entry, tip, diameterMm) {
  const toleranceMm = 0.005;
  const radius = diameterMm / 2, length = norm3(sub3(tip, entry));
  const axial = Math.ceil(length / 2), radial = Math.ceil(radius), sectors = 32;
  const half = [length / (2 * axial), radius / (2 * radial), Math.PI / sectors];
  let cells = [];
  for (const [fragment, transform] of transforms.entries()) {
    const shaft = localShaft(cuts, fragment, transform, entry, tip);
    for (let i = 0; i < axial; i++) for (let j = 0; j < radial; j++) for (let k = 0; k < sectors; k++) {
      cells.push({ shaft, half, center: [(2 * i + 1) * half[0], (2 * j + 1) * half[1], (2 * k + 1) * half[2]] });
    }
  }

  let lowerMm = 0, upperMm = 0;
  while (cells.length) {
    const next = [];
    for (let offset = 0; offset < cells.length; offset += 2048) {
      const active = [];
      for (const cell of cells.slice(offset, offset + 2048)) {
        const { shaft, center: [s, r, angle], half: [ds, dr, da] } = cell;
        const point = add3(add3(shaft.start, scale3(shaft.axis, s)),
          add3(scale3(shaft.u, r * Math.cos(angle)), scale3(shaft.v, r * Math.sin(angle))));
        // Law of cosines for the chord from the central ray to the far edge of a polar sector.
        const chord = 2 * Math.sqrt(r * (r + dr)) * Math.sin(da / 2);
        const reach = Math.hypot(ds, dr, chord);
        const cutDepth = Math.min(...shaft.planes.map(([origin, normal]) => dot3(sub3(point, origin), normal)));
        if (cutDepth + reach <= lowerMm) continue;
        active.push({ cell, point, cutDepth, reach, chord });
      }
      if (!active.length) continue;
      const hits = await query(active.map(p => p.point));
      if (hits.length !== active.length) throw new Error('Incomplete mesh SDF for the phantom penetration reference');
      for (const [i, { cell, cutDepth, reach, chord }] of active.entries()) {
        const sdf = hits[i].signedDistance;
        if (!Number.isFinite(sdf)) throw new Error('Non-finite mesh SDF for the phantom penetration reference');
        const depth = Math.min(sdf, cutDepth);
        lowerMm = Math.max(lowerMm, depth);
        const bound = depth + reach;
        if (bound <= lowerMm + toleranceMm) {
          upperMm = Math.max(upperMm, bound);
          continue;
        }
        const [ds, dr] = cell.half;
        const dim = ds >= dr && ds >= chord ? 0 : dr >= chord ? 1 : 2;
        const half = [...cell.half];
        half[dim] /= 2;
        for (const sign of [-1, 1]) {
          const center = [...cell.center];
          center[dim] += sign * half[dim];
          next.push({ shaft: cell.shaft, center, half });
        }
      }
    }
    cells = next;
  }
  return { lowerMm, upperMm: Math.max(lowerMm, upperMm) };
}
