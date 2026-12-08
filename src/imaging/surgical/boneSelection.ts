import { t } from '../../i18n';
import type { Vec3, Volume } from '../../model';
import { boneComponentsAsync, type BoneComponent } from './boneComponents';
import type { MeshCrop } from './meshCodec';
import type { Ortho3dLandmarkKey, Ortho3dLandmarks, Ortho3dSide } from './ortho3d';
import type { OsteotomyBone } from './osteotomy3d';

const boneLandmarks: Record<OsteotomyBone, readonly Ortho3dLandmarkKey[]> = {
  femur: ['hipCentre', 'neckBase', 'greaterTrochanter', 'kneeCentre', 'femoralCondyleMedial',
    'femoralCondyleLateral', 'posteriorCondyleMedial', 'posteriorCondyleLateral', 'trochlearGroove'],
  // The lateral malleolus belongs to the fibula.
  tibia: ['tibialKnee', 'tibialPlateauMedial', 'tibialPlateauLateral', 'plateauAnterior', 'plateauPosterior',
    'proximalTibialPostMedial', 'proximalTibialPostLateral', 'tibialTubercle', 'ankleCentre', 'plafondMedial',
    'plafondLateral', 'medialMalleolus'],
};

function extent(c: BoneComponent, axis: number): number {
  return c.boundsMax[axis] - c.boundsMin[axis];
}

function missingLandmarks(): Error {
  return new Error(t('ortho3d.ost.identifyBone'));
}

// Two shaft segments on one leg end near the same joint. DICOM LPS +Z is superior.
function meetsAtKnee(upper: BoneComponent, lower: BoneComponent): boolean {
  const shorter = Math.min(extent(upper, 2), extent(lower, 2));
  const gap = upper.boundsMin[2] - lower.boundsMax[2];
  if (shorter < 60 || Math.abs(gap) > Math.min(55, shorter / 4)) return false;
  return [0, 1].every(axis => upper.boundsMin[axis] <= lower.boundsMax[axis]
    && lower.boundsMin[axis] <= upper.boundsMax[axis]);
}

function shaftPeers(a: BoneComponent, b: BoneComponent): boolean {
  const height = Math.max(extent(a, 2), extent(b, 2));
  const overlap = Math.min(a.boundsMax[2], b.boundsMax[2]) - Math.max(a.boundsMin[2], b.boundsMin[2]);
  return overlap > height * 0.65 && Math.min(a.count, b.count) >= 0.40 * Math.max(a.count, b.count);
}

// A homologous pair must be separate in LPS X, cover the same longitudinal interval, and be
// separated by more than a shaft width. Relative coordinates also work for translated DICOM origins.
function sideOfPair(candidates: BoneComponent[], side: Ortho3dSide): BoneComponent[] {
  return candidates.filter(a => candidates.some(b => {
    if (a === b || !shaftPeers(a, b)) return false;
    const gap = side === 'R' ? b.boundsMin[0] - a.boundsMax[0] : a.boundsMin[0] - b.boundsMax[0];
    return gap > Math.max(extent(a, 0), extent(b, 0)) / 2
      && Math.abs(a.centroid[1] - b.centroid[1]) < Math.abs(a.centroid[0] - b.centroid[0]);
  }));
}

function fromLandmarks(candidates: BoneComponent[], resolution: number, requireUnique: boolean): BoneComponent {
  // Joint centres can lie in marrow. Measure to thresholded voxels in physical space so a nearby
  // small bone cannot win simply by having its bounding box touch a marked centre.
  const ranked = candidates.map(component => ({
    component,
    worst: Math.max(...component.distances),
    mean: component.distances.reduce((sum, d) => sum + d, 0) / component.distances.length,
  })).filter(c => c.worst <= 40).sort((a, b) => a.mean - b.mean);
  if (!ranked.length || (ranked[1] && (requireUnique || ranked[1].mean - ranked[0].mean <= Math.max(1, resolution)))) {
    throw missingLandmarks();
  }
  return ranked[0].component;
}

/** Identify a single cortical component in decoded HU, then bound its actual occupied source voxels.
 * Side-specific landmarks can identify a unilateral study without a laterality tag. */
export async function selectOsteotomyBone(volume: Volume, side: Ortho3dSide, bone: OsteotomyBone,
  landmarks: Ortho3dLandmarks, thresholdHu: number, isCurrent?: () => boolean,
): Promise<{ crop: MeshCrop; componentSeed: Vec3 }> {
  const { series } = volume;
  const sides = (series.laterality ?? '').toUpperCase().split('\\');
  const bilateral = sides.includes('B') || (sides.includes('L') && sides.includes('R'));
  const unilateral = !bilateral && (sides.includes('R') || sides.includes('L'));
  if (unilateral && !sides.includes(side)) throw new Error(t('ortho3d.ost.otherSide'));

  const parts = (series.bodyPartExamined ?? '').toUpperCase().split('\\').map(s => s.replace(/[\s_-]+/g, ''));
  const hasFemur = parts.some(s => ['FEMUR', 'THIGH'].includes(s));
  const hasTibia = parts.some(s => ['TIBIA', 'TIBFIB', 'TIBIAFIBULA', 'LOWERLEG', 'CALF'].includes(s));
  const namedBone = hasFemur !== hasTibia;
  if (namedBone && ((bone === 'femur') !== hasFemur)) throw new Error(t('ortho3d.ost.otherBone'));

  const points = boneLandmarks[bone].flatMap(key => landmarks[key] ? [landmarks[key]] : []);
  const full: MeshCrop = { min: [0, 0, 0], max: series.dimensions.map(d => d - 1) as Vec3 };
  if (!points.length && !namedBone && !parts.some(p => ['LOWEREXTREMITY', 'LOWERLIMB', 'LEG'].includes(p))
    && !(hasFemur && hasTibia)) throw missingLandmarks();
  const all = await boneComponentsAsync(volume, thresholdHu, full, points, 16, isCurrent);
  if (!all.length) throw new Error(t('ortho3d.ost.emptyMesh'));
  let candidates = all.filter(c => Math.max(extent(c, 0), extent(c, 1), extent(c, 2)) >= 30);
  const shafts = candidates.filter(c => extent(c, 2) >= Math.max(extent(c, 0), extent(c, 1)));
  // A picked knee centre can be closer to the opposing joint surface than to the marked bone.
  // Keep the anatomical level constraint whenever a femur and a tibia meet at the joint.
  const atLevel = shafts.length <= 128 ? shafts.filter(a => shafts.some(b => a !== b
    && (bone === 'femur' ? meetsAtKnee(a, b) : meetsAtKnee(b, a)))) : [];
  if (atLevel.length) candidates = atLevel;
  else if (!points.length) candidates = namedBone ? shafts : [];
  if (!unilateral) {
    const paired = candidates.length <= 128 ? sideOfPair(candidates, side) : [];
    // On an untagged partial scan a parallel tibia and fibula alone cannot establish the patient's side.
    if (paired.length && (bilateral || !namedBone || points.length)) candidates = paired;
    else if (!points.length) throw missingLandmarks();
  }
  let selected: BoneComponent;
  if (points.length) {
    const markedHip = landmarks.hipCentre || landmarks.neckBase || landmarks.greaterTrochanter;
    const markedAnkle = landmarks.ankleCentre || landmarks.medialMalleolus || landmarks.plafondMedial || landmarks.plafondLateral;
    // A knee landmark alone can touch either joint surface on a partial study.
    const kneeOnly = bone === 'femur' ? !markedHip : !markedAnkle;
    selected = fromLandmarks(candidates, Math.max(...series.spacing), !atLevel.length && kneeOnly);
  } else if (candidates.length === 1) selected = candidates[0];
  else {
    // On a tagged lower-leg series the tibia is the large medial shaft next to the fibula.
    const [larger, smaller] = [...candidates].sort((a, b) => b.count - a.count);
    const medialSign = side === 'R' ? 1 : -1;
    if (bone !== 'tibia' || candidates.length !== 2 || larger.count < smaller.count * 2
      || (larger.centroid[0] - smaller.centroid[0]) * medialSign <= 0
      || Math.min(larger.boundsMax[2], smaller.boundsMax[2]) - Math.max(larger.boundsMin[2], smaller.boundsMin[2])
        < Math.max(extent(larger, 2), extent(smaller, 2)) * 0.65) throw missingLandmarks();
    selected = larger;
  }

  return {
    componentSeed: selected.seed,
    crop: {
      min: selected.indexMin.map(x => Math.max(0, x - 1)) as Vec3,
      max: selected.indexMax.map((x, i) => Math.min(full.max[i], x + 1)) as Vec3,
    },
  };
}
