import assert from 'node:assert/strict';
import { it } from 'node:test';
import { indexToWorld } from '../src/imaging/geometry';
import type { BoneComponent } from '../src/imaging/surgical/boneComponents';
import { selectOsteotomyBone } from '../src/imaging/surgical/boneSelection';
import { legBoneAmong } from '../src/imaging/surgical/legBones';
import type { Series, Vec3, Volume } from '../src/model';
import { lowerLimbPhantom } from '../tools/fixtures/make-lowerlimb-ct.mjs';

/** A piece with the given bounds and mean bone area per slice, on a 1 mm³ grid. */
function piece(x: [number, number], y: [number, number], z: [number, number], areaMm2: number): BoneComponent {
  return {
    count: areaMm2 * (z[1] - z[0]), seed: [0, 0, 0], indexMin: [0, 0, 0], indexMax: [0, 0, 0], distances: [],
    centroid: [(x[0] + x[1]) / 2, (y[0] + y[1]) / 2, (z[0] + z[1]) / 2],
    boundsMin: [x[0], y[0], z[0]], boundsMax: [x[1], y[1], z[1]],
  };
}
// Adducted thighs: the gap between the femurs is much smaller than either femur is wide.
const femurR = piece([-130, -10], [-10, 70], [960, 1420], 450), femurL = piece([30, 160], [-10, 70], [950, 1410], 440);
const tibiaR = piece([-90, -10], [0, 70], [570, 960], 340), tibiaL = piece([20, 110], [0, 70], [560, 950], 345);
const fibulaR = piece([-90, -40], [50, 80], [560, 920], 110), fibulaL = piece([60, 110], [50, 80], [550, 920], 111);

it('names each leg bone among fibulas and contrast-filled arteries', () => {
  const arteryR = piece([-70, 30], [-30, 70], [900, 1180], 17), arteryL = piece([70, 90], [40, 70], [850, 1100], 11);
  const all = [arteryR, arteryL, fibulaR, fibulaL, tibiaR, tibiaL, femurR, femurL];
  assert.equal(legBoneAmong(all, 1, 'R', 'femur'), femurR);
  assert.equal(legBoneAmong(all, 1, 'L', 'femur'), femurL);
  assert.equal(legBoneAmong(all, 1, 'R', 'tibia'), tibiaR);
  assert.equal(legBoneAmong(all, 1, 'L', 'tibia'), tibiaL);
});

it('does not offer the fibula while the tibia is still joined to the foot', () => {
  const tibiaAndFoot = piece([-90, 0], [-110, 120], [430, 960], 480);
  const all = [femurR, femurL, tibiaAndFoot, fibulaR, tibiaL, fibulaL];
  assert.equal(legBoneAmong(all, 1, 'R', 'tibia'), null);
  assert.equal(legBoneAmong(all, 1, 'R', 'femur'), femurR);
});

it('refuses arms, whose two forearm bones are nearly equal, and a single leg, whose side is unknown', () => {
  const arm = (x: number) => [piece([x, x + 60], [0, 50], [300, 620], 200), piece([x, x + 30], [0, 40], [50, 300], 110), piece([x + 25, x + 55], [0, 40], [60, 300], 105)];
  assert.equal(legBoneAmong([...arm(-250), ...arm(190)], 1, 'R', 'femur'), null);
  assert.equal(legBoneAmong([femurL, tibiaL, fibulaL], 1, 'L', 'femur'), null);
});

it('raises the threshold until bones joined by contrast stand alone, without landmarks or a leg body part', async () => {
  const p = lowerLimbPhantom('fast');
  const data = p.buildVolume();
  const series: Series = {
    id: 'ct', uid: '1', studyUid: '2', patientId: 'test', patientName: 'Synthetic', studyDate: '20000101',
    description: 'Synthetic CT', modality: 'CT', seriesNumber: 1, dimensions: [...p.grid.dimensions] as Vec3,
    spacing: [...p.grid.spacing] as Vec3, origin: [...p.grid.origin] as Vec3, direction: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    windowCenter: 400, windowWidth: 2000, valueUnit: 'HU', suvFactor: null, canReconstruct: true, warnings: [],
    photometricInterpretation: 'MONOCHROME2', bodyPartExamined: 'FEMORALA',
  };
  const volume: Volume = { series, data };
  const alone = new Map<string, Awaited<ReturnType<typeof selectOsteotomyBone>>>();
  for (const side of ['R', 'L'] as const) for (const bone of ['femur', 'tibia'] as const) {
    alone.set(side + bone, await selectOsteotomyBone(volume, side, bone, {}, 325));
  }
  // A 400 HU sheet joins every bone, as contrast and narrow joints do on a clinical angiogram.
  const joined = data.slice(), [nx, ny, nz] = series.dimensions, y = Math.round((20 - series.origin[1]) / series.spacing[1]);
  for (let z = 2; z < nz - 2; z++) for (let x = 2; x < nx - 2; x++) {
    const i = (z * ny + y) * nx + x;
    joined[i] = Math.max(joined[i], 400);
  }
  for (const side of ['R', 'L'] as const) for (const bone of ['femur', 'tibia'] as const) {
    const found = await selectOsteotomyBone({ series, data: joined }, side, bone, {}, 325);
    assert.equal(alone.get(side + bone)!.thresholdHu, 325);
    assert.ok(found.thresholdHu > 400 && found.thresholdHu <= 450, `${found.thresholdHu} HU`);
    const [x, , z] = indexToWorld(series, found.componentSeed);
    assert.equal(x > 0, side === 'L');
    assert.equal(z > 0, bone === 'femur');
  }
  // Landmarks on the other leg contradict the found bone, so it is not used silently.
  const lm = p.legs.L.landmarks;
  await assert.rejects(selectOsteotomyBone(volume, 'R', 'femur', { hipCentre: [...lm.hipCentre], kneeCentre: [...lm.kneeCentre] }, 325), /landmark/);
});
