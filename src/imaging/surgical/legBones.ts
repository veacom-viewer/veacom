import type { Vec3, Volume } from '../../model';
import { boneComponentsAsync, type BoneComponent } from './boneComponents';
import type { MeshCrop } from './meshCodec';
import type { Ortho3dSide } from './ortho3d';
import type { OsteotomyBone } from './osteotomy3d';

// Finds the femur and tibia of each leg on a CT that shows both legs, without landmarks or a body-part tag.
// Contrast-filled arteries and narrow joint spaces often join the whole skeleton into one component at the usual bone
// threshold, so the threshold rises in small steps until the bone stands alone. The lowest such threshold is used,
// because each step also thins the cortex.
const THRESHOLD_STEP_HU = 25;
const THRESHOLD_MAX_HU = 800;
const MIN_VOXELS = 16;
/** Shorter pieces are too little of a femur or tibia to tell from other long bones. */
const MIN_LENGTH_MM = 150;
/** No femur is this long: a longer piece has joined its neighbour across a joint. */
const MAX_LENGTH_MM = 600;
/** A tibia joined to the foot, or a femur joined to the pelvis, is wide for its length. */
const MAX_WIDTH_RATIO = 0.4;
/** The tibia holds several times the bone of the fibula. The radius and ulna are nearly equal, which rules out an arm. */
const MIN_TIBIA_TO_FIBULA = 2;

/** A joint centre can lie outside the bone, in the joint space or a notch. */
const LANDMARK_MARGIN_MM = 40;
/** Mean area of bone per slice. The shafts of an adult femur and tibia hold 250 to 500 mm²; a contrast-filled leg artery
 * holds under 50 mm² and follows the same course. */
const MIN_MEAN_AREA_MM2 = 100;
const MIN_FIBULA_AREA_MM2 = 60;

export function extent(c: BoneComponent, axis: number): number {
  return c.boundsMax[axis] - c.boundsMin[axis];
}

// Two shaft segments on one leg end near the same joint. DICOM LPS +Z is superior.
export function meetsAtKnee(upper: BoneComponent, lower: BoneComponent): boolean {
  const shorter = Math.min(extent(upper, 2), extent(lower, 2));
  const gap = upper.boundsMin[2] - lower.boundsMax[2];
  if (shorter < 60 || Math.abs(gap) > Math.min(55, shorter / 4)) return false;
  return [0, 1].every(axis => upper.boundsMin[axis] <= lower.boundsMax[axis]
    && lower.boundsMin[axis] <= upper.boundsMax[axis]);
}

export function shaftPeers(a: BoneComponent, b: BoneComponent): boolean {
  const height = Math.max(extent(a, 2), extent(b, 2));
  const overlap = Math.min(a.boundsMax[2], b.boundsMax[2]) - Math.max(a.boundsMin[2], b.boundsMin[2]);
  return overlap > height * 0.65 && Math.min(a.count, b.count) >= 0.40 * Math.max(a.count, b.count);
}

/** The two femurs lie side by side without overlapping in LPS X. Thighs lean inwards, so the gap between them can be
 * much smaller than the width from the head to the lateral condyle. */
function isLeftOf(a: BoneComponent, b: BoneComponent): boolean {
  return shaftPeers(a, b) && a.boundsMin[0] > b.boundsMax[0]
    && Math.abs(a.centroid[1] - b.centroid[1]) < a.centroid[0] - b.centroid[0];
}

function isWholeShaft(c: BoneComponent): boolean {
  const length = extent(c, 2);
  return length >= MIN_LENGTH_MM && length <= MAX_LENGTH_MM && Math.max(extent(c, 0), extent(c, 1)) <= length * MAX_WIDTH_RATIO;
}

export type LegPart = OsteotomyBone | 'fibula';

/** The bone of one side among the components of one threshold, or null when the legs cannot be told apart. */
export function legBoneAmong(components: readonly BoneComponent[], voxelMm3: number, side: Ortho3dSide, bone: LegPart): BoneComponent | null {
  const long = components.filter(c => extent(c, 2) >= MIN_LENGTH_MM);
  const solid = (c: BoneComponent) => c.count * voxelMm3 / extent(c, 2) >= MIN_MEAN_AREA_MM2;
  const legs = long.filter(c => isWholeShaft(c) && solid(c)).flatMap(femur => {
    const below = long.filter(c => c !== femur && meetsAtKnee(femur, c)).sort((a, b) => b.count - a.count);
    if (!below.length) return [];
    // The largest piece below the knee holds the tibia. While it is joined to the foot, the fibula must not stand in for it.
    const main = below[0], next = below.at(1);
    const tibia = isWholeShaft(main) && solid(main) && (!next || main.count >= next.count * MIN_TIBIA_TO_FIBULA) ? main : null;
    return [{ femur, tibia, fibula: tibia && next && isWholeShaft(next) && next.count * voxelMm3 / extent(next, 2) >= MIN_FIBULA_AREA_MM2 ? next : null }];
  });
  const pairs = legs.flatMap(L => legs.filter(R => isLeftOf(L.femur, R.femur)).map(R => ({ L, R })));
  if (pairs.length !== 1) return null;
  const [pair] = pairs;
  // One tibia recognised by its fibula shows that the pair is legs, not arms.
  if (!pair.R.tibia && !pair.L.tibia) return null;
  return pair[side][bone];
}

/** A bone that loses more than this from its outline in one threshold step was still joined to a neighbour. */
const MAX_OUTLINE_LOSS_MM = 12;

function sameOutline(a: BoneComponent, b: BoneComponent): boolean {
  return [0, 1, 2].every(axis => b.boundsMin[axis] - a.boundsMin[axis] <= MAX_OUTLINE_LOSS_MM
    && a.boundsMax[axis] - b.boundsMax[axis] <= MAX_OUTLINE_LOSS_MM);
}

const scans = new WeakMap<Volume['data'], Map<number, BoneComponent[]>>();

/** The bone at the lowest threshold, from `thresholdHu` up, at which it stands alone and keeps its outline. */
export async function findLegBone(volume: Volume, side: Ortho3dSide, bone: LegPart, thresholdHu: number,
  points: readonly Vec3[] = [], isCurrent?: () => boolean): Promise<{ component: BoneComponent; thresholdHu: number } | null> {
  const full: MeshCrop = { min: [0, 0, 0], max: [volume.series.dimensions[0] - 1, volume.series.dimensions[1] - 1, volume.series.dimensions[2] - 1] };
  const voxelMm3 = volume.series.spacing[0] * volume.series.spacing[1] * volume.series.spacing[2];
  let known = scans.get(volume.data);
  if (!known) scans.set(volume.data, known = new Map());
  let previous: { component: BoneComponent; thresholdHu: number } | null = null;
  for (let hu = thresholdHu; hu <= Math.max(thresholdHu, THRESHOLD_MAX_HU); hu += THRESHOLD_STEP_HU) {
    let components = known.get(hu);
    if (!components) {
      components = (await boneComponentsAsync(volume, hu, full, [], MIN_VOXELS, isCurrent)).filter(c => extent(c, 2) >= MIN_LENGTH_MM);
      known.set(hu, components);
    }
    const component = legBoneAmong(components, voxelMm3, side, bone);
    if (previous && (!component || sameOutline(previous.component, component))) break;
    // Every bone only shrinks as the threshold rises.
    if (!components.length) return null;
    previous = component && { component, thresholdHu: hu };
  }
  if (!previous) return null;
  const { boundsMin, boundsMax } = previous.component;
  const near = (p: Vec3) => p.every((v, i) => v >= boundsMin[i] - LANDMARK_MARGIN_MM && v <= boundsMax[i] + LANDMARK_MARGIN_MM);
  return points.every(near) ? previous : null;
}
