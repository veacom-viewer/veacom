import { evaluateImNailFit, evaluateOsteotomyPlan } from '../src/imaging/surgical/osteotomy3d.ts';
import { add3, applyRigid3, dot3, scale3, sub3, unit3 } from '../src/imaging/surgical/se3.ts';
import { boundPhantomNailPenetration, measurePhantomMeshClearance } from './surgical-nail-mesh-reference.mjs';

function pointAtZ(a, b, z) {
  return add3(a, scale3(sub3(b, a), (z - a[2]) / (b[2] - a[2])));
}

export async function evaluatePhantomNailOracle(leg, queryEndosteumSdf, endosteumMesh) {
  const femur = leg.canal.femur;
  const { singleCut, bifocal } = femur.nailOracle;
  if (!bifocal) throw new Error('The nail oracle requires the bifocal femoral phantom');
  const [top, apex1, apex2, bottom] = femur.vertices;
  const shaftAxis = unit3(sub3(apex1, top));
  // Keep both nail ends at least 10 mm from the end caps of the 95..315 mm benchmark crop.
  const proximal = pointAtZ(top, apex1, 305);
  const distal = pointAtZ(apex2, bottom, 105);
  const query = queryEndosteumSdf ?? (points => points.map(point => {
    const hit = leg.analyticalFemurCanalSdf(point);
    const normal = unit3(sub3(point, hit.closestCenterline)) ?? femur.bendPlaneNormal;
    return {
      signedDistance: hit.innerSignedDistance,
      unsignedDistance: Math.abs(hit.innerSignedDistance),
      closestPoint: add3(hit.closestCenterline, scale3(normal, femur.innerRadiusMm)),
      normal,
      triangleIndex: 0,
    };
  }));

  async function fit(prescription, diameterMm, offsetMm) {
    const cuts = prescription.map(({ point, normal, correctionDeg }, i) => ({
      id: `cut-${i + 1}`,
      origin: point,
      normal: scale3(normal, -1), // The fixture normals point distally.
      coronalDeg: 0, sagittalDeg: 0, axialDeg: 0, translationMm: [0, 0, 0],
      directRotation: { axis: femur.bendPlaneNormal, angleDeg: -correctionDeg },
      wedgeMode: 'neutral',
    }));
    const { fragmentTransforms } = evaluateOsteotomyPlan(cuts);
    const entry = add3(proximal, scale3(femur.proximalTransverseDir, offsetMm));
    const correctedDistal = applyRigid3(fragmentTransforms.at(-1), distal);
    const length = dot3(sub3(correctedDistal, entry), shaftAxis);
    const tip = add3(entry, scale3(shaftAxis, length));
    const result = await evaluateImNailFit({ entry, tip, diameterMm, cuts, fragmentTransforms, queryEndosteumSdf: query, endosteumMesh });
    const radialClearance = endosteumMesh && measurePhantomMeshClearance(endosteumMesh, cuts, fragmentTransforms, entry, tip, diameterMm);
    const penetration = endosteumMesh && radialClearance < 0
      ? await boundPhantomNailPenetration(query, cuts, fragmentTransforms, entry, tip, diameterMm)
      : { lowerMm: 0, upperMm: 0 };
    return { result, radialClearance, penetration };
  }

  const single = await fit(
    [{ point: singleCut.cutPoint, normal: singleCut.cutNormal, correctionDeg: singleCut.correctionDeg }],
    singleCut.nailDiameterMm, singleCut.optimalNailOffsetMm,
  );
  const two = await fit(bifocal.cuts, bifocal.nailDiameterMm, 0);
  return {
    single: single.result, bifocal: two.result,
    ...(endosteumMesh && { meshReference: {
      singlePenetrationLowerMm: single.penetration.lowerMm,
      singlePenetrationUpperMm: single.penetration.upperMm,
      singleRadialOverlapMm: Math.max(0, -single.radialClearance),
      bifocalClearanceMm: two.radialClearance,
    } }),
  };
}
