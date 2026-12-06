import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { assertClose } from './support';
import { HU, lowerLimbPhantom, writeLowerLimbStudy } from '../tools/fixtures/make-lowerlimb-ct.mjs';
import {
  auditFemurCanalSurface, auditSurfaceTopology, buildDiaphysisField, runSurgical3dBenchmarks,
} from '../tools/bench-surgical-3d.mjs';
import { marchingTetrahedra } from '../src/imaging/innerEarMesh';

type Vec3 = readonly [number, number, number];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
const unit = (a: Vec3): Vec3 => scale(a, 1 / norm(a));
const angleDeg = (a: Vec3, b: Vec3) => Math.acos(Math.max(-1, Math.min(1, dot(unit(a), unit(b))))) * 180 / Math.PI;

/** Rodrigues rotation of `p` around axis `(pivot, axisUnit)` by `deg`. */
function rotateAboutAxis(p: Vec3, pivot: Vec3, axisUnit: Vec3, deg: number): Vec3 {
  const rad = deg * Math.PI / 180, c = Math.cos(rad), s = Math.sin(rad);
  const v = sub(p, pivot);
  const term1 = scale(v, c);
  const term2 = scale(cross(axisUnit, v), s);
  const term3 = scale(axisUnit, dot(axisUnit, v) * (1 - c));
  return add(pivot, add(add(term1, term2), term3));
}

describe('synthetic 3D lower-limb CT phantom & Step 0 surgical benchmarks', () => {
  it('encodes exact 3D coronal, sagittal, and axial alignment ground truth on both legs', () => {
    const phantom = lowerLimbPhantom('fast');

    for (const side of ['R', 'L'] as const) {
      const leg = phantom.legs[side];
      const lm = leg.landmarks;
      const exp = leg.expected;
      const sideSign = side === 'R' ? -1 : 1;

      // 1. Femoral anteversion: axial (X-Y) angle between neck (neckBase -> hipCentre) and posterior condylar axis.
      const neckXY: Vec3 = [lm.hipCentre[0] - lm.neckBase[0], lm.hipCentre[1] - lm.neckBase[1], 0];
      const postCondMedXY: Vec3 = [lm.posteriorCondyleMedial[0] - lm.posteriorCondyleLateral[0], lm.posteriorCondyleMedial[1] - lm.posteriorCondyleLateral[1], 0];
      assertClose(angleDeg(neckXY, postCondMedXY), exp.femoralAnteversionDeg, 3);
      // Neck points anteriorly (-y in LPS) from base to head.
      assert.ok(lm.hipCentre[1] < lm.neckBase[1], `${side} femoral neck is anteverted (-y)`);

      // 2. Coronal mLDFA: angle between proximal mechanical femur axis and medial->lateral distal condyle line.
      const femUp = sub(lm.hipCentre, lm.kneeCentre);
      const condLat = sub(lm.femoralCondyleLateral, lm.femoralCondyleMedial);
      assertClose(angleDeg(femUp, condLat), exp.mldfaDeg, 3);

      // 3. Coronal MPTA: angle between distal tibial mechanical axis and lateral->medial plateau line.
      const tibDown = sub(lm.ankleCentre, lm.tibialKnee);
      const platMed = sub(lm.tibialPlateauMedial, lm.tibialPlateauLateral);
      assertClose(angleDeg(tibDown, platMed), exp.mptaDeg, 3);

      // 4. Coronal LDTA: angle between proximal tibial axis and medial->lateral plafond line.
      const plafondLat = sub(lm.plafondLateral, lm.plafondMedial);
      assertClose(angleDeg(scale(tibDown, -1), plafondLat), exp.ldtaDeg, 3);

      // 5. Sagittal posterior tibial slope: angle of posterior plateau drop relative to plane perpendicular to tibial axis.
      const platPost = sub(lm.plateauPosterior, lm.plateauAnterior);
      const slopeDeg = 90 - angleDeg(tibDown, platPost);
      assertClose(slopeDeg, exp.posteriorTibialSlopeDeg, 3);

      // 6. Tibial external torsion: axial angle between proximal posterior tibial tangent and transmalleolar axis.
      const proxPostLatXY: Vec3 = [lm.proximalTibialPostLateral[0] - lm.proximalTibialPostMedial[0], lm.proximalTibialPostLateral[1] - lm.proximalTibialPostMedial[1], 0];
      const malleolarLatXY: Vec3 = [lm.lateralMalleolus[0] - lm.medialMalleolus[0], lm.lateralMalleolus[1] - lm.medialMalleolus[1], 0];
      assertClose(angleDeg(proxPostLatXY, malleolarLatXY), exp.tibialTorsionDeg, 3);
      // External rotation moves lateral malleolus posteriorly (+y).
      assert.ok(lm.lateralMalleolus[1] > lm.medialMalleolus[1], `${side} tibia has external torsion (+y lateral malleolus)`);

      // 7. TT-TG distance along posterior femoral condylar axis (LPS X).
      const ttTg = (lm.tibialTubercle[0] - lm.trochlearGroove[0]) * sideSign;
      assertClose(ttTg, exp.ttTgMm, 3);
    }

    // Left control is straight; right malunion has varus + elevated anteversion/torsion/slope/TT-TG.
    assertClose(phantom.legs.L.expected.hkaDeg, 0, 4);
    assert.ok(phantom.legs.R.expected.hkaDeg > 3.5);
    assert.equal(phantom.legs.R.expected.femoralAnteversionDeg, 28);
    assert.equal(phantom.legs.L.expected.femoralAnteversionDeg, 15);
    assert.equal(phantom.legs.R.expected.ttTgMm, 22);
    assert.equal(phantom.legs.L.expected.ttTgMm, 12);
  });

  it('proves by direct 3D Rodrigues kinematics that a 10 mm straight IM nail fails single-cut and passes bifocal osteotomy', () => {
    const phantom = lowerLimbPhantom('fast');
    const femur = phantom.legs.R.canal.femur;
    const [p0, apex1, apex2, p3] = femur.vertices;
    const axis = femur.bendPlaneNormal;
    const transverse = femur.proximalTransverseDir;
    assert.ok(axis && transverse);
    const nailR = 5.0;
    const innerR = femur.innerRadiusMm;
    const oracle = femur.nailOracle;

    // 1. Single-cut at midpoint M of [apex1, apex2], rotating distal half by -20° around bendPlaneNormal.
    const cutM = oracle.singleCut.cutPoint;
    assert.ok(cutM);
    const apex2AfterSingle = rotateAboutAxis(apex2, cutM, axis, -20);
    const p3AfterSingle = rotateAboutAxis(p3, cutM, axis, -20);

    // Proximal p0, apex1, moved apex2, and moved p3 must all return to transverse offset 0 (collinear along u0!).
    const offset = (p: Vec3) => dot(sub(p, p0), transverse);
    assertClose(offset(p0), 0, 4);
    assertClose(offset(apex1), 0, 4);
    assertClose(offset(apex2AfterSingle), 0, 3);
    assertClose(offset(p3AfterSingle), 0, 3);
    // Meanwhile cutM sits displaced by exact peakOffsetMm = 47.5 * sin(10°) ≈ 8.24829 mm!
    assertClose(offset(cutM), oracle.singleCut.peakCenterlineOffsetMm!, 3);

    // Place optimal straight nail parallel to u0 at transverse offset peak/2: verify max radial breach.
    const optimalNailLineOffset = offset(cutM) / 2;
    const samplesAfterSingle = [p0, apex1, cutM, apex2AfterSingle, p3AfterSingle];
    const maxCenterlineDeviation = Math.max(...samplesAfterSingle.map(p => Math.abs(offset(p) - optimalNailLineOffset)));
    const measuredBreach = maxCenterlineDeviation + nailR - innerR;
    assertClose(measuredBreach, oracle.singleCut.maxBreachMm, 3);
    assert.equal(oracle.singleCut.feasible, false);
    assert.ok(measuredBreach > 3.3 && measuredBreach < 3.45);

    // 2. Bifocal 2-level cut: -10° at apex1, then -10° at moved apex2 -> entire canal is strictly collinear!
    const apex2Step1 = rotateAboutAxis(apex2, apex1, axis, -10);
    const p3Step1 = rotateAboutAxis(p3, apex1, axis, -10);
    const p3Step2 = rotateAboutAxis(p3Step1, apex2Step1, axis, -10);
    for (const pt of [p0, apex1, apex2Step1, p3Step2]) {
      assertClose(offset(pt), 0, 3);
      assertClose(dot(sub(pt, p0), axis), 0, 3);
    }
    assertClose(innerR - nailR, oracle.bifocal!.minClearanceMm, 5);
    assert.equal(oracle.bifocal!.feasible, true);

    // 3. True global CORA (intersection of extended proximal & distal shaft axes) sits ~8.38 mm off the on-bone pivot.
    const globalCora = oracle.singleCut.globalCora;
    assert.ok(globalCora, 'globalCora must be recorded separately from on-bone cutPoint');
    const u0 = unit(sub(apex1, p0));
    const u2 = unit(sub(p3, apex2));
    const distToLine = (pt: Vec3, origin: Vec3, dir: Vec3) => {
      const v = sub(pt, origin);
      const proj = scale(dir, dot(v, dir));
      return norm(sub(v, proj));
    };
    assert.ok(distToLine(globalCora, p0, u0) < 1e-3, 'globalCora must lie on extended proximal shaft axis');
    assert.ok(distToLine(globalCora, p3, u2) < 1e-3, 'globalCora must lie on extended distal shaft axis');
    assertClose(norm(sub(globalCora, cutM)), oracle.singleCut.globalCoraOffsetMm, 3);
    assert.ok(oracle.singleCut.globalCoraOffsetMm > 8.3 && oracle.singleCut.globalCoraOffsetMm < 8.45);
  });

  it('samples realistic HU across cortex, medullary canal, plateau, trochlear groove, plafond, soft tissue, and air', () => {
    const phantom = lowerLimbPhantom('fast');
    const rFemur = phantom.legs.R.canal.femur;
    const [p0, apex1] = rFemur.vertices;
    const midProx = add(p0, scale(unit(sub(apex1, p0)), 40));
    const radialDir = rFemur.bendPlaneNormal;
    assert.ok(radialDir);
    // Dead centre of canal = marrow (+30 HU).
    assert.equal(phantom.material(midProx), HU.marrow);
    // Mid-wall of cortex (r = 8.5 mm between 5.75 and 11.25) = cortex (+1200 HU).
    assert.equal(phantom.material(add(midProx, scale(radialDir, 8.5))), HU.cortex);
    // Outside cortex (r = 25 mm) = soft tissue (+40 HU).
    assert.equal(phantom.material(add(midProx, scale(radialDir, 25))), HU.softTissue);
    // Far outside legs = air (-1000 HU).
    assert.equal(phantom.material([0, -100, 0]), HU.air);
    // Femoral head centre = trabecular (+280 HU).
    assert.equal(phantom.material(phantom.legs.L.landmarks.hipCentre), HU.trabecular);

    // Regression checks (#7 & #8): both legs have tibial plateau below joint, cortical trochlear groove, and angled plafond.
    for (const side of ['R', 'L'] as const) {
      const lm = phantom.legs[side].landmarks;
      const tibDistal = unit(sub(lm.ankleCentre, lm.tibialKnee));
      // 20-25 mm below tibialKnee is trabecular metaphysis on BOTH legs (never soft tissue!).
      assert.equal(phantom.material(add(lm.tibialKnee, scale(tibDistal, 22))), HU.trabecular, `${side} plateau interior`);
      assert.equal(phantom.material(add(lm.tibialKnee, scale(tibDistal, 28))), HU.trabecular, `${side} lower plateau`);
      // Trochlear groove lies on real cortical surface, with soft tissue immediately anterior and cortical ridges laterally.
      assert.equal(phantom.material(lm.trochlearGroove), HU.cortex, `${side} trochlear groove cortex`);
      assert.equal(phantom.material([lm.trochlearGroove[0], lm.trochlearGroove[1] - 2, lm.trochlearGroove[2]]), HU.softTissue, `${side} anterior to trochlear groove`);
      assert.equal(phantom.material([lm.trochlearGroove[0] + 8, lm.trochlearGroove[1] - 3, lm.trochlearGroove[2]]), HU.cortex, `${side} trochlear ridge`);
      // Angled distal tibial plafond: medial, centre, and lateral endpoints lie on cortical surface; distal is soft tissue.
      assert.equal(phantom.material(lm.plafondMedial), HU.cortex, `${side} plafond medial cortex`);
      assert.equal(phantom.material(lm.plafondLateral), HU.cortex, `${side} plafond lateral cortex`);
      assert.equal(phantom.material(lm.ankleCentre), HU.cortex, `${side} plafond centre cortex`);
      assert.equal(phantom.material([lm.ankleCentre[0], lm.ankleCentre[1], lm.ankleCentre[2] - 3]), HU.softTissue, `${side} below plafond`);
    }

    // Verify the rasterized CT voxel buffer itself recovers the plateau interior, trochlear V-groove, and plafond cortex (#7 & #8).
    const voxels = phantom.buildVolume();
    const [ox, oy, oz] = phantom.grid.origin;
    const [sx, sy, sz] = phantom.grid.spacing;
    const [nx, ny, nz] = phantom.grid.dimensions;
    const voxelAt = (ix: number, iy: number, iz: number) => voxels[iz * nx * ny + iy * nx + ix];
    const findAnteriorBoneY = (x: number, z: number): number | null => {
      const ix = Math.round((x - ox) / sx);
      const iz = Math.round((z - oz) / sz);
      for (let iy = 0; iy < ny; iy++) if (voxelAt(ix, iy, iz) >= 620) return oy + iy * sy;
      return null;
    };
    const findDistalBoneZ = (x: number, y: number): number | null => {
      const ix = Math.round((x - ox) / sx);
      const iy = Math.round((y - oy) / sy);
      for (let iz = 0; iz < nz; iz++) if (voxelAt(ix, iy, iz) >= 620) return oz + iz * sz;
      return null;
    };
    for (const side of ['R', 'L'] as const) {
      const lm = phantom.legs[side].landmarks;
      const belowIdx = [
        Math.round((lm.tibialKnee[0] - ox) / sx),
        Math.round((lm.tibialKnee[1] - oy) / sy),
        Math.round((lm.tibialKnee[2] - 22 - oz) / sz),
      ];
      assert.equal(voxelAt(belowIdx[0], belowIdx[1], belowIdx[2]), HU.trabecular, `${side} voxel below plateau`);
      const grooveY = findAnteriorBoneY(lm.trochlearGroove[0], lm.trochlearGroove[2]);
      const ridgeLeftY = findAnteriorBoneY(lm.trochlearGroove[0] - 8, lm.trochlearGroove[2]);
      const ridgeRightY = findAnteriorBoneY(lm.trochlearGroove[0] + 8, lm.trochlearGroove[2]);
      assert.ok(grooveY !== null && ridgeLeftY !== null && ridgeRightY !== null, `${side} voxel trochlear surface missing`);
      assert.ok(grooveY > ridgeLeftY && grooveY > ridgeRightY, `${side} trochlear groove must indent posteriorly in CT voxels`);
      assert.ok(Math.abs(grooveY - lm.trochlearGroove[1]) <= sy, `${side} voxel groove within 1 voxel of manifest`);
      for (const pt of [lm.plafondMedial, lm.ankleCentre, lm.plafondLateral]) {
        const zBone = findDistalBoneZ(pt[0], pt[1]);
        assert.ok(zBone !== null && Math.abs(zBone - pt[2]) <= sz, `${side} voxel plafond surface within 1 voxel of manifest`);
      }

      // Regression check (#11): 6-connected 1 mm bone flood-fill at >= 200 HU connects tibialTubercle to proximal tibial shaft!
      const tt = lm.tibialTubercle;
      const shaftPt = add(lm.tibialKnee, scale(unit(sub(lm.ankleCentre, lm.tibialKnee)), 42));
      const minX = Math.floor(Math.min(tt[0], shaftPt[0])) - 12;
      const maxX = Math.ceil(Math.max(tt[0], shaftPt[0])) + 12;
      const minY = Math.floor(Math.min(tt[1], shaftPt[1])) - 12;
      const maxY = Math.ceil(Math.max(tt[1], shaftPt[1])) + 12;
      const minZ = Math.floor(Math.min(tt[2], shaftPt[2])) - 12;
      const maxZ = Math.ceil(Math.max(tt[2], shaftPt[2])) + 12;
      const gx = maxX - minX + 1, gy = maxY - minY + 1, gz = maxZ - minZ + 1;
      const bone = new Uint8Array(gx * gy * gz);
      const idxOf = (ix: number, iy: number, iz: number) => (iz * gy + iy) * gx + ix;
      for (let iz = 0; iz < gz; iz++) {
        for (let iy = 0; iy < gy; iy++) {
          for (let ix = 0; ix < gx; ix++) {
            if (phantom.material([minX + ix, minY + iy, minZ + iz]) >= 200) bone[idxOf(ix, iy, iz)] = 1;
          }
        }
      }
      const startIdx = idxOf(Math.round(tt[0]) - minX, Math.round(tt[1]) - minY, Math.round(tt[2]) - minZ);
      const targetIdx = idxOf(Math.round(shaftPt[0]) - minX, Math.round(shaftPt[1]) - minY, Math.round(shaftPt[2]) - minZ);
      assert.equal(bone[startIdx], 1, `${side} tibialTubercle must be bone (>= 200 HU)`);
      assert.equal(bone[targetIdx], 1, `${side} proximal tibial shaft must be bone (>= 200 HU)`);
      const visited = new Uint8Array(bone.length);
      const queue: number[] = [startIdx];
      visited[startIdx] = 1;
      let reached = false;
      for (let q = 0; q < queue.length; q++) {
        const cur = queue[q];
        if (cur === targetIdx) { reached = true; break; }
        const ix = cur % gx;
        const iy = Math.floor(cur / gx) % gy;
        const iz = Math.floor(cur / (gx * gy));
        for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const) {
          const nx2 = ix + dx, ny2 = iy + dy, nz2 = iz + dz;
          if (nx2 < 0 || nx2 >= gx || ny2 < 0 || ny2 >= gy || nz2 < 0 || nz2 >= gz) continue;
          const nb = idxOf(nx2, ny2, nz2);
          if (bone[nb] && !visited[nb]) { visited[nb] = 1; queue.push(nb); }
        }
      }
      assert.equal(reached, true, `${side} tibialTubercle must be 6-connected to the tibia at >= 200 HU`);
    }
  });

  it('writes a deterministic Part-10 DICOM CT study and verifies dual-shell mesh topology & Step 0 scorecard', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'veacom-lowerlimb-test-'));
    try {
      const outDir = path.join(tmp, 'study');
      const manifest = await writeLowerLimbStudy(outDir, 'fast');
      assert.equal(manifest.generator, 'veacom-lowerlimb-ct-v1');
      assert.equal(Object.keys(manifest.files).length, manifest.grid.dimensions[2]);
      const firstSlice = await fs.readFile(path.join(outDir, 'S01', 'IM0001.dcm'));
      assert.equal(firstSlice.subarray(128, 132).toString('latin1'), 'DICM');
      assert.equal(manifest.synthetic, true);
      // Confirm distinct Series & SOP Instance UIDs per preset (#9) and zero patient data leaks.
      const roiPhantom = lowerLimbPhantom('roi-right');
      assert.notEqual(manifest.uids.seriesUid, roiPhantom.uids.seriesUid);
      assert.notEqual(`${lowerLimbPhantom('fast').uids.sopPrefix}.1`, `${roiPhantom.uids.sopPrefix}.1`);
      assert.doesNotMatch(JSON.stringify(manifest), /REAL_PATIENT/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }

    // Dual-shell topology + symmetric bidirectional Hausdorff check on 1 mm isotropic right-femur ROI.
    const roi = lowerLimbPhantom('roi-right');
    const diaph = buildDiaphysisField(roi);
    const surf = marchingTetrahedra(diaph.field, diaph.shape, diaph.affine, (HU.cortex + HU.softTissue) / 2, HU.air);
    const topo = auditSurfaceTopology(surf.positions, surf.indices);
    assert.equal(topo.watertight, true, 'Welded marchingTetrahedra diaphysis must be watertight');
    assert.equal(topo.openEdges, 0);
    assert.equal(topo.nonManifoldEdges, 0);
    assert.ok(topo.signedVolumeMm3 > 40_000, `Expected realistic cortical volume, got ${topo.signedVolumeMm3}`);
    const canal = auditFemurCanalSurface(surf.positions, roi.legs.R, 105, 305, surf.indices);
    assert.ok(canal.periosteum.count > 10_000 && canal.endosteum.count > 10_000, 'Both periosteal and endosteal walls must be extracted');
    assert.ok(canal.periosteum.p99Mm <= 0.6 && canal.endosteum.p99Mm <= 0.6,
      `Expected <= 0.6 mm symmetric Hausdorff p99 on 1 mm CT, got outer=${canal.periosteum.p99Mm} (fwd=${canal.periosteum.forwardP99Mm}, rev=${canal.periosteum.reverseP99Mm}), inner=${canal.endosteum.p99Mm} (fwd=${canal.endosteum.forwardP99Mm}, rev=${canal.endosteum.reverseP99Mm})`);

    // Regression check (#10): a femur mesh missing 54 mm of shaft (z > 251 stripped) MUST fail reverse Hausdorff.
    const truncIndices: number[] = [];
    for (let t = 0; t < surf.indices.length; t += 3) {
      const a = surf.indices[t], b = surf.indices[t + 1], c = surf.indices[t + 2];
      if (surf.positions[3 * a + 2] <= 251 && surf.positions[3 * b + 2] <= 251 && surf.positions[3 * c + 2] <= 251) {
        truncIndices.push(a, b, c);
      }
    }
    const truncAudit = auditFemurCanalSurface(surf.positions, roi.legs.R, 105, 305, truncIndices);
    assert.ok(truncAudit.periosteum.reverseP99Mm > 20, `Truncated shaft must fail reverse Hausdorff, got ${truncAudit.periosteum.reverseP99Mm} mm`);
    assert.ok(truncAudit.endosteum.reverseP99Mm > 20, `Truncated canal must fail reverse Hausdorff, got ${truncAudit.endosteum.reverseP99Mm} mm`);

    // Regression check (#10b): adding a spurious floating cylinder inside the shaft ROI MUST fail isolated ROI Hausdorff.
    const extraVerts = new Float32Array(surf.positions.length + 1200 * 3);
    extraVerts.set(surf.positions);
    const baseV = surf.positions.length / 3;
    for (let k = 0; k < 1200; k++) {
      const a = (k % 24) / 24 * Math.PI * 2;
      const z = 150 + Math.floor(k / 24) * 2;
      extraVerts[(baseV + k) * 3] = -90 + Math.cos(a) * 6;
      extraVerts[(baseV + k) * 3 + 1] = 35 + Math.sin(a) * 6;
      extraVerts[(baseV + k) * 3 + 2] = z;
    }
    const extraAudit = auditFemurCanalSurface(extraVerts, roi.legs.R, 105, 305, surf.indices);
    assert.ok(extraAudit.periosteum.p99Mm > 5, `Spurious extra bone in ROI must fail Hausdorff p99, got ${extraAudit.periosteum.p99Mm} mm`);

    // Regression check (#12): appending a degenerate face [1,1,1] to a closed tetrahedron MUST fail watertight & count defects.
    const tetPos = new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 10]);
    const tetClean = new Uint32Array([0, 2, 1, 0, 1, 3, 1, 2, 3, 2, 0, 3]);
    assert.equal(auditSurfaceTopology(tetPos, tetClean).watertight, true);
    const tetDegen = new Uint32Array([...tetClean, 1, 1, 1]);
    const degenTopo = auditSurfaceTopology(tetPos, tetDegen);
    assert.equal(degenTopo.degenerateTriangles, 1);
    assert.equal(degenTopo.watertight, false);

    // Run full Step 0 benchmark suite on roi-right and verify all implemented budgets pass.
    const report = await runSurgical3dBenchmarks({ preset: 'roi-right', jsBaselineMultiplier: 2.5 });
    assert.equal(report.passed, true, `Step 0 benchmarks failed: ${JSON.stringify(report.results.filter(r => r.status === 'FAIL'))}`);
    assert.ok(report.summary.pass >= 6);
  });
});
