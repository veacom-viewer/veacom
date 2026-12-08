// Quantitative benchmark suite and baseline scorecard for VEAcom's 3D surgical geometry platform.
// Checks implemented benches against tools/surgical-3d-budgets.json and prints pending milestones cleanly.
//
// Usage:
//   node --import ./tests/setup.ts tools/bench-surgical-3d.mjs [--preset=fast|standard|roi-right] [--json] [--out=FILE]
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import * as THREE from 'three';
import { compareRpmPlans } from './surgical-rpm-parity.mjs';
import { buildRpmTimingCt, completedRpmWorkload, measureRpmOnEndosteum, RPM_TRIANGLES, verifiedRpmCandidate } from './surgical-rpm-workload.mjs';
import { evaluatePhantomNailOracle } from './surgical-nail-oracle.mjs';
import { HU, lowerLimbPhantom } from './fixtures/make-lowerlimb-ct.mjs';
import { extractStl, fullCrop } from '../src/imaging/volume3d.ts';
import { marchingTetrahedra } from '../src/imaging/innerEarMesh.ts';
import {
  decodeFramedPipeReply, parseExtractReply, parseSmoothDecimateReply, parseSplitReply,
} from '../src/imaging/surgical/meshCodec.ts';
import {
  add3, applyRigid3, composeRigid3, dist3, dot3, evaluateSegmentTree, helicalAxis, invertRigid3, quatToAxisAngle,
  rigid3AboutPivot, scale3, sub3, unit3,
} from '../src/imaging/surgical/se3.ts';
import { sliceCylinderWithMpr, sliceMeshWithMpr, slicePrimitivesWithMpr } from '../src/imaging/surgical/mprSlice.ts';
import { computeOrtho3dMeasurements, fitSphere3D, ORTHO3D_LANDMARKS } from '../src/imaging/surgical/ortho3d.ts';
import { encodeOsteotomyFragmentStl } from '../src/imaging/surgical/osteotomyExport.ts';
import { solveSingleVsBifocalRpm } from '../src/imaging/surgical/osteotomy3d.ts';
import { Ortho3dSceneLayer } from '../src/ui/scene3d/ortho3dScene.ts';
import { disposeObject3D, SceneLayerRegistry } from '../src/ui/scene3d/sceneLayer.ts';
import { surgicalScene } from '../src/ui/scene3d/surgicalSceneStore.ts';

export const RPM_ORACLE = 'IM nail breach oracle & Single-Cut vs. Bifocal RPM';
export const RPM_ORIGINAL = 'Original 1 mm CT free RPM plan and published reference';
export const RPM_SURFACE = 'Prescribed RPM plans against the retained CT mesh walls';
export const RPM_WORKLOAD = '120k-triangle endosteal RPM workload';
export const RPM_LATENCY = 'Single-cut vs. bifocal RPM solver latency';
export const RPM_PARITY = 'Native vs WASM complete RPM plan and station parity';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUDGETS_PATH = path.join(HERE, 'surgical-3d-budgets.json');

/** Audit a triangle mesh (`positions` xyz float array, `indices` uint32 triangles) for manifoldness, watertightness, and volume. */
export function auditSurfaceTopology(positions, indices) {
  const vertexCount = positions.length / 3;
  const triangleCount = indices.length / 3;
  let nanVertices = 0;
  for (let i = 0; i < positions.length; i++) {
    if (!Number.isFinite(positions[i])) nanVertices++;
  }
  const undirected = new Map();
  const directed = new Set();
  let duplicateDirectedEdges = 0;
  let degenerateTriangles = 0;
  let signedVolume6 = 0;

  for (let t = 0; t < triangleCount; t++) {
    const a = indices[3 * t], b = indices[3 * t + 1], c = indices[3 * t + 2];
    if (a === b || b === c || c === a) { degenerateTriangles++; continue; }
    const ax = positions[3 * a], ay = positions[3 * a + 1], az = positions[3 * a + 2];
    const bx = positions[3 * b], by = positions[3 * b + 1], bz = positions[3 * b + 2];
    const cx = positions[3 * c], cy = positions[3 * c + 1], cz = positions[3 * c + 2];
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const e3x = cx - bx, e3y = cy - by, e3z = cz - bz;
    const l1 = e1x * e1x + e1y * e1y + e1z * e1z;
    const l2 = e2x * e2x + e2y * e2y + e2z * e2z;
    const l3 = e3x * e3x + e3y * e3y + e3z * e3z;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const areaSq4 = nx * nx + ny * ny + nz * nz;
    const maxEdgeProdSq = Math.max(l1 * l2, l1 * l3, l2 * l3);
    if (l1 <= 1e-24 || l2 <= 1e-24 || l3 <= 1e-24 || areaSq4 <= 1e-20 * maxEdgeProdSq) degenerateTriangles++;
    signedVolume6 += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
    const edges = [[a, b], [b, c], [c, a]];
    for (const [u, v] of edges) {
      const dirKey = `${u}>${v}`;
      if (directed.has(dirKey)) duplicateDirectedEdges++;
      else directed.add(dirKey);
      const key = u < v ? `${u}-${v}` : `${v}-${u}`;
      undirected.set(key, (undirected.get(key) ?? 0) + 1);
    }
  }

  let openEdges = 0;
  let nonManifoldEdges = 0;
  for (const count of undirected.values()) {
    if (count === 1) openEdges++;
    else if (count > 2) nonManifoldEdges++;
  }
  return {
    vertexCount,
    triangleCount,
    nanVertices,
    degenerateTriangles,
    openEdges,
    nonManifoldEdges: nonManifoldEdges + duplicateDirectedEdges,
    signedVolumeMm3: signedVolume6 / 6,
    watertight: openEdges === 0 && nonManifoldEdges === 0 && duplicateDirectedEdges === 0 && nanVertices === 0 && degenerateTriangles === 0,
  };
}

/** Exact Voronoi point-to-triangle squared distance (Ericson, Real-Time Collision Detection §5.1.5). */
function pointTriangleDistSq(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz) {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return apx * apx + apy * apy + apz * apz;

  const bpx = px - bx, bpy = py - by, bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return bpx * bpx + bpy * bpy + bpz * bpz;

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    const dx = px - (ax + v * abx), dy = py - (ay + v * aby), dz = pz - (az + v * abz);
    return dx * dx + dy * dy + dz * dz;
  }

  const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return cpx * cpx + cpy * cpy + cpz * cpz;

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    const dx = px - (ax + w * acx), dy = py - (ay + w * acy), dz = pz - (az + w * acz);
    return dx * dx + dy * dy + dz * dz;
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
    const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
    const dx = px - (bx + w * (cx - bx)), dy = py - (by + w * (cy - by)), dz = pz - (bz + w * (cz - bz));
    return dx * dx + dy * dy + dz * dz;
  }

  const denom = 1 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  const dx = px - (ax + abx * v + acx * w);
  const dy = py - (ay + aby * v + acy * w);
  const dz = pz - (az + abz * v + acz * w);
  return dx * dx + dy * dy + dz * dz;
}

/** Fast 3D spatial hash for exact point-to-triangle reverse Hausdorff queries (analytical surface -> mesh). */
function buildTriangleGrid(positions, triIndices, cellMm = 4) {
  const cells = new Map();
  const keyOf = (ix, iy, iz) => `${ix},${iy},${iz}`;
  for (let t = 0; t < triIndices.length; t += 3) {
    const a = triIndices[t] * 3, b = triIndices[t + 1] * 3, c = triIndices[t + 2] * 3;
    const minX = Math.floor(Math.min(positions[a], positions[b], positions[c]) / cellMm);
    const maxX = Math.floor(Math.max(positions[a], positions[b], positions[c]) / cellMm);
    const minY = Math.floor(Math.min(positions[a + 1], positions[b + 1], positions[c + 1]) / cellMm);
    const maxY = Math.floor(Math.max(positions[a + 1], positions[b + 1], positions[c + 1]) / cellMm);
    const minZ = Math.floor(Math.min(positions[a + 2], positions[b + 2], positions[c + 2]) / cellMm);
    const maxZ = Math.floor(Math.max(positions[a + 2], positions[b + 2], positions[c + 2]) / cellMm);
    for (let iz = minZ; iz <= maxZ; iz++) {
      for (let iy = minY; iy <= maxY; iy++) {
        for (let ix = minX; ix <= maxX; ix++) {
          const key = keyOf(ix, iy, iz);
          let bucket = cells.get(key);
          if (!bucket) { bucket = []; cells.set(key, bucket); }
          bucket.push(t);
        }
      }
    }
  }
  return {
    nearestDist(x, y, z) {
      if (triIndices.length === 0) return Infinity;
      const cx = Math.floor(x / cellMm), cy = Math.floor(y / cellMm), cz = Math.floor(z / cellMm);
      let bestSq = Infinity;
      for (let dz = -1; dz <= 1; dz++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const bucket = cells.get(keyOf(cx + dx, cy + dy, cz + dz));
            if (!bucket) continue;
            for (let k = 0; k < bucket.length; k++) {
              const t = bucket[k];
              const a = triIndices[t] * 3, b = triIndices[t + 1] * 3, c = triIndices[t + 2] * 3;
              const d2 = pointTriangleDistSq(
                x, y, z,
                positions[a], positions[a + 1], positions[a + 2],
                positions[b], positions[b + 1], positions[b + 2],
                positions[c], positions[c + 1], positions[c + 2],
              );
              if (d2 < bestSq) bestSq = d2;
            }
          }
        }
      }
      if (Number.isFinite(bestSq)) return Math.sqrt(bestSq);
      // Fallback exact linear scan when no triangle lies near the query (e.g. truncated shaft).
      for (let t = 0; t < triIndices.length; t += 3) {
        const a = triIndices[t] * 3, b = triIndices[t + 1] * 3, c = triIndices[t + 2] * 3;
        const d2 = pointTriangleDistSq(
          x, y, z,
          positions[a], positions[a + 1], positions[a + 2],
          positions[b], positions[b + 1], positions[b + 2],
          positions[c], positions[c + 1], positions[c + 2],
        );
        if (d2 < bestSq) bestSq = d2;
      }
      return Math.sqrt(bestSq);
    },
  };
}

/** Fast 3D spatial hash for nearest-vertex reverse Hausdorff queries when triangle indices are omitted. */
function buildVertexGrid(points, cellMm = 4) {
  const cells = new Map();
  const keyOf = (ix, iy, iz) => `${ix},${iy},${iz}`;
  for (let i = 0; i < points.length; i += 3) {
    const ix = Math.floor(points[i] / cellMm);
    const iy = Math.floor(points[i + 1] / cellMm);
    const iz = Math.floor(points[i + 2] / cellMm);
    const key = keyOf(ix, iy, iz);
    let bucket = cells.get(key);
    if (!bucket) { bucket = []; cells.set(key, bucket); }
    bucket.push(i);
  }
  return {
    nearestDist(x, y, z) {
      if (points.length === 0) return Infinity;
      const cx = Math.floor(x / cellMm), cy = Math.floor(y / cellMm), cz = Math.floor(z / cellMm);
      let bestSq = Infinity;
      for (let dz = -1; dz <= 1; dz++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const bucket = cells.get(keyOf(cx + dx, cy + dy, cz + dz));
            if (!bucket) continue;
            for (let k = 0; k < bucket.length; k++) {
              const idx = bucket[k];
              const ddx = x - points[idx], ddy = y - points[idx + 1], ddz = z - points[idx + 2];
              const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
              if (d2 < bestSq) bestSq = d2;
            }
          }
        }
      }
      if (Number.isFinite(bestSq)) return Math.sqrt(bestSq);
      // Fallback exact linear scan when no vertex lies in nearby cells (e.g. missing 54 mm of shaft).
      for (let i = 0; i < points.length; i += 3) {
        const ddx = x - points[i], ddy = y - points[i + 1], ddz = z - points[i + 2];
        const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
        if (d2 < bestSq) bestSq = d2;
      }
      return Math.sqrt(bestSq);
    },
  };
}

/** Measure bidirectional (forward mesh->truth AND reverse truth->mesh) periosteal & endosteal Hausdorff p99 (mm). */
export function auditFemurCanalSurface(positions, leg, zMin = 105, zMax = 305, indices = null, options = {}) {
  const isolatedRoi = options.isolatedRoi ?? true;
  const outerR = leg.canal.femur.outerRadiusMm;
  const innerR = leg.canal.femur.innerRadiusMm;
  const midR = (outerR + innerR) / 2;
  const outerErrors = [];
  const innerErrors = [];
  const outerVerts = [];
  const innerVerts = [];
  const vertexCount = positions.length / 3;
  // When indices are supplied, audit only vertices actually referenced by a triangle (ignore unused buffer entries).
  let usedVerts = null;
  if (indices && indices.length >= 3) {
    usedVerts = new Uint8Array(vertexCount);
    for (let t = 0; t < indices.length; t++) {
      const vi = indices[t];
      if (vi < vertexCount) usedVerts[vi] = 1;
    }
  }
  for (let i = 0; i < vertexCount; i++) {
    if (usedVerts && !usedVerts[i]) continue;
    const x = positions[3 * i], y = positions[3 * i + 1], z = positions[3 * i + 2];
    if (z < zMin - 4 || z > zMax + 4) continue;
    const sdf = leg.analyticalFemurCanalSdf([x, y, z]);
    if (!isolatedRoi && sdf.centerlineDistance > outerR + 4) continue; // only filter distant anatomy on bilateral scans
    if (sdf.centerlineDistance >= midR) {
      if (!indices) outerVerts.push(x, y, z);
      if (z >= zMin && z <= zMax) outerErrors.push(Math.abs(sdf.outerSignedDistance));
    } else {
      if (!indices) innerVerts.push(x, y, z);
      if (z >= zMin && z <= zMax) innerErrors.push(Math.abs(sdf.innerSignedDistance));
    }
  }

  // Reverse Hausdorff: use exact point-to-triangle distance when indices are provided, else nearest-vertex fallback.
  let outerQuery;
  let innerQuery;
  if (indices && indices.length >= 3) {
    const outerTris = [];
    const innerTris = [];
    for (let t = 0; t < indices.length; t += 3) {
      const i0 = indices[t], i1 = indices[t + 1], i2 = indices[t + 2];
      const cx = (positions[3 * i0] + positions[3 * i1] + positions[3 * i2]) / 3;
      const cy = (positions[3 * i0 + 1] + positions[3 * i1 + 1] + positions[3 * i2 + 1]) / 3;
      const cz = (positions[3 * i0 + 2] + positions[3 * i1 + 2] + positions[3 * i2 + 2]) / 3;
      if (cz < zMin - 4 || cz > zMax + 4) continue;
      const sdf = leg.analyticalFemurCanalSdf([cx, cy, cz]);
      if (!isolatedRoi && sdf.centerlineDistance > outerR + 4) continue;
      if (sdf.centerlineDistance >= midR) outerTris.push(i0, i1, i2);
      else innerTris.push(i0, i1, i2);
    }
    outerQuery = buildTriangleGrid(positions, outerTris);
    innerQuery = buildTriangleGrid(positions, innerTris);
  } else {
    outerQuery = buildVertexGrid(outerVerts);
    innerQuery = buildVertexGrid(innerVerts);
  }
  const outerRev = [];
  const innerRev = [];
  const verts = leg.canal.femur.vertices;
  const angles = 24;
  for (let s = 0; s < verts.length - 1; s++) {
    const a = verts[s], b = verts[s + 1];
    const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-6) continue;
    const ux = dx / len, uy = dy / len, uz = dz / len;
    // Orthonormal basis (e1, e2) perpendicular to segment direction u.
    const refX = Math.abs(ux) < 0.9 ? 1 : 0, refY = Math.abs(ux) < 0.9 ? 0 : 1;
    let e1x = refY * uz, e1y = -refX * uz, e1z = refX * uy - refY * ux;
    const e1Len = Math.hypot(e1x, e1y, e1z);
    e1x /= e1Len; e1y /= e1Len; e1z /= e1Len;
    const e2x = uy * e1z - uz * e1y, e2y = uz * e1x - ux * e1z, e2z = ux * e1y - uy * e1x;

    const steps = Math.max(2, Math.ceil(len / 2));
    for (let k = 0; k <= steps; k++) {
      const t = k / steps;
      const cx = a[0] + dx * t, cy = a[1] + dy * t, cz = a[2] + dz * t;
      if (cz < zMin || cz > zMax) continue;
      for (let m = 0; m < angles; m++) {
        const theta = (m / angles) * Math.PI * 2;
        const cs = Math.cos(theta), sn = Math.sin(theta);
        const rx = e1x * cs + e2x * sn, ry = e1y * cs + e2y * sn, rz = e1z * cs + e2z * sn;
        const ox = cx + rx * outerR, oy = cy + ry * outerR, oz = cz + rz * outerR;
        if (oz >= zMin && oz <= zMax) outerRev.push(outerQuery.nearestDist(ox, oy, oz));
        const ix = cx + rx * innerR, iy = cy + ry * innerR, iz = cz + rz * innerR;
        if (iz >= zMin && iz <= zMax) innerRev.push(innerQuery.nearestDist(ix, iy, iz));
      }
    }
  }

  const p99Of = list => {
    if (!list.length) return { p99: Infinity, max: Infinity, mean: Infinity };
    list.sort((a, b) => a - b);
    const p99 = list[Math.min(list.length - 1, Math.floor(list.length * 0.99))];
    const sum = list.reduce((acc, v) => acc + v, 0);
    return { p99, max: list[list.length - 1], mean: sum / list.length };
  };
  const stats = (fwdList, revList) => {
    const fwd = p99Of(fwdList);
    const rev = p99Of(revList);
    const symP99 = Math.max(fwd.p99, rev.p99);
    const symMax = Math.max(fwd.max, rev.max);
    return {
      count: fwdList.length,
      p99Mm: Number.isFinite(symP99) ? Number(symP99.toFixed(4)) : Infinity,
      forwardP99Mm: Number.isFinite(fwd.p99) ? Number(fwd.p99.toFixed(4)) : Infinity,
      reverseP99Mm: Number.isFinite(rev.p99) ? Number(rev.p99.toFixed(4)) : Infinity,
      maxMm: Number.isFinite(symMax) ? Number(symMax.toFixed(4)) : Infinity,
      meanMm: Number.isFinite(fwd.mean) ? Number(fwd.mean.toFixed(4)) : Infinity,
    };
  };
  return { periosteum: stats(outerErrors, outerRev), endosteum: stats(innerErrors, innerRev) };
}

/** Build a Volume object (compatible with src/imaging/volume3d.ts) from an in-memory lower-limb phantom. */
export function phantomToVolume(phantom) {
  const { origin, spacing, dimensions } = phantom.grid;
  const data = phantom.buildVolume();
  return {
    data,
    series: {
      id: `synthetic-lowerlimb-${phantom.presetName}`,
      uid: phantom.uids.seriesUid,
      studyUid: phantom.uids.studyUid,
      frameOfReferenceUid: phantom.uids.frameOfReferenceUid,
      patientId: 'SYNTHETIC-LOWERLIMB3D',
      patientName: 'SYNTHETIC^LOWERLIMB3D',
      studyDate: '20000101',
      description: `Synthetic lower limb CT ${phantom.presetName}`,
      modality: 'CT',
      seriesNumber: 1,
      dimensions: [...dimensions],
      spacing: [...spacing],
      origin: [...origin],
      direction: [1, 0, 0, 0, 1, 0, 0, 0, 1],
      windowCenter: 400,
      windowWidth: 2000,
      valueUnit: 'HU',
      suvFactor: null,
      canReconstruct: true,
      spacingKnown: true,
      orientationKnown: true,
      warnings: [],
      photometricInterpretation: 'MONOCHROME2',
      pixelType: 'int16',
    },
  };
}

/** Extract a C-ordered Float32 sub-grid around the right femoral diaphysis for marchingTetrahedra baseline timing. */
export function buildDiaphysisField(phantom, zMin = 95, zMax = 315, padMm = 6) {
  const { origin, spacing, dimensions } = phantom.grid;
  const [nx, ny, nz] = dimensions;
  const femur = phantom.legs.R.canal.femur;
  const xs = femur.vertices.map(v => v[0]);
  const ys = femur.vertices.map(v => v[1]);
  const r = femur.outerRadiusMm + padMm;
  const minX = Math.min(...xs) - r, maxX = Math.max(...xs) + r;
  const minY = Math.min(...ys) - r, maxY = Math.max(...ys) + r;
  const i0 = Math.max(0, Math.floor((minX - origin[0]) / spacing[0]));
  const i1 = Math.min(nx - 1, Math.ceil((maxX - origin[0]) / spacing[0]));
  const j0 = Math.max(0, Math.floor((minY - origin[1]) / spacing[1]));
  const j1 = Math.min(ny - 1, Math.ceil((maxY - origin[1]) / spacing[1]));
  const k0 = Math.max(0, Math.floor((zMin - origin[2]) / spacing[2]));
  const k1 = Math.min(nz - 1, Math.ceil((zMax - origin[2]) / spacing[2]));
  const sx = i1 - i0 + 1, sy = j1 - j0 + 1, sz = k1 - k0 + 1;
  const field = new Float32Array(sx * sy * sz);
  for (let i = 0; i < sx; i++) {
    for (let j = 0; j < sy; j++) {
      const base = (i * sy + j) * sz;
      for (let k = 0; k < sz; k++) {
        field[base + k] = phantom.sampleVoxel(i0 + i, j0 + j, k0 + k);
      }
    }
  }
  const affine = [
    [spacing[0], 0, 0, origin[0] + i0 * spacing[0]],
    [0, spacing[1], 0, origin[1] + j0 * spacing[1]],
    [0, 0, spacing[2], origin[2] + k0 * spacing[2]],
    [0, 0, 0, 1],
  ];
  return { field, shape: [sx, sy, sz], affine };
}

/** Run all currently implemented surgical-3D benchmarks and check them against `tools/surgical-3d-budgets.json`. */
export async function runSurgical3dBenchmarks(options = {}) {
  const jsMult = options.jsBaselineMultiplier ?? 1;
  const budgets = JSON.parse(await readFile(BUDGETS_PATH, 'utf8'));
  const results = [];
  const record = (suite, name, status, measured, budget, unit = '', detail = '') => {
    results.push({ suite, name, status, measured, budget, unit, detail });
  };

  // 1. Step 0 Phantom generation & analytical oracle integrity.
  const tFast0 = performance.now();
  const fastPhantom = lowerLimbPhantom('fast');
  const fastVolume = phantomToVolume(fastPhantom);
  const fastBuildMs = Number((performance.now() - tFast0).toFixed(1));
  const fastBudget = Math.round(budgets.step0Baseline.phantomBuildFastMs * jsMult);
  record(
    'Bench 0', 'Phantom build (fast 4 mm bilateral)',
    fastBuildMs <= fastBudget ? 'PASS' : 'FAIL',
    fastBuildMs, fastBudget, 'ms',
    `${fastVolume.data.length.toLocaleString()} voxels`,
  );

  // Check analytical IM-nail oracle invariants.
  const rightOracle = fastPhantom.legs.R.canal.femur.nailOracle;
  const leftOracle = fastPhantom.legs.L.canal.femur.nailOracle;
  const oracleOk = rightOracle.singleCut.feasible === false
    && rightOracle.singleCut.maxBreachMm > 3.3 && rightOracle.singleCut.maxBreachMm < 3.45
    && rightOracle.bifocal.feasible === true
    && Math.abs(rightOracle.bifocal.minClearanceMm - 0.75) < 1e-4
    && leftOracle.singleCut.feasible === true
    && Math.abs(leftOracle.singleCut.minClearanceMm - 2.0) < 1e-4;
  record(
    'Bench 1', 'Analytical IM-nail oracle (single-cut fail vs bifocal pass)',
    oracleOk ? 'PASS' : 'FAIL',
    rightOracle.singleCut.maxBreachMm, 3.37415, 'mm breach',
    `single-cut feasible=${rightOracle.singleCut.feasible}, bifocal clearance=+${rightOracle.bifocal.minClearanceMm} mm`,
  );

  // 2. Baseline JS STL extraction on right-femur 1 mm isotropic ROI (sets pre-Rust Step 3 baseline!).
  const roiPreset = options.preset ?? 'roi-right';
  const roiPhantom = lowerLimbPhantom(roiPreset);
  const roiVolume = phantomToVolume(roiPhantom);
  const boneThreshold = (HU.cortex + HU.softTissue) / 2; // 620 HU: half-maximum of cortical shell vs marrow/soft tissue

  const heapBeforeStl = process.memoryUsage().heapUsed;
  const tStl0 = performance.now();
  const stlBuffer = extractStl(roiVolume, boneThreshold, fullCrop(roiVolume));
  const stlMs = Number((performance.now() - tStl0).toFixed(1));
  const stlTriangles = new DataView(stlBuffer).getUint32(80, true);
  const stlHeapMb = Number(((process.memoryUsage().heapUsed - heapBeforeStl) / (1024 * 1024)).toFixed(1));
  const stlBudget = Math.round(budgets.step0Baseline.jsExtractStlRoiMs * jsMult);
  record(
    'Bench 2 (baseline)', `JS extractStl (${roiPreset})`,
    stlMs <= stlBudget ? 'PASS' : 'FAIL',
    stlMs, stlBudget, 'ms',
    `${stlTriangles.toLocaleString()} tris, Δheap ${stlHeapMb} MB (Step 3 Rust target: < ${budgets.latencyMs.dualShellFullRoi.native} ms)`,
  );

  // 3. Baseline JS welded marchingTetrahedra + topology + dual-shell Hausdorff audit on right femoral diaphysis.
  const diaphysis = buildDiaphysisField(roiPhantom);
  const tMt0 = performance.now();
  const surface = marchingTetrahedra(diaphysis.field, diaphysis.shape, diaphysis.affine, boneThreshold, HU.air);
  const mtMs = Number((performance.now() - tMt0).toFixed(1));
  const topo = auditSurfaceTopology(surface.positions, surface.indices);
  const canalAudit = auditFemurCanalSurface(surface.positions, roiPhantom.legs.R, 105, 305, surface.indices);
  const voxelDiag = Math.hypot(...roiPhantom.grid.spacing);
  const hausdorffGate = Number((roiPhantom.grid.supersample
    ? Math.min(budgets.step0Baseline.baselineHausdorffP99Mm, voxelDiag * budgets.accuracy.dualShellHausdorffVoxelDiagFactor)
    : voxelDiag * 0.6).toFixed(3));
  const worstP99 = Math.max(canalAudit.periosteum.p99Mm, canalAudit.endosteum.p99Mm);

  const topoDefects = topo.openEdges + topo.nonManifoldEdges + topo.nanVertices + topo.degenerateTriangles;
  record(
    'Bench 1', `Dual-shell topology (JS baseline, ${roiPreset})`,
    topo.watertight && topoDefects === 0 && topo.signedVolumeMm3 > 0 ? 'PASS' : 'FAIL',
    topoDefects, 0, 'defects',
    `${topo.triangleCount.toLocaleString()} tris, vol ${Math.round(topo.signedVolumeMm3)} mm³, deg=${topo.degenerateTriangles}`,
  );
  record(
    'Bench 1', `Dual-shell Hausdorff p99 (${roiPreset}: outer & endosteal canal)`,
    worstP99 <= hausdorffGate && canalAudit.endosteum.count > 500 ? 'PASS' : 'FAIL',
    worstP99, hausdorffGate, 'mm',
    `periosteum p99=${canalAudit.periosteum.p99Mm} mm (n=${canalAudit.periosteum.count}), endosteum p99=${canalAudit.endosteum.p99Mm} mm (n=${canalAudit.endosteum.count})`,
  );
  const mtBudget = Math.round(budgets.step0Baseline.jsMarchingTetrahedraShaftMs * jsMult);
  record(
    'Bench 2 (baseline)', `JS marchingTetrahedra diaphysis (${roiPreset})`,
    mtMs <= mtBudget ? 'PASS' : 'FAIL',
    mtMs, mtBudget, 'ms',
    `${diaphysis.shape.join('×')} grid -> ${topo.triangleCount.toLocaleString()} welded tris`,
  );

  // 4. Step 1 Bench 1: SE(3) 6-cut chain round-trip & 3D helical CORA recovery.
  {
    const nodes = [
      { id: 'seg0', parentId: null, localMotion: rigid3AboutPivot([-130, 5, 290], [0.2, 0.9, 0.3], 8.5, [1.2, -0.8, 0.5]) },
      { id: 'seg1', parentId: 'seg0', localMotion: rigid3AboutPivot([-135, 10, 240], [-0.4, 0.8, -0.2], -11.2, [-0.5, 1.4, -1.1]) },
      { id: 'seg2', parentId: 'seg1', localMotion: rigid3AboutPivot([-132, 12, 190], [0.7, -0.5, 0.4], 14.3, [2.0, 0.3, -0.7]) },
      { id: 'seg3', parentId: 'seg2', localMotion: rigid3AboutPivot([-128, 8, 140], [0.1, 0.2, 0.95], -19.7, [-1.8, 0.9, 2.2]) },
      { id: 'seg4', parentId: 'seg3', localMotion: rigid3AboutPivot([-120, 4, 80], [-0.8, 0.3, 0.5], 6.4, [0.4, -2.1, 1.0]) },
      { id: 'seg5', parentId: 'seg4', localMotion: rigid3AboutPivot([-110, 0, 10], [0.3, -0.7, -0.6], -9.8, [1.5, 1.1, -0.6]) },
    ];
    const tree = evaluateSegmentTree(nodes);
    const total = tree.get('seg5').total;
    const roundTrip = composeRigid3(invertRigid3(total), total);
    const probe = [-95, 18, -380];
    const posErrMm = dist3(applyRigid3(roundTrip, probe), probe);
    const angErrDeg = quatToAxisAngle(roundTrip.rotation).angleDeg;

    const trueAxis = unit3([0.35, -0.78, 0.51]);
    const truePivot = [-131.5, 14.2, 198.4];
    const trueAngle = 23.75;
    const truePitch = 4.6;
    const screw = rigid3AboutPivot(truePivot, trueAxis, trueAngle, scale3(trueAxis, truePitch));
    // Supply a genuinely off-axis reference (> 20 mm from the screw line) so the solver must recover its projection.
    const offAxisRef = add3(truePivot, [37.4, -29.1, 18.6]);
    const expectedPoint = add3(truePivot, scale3(trueAxis, dot3(sub3(offAxisRef, truePivot), trueAxis)));
    const recovered = helicalAxis(screw, offAxisRef);
    const axisPosErr = dist3(recovered.point, expectedPoint);
    const axisAngErr = Math.abs(recovered.angleDeg - trueAngle);
    const pitchErr = Math.abs(recovered.pitchMm - truePitch);

    const se3Ok = dist3(offAxisRef, expectedPoint) > 20
      && posErrMm < budgets.accuracy.se3RoundTripMm
      && angErrDeg < budgets.accuracy.se3RoundTripDeg
      && axisPosErr < budgets.accuracy.helicalAxisPositionMm
      && axisAngErr < budgets.accuracy.helicalAxisAngleDeg
      && pitchErr < budgets.accuracy.helicalAxisPositionMm;
    record(
      'Bench 1', 'SE(3) chain & 3D helical CORA accuracy',
      se3Ok ? 'PASS' : 'FAIL',
      Number(Math.max(posErrMm, axisPosErr).toExponential(2)), budgets.accuracy.helicalAxisPositionMm, 'mm',
      `6-cut roundtrip ${posErrMm.toExponential(1)} mm / ${angErrDeg.toExponential(1)}°, CORA err ${axisPosErr.toExponential(1)} mm / ${axisAngErr.toExponential(1)}°`,
    );
  }

  // 5. Step 1 Bench 1/3: 2D MPR cross-section analytical cylinder accuracy & live 215k-tri mesh slicing.
  {
    const tiltRad = 30 * Math.PI / 180;
    const cylAxis = [Math.sin(tiltRad), 0, Math.cos(tiltRad)];
    const cylPrim = {
      id: 'nail', kind: 'cylinder',
      a: [-100 * cylAxis[0], 0, -100 * cylAxis[2]],
      b: [100 * cylAxis[0], 0, 100 * cylAxis[2]],
      radiusMm: 5.0, color: '#4dff8b',
    };
    const axialPlane = { center: [0, 0, 0], u: [1, 0, 0], v: [0, 1, 0], normal: [0, 0, 1], widthMm: 300, heightMm: 300, step: 1, slices: 1, minNormal: 0 };
    const ellipse = sliceCylinderWithMpr(cylPrim, axialPlane, 96);
    const maxX = ellipse ? Math.max(...ellipse.points.map(p => Math.abs(p[0]))) : 0;
    const maxY = ellipse ? Math.max(...ellipse.points.map(p => Math.abs(p[1]))) : 0;
    const expectedMajor = 5.0 / Math.cos(tiltRad);
    const ellipseErr = Math.max(Math.abs(maxX - expectedMajor), Math.abs(maxY - 5.0));

    // Slice the actual 215k-tri right femoral diaphysis mesh at z = 200 mm -> expects both outer & inner closed loops!
    const midFemurPlane = { center: [-130, 0, 200], u: [1, 0, 0], v: [0, 1, 0], normal: [0, 0, 1], widthMm: 200, heightMm: 200, step: 1, slices: 1, minNormal: 0 };
    const tSlice0 = performance.now();
    const meshContours = sliceMeshWithMpr(surface.positions, surface.indices, midFemurPlane, { id: 'femur', color: '#ffcc00' });
    const sliceMs = Number((performance.now() - tSlice0).toFixed(2));
    const closedLoops = meshContours.filter(c => c.kind === 'polygon' && c.points.length >= 16);

    const mprOk = ellipseErr < 1e-6 && closedLoops.length === 2 && sliceMs < 50;
    record(
      'Bench 1', '2D MPR cross-section (oblique IM nail & dual-shell mesh)',
      mprOk ? 'PASS' : 'FAIL',
      sliceMs, 50, 'ms',
      `ellipse err ${ellipseErr.toExponential(1)} mm; ${topo.triangleCount.toLocaleString()}-tri mesh -> ${closedLoops.length} closed loops in ${sliceMs} ms`,
    );
  }

  // 6. Step 1 Bench 3: SceneLayer GPU resource disposal (0 leaks across 20 mount/replace/dispose cycles).
  {
    const registry = new SceneLayerRegistry(new THREE.Vector3(0, 0, 0), [0.025, 0.035, 0.045]);
    let allocated = 0, disposed = 0;
    const track = obj => {
      allocated++;
      const orig = obj.dispose.bind(obj);
      obj.dispose = () => { disposed++; orig(); };
      return obj;
    };
    for (let cycle = 0; cycle < 20; cycle++) {
      const group = new THREE.Group();
      const geo = track(new THREE.BoxGeometry(10, 10, 10));
      const tex = track(new THREE.DataTexture(new Uint8Array(16), 2, 2));
      const mat = track(new THREE.MeshStandardMaterial({ map: tex }));
      group.add(new THREE.Mesh(geo, mat));
      registry.setLayer({
        id: 'stress-layer', group, visible: true, boneOpacity: 0.3,
        dispose: () => { disposeObject3D(group); },
      });
      registry.updateLayer('stress-layer', { visible: cycle % 2 === 0, boneOpacity: 0.5 });
    }
    registry.dispose();
    const leaked = allocated - disposed;
    record(
      'Bench 3', 'SceneLayer GPU disposal (20 mount/replace/dispose cycles)',
      leaked === budgets.render.gpuBufferLeakAfter20Cycles ? 'PASS' : 'FAIL',
      leaked, budgets.render.gpuBufferLeakAfter20Cycles, 'leaks',
      `${disposed}/${allocated} geometries/materials/textures disposed cleanly`,
    );
  }

  // 7. Step 2 Bench 1: 3D CT anteversion, tibial torsion, posterior slope, TT-TG, 3D mLDFA/MPTA/LDTA/HKA & sphere fit.
  {
    const toLm = raw => {
      const out = {};
      for (const key of ORTHO3D_LANDMARKS) {
        if (Array.isArray(raw[key]) && raw[key].length === 3) out[key] = raw[key];
      }
      return out;
    };
    const rot = rigid3AboutPivot([0, 0, 0], [0.32, -0.71, 0.62], 27.6, [48.5, -23.1, 91.4]);
    const axialRot = rigid3AboutPivot([0, 0, 0], [0, 0, 1], 37.5, [48.5, -23.1, 91.4]);
    let maxAngleErr = 0;
    let maxLenErr = 0;
    let maxSe3Delta = 0;
    for (const side of ['R', 'L']) {
      const leg = fastPhantom.legs[side];
      const lm = toLm(leg.landmarks);
      const res = computeOrtho3dMeasurements(side, lm);
      const rotLm = Object.fromEntries(Object.entries(lm).map(([k, v]) => [k, applyRigid3(rot, v)]));
      const rotRes = computeOrtho3dMeasurements(side, rotLm);
      const axialLm = Object.fromEntries(Object.entries(lm).map(([k, v]) => [k, applyRigid3(axialRot, v)]));
      const axialRes = computeOrtho3dMeasurements(side, axialLm);
      const exp = leg.expected;
      const angles = [
        [res.metrics.femoralAnteversion?.value, exp.femoralAnteversionDeg, rotRes.metrics.femoralAnteversion?.value],
        [res.metrics.tibialTorsion?.value, exp.tibialTorsionDeg, rotRes.metrics.tibialTorsion?.value],
        [res.metrics.posteriorTibialSlope?.value, exp.posteriorTibialSlopeDeg, rotRes.metrics.posteriorTibialSlope?.value],
        [res.metrics.mLDFA?.value, exp.mldfaDeg, rotRes.metrics.mLDFA?.value],
        [res.metrics.MPTA?.value, exp.mptaDeg, rotRes.metrics.MPTA?.value],
        [res.metrics.LDTA?.value, exp.ldtaDeg, rotRes.metrics.LDTA?.value],
        [res.metrics.hka?.value, exp.hkaDeg, rotRes.metrics.hka?.value],
      ];
      for (const [got, want, rotGot] of angles) {
        if (got === undefined || rotGot === undefined) { maxAngleErr = Infinity; continue; }
        maxAngleErr = Math.max(maxAngleErr, Math.abs(got - want));
        maxSe3Delta = Math.max(maxSe3Delta, Math.abs(got - rotGot));
      }
      const dists = [
        [res.metrics.ttTg?.value, exp.ttTgMm, axialRes.metrics.ttTg?.value],
        [res.lengths.femurMm, exp.femurLengthMm, rotRes.lengths.femurMm],
        [res.lengths.tibiaMm, exp.tibiaLengthMm, rotRes.lengths.tibiaMm],
        [res.lengths.limbMm, exp.limbLengthMm, rotRes.lengths.limbMm],
      ];
      for (const [got, want, rotGot] of dists) {
        if (got === undefined || got === null || rotGot === undefined || rotGot === null) { maxLenErr = Infinity; continue; }
        maxLenErr = Math.max(maxLenErr, Math.abs(got - want));
        maxSe3Delta = Math.max(maxSe3Delta, Math.abs(got - rotGot));
      }
    }
    const hc = fastPhantom.legs.R.landmarks.hipCentre;
    const hr = fastPhantom.legs.R.landmarks.femoralHeadRadiusMm;
    const invSqrt3 = 1 / Math.sqrt(3);
    const spherePts = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [invSqrt3, invSqrt3, -invSqrt3]]
      .map(d => [hc[0] + d[0] * hr, hc[1] + d[1] * hr, hc[2] + d[2] * hr]);
    const sphereFit = fitSphere3D(spherePts);
    const sphereErr = sphereFit ? Math.max(dist3(sphereFit.center, hc), Math.abs(sphereFit.radiusMm - hr)) : Infinity;

    const orthoOk = maxAngleErr <= budgets.accuracy.alignmentAngleDeg
      && maxLenErr <= budgets.accuracy.alignmentLengthMm
      && maxSe3Delta < 1e-8
      && sphereErr < 1e-8;
    record(
      'Bench 1', '3D anteversion, torsion, slope, TT-TG & alignment',
      orthoOk ? 'PASS' : 'FAIL',
      Number(maxAngleErr.toFixed(4)), budgets.accuracy.alignmentAngleDeg, '°',
      `max angle err ${maxAngleErr.toFixed(4)}°, max dist err ${maxLenErr.toFixed(4)} mm, SE(3) delta ${maxSe3Delta.toExponential(1)}, hip sphere err ${sphereErr.toExponential(1)} mm`,
    );
  }

  // 8. Step 2 Bench 3: 60 fps 3D gizmo drag + live Ortho3D scene update + 3-pane MPR sync CPU p95.
  {
    const lmR = {};
    for (const key of ORTHO3D_LANDMARKS) {
      const val = fastPhantom.legs.R.landmarks[key];
      if (Array.isArray(val) && val.length === 3) lmR[key] = val;
    }
    const scopeKey = 'bench-ortho3d-drag';
    surgicalScene.clearAll();
    let liveCount = 0;
    let commitCount = 0;
    let committedPos = null;
    const orthoLayer = new Ortho3dSceneLayer({
      scopeKey,
      onLandmarkDragLive: () => { liveCount++; },
      onLandmarkCommit: (_key, pos) => { commitCount++; committedPos = pos; },
    });
    orthoLayer.sync({ side: 'R', landmarks: lmR, selectedLandmark: 'tibialTubercle', sphereFit: null, sphereSamples: [] });
    const ttTgBefore = orthoLayer.currentMeasurements.metrics.ttTg?.value ?? NaN;
    const tt = lmR.tibialTubercle;
    const cam = [tt[0], tt[1] - 260, tt[2]];
    const mkCtx = target => ({
      ray: { origin: cam, direction: unit3([target[0] - cam[0], target[1] - cam[1], target[2] - cam[2]]) },
      cameraPosition: cam, cameraForward: [0, 1, 0], fovDeg: 35, viewportHeight: 720, pickSurface: () => null,
    });
    const fakeEvt = { button: 0, shiftKey: false, pointerId: 1 };
    const mprPlanes = [
      { center: tt, u: [1, 0, 0], v: [0, 1, 0], normal: [0, 0, 1], widthMm: 300, heightMm: 300, step: 1, slices: 1, minNormal: 0 },
      { center: tt, u: [1, 0, 0], v: [0, 0, -1], normal: [0, 1, 0], widthMm: 300, heightMm: 300, step: 1, slices: 1, minNormal: 0 },
      { center: tt, u: [0, 1, 0], v: [0, 0, -1], normal: [1, 0, 0], widthMm: 300, heightMm: 300, step: 1, slices: 1, minNormal: 0 },
    ];
    const grabbed = orthoLayer.gizmos.handlePointerDown(mkCtx(tt), fakeEvt);
    const times = [];
    for (let i = 1; i <= 120; i++) {
      const target = [tt[0] - i * 0.05, tt[1], tt[2]];
      const t0 = performance.now();
      orthoLayer.gizmos.handlePointerMove(mkCtx(target), fakeEvt);
      const prims = surgicalScene.getPrimitives(scopeKey);
      for (const plane of mprPlanes) slicePrimitivesWithMpr(prims, plane);
      times.push(performance.now() - t0);
    }
    orthoLayer.gizmos.handlePointerUp(mkCtx([tt[0] - 6, tt[1], tt[2]]), fakeEvt);
    const ttTgAfter = orthoLayer.currentMeasurements.metrics.ttTg?.value ?? NaN;
    const movedMm = committedPos ? dist3(tt, committedPos) : 0;
    orthoLayer.dispose();
    times.sort((a, b) => a - b);
    const p95 = Number(times[Math.floor(times.length * 0.95)].toFixed(3));
    const maxMs = Number(times[times.length - 1].toFixed(3));
    const dragOk = grabbed && liveCount === 120 && commitCount === 1
      && Math.abs(movedMm - 6.0) < 0.05
      && Math.abs((ttTgAfter - ttTgBefore) - 6.0) < 0.05
      && p95 <= budgets.render.dragCpuFrameP95DesktopMs;
    record(
      'Bench 3', '60 fps 3D gizmo drag + 3-pane MPR sync frame time',
      dragOk ? 'PASS' : 'FAIL',
      p95, budgets.render.dragCpuFrameP95DesktopMs, 'ms p95',
      `120 frames: p95=${p95} ms, max=${maxMs} ms, moved ${movedMm.toFixed(2)} mm (TT-TG ${ttTgBefore.toFixed(1)} -> ${ttTgAfter.toFixed(1)} mm), commits=${commitCount}`,
    );
  }

  // 9. Step 3 Bench 1/2/4/5: Rust Native vs. Browser WASM dual-shell, 120k smooth+decimate, BVH, plane-split,
  //    medullary canal centerline + r(s), memory ceiling & release, and <= 1e-5 Native-vs-WASM parity!
  {
    const repoRoot = path.resolve(HERE, '..');
    const nativeBin = path.join(repoRoot, 'native', 'target', 'release', process.platform === 'win32' ? 'veacom-core.exe' : 'veacom-core');
    const bench512Bin = path.join(repoRoot, 'native', 'target', 'release', 'examples', process.platform === 'win32' ? 'bench_surgical_512.exe' : 'bench_surgical_512');
    const wasmJs = path.join(repoRoot, 'web', 'engine', 'pkg', 'veacom_web_engine.js');
    const wasmBin = path.join(repoRoot, 'web', 'engine', 'pkg', 'veacom_web_engine_bg.wasm');
    const hasNative = existsSync(nativeBin);
    const hasWasm = existsSync(wasmJs) && existsSync(wasmBin);

    if (hasNative && hasWasm) {
      const require = createRequire(import.meta.url);
      const { EngineChannel } = require('../electron/engine-pipe.cjs');
      const [sx, sy, sz] = diaphysis.shape;
      const zyx = new Int16Array(sx * sy * sz);
      for (let z = 0; z < sz; z++) {
        for (let y = 0; y < sy; y++) {
          for (let x = 0; x < sx; x++) {
            zyx[z * sx * sy + y * sx + x] = Math.round(diaphysis.field[(x * sy + y) * sz + z]);
          }
        }
      }
      const rawBytes = new Uint8Array(zyx.buffer, zyx.byteOffset, zyx.byteLength);
      const extractReq = {
        dims: [sx, sy, sz],
        affine: diaphysis.affine,
        pixelType: 'int16',
        thresholdHu: (HU.cortex + HU.softTissue) / 2,
        includeCortex: true,
        smoothIterations: 0,
        buildBvh: true,
        includeGeometry: false,
      };
      const smoothDecReqBase = {
        smoothIterations: 6,
        smoothMaxDispMm: 0.25,
        targetTriangles: 120_000,
        buildBvh: true,
        includeGeometry: false,
      };

      // Build 200 axial probe points along the bent femoral canal for live BVH SDF timing.
      const femurVerts = roiPhantom.legs.R.canal.femur.vertices;
      const sdfPoints = [];
      for (let i = 0; i < 200; i++) {
        const u = i / 199;
        const segPos = u * (femurVerts.length - 1);
        const si = Math.min(femurVerts.length - 2, Math.floor(segPos));
        const frac = segPos - si;
        const a = femurVerts[si], b = femurVerts[si + 1];
        sdfPoints.push([a[0] + (b[0] - a[0]) * frac, a[1] + (b[1] - a[1]) * frac, a[2] + (b[2] - a[2]) * frac]);
      }
      const splitOrigin = sdfPoints[100];
      const splitNormal = [0.15, -0.22, 0.9638];
      const split2Origin = sdfPoints[140];
      const split2Normal = [0.05, 0.1, 0.9937];
      // Choose the actual half of split 1 that contains `split2Origin` so the second cut truly bisects cortical bone.
      const split2Side = dot3(sub3(split2Origin, splitOrigin), splitNormal) >= 0 ? 'positive' : 'negative';

      const runRpm = async (surface, centerline, query) => {
        const options = { centerline, endosteumMesh: surface.mesh, queryEndosteumSdf: query };
        const rpm = await solveSingleVsBifocalRpm({ ...options, nailDiameterMm: 10 });
        const oversized = await solveSingleVsBifocalRpm({ ...options, nailDiameterMm: 14 });
        const oracle = await evaluatePhantomNailOracle(roiPhantom.legs.R, query, surface.mesh);
        return { rpm, oversized, oracle };
      };
      const hasOracleVolume = roiPhantom.grid.spacing.every(spacing => spacing === 1);
      const timingCt = roiPreset === 'fast' ? null : buildRpmTimingCt(roiPhantom.legs.R);

      // Run Native Rust kernel over real binary pipe while tracking actual OS process RSS above baseline.
      const runNative = async () => {
        const child = spawn(nativeBin, [], { stdio: ['pipe', 'pipe', 'pipe'] });
        const pipe = new EngineChannel(child.stdout, child.stdin);
        try {
          await pipe.hello;
          const baseline = await (await pipe.request('processCounters')).json();
          const extResp = await pipe.request('meshExtractRaw', extractReq, { data: rawBytes });
          const ext = parseExtractReply(decodeFramedPipeReply(new Uint8Array(await extResp.arrayBuffer())));
          const endoSmResp = await pipe.request('meshSmoothDecimate', {
            handle: ext.meta.endosteumHandle, smoothIterations: 4, smoothMaxDispMm: 0.25, buildBvh: true, includeGeometry: hasOracleVolume,
          });
          const endoSm = parseSmoothDecimateReply(decodeFramedPipeReply(new Uint8Array(await endoSmResp.arrayBuffer())));
          const sdResp = await pipe.request('meshSmoothDecimate', { handle: ext.meta.cortexHandle, ...smoothDecReqBase });
          const sd = parseSmoothDecimateReply(decodeFramedPipeReply(new Uint8Array(await sdResp.arrayBuffer())));
          const spResp = await pipe.request('meshSplit', { handle: sd.meta.handle, origin: splitOrigin, normal: splitNormal, includeGeometry: false });
          const sp = parseSplitReply(decodeFramedPipeReply(new Uint8Array(await spResp.arrayBuffer())));
          const sp2TargetHandle = split2Side === 'positive' ? sp.meta.positiveHandle : sp.meta.negativeHandle;
          const sp2Resp = await pipe.request('meshSplit', { handle: sp2TargetHandle, origin: split2Origin, normal: split2Normal, includeGeometry: false });
          const sp2 = parseSplitReply(decodeFramedPipeReply(new Uint8Array(await sp2Resp.arrayBuffer())));
          const clResp = await pipe.request('meshCenterline', { handle: endoSm.meta.handle, axisHint: [0, 0, 1], stepMm: 2.0, trimMm: 10.0 });
          const cl = await clResp.json();
          const sdfResp = await pipe.request('meshSdf', { handle: sd.meta.handle, points: sdfPoints });
          const sdf = await sdfResp.json();
          const json = async (op, req) => (await pipe.request(op, req)).json();
          const cases = hasOracleVolume ? await runRpm(endoSm, cl, async points => (await json('meshSdf', { handle: endoSm.meta.handle, points })).hits) : null;
          const tStl0 = performance.now();
          const stlResp = await pipe.request('meshStl', { handle: sd.meta.handle });
          const stl = new Uint8Array(await stlResp.arrayBuffer());
          const stlMs = performance.now() - tStl0;
          const peakStoreBytes = Math.max(ext.meta.storeBytes, endoSm.meta.storeBytes, sd.meta.storeBytes, sp.meta.storeBytes, sp2.meta.storeBytes);
          const relResp = await pipe.request('meshRelease', { all: true });
          const rel = await relResp.json();
          const final = await (await pipe.request('processCounters')).json();
          const nativeRssDeltaMb = baseline.residentBytes > 0 && Number.isFinite(final.peakResidentBytes)
            && final.peakResidentBytes >= baseline.residentBytes
            ? (final.peakResidentBytes - baseline.residentBytes) / (1024 * 1024) : null;
          const frame = async (op, req, data) => {
            const response = await pipe.request(op, req, data ? { data } : undefined);
            return decodeFramedPipeReply(new Uint8Array(await response.arrayBuffer()));
          };
          const timing = timingCt ? await measureRpmOnEndosteum({
            extract: async (req, data) => parseExtractReply(await frame('meshExtractRaw', req, data)),
            smooth: async req => parseSmoothDecimateReply(await frame('meshSmoothDecimate', req)),
            json,
          }, timingCt) : null;
          return {
            ext: ext.meta, endoSm: endoSm.meta, sd: sd.meta, sp: sp.meta, sp2: sp2.meta, cl, sdf, cases, timing,
            stl, stlMs, peakStoreBytes, nativeRssDeltaMb, rel,
          };
        } finally {
          pipe.close(new Error('bench complete'));
          child.kill();
        }
      };

      // Run Browser WASM kernel directly from web/engine/pkg.
      const runWasm = async () => {
        const wasmMod = await import(pathToFileURL(wasmJs).href);
        const wasmInst = await wasmMod.default({ module_or_path: await readFile(wasmBin) });
        const heapBefore = wasmInst.memory.buffer.byteLength;
        const ext = parseExtractReply(wasmMod.meshExtractRaw(JSON.stringify(extractReq), rawBytes));
        const endoSm = parseSmoothDecimateReply(wasmMod.meshSmoothDecimate(JSON.stringify({
          handle: ext.meta.endosteumHandle, smoothIterations: 4, smoothMaxDispMm: 0.25, buildBvh: true, includeGeometry: hasOracleVolume,
        })));
        const sd = parseSmoothDecimateReply(wasmMod.meshSmoothDecimate(JSON.stringify({ handle: ext.meta.cortexHandle, ...smoothDecReqBase })));
        const sp = parseSplitReply(wasmMod.meshSplit(JSON.stringify({ handle: sd.meta.handle, origin: splitOrigin, normal: splitNormal, includeGeometry: false })));
        const sp2TargetHandle = split2Side === 'positive' ? sp.meta.positiveHandle : sp.meta.negativeHandle;
        const sp2 = parseSplitReply(wasmMod.meshSplit(JSON.stringify({ handle: sp2TargetHandle, origin: split2Origin, normal: split2Normal, includeGeometry: false })));
        const cl = JSON.parse(wasmMod.meshCenterline(JSON.stringify({ handle: endoSm.meta.handle, axisHint: [0, 0, 1], stepMm: 2.0, trimMm: 10.0 })));
        const sdf = JSON.parse(wasmMod.meshSdf(JSON.stringify({ handle: sd.meta.handle, points: sdfPoints })));
        const json = (op, req) => JSON.parse(wasmMod[op](JSON.stringify(req)));
        const cases = hasOracleVolume ? await runRpm(endoSm, cl, points => json('meshSdf', { handle: endoSm.meta.handle, points }).hits) : null;
        const tStl0 = performance.now();
        const stl = wasmMod.meshStl(JSON.stringify({ handle: sd.meta.handle }));
        const stlMs = performance.now() - tStl0;
        const heapAfter = wasmInst.memory.buffer.byteLength;
        const peakStoreBytes = Math.max(ext.meta.storeBytes, endoSm.meta.storeBytes, sd.meta.storeBytes, sp.meta.storeBytes, sp2.meta.storeBytes);
        const rel = JSON.parse(wasmMod.meshRelease(JSON.stringify({ all: true })));
        const timing = timingCt ? await measureRpmOnEndosteum({
          extract: (req, data) => parseExtractReply(wasmMod.meshExtractRaw(JSON.stringify(req), data)),
          smooth: req => parseSmoothDecimateReply(wasmMod.meshSmoothDecimate(JSON.stringify(req))),
          json,
        }, timingCt) : null;
        return {
          ext: ext.meta, endoSm: endoSm.meta, sd: sd.meta, sp: sp.meta, sp2: sp2.meta, cl, sdf, cases, timing, stl, stlMs,
          peakStoreBytes, wasmHeapGrowthMb: (heapAfter - heapBefore) / (1024 * 1024), rel,
        };
      };

      const nat = await runNative();
      const was = await runWasm();
      // Bench 1: Canal centerline & inscribed radius r(s) accuracy + 2-level plane-split watertightness & volume conservation.
      const trueInnerR = roiPhantom.legs.R.canal.femur.innerRadiusMm;
      let maxCenterErr = 0;
      let maxRadiusErr = 0;
      for (const st of nat.cl.stations) {
        if (st.sMm < 120 || st.sMm > 290) continue;
        const s = roiPhantom.legs.R.analyticalFemurCanalSdf(st.point);
        maxCenterErr = Math.max(maxCenterErr, s.centerlineDistance);
        maxRadiusErr = Math.max(maxRadiusErr, Math.abs(st.inscribedRadiusMm - trueInnerR));
      }
      const split1VolErr = Math.abs((nat.sp.positive.signedVolumeMm3 + nat.sp.negative.signedVolumeMm3) - nat.sd.topology.signedVolumeMm3) / nat.sd.topology.signedVolumeMm3;
      const split2BaseVol = split2Side === 'positive' ? nat.sp.positive.signedVolumeMm3 : nat.sp.negative.signedVolumeMm3;
      const split2VolErr = Math.abs((nat.sp2.positive.signedVolumeMm3 + nat.sp2.negative.signedVolumeMm3) - split2BaseVol) / split2BaseVol;
      const maxSplitVolErr = Math.max(split1VolErr, split2VolErr);
      const kernelAccOk = nat.ext.periosteum.watertight && nat.ext.endosteum.watertight && nat.ext.cortex.watertight
        && nat.endoSm.topology.watertight && nat.sd.topology.watertight
        && nat.sp.positive.watertight && nat.sp.negative.watertight
        && nat.sp.positive.triangleCount > 0 && nat.sp.negative.triangleCount > 0
        && nat.sp.cutLoopCount === 2
        && nat.sp2.positive.watertight && nat.sp2.negative.watertight
        && nat.sp2.positive.triangleCount > 0 && nat.sp2.negative.triangleCount > 0
        && nat.sp2.cutLoopCount === 2
        && nat.cl.continuous === true && nat.cl.segments.length === 1 && nat.cl.minRadiusMm !== null
        && maxSplitVolErr <= budgets.accuracy.splitVolumeSumErrorFraction
        && maxCenterErr <= budgets.accuracy.canalCenterlineMaxMm
        && maxRadiusErr <= budgets.accuracy.canalRadiusMaxMm;
      record(
        'Bench 1', 'Rust dual-shell centerline, r(s) & 2-level annular split accuracy',
        kernelAccOk ? 'PASS' : 'FAIL',
        Number(maxCenterErr.toFixed(3)), budgets.accuracy.canalCenterlineMaxMm, 'mm',
        `centerline max=${maxCenterErr.toFixed(3)} mm, r(s) max=${maxRadiusErr.toFixed(3)} mm, split1/2 vol err=${(split1VolErr * 100).toFixed(4)}%/${(split2VolErr * 100).toFixed(4)}%, loops=${nat.sp.cutLoopCount}/${nat.sp2.cutLoopCount}`,
      );

      if (hasOracleVolume && nat.timing && was.timing) {
        const leg = roiPhantom.legs.R;
        const truth = leg.canal.femur.nailOracle;
        const ideal = await evaluatePhantomNailOracle(leg);
        const limit = budgets.accuracy.nailBreachOracleMm;
        const anatomyErrors = fit => [Math.abs(fit.single.maxBreachMm - truth.singleCut.maxBreachMm),
          Math.abs(fit.bifocal.minClearanceMm - truth.bifocal.minClearanceMm)];
        const meshErrors = fit => {
          const { singlePenetrationLowerMm: lo, singlePenetrationUpperMm: hi, bifocalClearanceMm } = fit.meshReference;
          if (![lo, hi, bifocalClearanceMm].every(Number.isFinite) || lo < 0 || hi < lo || hi - lo > 0.010001) return [Infinity];
          return [Math.abs(fit.single.maxBreachMm - lo), Math.abs(fit.single.maxBreachMm - hi),
            Math.abs(fit.bifocal.minClearanceMm - bifocalClearanceMm)];
        };
        const exactError = Math.max(...anatomyErrors(ideal), ...anatomyErrors(nat.timing.oracle), ...anatomyErrors(was.timing.oracle));
        const candidates = plan => [plan.noCut, plan.singleCut, plan.bifocal];
        const originalVerified = [nat, was].every(engine => verifiedRpmCandidate(engine.cases.rpm.singleCut)
          && verifiedRpmCandidate(engine.cases.rpm.bifocal) && Number.isFinite(engine.cl.minRadiusMm));
        const originalError = originalVerified ? Math.max(...[nat, was].flatMap(engine => [
          Math.abs(engine.cases.rpm.singleCut.maxBreachMm - truth.singleCut.maxBreachMm),
          Math.abs(engine.cases.rpm.bifocal.minClearanceMm - (engine.cl.minRadiusMm - 5)),
        ])) : null;
        const meshError = Math.max(...meshErrors(nat.cases.oracle), ...meshErrors(was.cases.oracle),
          ...meshErrors(nat.timing.oracle), ...meshErrors(was.timing.oracle));
        const originalAnatomy = anatomyErrors(nat.cases.oracle);
        const ref = nat.cases.oracle.meshReference;
        const digitizationError = [Math.abs(ref.singleRadialOverlapMm - truth.singleCut.maxBreachMm),
          Math.abs(ref.bifocalClearanceMm - truth.bifocal.minClearanceMm)];
        const fits = [ideal, nat.cases.oracle, was.cases.oracle, nat.timing.oracle, was.timing.oracle];
        const ordinary = [nat.cases.rpm, was.cases.rpm, nat.timing.plan, was.timing.plan];
        const oversized = [nat.cases.oversized, was.cases.oversized];
        const falseSafe = fits.filter(fit => fit.single.feasible).length
          + oversized.flatMap(candidates).filter(candidate => candidate.feasible).length;
        const unverified = [...ordinary, ...oversized].flatMap(candidates).filter(candidate => !verifiedRpmCandidate(candidate)).length;
        const classificationsOk = unverified === 0 && fits.every(fit => fit.bifocal.feasible)
          && ordinary.every(plan => !plan.noCut.feasible && verifiedRpmCandidate(plan.recommended) && plan.recommended.feasible
            && ['single-cut-feasible', 'bifocal-feasible'].includes(plan.rule))
          && oversized.every(plan => plan.rule === 'no-feasible-candidate' && plan.recommended === null
            && candidates(plan).every(candidate => !candidate.feasible && candidate.maxBreachMm > 0))
          && falseSafe <= budgets.accuracy.nailFalseSafeCount;
        record('Bench 1', RPM_ORACLE, classificationsOk && exactError <= limit ? 'PASS' : 'FAIL', exactError, limit, 'mm',
          `Prescribed single-cut breach / bifocal clearance: closed form ${truth.singleCut.maxBreachMm.toFixed(3)}/${truth.bifocal.minClearanceMm.toFixed(3)}, analytical fit ${ideal.single.maxBreachMm.toFixed(3)}/${ideal.bifocal.minClearanceMm.toFixed(3)}, ${nat.timing.spacing} mm CT ${nat.timing.oracle.single.maxBreachMm.toFixed(3)}/${nat.timing.oracle.bifocal.minClearanceMm.toFixed(3)} mm; false-safe cases ${falseSafe}, unverified candidates ${unverified}.`);
        record('Bench 1', RPM_ORIGINAL, originalError !== null && originalError <= limit ? 'PASS' : 'FAIL', originalError, limit, 'mm',
          `Free single-cut breach ${nat.cases.rpm.singleCut.maxBreachMm?.toFixed(3) ?? 'unavailable'} vs anatomical ${truth.singleCut.maxBreachMm.toFixed(3)} mm; free bifocal clearance ${nat.cases.rpm.bifocal.minClearanceMm?.toFixed(3) ?? 'unavailable'} vs mesh inscribed limit ${Number.isFinite(nat.cl.minRadiusMm) ? (nat.cl.minRadiusMm - 5).toFixed(3) : 'unavailable'} mm. For the prescribed poses, fit vs anatomical error is ${originalAnatomy.map(v => v.toFixed(3)).join('/')} mm; the independent 1 mm radial overlap / clearance vs closed-form error is ${digitizationError.map(v => v.toFixed(3)).join('/')} mm.`);
        const surfaceEvidence = (spacing, fit) => {
          const r = fit.meshReference;
          return `${spacing} mm CT: signed penetration ${fit.single.maxBreachMm.toFixed(3)} vs [${r.singlePenetrationLowerMm.toFixed(4)}, ${r.singlePenetrationUpperMm.toFixed(4)}] mm; geometric radial overlap ${r.singleRadialOverlapMm.toFixed(3)} mm; bifocal clearance ${fit.bifocal.minClearanceMm.toFixed(3)} vs ${r.bifocalClearanceMm.toFixed(3)} mm.`;
        };
        record('Bench 1', RPM_SURFACE, meshError <= limit ? 'PASS' : 'FAIL', Number.isFinite(meshError) ? meshError : null, limit, 'mm',
          `${surfaceEvidence(1, nat.cases.oracle)} ${surfaceEvidence(nat.timing.spacing, nat.timing.oracle)} The accuracy gate uses the worst signed-depth or clearance error across both engines.`);
      } else {
        for (const name of [RPM_ORACLE, RPM_ORIGINAL, RPM_SURFACE]) {
          record('Bench 1', name, 'PENDING', null, budgets.accuracy.nailBreachOracleMm, 'mm',
            `This fixture uses ${roiPhantom.grid.spacing.join('x')} mm voxels. Use --preset=roi-right for the paired 1 mm and high-resolution oracle.`);
        }
      }

      if (nat.timing && was.timing) {
        const workloadOk = completedRpmWorkload(nat.timing) && completedRpmWorkload(was.timing);
        const size = `Native ${nat.timing.sourceTriangles} -> ${nat.timing.triangles}, WASM ${was.timing.sourceTriangles} -> ${was.timing.triangles} endosteal triangles; ${nat.timing.sdfPoints}/${was.timing.sdfPoints} SDF points per solve`;
        record('Bench 2', RPM_WORKLOAD, workloadOk ? 'PASS' : 'FAIL', nat.timing.triangles, RPM_TRIANGLES, 'triangles', size);
        const limit = budgets.latencyMs.bifocalRpmSearch120k;
        const timeOk = nat.timing.ms <= limit.native && was.timing.ms <= limit.wasm;
        record('Bench 2', RPM_LATENCY, workloadOk && timeOk ? 'PASS' : 'FAIL', nat.timing.ms, limit.native, 'ms',
          `Median of three warm solves on a ${nat.timing.spacing} mm CT: native ${nat.timing.ms.toFixed(2)}/${limit.native} ms, WASM ${was.timing.ms.toFixed(2)}/${limit.wasm} ms. ${size}`);
      } else {
        record('Bench 2', RPM_WORKLOAD, 'PENDING', null, RPM_TRIANGLES, 'triangles', 'Use --preset=roi-right or --preset=standard to run the 120k endosteal workload.');
        record('Bench 2', RPM_LATENCY, 'PENDING', null, budgets.latencyMs.bifocalRpmSearch120k.native, 'ms', 'Requires the 120k endosteal workload.');
      }

      if (hasOracleVolume && nat.timing && was.timing) {
        const pairs = [
          ['10 mm', nat.cases.rpm, was.cases.rpm], ['14 mm', nat.cases.oversized, was.cases.oversized],
          ['prescribed', nat.cases.oracle, was.cases.oracle], ['120k', nat.timing.plan, was.timing.plan],
          ['120k prescribed', nat.timing.oracle, was.timing.oracle],
        ];
        const comparisons = pairs.map(([name, native, wasm]) => ({ name, ...compareRpmPlans(native, wasm) }));
        const maxDelta = Math.max(...comparisons.map(result => result.maxDelta));
        const limit = budgets.parity.nativeVsWasmMaxDelta;
        const failure = comparisons.find(result => result.mismatch !== null || result.maxDelta > limit);
        record('Bench 5', RPM_PARITY, failure ? 'FAIL' : 'PASS', maxDelta, limit, 'delta',
          failure ? `${failure.name}: ${failure.mismatch ?? failure.maxDelta}` : 'All cuts, poses, feasibility flags and fit stations for 10 mm and 14 mm candidates, prescribed plans and the 120k solve');
      } else {
        record('Bench 5', RPM_PARITY, 'PENDING', null, budgets.parity.nativeVsWasmMaxDelta, 'delta', 'Use --preset=roi-right to compare both engine results.');
      }

      // Bench 2: Native Rust vs. Browser WASM compute latency (120k smooth+decimate, BVH, plane-split, SDF, STL).
      const natSmoothDec = nat.sd.smoothMs + nat.sd.decimateMs;
      const wasSmoothDec = was.sd.smoothMs + was.sd.decimateMs;
      const b2 = budgets.latencyMs;
      const extractOk = nat.ext.timingsMs.extract <= b2.dualShellStandard.native
        && was.ext.timingsMs.extract <= b2.dualShellStandard.wasm;
      record(
        'Bench 2', 'Native and WASM dual-shell extraction', extractOk ? 'PASS' : 'FAIL',
        nat.ext.timingsMs.extract, b2.dualShellStandard.native, 'ms',
        `${roiPreset}: native ${nat.ext.timingsMs.extract.toFixed(1)} ms, WASM ${was.ext.timingsMs.extract.toFixed(1)} ms`,
      );
      const target = smoothDecReqBase.targetTriangles;
      const smallPreset = nat.ext.cortex.triangleCount <= target && was.ext.cortex.triangleCount <= target;
      const meshTimingOk = nat.ext.cortex.triangleCount > target && was.ext.cortex.triangleCount > target
        && nat.sd.topology.triangleCount === target && was.sd.topology.triangleCount === target
        && natSmoothDec <= b2.smoothAndDecimate120k.native && wasSmoothDec <= b2.smoothAndDecimate120k.wasm
        && nat.sd.bvhMs <= b2.bvhBuild120k.native
        && was.sd.bvhMs <= b2.bvhBuild120k.wasm
        && nat.sp.splitMs <= b2.planeSplitAndCap120k.native
        && was.sp.splitMs <= b2.planeSplitAndCap120k.wasm
        && nat.sdf.queryMs <= b2.evaluateNailFit120k.native
        && was.sdf.queryMs <= b2.evaluateNailFit120k.wasm
        && nat.stlMs <= b2.stlExport120k.native
        && was.stlMs <= b2.stlExport120k.wasm;
      record(
        'Bench 2', '120k-triangle QEM, BVH, split, SDF and STL',
        smallPreset ? 'PENDING' : meshTimingOk ? 'PASS' : 'FAIL',
        smallPreset ? null : nat.sp.splitMs, b2.planeSplitAndCap120k.native, 'ms',
        `Native triangles ${nat.ext.cortex.triangleCount} -> ${nat.sd.topology.triangleCount}, WASM triangles ${was.ext.cortex.triangleCount} -> ${was.sd.topology.triangleCount}. `
          + (!smallPreset
            ? `Native [qem=${natSmoothDec.toFixed(1)}, bvh=${nat.sd.bvhMs.toFixed(1)}, split=${nat.sp.splitMs.toFixed(2)}, sdf200=${nat.sdf.queryMs.toFixed(2)}, stl=${nat.stlMs.toFixed(1)} ms] | WASM [qem=${wasSmoothDec.toFixed(1)}, bvh=${was.sd.bvhMs.toFixed(1)}, split=${was.sp.splitMs.toFixed(2)}, sdf200=${was.sdf.queryMs.toFixed(2)}, stl=${was.stlMs.toFixed(1)} ms]`
            : 'Use --preset=roi-right for decimation to 120,000 triangles.'),
      );

      const storeMb = Math.max(nat.peakStoreBytes, was.peakStoreBytes) / (1024 * 1024);
      const storeOk = storeMb <= 160 && nat.rel.storeBytes === 0 && was.rel.storeBytes === 0;
      const heapOk = was.wasmHeapGrowthMb <= budgets.memoryMb.incrementalWasmHeap;
      const pipeRss = nat.nativeRssDeltaMb;
      const roiOk = storeOk && heapOk && (pipeRss === null || pipeRss <= budgets.memoryMb.incrementalNativeRss);
      record(
        'Bench 4', 'ROI native RSS, WASM heap and mesh release',
        !roiOk ? 'FAIL' : pipeRss === null ? 'PENDING' : 'PASS',
        pipeRss, budgets.memoryMb.incrementalNativeRss, 'MiB',
        `Native RSS ${pipeRss === null ? 'unavailable' : '+' + pipeRss.toFixed(2) + ' MiB'}, WASM heap +${was.wasmHeapGrowthMb.toFixed(2)} MiB, store peak=${storeMb.toFixed(2)} MiB, post-release=${nat.rel.storeBytes}/${was.rel.storeBytes} B`,
      );
      // Bench 5: Native Rust vs. Browser WASM numerical parity <= 1e-5 across volumes, every 3D centerline station,
      // 200 SDF queries (distance, closest point, normal, triangle), 2-level splits, and binary STL output.
      const centerlineSameShape = nat.cl.continuous === was.cl.continuous
        && nat.cl.missingSliceCount === was.cl.missingSliceCount
        && nat.cl.segments.length === was.cl.segments.length
        && nat.cl.stations.length === was.cl.stations.length
        && nat.cl.stations.length >= 20
        && nat.cl.segments.every((seg, i) => seg.stations.length === was.cl.segments[i].stations.length);
      const minRadiusDelta = nat.cl.minRadiusMm === null && was.cl.minRadiusMm === null
        ? 0
        : (typeof nat.cl.minRadiusMm === 'number' && typeof was.cl.minRadiusMm === 'number'
          ? Math.abs(nat.cl.minRadiusMm - was.cl.minRadiusMm)
          : Infinity);
      const centerlineStationDeltas = centerlineSameShape
        ? nat.cl.stations.flatMap((st, i) => {
          const w = was.cl.stations[i];
          return [
            Math.abs(st.sMm - w.sMm),
            dist3(st.point, w.point),
            Math.abs(st.inscribedRadiusMm - w.inscribedRadiusMm),
            Math.abs(st.areaMm2 - w.areaMm2),
          ];
        })
        : [Infinity];
      const sdfSameTri = nat.sdf.hits.length === was.sdf.hits.length
        && nat.sdf.hits.every((h, i) => h.triangleIndex === was.sdf.hits[i].triangleIndex);
      const sdfDeltas = nat.sdf.hits.length === was.sdf.hits.length
        ? nat.sdf.hits.flatMap((h, i) => {
          const w = was.sdf.hits[i];
          return [
            Math.abs(h.signedDistance - w.signedDistance),
            dist3(h.closestPoint, w.closestPoint),
            dist3(h.normal, w.normal),
          ];
        })
        : [Infinity];
      const deltas = [
        Math.abs(nat.ext.periosteum.signedVolumeMm3 - was.ext.periosteum.signedVolumeMm3),
        Math.abs(nat.ext.endosteum.signedVolumeMm3 - was.ext.endosteum.signedVolumeMm3),
        Math.abs(nat.sd.topology.signedVolumeMm3 - was.sd.topology.signedVolumeMm3),
        Math.abs(nat.sp.positive.signedVolumeMm3 - was.sp.positive.signedVolumeMm3),
        Math.abs(nat.sp.negative.signedVolumeMm3 - was.sp.negative.signedVolumeMm3),
        Math.abs(nat.sp2.positive.signedVolumeMm3 - was.sp2.positive.signedVolumeMm3),
        Math.abs(nat.sp2.negative.signedVolumeMm3 - was.sp2.negative.signedVolumeMm3),
        Math.abs(nat.cl.axis[0] - was.cl.axis[0]),
        Math.abs(nat.cl.axis[1] - was.cl.axis[1]),
        Math.abs(nat.cl.axis[2] - was.cl.axis[2]),
        Math.abs(nat.cl.arcLengthMm - was.cl.arcLengthMm),
        minRadiusDelta,
        Math.abs(nat.cl.meanRadiusMm - was.cl.meanRadiusMm),
        ...centerlineStationDeltas,
        ...sdfDeltas,
      ];
      const maxParityDelta = Math.max(...deltas);
      const stlIdentical = nat.stl.byteLength === was.stl.byteLength
        && nat.stl.every((byte, idx) => byte === was.stl[idx]);
      const parityOk = centerlineSameShape
        && sdfSameTri
        && stlIdentical
        && maxParityDelta <= budgets.parity.nativeVsWasmMaxDelta
        && nat.ext.periosteum.triangleCount === was.ext.periosteum.triangleCount
        && nat.ext.endosteum.triangleCount === was.ext.endosteum.triangleCount
        && nat.sd.topology.triangleCount === was.sd.topology.triangleCount
        && nat.sp.positive.triangleCount === was.sp.positive.triangleCount
        && nat.sp.negative.triangleCount === was.sp.negative.triangleCount
        && nat.sp2.positive.triangleCount === was.sp2.positive.triangleCount
        && nat.sp2.negative.triangleCount === was.sp2.negative.triangleCount;
      record(
        'Bench 5', 'Native Rust vs Browser WASM numerical parity',
        parityOk ? 'PASS' : 'FAIL',
        Number(maxParityDelta.toExponential(2)), budgets.parity.nativeVsWasmMaxDelta, 'delta',
        `max delta ${maxParityDelta.toExponential(2)} across volumes, ${nat.cl.stations.length} 3D centerline stations, 200 SDF hits, 2-level splits & ${nat.sd.topology.triangleCount.toLocaleString()}-tri STL`,
      );

      // Bench 6: Sanitized binary STL header privacy (0 patient identifiers) across Rust STL and post-op fragment STL.
      const decodeHeader = bytes => new TextDecoder().decode(bytes.subarray(0, 80)).replace(/[\0 ]+$/, '');
      const stlHeader = decodeHeader(nat.stl);
      const fragment = {
        positions: new Float32Array([0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0, 2]),
        indices: new Uint32Array([0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3]),
      };
      const headers = [stlHeader];
      let geometryOk = true;
      for (const translation of [[0, 0, 0], [4, -2, 0], [5, 3, 1]]) {
        const transform = { rotation: [0, 0, 0, 1], translation };
        const stl = encodeOsteotomyFragmentStl(fragment, transform);
        headers.push(decodeHeader(stl));
        const facets = fragment.indices.length / 3;
        const view = new DataView(stl.buffer, stl.byteOffset, stl.byteLength);
        geometryOk &&= stl.length === 84 + facets * 50 && view.getUint32(80, true) === facets;
        for (let i = 0; i < fragment.indices.length; i++) {
          const offset = 96 + Math.floor(i / 3) * 50 + (i % 3) * 12;
          for (let d = 0; d < 3; d++) {
            geometryOk &&= view.getFloat32(offset + d * 4, true) === fragment.positions[fragment.indices[i] * 3 + d] + translation[d];
          }
        }
      }
      const expected = ['VEAcom watertight surgical surface (de-identified)', ...Array(3).fill('VEAcom surgical bone surface (de-identified)')];
      const wrongHeaders = headers.filter((value, i) => value !== expected[i]).length;
      record('Bench 6', 'Sanitized STL 80-byte header privacy', !wrongHeaders && geometryOk ? 'PASS' : 'FAIL',
        wrongHeaders, budgets.ux.stlHeaderIdentifiersAllowed, 'headers', 'Checked the native header and the headers and transformed coordinates of three separate post-op STLs.');
    } else {
      for (const name of [RPM_ORACLE, RPM_ORIGINAL, RPM_SURFACE]) {
        record('Bench 1', name, 'PENDING', null, budgets.accuracy.nailBreachOracleMm, 'mm', 'Build both engines to run the IM nail oracle.');
      }
      record('Bench 2', 'Native and WASM dual-shell extraction', 'PENDING', null, budgets.latencyMs.dualShellStandard.native, 'ms', 'Build veacom-core and web/engine/pkg to run the extraction');
      record('Bench 2', RPM_WORKLOAD, 'PENDING', null, RPM_TRIANGLES, 'triangles', 'Build veacom-core and web/engine/pkg to run the 120k endosteal workload.');
      record('Bench 5', RPM_PARITY, 'PENDING', null, budgets.parity.nativeVsWasmMaxDelta, 'delta', 'Build both engines to compare the complete RPM plans.');
      record('Bench 2', RPM_LATENCY, 'PENDING', null, budgets.latencyMs.bifocalRpmSearch120k.native, 'ms', 'Build veacom-core and web/engine/pkg to run Step 4 RPM latency gate');
      record('Bench 2', '120k-triangle QEM, BVH, split, SDF and STL', 'PENDING', null, budgets.latencyMs.planeSplitAndCap120k.native, 'ms', 'Build veacom-core and web/engine/pkg to run Step 3 Native/WASM gates');
      record('Bench 4', 'ROI native RSS, WASM heap and mesh release', 'PENDING', null, budgets.memoryMb.incrementalNativeRss, 'MiB', 'Build veacom-core and web/engine/pkg to run Step 3 memory gate');
      record('Bench 5', 'Native Rust vs Browser WASM numerical parity', 'PENDING', null, budgets.parity.nativeVsWasmMaxDelta, 'delta', 'Build veacom-core and web/engine/pkg to run Step 3 parity gate');
      record('Bench 6', 'Unaided blinded lock & sanitized STL header privacy', 'PENDING', null, budgets.ux.stlHeaderIdentifiersAllowed, 'leaks', 'Build veacom-core/WASM for STL check; unaided 3D lock in Step 5');
    }

    const fullLatencyName = '512x512x910 CT native extraction';
    const fullMemoryName = '512x512x910 CT incremental native RSS and release';
    const fullLatencyBudget = budgets.latencyMs.dualShellFullRoi.native;
    if (existsSync(bench512Bin)) {
      const { stdout } = await promisify(execFile)(bench512Bin);
      const full = JSON.parse(stdout);
      const dimensions = full.dims.join('x');
      const fullVolume = dimensions === '512x512x910';
      const cutOk = full.sp1Loops === 2 && full.sp2Loops === 2 && full.sp1Watertight && full.sp2Watertight;
      record(
        'Bench 2', fullLatencyName, fullVolume && cutOk && full.extractMs <= fullLatencyBudget ? 'PASS' : 'FAIL',
        full.extractMs, fullLatencyBudget, 'ms', `${dimensions} voxels, two cuts with ${full.sp1Loops} and ${full.sp2Loops} loops`,
      );
      const rss = full.baselineRssMb > 0 && Number.isFinite(full.incrementalRssMb) ? full.incrementalRssMb : null;
      const memoryOk = fullVolume && full.peakStoreMb <= 160 && full.postReleaseStoreBytes === 0
        && (rss === null || rss <= budgets.memoryMb.incrementalNativeRss);
      record(
        'Bench 4', fullMemoryName, !memoryOk ? 'FAIL' : rss === null ? 'PENDING' : 'PASS',
        rss, budgets.memoryMb.incrementalNativeRss, 'MiB',
        (rss === null ? 'Native RSS unavailable' : `Baseline ${full.baselineRssMb.toFixed(2)} MiB, peak ${full.peakRssMb.toFixed(2)} MiB`)
          + `, ${dimensions} voxels, store peak ${full.peakStoreMb} MiB, post-release ${full.postReleaseStoreBytes} B`,
      );
    } else {
      const build = 'Build the full-size workload with cargo build --release --locked --manifest-path native/Cargo.toml --example bench_surgical_512';
      record('Bench 2', fullLatencyName, 'PENDING', null, fullLatencyBudget, 'ms', build);
      record('Bench 4', fullMemoryName, 'PENDING', null, budgets.memoryMb.incrementalNativeRss, 'MiB', build);
    }
  }

  const failed = results.filter(r => r.status === 'FAIL');
  return {
    schema: 'veacom.surgical-3d-benchmark-report',
    generatedAt: new Date().toISOString(),
    preset: roiPreset,
    passed: failed.length === 0,
    summary: {
      pass: results.filter(r => r.status === 'PASS').length,
      fail: failed.length,
      pending: results.filter(r => r.status === 'PENDING').length,
    },
    results,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let preset = 'roi-right';
  let asJson = false;
  let outFile = null;
  for (const arg of args) {
    if (arg.startsWith('--preset=')) preset = arg.slice('--preset='.length);
    else if (arg === '--json') asJson = true;
    else if (arg.startsWith('--out=')) outFile = arg.slice('--out='.length);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  const report = await runSurgical3dBenchmarks({ preset });
  if (outFile) await writeFile(outFile, `${JSON.stringify(report, null, 2)}\n`);
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`\nVEAcom Surgical 3D Benchmark Scorecard (preset=${report.preset})`);
    console.log('─'.repeat(108));
    for (const r of report.results) {
      const badge = r.status === 'PASS' ? 'PASS   ' : r.status === 'FAIL' ? 'FAIL   ' : 'PENDING';
      const val = r.measured === null ? `target <= ${r.budget} ${r.unit}` : `${r.measured} / ${r.budget} ${r.unit}`;
      console.log(`${badge} | ${r.suite.padEnd(18)} | ${r.name.padEnd(50)} | ${val}`);
      if (r.detail) console.log(`        | ${''.padEnd(18)} | ${r.detail}`);
    }
    console.log('─'.repeat(108));
    console.log(`Summary: ${report.summary.pass} PASS, ${report.summary.fail} FAIL, ${report.summary.pending} PENDING`);
  }
  if (!report.passed) process.exitCode = 1;
}
