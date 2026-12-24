// Deterministic synthetic 3D lower-limb CT phantom for VEAcom's surgical 3D benchmarks (Step 0):
//
// Two legs in standard DICOM LPS patient coordinates (+x patient Left, +y Posterior, +z Superior):
// - Right leg (malunion + IM nail challenge): hollow C-shaped bifocal femoral diaphyseal malunion
//   (20° oblique bend split evenly across two apices 95 mm apart: 10° each, inner canal diameter 11.5 mm,
//   wall 5.5 mm). A single osteotomy at the global CORA restores mechanical alignment but leaves an exact
//   closed-form 3.374 mm cortical breach for a straight 10.0 mm IM nail; a bifocal 2-level osteotomy at
//   the two apices restores both alignment and collinearity with +0.750 mm radial clearance everywhere.
//   Also carries known 3D landmarks: femoral anteversion 28.0°, distal femoral mLDFA 94.0°, proximal
//   tibial MPTA 82.0°, posterior tibial slope 12.0°, tibial external torsion 34.0°, TT-TG 22.0 mm.
// - Left leg (normal contralateral control): collinear straight hollow femur (inner diameter 14.0 mm,
//   clears a 10.0 mm IM nail by +2.000 mm with zero cuts), mLDFA 87.0°, MPTA 87.0°, LDTA 89.0°,
//   posterior tibial slope 7.0°, femoral anteversion 15.0°, tibial external torsion 25.0°, TT-TG 12.0 mm.
//
// CLI usage:
//   node tools/fixtures/make-lowerlimb-ct.mjs <new-directory> [--preset=fast|standard|roi-right|full]
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataset, element } from './dicom-elements.mjs';

export const HU = Object.freeze({
  cortex: 1200,
  trabecular: 280,
  marrow: 30,
  softTissue: 40,
  air: -1000,
});

export const PRESETS = Object.freeze({
  // Fast 4 mm isotropic bilateral grid for unit tests (~1.3M voxels).
  fast: Object.freeze({
    origin: [-210, -110, -430],
    spacing: [4, 4, 4],
    dimensions: [106, 56, 228],
    supersample: false,
  }),
  // Standard 2 mm isotropic bilateral grid for CI accuracy gates (~10.5M voxels).
  standard: Object.freeze({
    origin: [-210, -110, -430],
    spacing: [2, 2, 2],
    dimensions: [211, 111, 456],
    supersample: false,
  }),
  // 1 mm isotropic single-leg ROI around the right femoral malunion & medullary canal (~6.9M voxels).
  'roi-right': Object.freeze({
    origin: [-175, -70, 20],
    spacing: [1, 1, 1],
    dimensions: [155, 130, 345],
    supersample: true,
  }),
  // Clinical full-length 512 x 512 x 910 lower-limb CT stress volume (~238M voxels, ~477 MB).
  full: Object.freeze({
    origin: [-210, -210, -430],
    spacing: [420 / 511, 420 / 511, 1],
    dimensions: [512, 512, 910],
    supersample: false,
  }),
});

const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = a => Math.hypot(a[0], a[1], a[2]);
const unit = a => scale(a, 1 / norm(a));
const dist = (a, b) => norm(sub(a, b));
const round = (value, places = 4) => Math.round(value * 10 ** places) / 10 ** places;
const roundVec = (v, places = 4) => v.map(x => round(x, places));

/** Precomputed 3D segment for zero-allocation distance queries during CT voxelization. */
function makeSegment(a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
  const lenSq = dx * dx + dy * dy + dz * dz;
  return { ax: a[0], ay: a[1], az: a[2], dx, dy, dz, invLenSq: lenSq > 1e-24 ? 1 / lenSq : 0 };
}

/** Squared distance from `(px, py, pz)` to precomputed segment `seg` (zero allocations). */
function segDistSq(px, py, pz, seg) {
  const ux = px - seg.ax, uy = py - seg.ay, uz = pz - seg.az;
  let t = (ux * seg.dx + uy * seg.dy + uz * seg.dz) * seg.invLenSq;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  const rx = ux - t * seg.dx, ry = uy - t * seg.dy, rz = uz - t * seg.dz;
  return rx * rx + ry * ry + rz * rz;
}

/** Squared distance from `(px, py, pz)` to a precomputed polyline (zero allocations). */
function polyDistSq(px, py, pz, segs) {
  let best = Infinity;
  for (let i = 0; i < segs.length; i++) {
    const d = segDistSq(px, py, pz, segs[i]);
    if (d < best) best = d;
  }
  return best;
}

/** Distance from 3D point `p` to segment `[a, b]` and closest parameter `t` in [0, 1]. */
function pointToSegment3(p, a, b) {
  const ab = sub(b, a);
  const lenSq = dot(ab, ab);
  const t = lenSq > 1e-24 ? Math.max(0, Math.min(1, dot(sub(p, a), ab) / lenSq)) : 0;
  const closest = add(a, scale(ab, t));
  return { distance: dist(p, closest), t, closest };
}

/** Distance from 3D point `p` to a piecewise-linear polyline, returning closest point and segment index. */
function pointToPolyline3(p, vertices) {
  let best = { distance: Infinity, segment: 0, t: 0, closest: vertices[0] };
  for (let i = 0; i < vertices.length - 1; i++) {
    const hit = pointToSegment3(p, vertices[i], vertices[i + 1]);
    if (hit.distance < best.distance) best = { ...hit, segment: i };
  }
  return best;
}

/** Build exact closed-form 3D anatomy & analytical oracle for one leg (`'R'` malunion or `'L'` normal control). */
function buildLeg(side) {
  const sideSign = side === 'R' ? -1 : 1; // +x is patient Left, so lateral is -x for R and +x for L
  const lateral = [sideSign, 0, 0];
  const medial = [-sideSign, 0, 0];
  const posterior = [0, 1, 0];
  const anterior = [0, -1, 0];
  const inferior = [0, 0, -1];

  const isRight = side === 'R';
  const anteversionDeg = isRight ? 28.0 : 15.0;
  const mldfaDeg = isRight ? 94.0 : 87.0;
  const mptaDeg = isRight ? 82.0 : 87.0;
  const ldtaDeg = 89.0;
  const posteriorSlopeDeg = isRight ? 12.0 : 7.0;
  const tibialTorsionDeg = isRight ? 34.0 : 25.0;
  const ttTgMm = isRight ? 22.0 : 12.0;

  // Femoral diaphyseal canal centerline (LPS mm), proximal to distal.
  const hipCentre = [sideSign * 95, 0, 420];
  const headRadius = 24.0;
  // Neck base sits laterally, posteriorly (because neck points anteriorly by anteversionDeg from base to head), and inferiorly.
  const neckLength = 52.0;
  const neckHorizontal = neckLength * Math.sin(52 * RAD); // ~128° CCD neck-shaft angle
  const neckRise = neckLength * Math.cos(52 * RAD);
  const neckAxisDir = unit([
    -sideSign * Math.cos(anteversionDeg * RAD) * neckHorizontal,
    -Math.sin(anteversionDeg * RAD) * neckHorizontal,
    neckRise,
  ]);
  const neckBase = sub(hipCentre, scale(neckAxisDir, neckLength));
  const greaterTrochanter = add(neckBase, [sideSign * 14, 4, 24]);

  // Canal top sits below the intertrochanteric region.
  const canalTop = [neckBase[0], neckBase[1], 340];
  const femurOuterR = isRight ? 11.25 : 13.5;
  const femurInnerR = isRight ? 5.75 : 7.0;
  const nailDiameter = 10.0;
  const nailRadius = nailDiameter / 2;

  let canalVertices;
  let apices;
  let bendPlaneNormal = null;
  let bendDir = null;
  let proximalTransverseDir = null;
  let totalBendDeg = 0;
  let singleCutOracle;
  let bifocalOracle;

  if (isRight) {
    // Symmetric C-shaped bifocal malunion: 20.0° oblique bend (2 parts medial varus + 1 part posterior
    // procurvatum) split evenly across two apices 95 mm apart (10.0° each). Segment 0 tilts -10°
    // anterolaterally, Segment 1 runs vertically, Segment 2 tilts +10° posteromedially so the femoral
    // apex bows naturally anterolaterally while keeping net coronal varus alignment.
    bendDir = unit([-sideSign * 2, 1, 0]);
    bendPlaneNormal = unit(cross(inferior, bendDir));
    const halfBend = 10.0;
    totalBendDeg = 2 * halfBend;
    const dirAt = deg => add(scale(inferior, Math.cos(deg * RAD)), scale(bendDir, Math.sin(deg * RAD)));
    const u0 = dirAt(-halfBend);
    const u1 = dirAt(0);
    const u2 = dirAt(halfBend);
    // Unit transverse direction perpendicular to u0 inside the bend plane (points toward +angle bends).
    proximalTransverseDir = unit(add(scale(bendDir, Math.cos(halfBend * RAD)), scale(inferior, Math.sin(halfBend * RAD))));
    const L0 = 95;
    const L1 = 95;
    const L2 = 95;
    const p0 = canalTop;
    const apex1 = add(p0, scale(u0, L0));
    const apex2 = add(apex1, scale(u1, L1));
    const p3 = add(apex2, scale(u2, L2));
    canalVertices = [p0, apex1, apex2, p3];
    apices = [
      { point: apex1, angleDeg: halfBend, axis: bendPlaneNormal },
      { point: apex2, angleDeg: halfBend, axis: bendPlaneNormal },
    ];
    // Closed-form single-cut oracle at the on-bone midpoint M between the two apices (L1 / 2 from each apex):
    // Rotating the distal half by -20° about M aligns u2 with u0 collinearly, leaving a symmetric triangular offset
    // peak h = (L1 / 2) * sin(10°). The optimal straight nail sits at w = h / 2, so max centerline offset
    // is dMax = h / 2, giving exact cortical breach = dMax + nailRadius - femurInnerR.
    // The true intersection of the extended proximal (u0) and distal (u2) axes (Paley's global CORA) sits offset
    // transversely from the middle bone segment by (L1 / 2) * tan(10°) = 8.3755 mm.
    const midpointM = add(apex1, scale(u1, L1 / 2));
    const globalCoraOffsetMm = (L1 / 2) * Math.tan(halfBend * RAD);
    const globalCora = add(midpointM, scale(bendDir, -globalCoraOffsetMm));
    const peakOffsetMm = (L1 / 2) * Math.sin(halfBend * RAD);
    const optimalMaxOffsetMm = peakOffsetMm / 2;
    const breachMm = optimalMaxOffsetMm + nailRadius - femurInnerR;
    singleCutOracle = {
      cutPoint: midpointM,
      cutNormal: u1,
      globalCora,
      globalCoraOffsetMm,
      correctionDeg: totalBendDeg,
      nailDiameterMm: nailDiameter,
      canalInnerDiameterMm: femurInnerR * 2,
      peakCenterlineOffsetMm: peakOffsetMm,
      optimalNailOffsetMm: optimalMaxOffsetMm,
      minClearanceMm: femurInnerR - nailRadius - optimalMaxOffsetMm,
      maxBreachMm: breachMm,
      feasible: breachMm <= 0,
    };
    bifocalOracle = {
      cuts: [
        { point: apex1, normal: unit(add(u0, u1)), correctionDeg: halfBend },
        { point: apex2, normal: unit(add(u1, u2)), correctionDeg: halfBend },
      ],
      nailDiameterMm: nailDiameter,
      canalInnerDiameterMm: femurInnerR * 2,
      maxCenterlineOffsetMm: 0,
      minClearanceMm: femurInnerR - nailRadius,
      maxBreachMm: 0,
      feasible: true,
    };
  } else {
    // Normal control femur: straight anatomic shaft angled medially (~5.5° AMA) from subtrochanteric
    // region back to the mechanical knee centre directly inferior to the femoral head (HKA = 0.0°).
    const p0 = canalTop;
    const p1 = [hipCentre[0], 0, 55];
    canalVertices = [p0, p1];
    apices = [];
    singleCutOracle = {
      cutPoint: null,
      globalCora: null,
      globalCoraOffsetMm: 0,
      correctionDeg: 0,
      nailDiameterMm: nailDiameter,
      canalInnerDiameterMm: femurInnerR * 2,
      maxCenterlineOffsetMm: 0,
      minClearanceMm: femurInnerR - nailRadius,
      maxBreachMm: 0,
      feasible: true,
    };
    bifocalOracle = null;
  }

  const distalCanalEnd = canalVertices[canalVertices.length - 1];
  // Knee centre sits directly distal to the distal canal end (leaving condylar metaphysis around it).
  const kneeCentre = [distalCanalEnd[0], distalCanalEnd[1], distalCanalEnd[2] - 50];
  const femurMechUp = unit(sub(hipCentre, kneeCentre));
  // Orthonormal coronal frame for the femur (lateral projected perpendicular to femurMechUp in X-Z).
  const femCorLat = unit(sub(lateral, scale(femurMechUp, dot(lateral, femurMechUp))));
  // Distal femoral joint line direction (medial -> lateral) making exact angle `mldfaDeg` with `femurMechUp`:
  // dot(femurMechUp, femJointLatDir) = cos(mldfaDeg).
  const femJointLatDir = unit(add(
    scale(femCorLat, Math.sin(mldfaDeg * RAD)),
    scale(femurMechUp, Math.cos(mldfaDeg * RAD)),
  ));
  const condyleHalfSpan = 36.0;
  const femoralCondyleLateral = add(kneeCentre, scale(femJointLatDir, condyleHalfSpan));
  const femoralCondyleMedial = sub(kneeCentre, scale(femJointLatDir, condyleHalfSpan));
  // Posterior femoral condylar landmarks (strictly along X for exact anteversion & TT-TG reference).
  const posteriorCondyleMedial = add(kneeCentre, [medial[0] * 28, 28, 12]);
  const posteriorCondyleLateral = add(kneeCentre, [lateral[0] * 28, 28, 12]);
  // Trochlear groove lies anteriorly at the knee X coordinate.
  const trochlearGroove = [kneeCentre[0], kneeCentre[1] - 24, kneeCentre[2] + 18];

  // Proximal tibia sits 8 mm distal to femoral knee centre (joint space).
  const tibialKnee = [kneeCentre[0], kneeCentre[1], kneeCentre[2] - 8];
  const tibiaLength = 380.0;
  // For the right leg, give a 6° tibial varus tilt so HKA is also clinically varus; left leg is strictly collinear.
  const tibiaVarusDeg = isRight ? 4.0 : 0.0;
  const tibiaDistalDir = unit(add(
    scale(inferior, Math.cos(tibiaVarusDeg * RAD)),
    scale(medial, Math.sin(tibiaVarusDeg * RAD)),
  ));
  const ankleCentre = add(tibialKnee, scale(tibiaDistalDir, tibiaLength));
  // Coronal medial/lateral vectors perpendicular to tibiaDistalDir.
  const tibCorLat = unit(sub(lateral, scale(tibiaDistalDir, dot(lateral, tibiaDistalDir))));
  const tibCorMed = scale(tibCorLat, -1);
  // Tibial plateau coronal direction (lateral -> medial) makes exact angle `mptaDeg` with `tibiaDistalDir`:
  // dot(tibiaDistalDir, plateauMedDir) = cos(mptaDeg).
  const plateauMedDir = unit(add(
    scale(tibCorMed, Math.sin(mptaDeg * RAD)),
    scale(tibiaDistalDir, Math.cos(mptaDeg * RAD)),
  ));
  const plateauHalfSpan = 34.0;
  const tibialPlateauMedial = add(tibialKnee, scale(plateauMedDir, plateauHalfSpan));
  const tibialPlateauLateral = sub(tibialKnee, scale(plateauMedDir, plateauHalfSpan));

  // Sagittal posterior tibial slope: plateau tilts inferiorly (-z / along tibiaDistalDir) posteriorly (+y)
  // by `posteriorSlopeDeg` relative to the plane perpendicular to tibiaDistalDir.
  const tibSagPost = unit(sub(posterior, scale(tibiaDistalDir, dot(posterior, tibiaDistalDir))));
  const plateauPostDir = unit(add(
    scale(tibSagPost, Math.cos(posteriorSlopeDeg * RAD)),
    scale(tibiaDistalDir, Math.sin(posteriorSlopeDeg * RAD)),
  ));
  const plateauAnterior = sub(tibialKnee, scale(plateauPostDir, 22));
  const plateauPosterior = add(tibialKnee, scale(plateauPostDir, 22));
  // Proximal posterior tibial condylar tangent lies along X (matching posterior femoral condyles).
  const proximalTibialPostMedial = add(tibialKnee, [medial[0] * 26, 24, -12]);
  const proximalTibialPostLateral = add(tibialKnee, [lateral[0] * 26, 24, -12]);

  // Tibial tubercle sits anteriorly and laterally from trochlear groove by exact `ttTgMm` along X.
  const tibialTubercle = [trochlearGroove[0] + sideSign * ttTgMm, tibialKnee[1] - 34, tibialKnee[2] - 42];

  // Tibial shaft (hollow cortical cylinder with 12 mm inner canal), seamlessly meeting the 40 mm plateau metaphysis.
  const tibCanalTop = add(tibialKnee, scale(tibiaDistalDir, 38));
  const tibCanalBot = add(ankleCentre, scale(tibiaDistalDir, -30));
  const tibiaOuterR = 12.0;
  const tibiaInnerR = 6.0;

  // Distal tibial plafond (LDTA) and malleoli (rotated externally by `tibialTorsionDeg`).
  const tibUp = scale(tibiaDistalDir, -1);
  const plafondLatDir = unit(add(
    scale(tibCorLat, Math.sin(ldtaDeg * RAD)),
    scale(tibUp, Math.cos(ldtaDeg * RAD)),
  ));
  const plafondLateral = add(ankleCentre, scale(plafondLatDir, 18));
  const plafondMedial = sub(ankleCentre, scale(plafondLatDir, 18));

  // External tibial torsion: lateral malleolus rotates posteriorly (+y), medial malleolus anteriorly (-y).
  const transmalleolarLatDir = unit([
    sideSign * Math.cos(tibialTorsionDeg * RAD),
    Math.sin(tibialTorsionDeg * RAD),
    0,
  ]);
  const lateralMalleolus = add(ankleCentre, scale(transmalleolarLatDir, 32));
  const medialMalleolus = sub(ankleCentre, scale(transmalleolarLatDir, 32));

  // Compute exact 3D coronal HKA (varus positive) from hip -> knee -> ankle projected onto coronal (X-Z) plane.
  const projCor = v => [v[0], 0, v[2]];
  const femCorDistal = unit(projCor(sub(kneeCentre, hipCentre)));
  const tibCorDistal = unit(projCor(sub(ankleCentre, tibialKnee)));
  const hkaSigned = Math.acos(Math.max(-1, Math.min(1, dot(femCorDistal, tibCorDistal)))) * DEG;
  // Positive varus when ankle is medial to the hip->knee ray.
  const kneeToAnkleMedial = dot(sub(projCor(ankleCentre), projCor(kneeCentre)), medial) - dot(sub(projCor(kneeCentre), projCor(hipCentre)), medial) * (tibiaLength / dist(hipCentre, kneeCentre));
  const hkaDeg = hkaSigned < 1e-6 ? 0 : (kneeToAnkleMedial >= 0 ? hkaSigned : -hkaSigned);

  // Sagittal procurvatum component of femoral shaft bend (angle between proximal & distal shaft projected onto Y-Z).
  const seg0 = unit(sub(canalVertices[1], canalVertices[0]));
  const segLast = unit(sub(canalVertices[canalVertices.length - 1], canalVertices[canalVertices.length - 2]));
  const projSag = v => [0, v[1], v[2]];
  const femurProcurvatumDeg = Math.acos(Math.max(-1, Math.min(1, dot(unit(projSag(seg0)), unit(projSag(segLast)))))) * DEG;
  const femurShaftCoronalBendDeg = Math.acos(Math.max(-1, Math.min(1, dot(unit(projCor(seg0)), unit(projCor(segLast)))))) * DEG;

  // Compute exact analytical volumes of the femoral hollow diaphysis for mesh topology checks.
  let canalArcLength = 0;
  for (let i = 0; i < canalVertices.length - 1; i++) canalArcLength += dist(canalVertices[i], canalVertices[i + 1]);
  const approxDiaphysisCorticalVolumeMm3 = Math.PI * (femurOuterR ** 2 - femurInnerR ** 2) * canalArcLength;

  // Orthonormal frame of the tibial plateau, oriented strictly superiorly on both Right and Left limbs.
  let plateauNormal = unit(cross(plateauMedDir, plateauPostDir));
  if (dot(plateauNormal, tibUp) < 0) plateauNormal = scale(plateauNormal, -1);
  const plateauOrthoMed = unit(cross(plateauPostDir, plateauNormal));
  // Orthonormal frame of distal femoral condyles, oriented strictly superiorly on both limbs.
  let femCondyleNormal = unit(cross(femJointLatDir, posterior));
  if (dot(femCondyleNormal, femurMechUp) < 0) femCondyleNormal = scale(femCondyleNormal, -1);
  const femCondylePost = unit(cross(femCondyleNormal, femJointLatDir));
  // Orthonormal frame of the angled distal tibial plafond (LDTA), oriented strictly superiorly on both limbs.
  let plafondNormal = unit(cross(plafondLatDir, posterior));
  if (dot(plafondNormal, tibUp) < 0) plafondNormal = scale(plafondNormal, -1);
  const plafondPost = unit(cross(plafondNormal, plafondLatDir));
  // Neck orthonormal frame.
  const neckU = unit(cross(neckAxisDir, anterior));
  const neckV = unit(cross(neckAxisDir, neckU));

  // Bounding box of the whole leg for fast empty-space rejection during voxelization.
  const xs = [...canalVertices.map(v => v[0]), hipCentre[0], kneeCentre[0], ankleCentre[0], tibialTubercle[0], greaterTrochanter[0]];
  const ys = [...canalVertices.map(v => v[1]), hipCentre[1], kneeCentre[1], ankleCentre[1], tibialTubercle[1], posteriorCondyleMedial[1]];
  const zs = [...canalVertices.map(v => v[2]), hipCentre[2] + headRadius, ankleCentre[2] - 25];
  const bounds = {
    min: [Math.min(...xs) - 55, Math.min(...ys) - 45, Math.min(...zs) - 15],
    max: [Math.max(...xs) + 55, Math.max(...ys) + 45, Math.max(...zs) + 15],
  };

  // Precomputed zero-allocation geometry primitives for fast CT voxelization.
  const femSegs = [];
  for (let i = 0; i < canalVertices.length - 1; i++) femSegs.push(makeSegment(canalVertices[i], canalVertices[i + 1]));
  const neckSeg = makeSegment(hipCentre, neckBase);
  const trocSeg = makeSegment(neckBase, greaterTrochanter);
  const subTrocSeg = makeSegment(neckBase, canalTop);
  const tibSeg = makeSegment(tibCanalTop, tibCanalBot);
  // Connect the tibial tubercle to the anterior cortical wall of the proximal tibia (never plugging the inner marrow canal).
  const tubercleShaftRef = add(tibialKnee, scale(tibiaDistalDir, 42));
  const tubercleWallAnchor = [tubercleShaftRef[0], tubercleShaftRef[1] - (tibiaInnerR + 3.0), tubercleShaftRef[2]];
  const tubercleSeg = makeSegment(tibialTubercle, tubercleWallAnchor);
  const ankleSeg = makeSegment(tibCanalBot, ankleCentre);
  const condyleCentre = add(kneeCentre, [0, -2, 24]);
  const plateauBoxCentre = add(tibialKnee, scale(plateauNormal, -20));
  const plafondBoxCentre = add(ankleCentre, scale(plafondNormal, 16));

  const femurOuterRSq = femurOuterR * femurOuterR;
  const femurInnerRSq = femurInnerR * femurInnerR;
  const subTrocOuterRSq = (femurOuterR + 1.5) ** 2;
  const headRSq = headRadius * headRadius;
  const headInnerRSq = (headRadius - 2.5) ** 2;
  const tibiaOuterRSq = tibiaOuterR * tibiaOuterR;
  const tibiaInnerRSq = tibiaInnerR * tibiaInnerR;
  const softRSq = 48 * 48;

  const dSq3 = (x, y, z, q) => { const dx = x - q[0], dy = y - q[1], dz = z - q[2]; return dx * dx + dy * dy + dz * dz; };

  // Evaluate tissue HU at one 3D patient-mm coordinate `(x, y, z)` for this leg (null if outside soft tissue).
  function sampleXYZ(x, y, z) {
    if (x < bounds.min[0] || x > bounds.max[0] || y < bounds.min[1] || y > bounds.max[1] || z < bounds.min[2] || z > bounds.max[2]) {
      return null;
    }

    // 1. Femoral diaphysis hollow cortical tube (highest priority for exact canal oracle).
    const femDSq = polyDistSq(x, y, z, femSegs);
    if (femDSq <= femurOuterRSq) {
      return femDSq < femurInnerRSq ? HU.marrow : HU.cortex;
    }

    // 2. Femoral head sphere (trabecular core with 2.5 mm subchondral cortical shell).
    const dHeadSq = dSq3(x, y, z, hipCentre);
    if (dHeadSq <= headRSq) return dHeadSq >= headInnerRSq ? HU.cortex : HU.trabecular;

    // 3. Femoral neck & greater trochanter connecting head to proximal shaft (z > 320).
    if (z > 315) {
      const neckDSq = segDistSq(x, y, z, neckSeg);
      if (neckDSq <= 169) return neckDSq >= 90.25 ? HU.cortex : HU.trabecular;
      const trocDSq = segDistSq(x, y, z, trocSeg);
      if (trocDSq <= 182.25) return trocDSq >= 110.25 ? HU.cortex : HU.trabecular;
      const subTrocDSq = segDistSq(x, y, z, subTrocSeg);
      if (subTrocDSq <= subTrocOuterRSq) return subTrocDSq >= femurInnerRSq ? HU.cortex : HU.trabecular;
    }

    // 4. Distal femoral condyles & proximal tibial plateau around knee level.
    if (z < kneeCentre[2] + 65 && z > tibialKnee[2] - 65) {
      const cdx = x - condyleCentre[0], cdy = y - condyleCentre[1], cdz = z - condyleCentre[2];
      const cx = cdx * femJointLatDir[0] + cdy * femJointLatDir[1] + cdz * femJointLatDir[2];
      const cy = cdx * femCondylePost[0] + cdy * femCondylePost[1] + cdz * femCondylePost[2];
      const cz = cdx * femCondyleNormal[0] + cdy * femCondyleNormal[1] + cdz * femCondyleNormal[2];
      if (Math.abs(cx) <= condyleHalfSpan && Math.abs(cy) <= 28 && Math.abs(cz) <= 24) {
        // Anterior trochlear sulcus: V-shaped cortical groove whose floor passes strictly through trochlearGroove.
        const grooveDx = Math.abs(x - trochlearGroove[0]);
        if (grooveDx < 12) {
          const grooveSurfaceY = trochlearGroove[1] - grooveDx * 0.5;
          if (y < grooveSurfaceY - 0.25) return HU.softTissue;
          if (y <= grooveSurfaceY + 4.5) return HU.cortex;
        }
        return Math.abs(cx) > condyleHalfSpan - 4.5 || Math.abs(cy) > 23.5 || Math.abs(cz) > 19.5 ? HU.cortex : HU.trabecular;
      }
      if (dSq3(x, y, z, posteriorCondyleMedial) <= 169 || dSq3(x, y, z, posteriorCondyleLateral) <= 169) return HU.cortex;

      const pdx = x - plateauBoxCentre[0], pdy = y - plateauBoxCentre[1], pdz = z - plateauBoxCentre[2];
      const px = pdx * plateauOrthoMed[0] + pdy * plateauOrthoMed[1] + pdz * plateauOrthoMed[2];
      const py = pdx * plateauPostDir[0] + pdy * plateauPostDir[1] + pdz * plateauPostDir[2];
      const pz = pdx * plateauNormal[0] + pdy * plateauNormal[1] + pdz * plateauNormal[2];
      if (Math.abs(px) <= plateauHalfSpan && Math.abs(py) <= 22 && Math.abs(pz) <= 20) {
        return Math.abs(px) > plateauHalfSpan - 3 || Math.abs(py) > 19 || Math.abs(pz) > 17 ? HU.cortex : HU.trabecular;
      }
      if (dSq3(x, y, z, tibialTubercle) <= 72.25 || segDistSq(x, y, z, tubercleSeg) <= 56.25) {
        return segDistSq(x, y, z, tibSeg) < tibiaInnerRSq ? HU.marrow : HU.cortex;
      }
      if (dSq3(x, y, z, proximalTibialPostMedial) <= 100 || dSq3(x, y, z, proximalTibialPostLateral) <= 100) return HU.cortex;
    }

    // 5. Tibial diaphysis & ankle plafond/malleoli (z < tibialKnee[2] - 20).
    let tibDSq = Infinity;
    if (z < tibialKnee[2] - 20) {
      tibDSq = segDistSq(x, y, z, tibSeg);
      if (tibDSq <= tibiaOuterRSq) return tibDSq < tibiaInnerRSq ? HU.marrow : HU.cortex;
      if (z < ankleCentre[2] + 60) {
        // Angled distal tibial plafond metaphyseal block whose distal cortical surface lies on the LDTA plane.
        const adx = x - plafondBoxCentre[0], ady = y - plafondBoxCentre[1], adz = z - plafondBoxCentre[2];
        const ax = adx * plafondLatDir[0] + ady * plafondLatDir[1] + adz * plafondLatDir[2];
        const ay = adx * plafondPost[0] + ady * plafondPost[1] + adz * plafondPost[2];
        const az = adx * plafondNormal[0] + ady * plafondNormal[1] + adz * plafondNormal[2];
        if (Math.abs(ax) <= 21 && Math.abs(ay) <= 16 && Math.abs(az) <= 16.5) {
          return Math.abs(ax) > 16.5 || Math.abs(ay) > 11.5 || Math.abs(az) > 12.0 ? HU.cortex : HU.trabecular;
        }
        const ankleDSq = segDistSq(x, y, z, ankleSeg);
        if (ankleDSq <= 289 && az >= -16.5) return ankleDSq >= 182.25 ? HU.cortex : HU.trabecular;
        if (dSq3(x, y, z, medialMalleolus) <= 90.25 || dSq3(x, y, z, lateralMalleolus) <= 90.25) return HU.cortex;
      }
    }

    // 6. Soft-tissue leg envelope around the bones.
    if (femDSq <= softRSq || tibDSq <= softRSq || dHeadSq <= softRSq || dSq3(x, y, z, kneeCentre) <= softRSq || dSq3(x, y, z, ankleCentre) <= softRSq) {
      return HU.softTissue;
    }
    return null;
  }
  const sample = p => sampleXYZ(p[0], p[1], p[2]);

  /** Whether `(x, y, z)` lies within `margin` mm of any bone/canal interface where partial-volume averaging matters. */
  function nearInterface(x, y, z, margin) {
    if (x < bounds.min[0] || x > bounds.max[0] || y < bounds.min[1] || y > bounds.max[1] || z < bounds.min[2] || z > bounds.max[2]) {
      return false;
    }
    const femD = Math.sqrt(polyDistSq(x, y, z, femSegs));
    if (Math.abs(femD - femurOuterR) <= margin || Math.abs(femD - femurInnerR) <= margin) return true;
    if (z > 315 || (z < kneeCentre[2] + 65 && z > tibialKnee[2] - 65) || z < ankleCentre[2] + 60) return true;
    if (z < tibialKnee[2] - 20) {
      const tibD = Math.sqrt(segDistSq(x, y, z, tibSeg));
      if (Math.abs(tibD - tibiaOuterR) <= margin || Math.abs(tibD - tibiaInnerR) <= margin) return true;
    }
    return false;
  }

  return {
    side,
    bounds,
    sample,
    sampleXYZ,
    nearInterface,
    canal: {
      femur: {
        vertices: canalVertices.map(v => roundVec(v, 6)),
        outerRadiusMm: femurOuterR,
        innerRadiusMm: femurInnerR,
        wallThicknessMm: round(femurOuterR - femurInnerR, 4),
        arcLengthMm: round(canalArcLength, 4),
        approxCorticalVolumeMm3: round(approxDiaphysisCorticalVolumeMm3, 1),
        apices: apices.map(a => ({ point: roundVec(a.point, 4), angleDeg: a.angleDeg, axis: roundVec(a.axis, 6) })),
        bendDir: bendDir ? roundVec(bendDir, 6) : null,
        proximalTransverseDir: proximalTransverseDir ? roundVec(proximalTransverseDir, 6) : null,
        bendPlaneNormal: bendPlaneNormal ? roundVec(bendPlaneNormal, 6) : null,
        totalObliqueBendDeg: round(totalBendDeg, 4),
        coronalBendDeg: round(femurShaftCoronalBendDeg, 4),
        sagittalProcurvatumDeg: round(femurProcurvatumDeg, 4),
        nailOracle: {
          singleCut: {
            ...singleCutOracle,
            cutPoint: singleCutOracle.cutPoint ? roundVec(singleCutOracle.cutPoint, 4) : null,
            cutNormal: singleCutOracle.cutNormal ? roundVec(singleCutOracle.cutNormal, 6) : null,
            globalCora: singleCutOracle.globalCora ? roundVec(singleCutOracle.globalCora, 4) : null,
            globalCoraOffsetMm: round(singleCutOracle.globalCoraOffsetMm, 5),
            peakCenterlineOffsetMm: singleCutOracle.peakCenterlineOffsetMm !== undefined ? round(singleCutOracle.peakCenterlineOffsetMm, 5) : undefined,
            optimalNailOffsetMm: singleCutOracle.optimalNailOffsetMm !== undefined ? round(singleCutOracle.optimalNailOffsetMm, 5) : undefined,
            minClearanceMm: round(singleCutOracle.minClearanceMm, 5),
            maxBreachMm: round(singleCutOracle.maxBreachMm, 5),
          },
          bifocal: bifocalOracle ? {
            ...bifocalOracle,
            cuts: bifocalOracle.cuts.map(c => ({ point: roundVec(c.point, 4), normal: roundVec(c.normal, 6), correctionDeg: c.correctionDeg })),
            minClearanceMm: round(bifocalOracle.minClearanceMm, 5),
            maxBreachMm: round(bifocalOracle.maxBreachMm, 5),
          } : null,
        },
      },
      tibia: {
        vertices: [roundVec(tibCanalTop, 4), roundVec(tibCanalBot, 4)],
        outerRadiusMm: tibiaOuterR,
        innerRadiusMm: tibiaInnerR,
      },
    },
    landmarks: {
      hipCentre: roundVec(hipCentre, 4),
      femoralHeadRadiusMm: headRadius,
      neckBase: roundVec(neckBase, 4),
      greaterTrochanter: roundVec(greaterTrochanter, 4),
      kneeCentre: roundVec(kneeCentre, 4),
      femoralCondyleMedial: roundVec(femoralCondyleMedial, 4),
      femoralCondyleLateral: roundVec(femoralCondyleLateral, 4),
      posteriorCondyleMedial: roundVec(posteriorCondyleMedial, 4),
      posteriorCondyleLateral: roundVec(posteriorCondyleLateral, 4),
      trochlearGroove: roundVec(trochlearGroove, 4),
      tibialKnee: roundVec(tibialKnee, 4),
      tibialPlateauMedial: roundVec(tibialPlateauMedial, 4),
      tibialPlateauLateral: roundVec(tibialPlateauLateral, 4),
      plateauAnterior: roundVec(plateauAnterior, 4),
      plateauPosterior: roundVec(plateauPosterior, 4),
      proximalTibialPostMedial: roundVec(proximalTibialPostMedial, 4),
      proximalTibialPostLateral: roundVec(proximalTibialPostLateral, 4),
      tibialTubercle: roundVec(tibialTubercle, 4),
      ankleCentre: roundVec(ankleCentre, 4),
      plafondMedial: roundVec(plafondMedial, 4),
      plafondLateral: roundVec(plafondLateral, 4),
      medialMalleolus: roundVec(medialMalleolus, 4),
      lateralMalleolus: roundVec(lateralMalleolus, 4),
    },
    expected: {
      femoralAnteversionDeg: anteversionDeg,
      mldfaDeg,
      mptaDeg,
      ldtaDeg,
      posteriorTibialSlopeDeg: posteriorSlopeDeg,
      tibialTorsionDeg,
      ttTgMm,
      hkaDeg: round(hkaDeg, 4),
      femurLengthMm: round(dist(hipCentre, kneeCentre), 4),
      tibiaLengthMm: round(dist(tibialKnee, ankleCentre), 4),
      limbLengthMm: round(dist(hipCentre, ankleCentre), 4),
      femurProcurvatumDeg: round(femurProcurvatumDeg, 4),
      femurShaftCoronalBendDeg: round(femurShaftCoronalBendDeg, 4),
    },
    // Keep exact analytical distance helper for Hausdorff benchmarks in Step 0 & Step 3.
    analyticalFemurCanalSdf(p) {
      const hit = pointToPolyline3(p, canalVertices);
      return {
        outerSignedDistance: hit.distance - femurOuterR,
        innerSignedDistance: hit.distance - femurInnerR,
        centerlineDistance: hit.distance,
        closestCenterline: hit.closest,
      };
    },
    _neckFrame: { neckU, neckV },
  };
}

/** Build the deterministic lower-limb 3D CT phantom model and manifest for a named preset. */
export function lowerLimbPhantom(presetName = 'standard') {
  const preset = PRESETS[presetName];
  if (!preset) throw new Error(`Unknown preset "${presetName}". Expected one of: ${Object.keys(PRESETS).join(', ')}`);
  const legs = { R: buildLeg('R'), L: buildLeg('L') };
  const activeLegs = presetName === 'roi-right' ? [legs.R] : [legs.R, legs.L];
  const { origin, spacing, dimensions, supersample } = preset;

  const materialXYZ = (x, y, z) => {
    for (let i = 0; i < activeLegs.length; i++) {
      const hu = activeLegs[i].sampleXYZ(x, y, z);
      if (hu !== null) return hu;
    }
    return HU.air;
  };
  const material = p => materialXYZ(p[0], p[1], p[2]);

  const halfDx = spacing[0] * 0.25, halfDy = spacing[1] * 0.25, halfDz = spacing[2] * 0.25;
  const interfaceMargin = Math.hypot(spacing[0], spacing[1], spacing[2]) * 0.6;
  const sampleVoxel = (i, j, k) => {
    const x = origin[0] + i * spacing[0];
    const y = origin[1] + j * spacing[1];
    const z = origin[2] + k * spacing[2];
    if (!supersample) return materialXYZ(x, y, z);
    let near = false;
    for (let l = 0; l < activeLegs.length; l++) {
      if (activeLegs[l].nearInterface(x, y, z, interfaceMargin)) { near = true; break; }
    }
    if (!near) return materialXYZ(x, y, z);
    // 2x2x2 sub-voxel partial-volume averaging along cortical and canal interfaces.
    let sum = 0;
    for (let a = -1; a <= 1; a += 2) {
      const sx = x + a * halfDx;
      for (let b = -1; b <= 1; b += 2) {
        const sy = y + b * halfDy;
        for (let c = -1; c <= 1; c += 2) {
          sum += materialXYZ(sx, sy, z + c * halfDz);
        }
      }
    }
    return Math.round(sum / 8);
  };

  /** Fill an Int16Array volume `[nx * ny * nz]` in slice-major order `(k * ny + j) * nx + i`. */
  const buildVolume = () => {
    const [nx, ny, nz] = dimensions;
    const data = new Int16Array(nx * ny * nz);
    for (let k = 0; k < nz; k++) {
      const z = origin[2] + k * spacing[2];
      const sliceOffset = k * nx * ny;
      // Fast z-range check against active legs.
      const sliceLegs = activeLegs.filter(leg => z >= leg.bounds.min[2] - spacing[2] && z <= leg.bounds.max[2] + spacing[2]);
      if (!sliceLegs.length) {
        data.fill(HU.air, sliceOffset, sliceOffset + nx * ny);
        continue;
      }
      for (let j = 0; j < ny; j++) {
        const y = origin[1] + j * spacing[1];
        const rowOffset = sliceOffset + j * nx;
        const rowLegs = sliceLegs.filter(leg => y >= leg.bounds.min[1] - spacing[1] && y <= leg.bounds.max[1] + spacing[1]);
        if (!rowLegs.length) {
          data.fill(HU.air, rowOffset, rowOffset + nx);
          continue;
        }
        for (let i = 0; i < nx; i++) {
          data[rowOffset + i] = sampleVoxel(i, j, k);
        }
      }
    }
    return data;
  };

  const root = '2.25.302617644913925066835652647005517224101.51';
  const presetCode = ({ fast: 1, standard: 2, 'roi-right': 3, full: 4 })[presetName]
    ?? (10 + (createHash('sha256').update(presetName).digest().readUInt16BE(0) % 900));
  const uids = {
    studyUid: `${root}.1`,
    seriesUid: `${root}.2.${presetCode}`,
    frameOfReferenceUid: `${root}.5`,
    sopPrefix: `${root}.3.${presetCode}`,
  };

  const manifest = {
    generator: 'veacom-lowerlimb-ct-v1',
    synthetic: true,
    preset: presetName,
    uids: { studyUid: uids.studyUid, seriesUid: uids.seriesUid, frameOfReferenceUid: uids.frameOfReferenceUid },
    hu: HU,
    grid: { origin, spacing: spacing.map(s => round(s, 6)), dimensions, supersample },
    legs: {
      R: { side: 'R', role: 'malunion-im-nail-challenge', landmarks: legs.R.landmarks, canal: legs.R.canal, expected: legs.R.expected },
      L: { side: 'L', role: 'normal-control', landmarks: legs.L.landmarks, canal: legs.L.canal, expected: legs.L.expected },
    },
  };

  return { presetName, uids, grid: preset, legs, material, sampleVoxel, buildVolume, manifest };
}

/** Write the synthetic lower-limb CT DICOM study (`S01/IM*.dcm`) and `manifest.json` into a fresh directory. */
export async function writeLowerLimbStudy(destination, presetName = 'standard') {
  const phantom = lowerLimbPhantom(presetName);
  const { origin, spacing, dimensions } = phantom.grid;
  const [nx, ny, nz] = dimensions;
  await mkdir(destination); // Refuse to overwrite an existing study folder.
  const seriesFolder = path.join(destination, 'S01');
  await mkdir(seriesFolder);

  const root = '2.25.302617644913925066835652647005517224101.51';
  const sopClass = '1.2.840.10008.5.1.4.1.1.2';
  const transferSyntax = '1.2.840.10008.1.2.1';
  const hashes = {};
  const activeLegs = presetName === 'roi-right' ? [phantom.legs.R] : [phantom.legs.R, phantom.legs.L];

  for (let k = 0; k < nz; k++) {
    const z = origin[2] + k * spacing[2];
    const uid = `${phantom.uids.sopPrefix}.${k + 1}`;
    const pixels = Buffer.alloc(nx * ny * 2);
    const sliceLegs = activeLegs.filter(leg => z >= leg.bounds.min[2] - spacing[2] && z <= leg.bounds.max[2] + spacing[2]);
    for (let j = 0; j < ny; j++) {
      const y = origin[1] + j * spacing[1];
      const rowLegs = sliceLegs.filter(leg => y >= leg.bounds.min[1] - spacing[1] && y <= leg.bounds.max[1] + spacing[1]);
      for (let i = 0; i < nx; i++) {
        const value = rowLegs.length ? phantom.sampleVoxel(i, j, k) : HU.air;
        pixels.writeInt16LE(value, (j * nx + i) * 2);
      }
    }
    const meta = dataset([
      [0x0002, 0x0001, 'OB', [0, 1]], [0x0002, 0x0002, 'UI', sopClass], [0x0002, 0x0003, 'UI', uid],
      [0x0002, 0x0010, 'UI', transferSyntax], [0x0002, 0x0012, 'UI', `${root}.4`],
    ]);
    const bytes = Buffer.concat([
      Buffer.alloc(128), Buffer.from('DICM'), element(0x0002, 0x0000, 'UL', meta.length), meta,
      dataset([
        [0x0008, 0x0016, 'UI', sopClass], [0x0008, 0x0018, 'UI', uid],
        [0x0008, 0x0020, 'DA', '20000101'], [0x0008, 0x0030, 'TM', '120000'],
        [0x0008, 0x0060, 'CS', 'CT'], [0x0008, 0x1030, 'LO', 'Synthetic lower limb CT'],
        [0x0008, 0x103e, 'LO', `Synthetic lower limb CT ${presetName}`],
        [0x0010, 0x0010, 'PN', 'SYNTHETIC^LOWERLIMB3D'], [0x0010, 0x0020, 'LO', 'SYNTHETIC-LOWERLIMB3D'],
        [0x0018, 0x0015, 'CS', 'LOWEREXTREMITY'], [0x0018, 0x0050, 'DS', spacing[2]],
        [0x0020, 0x000d, 'UI', phantom.uids.studyUid], [0x0020, 0x000e, 'UI', phantom.uids.seriesUid],
        [0x0020, 0x0011, 'IS', 1], [0x0020, 0x0013, 'IS', k + 1],
        [0x0020, 0x0032, 'DS', [origin[0], origin[1], round(z, 6)]],
        [0x0020, 0x0037, 'DS', [1, 0, 0, 0, 1, 0]], [0x0020, 0x0052, 'UI', phantom.uids.frameOfReferenceUid],
        [0x0028, 0x0002, 'US', 1], [0x0028, 0x0004, 'CS', 'MONOCHROME2'],
        [0x0028, 0x0010, 'US', ny], [0x0028, 0x0011, 'US', nx],
        [0x0028, 0x0030, 'DS', [round(spacing[1], 6), round(spacing[0], 6)]],
        [0x0028, 0x0100, 'US', 16], [0x0028, 0x0101, 'US', 16], [0x0028, 0x0102, 'US', 15], [0x0028, 0x0103, 'US', 1],
        [0x0028, 0x1050, 'DS', 400], [0x0028, 0x1051, 'DS', 2000], [0x0028, 0x1052, 'DS', 0], [0x0028, 0x1053, 'DS', 1],
        [0x7fe0, 0x0010, 'OW', pixels],
      ]),
    ]);
    const name = `IM${String(k + 1).padStart(4, '0')}.dcm`;
    await writeFile(path.join(seriesFolder, name), bytes);
    hashes[name] = createHash('sha256').update(bytes).digest('hex');
  }

  const fullManifest = { ...phantom.manifest, files: hashes };
  await writeFile(path.join(destination, 'manifest.json'), `${JSON.stringify(fullManifest, null, 2)}\n`);
  return fullManifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let destination = null;
  let presetName = 'standard';
  for (const arg of args) {
    if (arg.startsWith('--preset=')) presetName = arg.slice('--preset='.length);
    else if (!destination) destination = arg;
    else throw new Error('Usage: node tools/fixtures/make-lowerlimb-ct.mjs <new-directory> [--preset=fast|standard|roi-right|full]');
  }
  if (!destination) throw new Error('Usage: node tools/fixtures/make-lowerlimb-ct.mjs <new-directory> [--preset=fast|standard|roi-right|full]');
  const result = await writeLowerLimbStudy(destination, presetName);
  const rOracle = result.legs.R.canal.femur.nailOracle;
  console.log(
    `Synthetic lower-limb CT (${presetName}): ${result.grid.dimensions.join(' x ')} in ${destination}; `
    + `R anteversion ${result.legs.R.expected.femoralAnteversionDeg}°, single-cut breach ${rOracle.singleCut.maxBreachMm} mm, `
    + `bifocal clearance +${rOracle.bifocal.minClearanceMm} mm`,
  );
}
