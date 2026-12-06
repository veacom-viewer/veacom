// Quantitative benchmark suite and baseline scorecard for VEAcom's 3D surgical geometry platform.
// Checks implemented benches against tools/surgical-3d-budgets.json and prints pending milestones cleanly.
//
// Usage:
//   node --import ./tests/setup.ts tools/bench-surgical-3d.mjs [--preset=fast|standard|roi-right] [--json] [--out=FILE]
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { HU, lowerLimbPhantom } from './fixtures/make-lowerlimb-ct.mjs';
import { extractStl, fullCrop } from '../src/imaging/volume3d.ts';
import { marchingTetrahedra } from '../src/imaging/innerEarMesh.ts';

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
    watertight: openEdges === 0 && nonManifoldEdges === 0 && duplicateDirectedEdges === 0 && nanVertices === 0,
  };
}

/** Measure periosteal and endosteal canal Hausdorff error (p99 and max, in mm) in the pure femoral diaphysis. */
export function auditFemurCanalSurface(positions, leg, zMin = 105, zMax = 305) {
  const outerR = leg.canal.femur.outerRadiusMm;
  const innerR = leg.canal.femur.innerRadiusMm;
  const midR = (outerR + innerR) / 2;
  const outerErrors = [];
  const innerErrors = [];
  const vertexCount = positions.length / 3;
  for (let i = 0; i < vertexCount; i++) {
    const x = positions[3 * i], y = positions[3 * i + 1], z = positions[3 * i + 2];
    if (z < zMin || z > zMax) continue;
    const sdf = leg.analyticalFemurCanalSdf([x, y, z]);
    if (sdf.centerlineDistance > outerR + 4) continue; // ignore non-femur structures if bilateral
    if (sdf.centerlineDistance >= midR) outerErrors.push(Math.abs(sdf.outerSignedDistance));
    else innerErrors.push(Math.abs(sdf.innerSignedDistance));
  }
  const stats = list => {
    if (!list.length) return { count: 0, p99Mm: Infinity, maxMm: Infinity, meanMm: Infinity };
    list.sort((a, b) => a - b);
    const p99 = list[Math.min(list.length - 1, Math.floor(list.length * 0.99))];
    const sum = list.reduce((acc, v) => acc + v, 0);
    return {
      count: list.length,
      p99Mm: Number(p99.toFixed(4)),
      maxMm: Number(list[list.length - 1].toFixed(4)),
      meanMm: Number((sum / list.length).toFixed(4)),
    };
  };
  return { periosteum: stats(outerErrors), endosteum: stats(innerErrors) };
}

/** Build a Volume object (compatible with src/imaging/volume3d.ts) from an in-memory lower-limb phantom. */
export function phantomToVolume(phantom) {
  const { origin, spacing, dimensions } = phantom.grid;
  const data = phantom.buildVolume();
  return {
    data,
    series: {
      id: `synthetic-lowerlimb-${phantom.presetName}`,
      uid: '2.25.302617644913925066835652647005517224101.51.2',
      studyUid: '2.25.302617644913925066835652647005517224101.51.1',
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
  record(
    'Bench 0', 'Phantom build (fast 4 mm bilateral)',
    fastBuildMs <= budgets.step0Baseline.phantomBuildFastMs ? 'PASS' : 'FAIL',
    fastBuildMs, budgets.step0Baseline.phantomBuildFastMs, 'ms',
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
  record(
    'Bench 2 (baseline)', `JS extractStl (${roiPreset})`,
    stlMs <= budgets.step0Baseline.jsExtractStlRoiMs ? 'PASS' : 'FAIL',
    stlMs, budgets.step0Baseline.jsExtractStlRoiMs, 'ms',
    `${stlTriangles.toLocaleString()} tris, Δheap ${stlHeapMb} MB (Step 3 Rust target: < ${budgets.latencyMs.dualShellFullRoi.native} ms)`,
  );

  // 3. Baseline JS welded marchingTetrahedra + topology + dual-shell Hausdorff audit on right femoral diaphysis.
  const diaphysis = buildDiaphysisField(roiPhantom);
  const tMt0 = performance.now();
  const surface = marchingTetrahedra(diaphysis.field, diaphysis.shape, diaphysis.affine, boneThreshold, HU.air);
  const mtMs = Number((performance.now() - tMt0).toFixed(1));
  const topo = auditSurfaceTopology(surface.positions, surface.indices);
  const canalAudit = auditFemurCanalSurface(surface.positions, roiPhantom.legs.R);
  const voxelDiag = Math.hypot(...roiPhantom.grid.spacing);
  const hausdorffGate = Number((roiPhantom.grid.supersample
    ? Math.min(budgets.step0Baseline.baselineHausdorffP99Mm, voxelDiag * budgets.accuracy.dualShellHausdorffVoxelDiagFactor)
    : voxelDiag * 0.6).toFixed(3));
  const worstP99 = Math.max(canalAudit.periosteum.p99Mm, canalAudit.endosteum.p99Mm);

  record(
    'Bench 1', `Dual-shell topology (JS baseline, ${roiPreset})`,
    topo.watertight && topo.signedVolumeMm3 > 0 ? 'PASS' : 'FAIL',
    topo.openEdges + topo.nonManifoldEdges + topo.nanVertices, 0, 'defects',
    `${topo.triangleCount.toLocaleString()} tris, vol ${Math.round(topo.signedVolumeMm3)} mm³`,
  );
  record(
    'Bench 1', `Dual-shell Hausdorff p99 (${roiPreset}: outer & endosteal canal)`,
    worstP99 <= hausdorffGate && canalAudit.endosteum.count > 500 ? 'PASS' : 'FAIL',
    worstP99, hausdorffGate, 'mm',
    `periosteum p99=${canalAudit.periosteum.p99Mm} mm (n=${canalAudit.periosteum.count}), endosteum p99=${canalAudit.endosteum.p99Mm} mm (n=${canalAudit.endosteum.count})`,
  );
  record(
    'Bench 2 (baseline)', `JS marchingTetrahedra diaphysis (${roiPreset})`,
    mtMs <= budgets.step0Baseline.jsMarchingTetrahedraShaftMs ? 'PASS' : 'FAIL',
    mtMs, budgets.step0Baseline.jsMarchingTetrahedraShaftMs, 'ms',
    `${diaphysis.shape.join('×')} grid -> ${topo.triangleCount.toLocaleString()} welded tris`,
  );

  // 4. Upcoming milestone gates tracked explicitly on the scorecard.
  record('Bench 1', 'SE(3) chain & 3D helical CORA accuracy', 'PENDING', null, budgets.accuracy.helicalAxisPositionMm, 'mm', 'Unlocked in Step 1');
  record('Bench 1', '3D anteversion, torsion, slope & TT-TG accuracy', 'PENDING', null, budgets.accuracy.alignmentAngleDeg, '°', 'Unlocked in Step 2');
  record('Bench 2', 'Rust Native vs WASM dual-shell + BVH + plane-split', 'PENDING', null, budgets.latencyMs.planeSplitAndCap120k.native, 'ms', 'Unlocked in Step 3');
  record('Bench 3', '60 fps 3D gizmo drag + 3-pane MPR sync & 0 GPU leaks', 'PENDING', null, budgets.render.dragCpuFrameP95DesktopMs, 'ms', 'Unlocked in Step 1/2/4');
  record('Bench 4', 'Full 512×512×910 CT incremental kernel memory ceiling', 'PENDING', null, budgets.memoryMb.incrementalNativeRss, 'MB', 'Unlocked in Step 3');
  record('Bench 5', 'Native Rust vs Browser WASM numerical parity', 'PENDING', null, budgets.parity.nativeVsWasmMaxDelta, 'delta', 'Unlocked in Step 3');
  record('Bench 6', 'Ortho 3D click budgets, unaided lock & STL header privacy', 'PENDING', null, budgets.ux.stlHeaderIdentifiersAllowed, 'leaks', 'Unlocked in Step 2/4/5');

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
