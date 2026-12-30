import assert from 'node:assert/strict';
import { it } from 'node:test';
import { indexToWorld } from '../src/imaging/geometry';
import { selectOsteotomyBone } from '../src/imaging/surgical/boneSelection';
import type { Series, Vec3, Volume } from '../src/model';
import { lowerLimbPhantom } from '../tools/fixtures/make-lowerlimb-ct.mjs';

const ct: Series = {
  id: 'ct', uid: '1', studyUid: '2', patientId: 'test', patientName: 'Synthetic', studyDate: '20000101',
  description: 'Synthetic CT', modality: 'CT', seriesNumber: 1, dimensions: [101, 101, 36],
  spacing: [4, 4, 4], origin: [-200, -200, 0], direction: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  windowCenter: 400, windowWidth: 2000, valueUnit: 'HU', suvFactor: null, canReconstruct: true,
  warnings: [], photometricInterpretation: 'MONOCHROME2', laterality: 'B', bodyPartExamined: 'FEMUR',
};

function shafts(series: Series, centers: number[], shift: number): Volume {
  const [nx, ny, nz] = series.dimensions;
  const data = new Int16Array(nx * ny * nz);
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    const [px, py] = indexToWorld(series, [x, y, 0]);
    if (!centers.some(cx => {
      const radius = Math.hypot(px - shift - cx, py);
      return radius > 6 && radius < 15;
    })) continue;
    for (let z = 2; z < nz - 2; z++) data[(z * ny + y) * nx + x] = 1250;
  }
  return { series, data };
}

it('isolates both sides by anatomy on narrow, translated, oblique and flipped bilateral CTs', async () => {
  for (const [angle, width, shift] of [[0, 320, 0], [0, 400, 240], [42, 400, 240], [180, 400, 240]]) {
    const rad = angle * Math.PI / 180, c = Math.cos(rad), s = Math.sin(rad), half = width / 2;
    const series = { ...ct, dimensions: [width / 4 + 1, width / 4 + 1, 36] as Vec3,
      direction: [c, -s, 0, s, c, 0, 0, 0, 1], origin: [shift - half * c + half * s, -half * s - half * c, 0] as Vec3 };
    const v = shafts(series, [-80, 80], shift);
    for (const side of ['R', 'L'] as const) {
      const result = await selectOsteotomyBone(v, side, 'femur', {}, 325);
      assert.ok(Math.abs(indexToWorld(series, result.componentSeed)[0] - shift - (side === 'R' ? -80 : 80)) < 15);
    }
  }
});

it('honours recorded bone and laterality and asks for landmarks on an unidentified unilateral shaft', async () => {
  const series = { ...ct, laterality: 'L' };
  const v = shafts(series, [0], 0);
  const selected = await selectOsteotomyBone(v, 'L', 'femur', {}, 325);
  await assert.rejects(selectOsteotomyBone(v, 'R', 'femur', {}, 325), /opposite side/);
  await assert.rejects(selectOsteotomyBone(v, 'L', 'tibia', {}, 325), /Body Part Examined/);
  const unknown = { ...v, series: { ...series, laterality: undefined, bodyPartExamined: undefined } };
  await assert.rejects(selectOsteotomyBone(unknown, 'L', 'femur', {}, 325), /landmark/);
  const fromMarks = await selectOsteotomyBone(unknown, 'L', 'femur', { hipCentre: [0, 0, 130], kneeCentre: [0, 0, 8] }, 325);
  assert.deepEqual(fromMarks, selected);
});

it('retains the entire oblique shaft when the landmarks mark one end or span the bone', async () => {
  const angle = 42 * Math.PI / 180, c = Math.cos(angle), s = Math.sin(angle);
  const series = { ...ct, laterality: 'R', dimensions: [101, 101, 101] as Vec3, spacing: [2, 2, 4] as Vec3,
    direction: [c, -s, 0, s, c, 0, 0, 0, 1], origin: [-100*c + 100*s, -100*s - 100*c, 0] as Vec3 };
  const data = new Int16Array(101 ** 3);
  for (let k = 10; k <= 90; k++) {
    const along = (k - 10) / 80;
    const cx = -20 + 40 * along, cy = 20 - 40 * along;
    for (let j = 0; j < 101; j++) for (let i = 0; i < 101; i++) {
      const [x, y] = indexToWorld(series, [i, j, k]);
      const r = Math.hypot(x - cx, y - cy);
      if (r < 15 && r > 6) data[(k * 101 + j) * 101 + i] = 1250;
    }
  }
  const v = { series, data };
  const proximal = await selectOsteotomyBone(v, 'R', 'femur', { hipCentre: [20, -20, 360], neckBase: [19, -19, 350] }, 325);
  const both = await selectOsteotomyBone(v, 'R', 'femur', { hipCentre: [20, -20, 360], kneeCentre: [-20, 20, 40] }, 325);
  assert.deepEqual(proximal, both);
  assert.equal(both.crop.min[2], 9);
  assert.equal(both.crop.max[2], 91);
  assert.ok(both.crop.min[1] < 35 && both.crop.max[1] > 65);
});

it('selects each femur and tibia on the bilateral full-limb phantom with or without landmarks', async () => {
  const p = lowerLimbPhantom('fast');
  const series: Series = { ...ct, dimensions: [...p.grid.dimensions], spacing: [...p.grid.spacing], origin: [...p.grid.origin],
    bodyPartExamined: 'LOWEREXTREMITY', laterality: undefined };
  const v = { series, data: p.buildVolume() };
  for (const side of ['R', 'L'] as const) for (const bone of ['femur', 'tibia'] as const) {
    const fromAnatomy = await selectOsteotomyBone(v, side, bone, {}, 325);
    const lm = p.legs[side].landmarks;
    const marked = await selectOsteotomyBone(v, side, bone, { hipCentre: [...lm.hipCentre], kneeCentre: [...lm.kneeCentre],
      tibialKnee: [...lm.tibialKnee], ankleCentre: [...lm.ankleCentre] }, 325);
    assert.deepEqual(fromAnatomy, marked);
    const [x, , z] = indexToWorld(series, marked.componentSeed);
    assert.equal(x > 0, side === 'L');
    assert.equal(z > 0, bone === 'femur');
  }
});

it('selects the same tibial component with or without an adjacent fibula', async () => {
  const series: Series = { ...ct, laterality: 'R', bodyPartExamined: 'TIBIA',
    origin: [0, 0, 0], spacing: [1, 1, 1], dimensions: [90, 51, 101] };
  const data = new Int16Array(90 * 51 * 101);
  const volume = { series, data };
  const landmarks = { tibialKnee: [30, 25, 90] as Vec3, ankleCentre: [30, 25, 10] as Vec3 };
  function addShell(cx: number, inner: number, outer: number) {
    for (let z = 10; z <= 90; z++) for (let y = 25 - outer; y <= 25 + outer; y++) {
      for (let x = cx - outer; x <= cx + outer; x++) {
        const r = Math.hypot(x - cx, y - 25);
        if (r >= inner && r <= outer) data[(z * 51 + y) * 90 + x] = 1000;
      }
    }
  }
  addShell(30, 6, 10);
  const tibia = await selectOsteotomyBone(volume, 'R', 'tibia', landmarks, 325);
  addShell(6, 3, 5);
  assert.deepEqual(await selectOsteotomyBone(volume, 'R', 'tibia', landmarks, 325), tibia);
  assert.deepEqual(await selectOsteotomyBone(volume, 'R', 'tibia', {}, 325), tibia);
});

it('keeps a femoral knee centre on the femur when the tibial plateau is closer', async () => {
  const series: Series = { ...ct, laterality: 'R', bodyPartExamined: 'LOWEREXTREMITY', origin: [-12, -12, 0],
    spacing: [1, 1, 1], dimensions: [25, 25, 202] };
  const data = new Int16Array(25 * 25 * 202);
  for (let z = 1; z <= 200; z++) for (let y = 0; y < 25; y++) for (let x = 0; x < 25; x++) {
    const r = Math.hypot(x - 12, y - 12);
    if (r <= 10 && (r >= 6 || (z >= 96 && z <= 98)) && (z <= 98 || z >= 106)) data[(z * 25 + y) * 25 + x] = 1000;
  }
  const volume = { series, data };
  const shaft = await selectOsteotomyBone(volume, 'R', 'femur', {}, 325);
  const marked = await selectOsteotomyBone(volume, 'R', 'femur', { kneeCentre: [0, 0, 100] }, 325);
  assert.equal(shaft.componentSeed[2], 106);
  assert.deepEqual(marked, shaft);

  // When both bones are only partially visible, the joint alone cannot identify a shaft.
  data.fill(0, 0, 60 * 25 * 25);
  data.fill(0, 146 * 25 * 25);
  await assert.rejects(selectOsteotomyBone(volume, 'R', 'femur', { kneeCentre: [0, 0, 100] }, 325), /landmark/);
});
