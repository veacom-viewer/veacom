import { performance } from 'node:perf_hooks';
import { solveSingleVsBifocalRpm } from '../src/imaging/surgical/osteotomy3d.ts';
import { evaluatePhantomNailOracle } from './surgical-nail-oracle.mjs';
import { HU } from './fixtures/make-lowerlimb-ct.mjs';

export const RPM_TRIANGLES = 120_000;

// Sample the phantom at physical coordinates on a finer grid so the endosteum itself can be reduced to 120k.
export function buildRpmTimingCt(leg) {
  const spacing = 0.5;
  const femur = leg.canal.femur;
  const margin = femur.outerRadiusMm + 3;
  const xs = femur.vertices.map(p => p[0]);
  const ys = femur.vertices.map(p => p[1]);
  const origin = [Math.floor(Math.min(...xs) - margin), Math.floor(Math.min(...ys) - margin), 95];
  const upper = [Math.max(...xs) + margin, Math.max(...ys) + margin, 315];
  const dims = upper.map((value, i) => Math.ceil((value - origin[i]) / spacing) + 1);
  const voxels = new Int16Array(dims[0] * dims[1] * dims[2]);
  let index = 0;
  for (let z = 0; z < dims[2]; ++z) {
    for (let y = 0; y < dims[1]; ++y) {
      for (let x = 0; x < dims[0]; ++x) {
        const px = origin[0] + x * spacing, py = origin[1] + y * spacing, pz = origin[2] + z * spacing;
        if (!leg.nearInterface(px, py, pz, spacing * Math.sqrt(3) * 0.6)) {
          voxels[index++] = leg.sampleXYZ(px, py, pz) ?? HU.air;
          continue;
        }
        // Average eight subvoxels at tissue boundaries, as on the original 1 mm phantom.
        const h = spacing / 4;
        let sum = 0;
        for (const dz of [-h, h]) for (const dy of [-h, h]) for (const dx of [-h, h]) {
          sum += leg.sampleXYZ(px + dx, py + dy, pz + dz) ?? HU.air;
        }
        voxels[index++] = Math.round(sum / 8);
      }
    }
  }
  const affine = [[spacing, 0, 0, origin[0]], [0, spacing, 0, origin[1]], [0, 0, spacing, origin[2]], [0, 0, 0, 1]];
  return {
    request: { dims, affine, pixelType: 'int16', thresholdHu: (HU.cortex + HU.softTissue) / 2, includeCortex: false, buildBvh: false, includeGeometry: false },
    bytes: new Uint8Array(voxels.buffer), leg, spacing,
  };
}

// Both adapters use the same returned handle for the centerline, SDF queries and decoded wall geometry.
export async function measureRpmOnEndosteum(engine, ct) {
  try {
    const extracted = await engine.extract(ct.request, ct.bytes);
    const surface = await engine.smooth({
      handle: extracted.meta.endosteumHandle, smoothIterations: 4, smoothMaxDispMm: 0.25,
      targetTriangles: RPM_TRIANGLES, buildBvh: true, includeGeometry: true,
    });
    const handle = surface.meta.handle;
    const centerline = await engine.json('meshCenterline', { handle, axisHint: [0, 0, 1], stepMm: 2, trimMm: 10 });
    let sdfPoints = 0;
    const solve = () => solveSingleVsBifocalRpm({
      centerline, nailDiameterMm: 10, endosteumMesh: surface.mesh,
      queryEndosteumSdf: async points => {
        sdfPoints += points.length;
        return (await engine.json('meshSdf', { handle, points })).hits;
      },
    });
    await solve();
    const samples = [];
    let plan;
    for (let i = 0; i < 3; ++i) {
      sdfPoints = 0;
      const start = performance.now();
      plan = await solve();
      samples.push(performance.now() - start);
      if (sdfPoints === 0) throw new Error('RPM timing did not query the endosteal BVH');
    }
    const oracle = await evaluatePhantomNailOracle(ct.leg,
      async points => (await engine.json('meshSdf', { handle, points })).hits, surface.mesh);
    return {
      oracle, spacing: ct.spacing, sourceTriangles: extracted.meta.endosteum.triangleCount,
      triangles: surface.mesh.indices.length / 3, reportedTriangles: surface.meta.topology.triangleCount,
      sdfPoints, ms: samples.sort((a, b) => a - b)[1], plan,
    };
  } finally {
    await engine.json('meshRelease', { all: true });
  }
}

export function verifiedRpmCandidate(candidate) {
  return candidate?.verification === 'verified' && Number.isFinite(candidate.minClearanceMm)
    && Number.isFinite(candidate.maxBreachMm) && candidate.sdfFit?.feasible === candidate.feasible;
}

export function completedRpmWorkload(result) {
  return result.sourceTriangles > RPM_TRIANGLES && result.triangles === RPM_TRIANGLES
    && result.reportedTriangles === RPM_TRIANGLES && result.sdfPoints > 0
    && Number.isFinite(result.ms) && result.ms > 0
    && [result.plan.noCut, result.plan.singleCut, result.plan.bifocal, result.plan.recommended].every(verifiedRpmCandidate)
    && result.plan.recommended.feasible;
}
