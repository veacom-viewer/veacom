import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vectors from './fixtures/ear-finder-vectors.json';
import { decodePass, finderInput, frameCentre, holdsBothEars, joinViews, mirrored, rightToLeftMm, strayMm, trusted, AGREEMENT_MM, FINDER, type FoundEars } from '../src/imaging/earFinder';
import { toWorld, volumeAffine, type Vec3 } from '../src/imaging/innerEar';
import type { Series, Volume } from '../src/model';

// Written by the research repository's own functions (otoworld prep_v5_ccby_datasets.compute_head_box_center_ras and
// resample_head_to_canonical_ras, train_otolocate_head_v5.decode_bilateral_cochleae and infer_bilateral_mirror_tta), run
// read only on formula head scans laid out in DICOM's LPS frame and on formula logits: the finder must see the image it
// learned from, in the frame it learned, or it puts the ears elsewhere.
const H = [4, -12, 40];
/** The formula head of the vectors, HU at a point in patient mm: skull, brain, two petrous blocks, a neck and a spine. */
function headHu(x: number, y: number, z: number): number {
  const e = Math.sqrt(((x - H[0]) / 72) ** 2 + ((y - H[1]) / 92) ** 2 + ((z - H[2]) / 84) ** 2);
  let hu = -1000;
  if (z < H[2] - 60 && Math.sqrt((x - H[0]) ** 2 + ((y - H[1] + 10) / 1.2) ** 2) <= 52) hu = 40 + 10 * Math.sin(0.13 * z);
  if (z < H[2] - 50 && Math.sqrt((x - H[0]) ** 2 + (y - (H[1] + 25)) ** 2) <= 11) hu = 950 + 50 * Math.sin(0.3 * z);
  if (e < 0.9) hu = 30 + 15 * Math.sin(0.2 * x) * Math.sin(0.17 * y + 0.3);
  if (e >= 0.9 && e <= 1) hu = 1100 + 300 * Math.sin(0.11 * x + 0.07 * y) * Math.cos(0.05 * z);
  for (const side of [-1, 1]) if (Math.sqrt((x - (H[0] + side * 48)) ** 2 + (y - (H[1] - 5)) ** 2 + (z - (H[2] - 25)) ** 2) <= 12) hu = 1800;
  return hu;
}
const formulas: Record<string, (x: number, y: number, z: number) => number> = {
  tall: headHu, short: headHu, tissue: (x, y, z) => Math.hypot(x, y, z) <= 25 ? 40 : -1000, air: () => -1000,
};
/** A volume as VEAcom keeps it, x fastest, from the vectors' series and formula. */
function scan(name: string, series: { dimensions: number[]; spacing: number[]; direction: number[]; origin: number[] }): Volume {
  const volume = { series: { ...series, modality: 'CT', valueUnit: 'HU' } as unknown as Series, data: new Float32Array(series.dimensions[0] * series.dimensions[1] * series.dimensions[2]) } as Volume;
  const [nx, ny, nz] = series.dimensions, affine = volumeAffine(volume), formula = formulas[name];
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) volume.data[(k * ny + j) * nx + i] = formula(...toWorld(affine, [i, j, k]));
  return volume;
}
/** The vectors' logits as the ONNX graph gives them: [8, 64, 64, 64] in C order. */
function logits(peaks: number[][], phase: number): Float32Array {
  const n = 64, out = new Float32Array(8 * n ** 3);
  for (let c = 0; c < 8; c++) for (let z = 0; z < n; z++) for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    out[((c * n + z) * n + y) * n + x] = c < 2
      ? 4.2 * Math.exp(-((z - peaks[c][0]) ** 2 + (y - peaks[c][1]) ** 2 + (x - peaks[c][2]) ** 2) / (2 * 1.7 ** 2)) - 3 + 0.05 * Math.sin(0.3 * x + 0.2 * y + 0.1 * z + c + phase)
      : 0.4 * Math.sin(0.21 * z + 0.13 * c + phase) * Math.cos(0.17 * y - 0.05 * c) + 0.3 * Math.sin(0.11 * x + 0.4 * c);
  }
  return out;
}
const close = (actual: readonly number[], expected: readonly number[], tolerance: number, what: string) =>
  actual.forEach((value, axis) => assert.ok(Math.abs(value - expected[axis]) < tolerance, `${what} ${axis}: ${value}, not ${expected[axis]}`));
/** RAS mm from patient (LPS) mm. */
const ras = (point: Vec3) => [-point[0], -point[1], point[2]];

describe('the research ear finder (OtoLocate-Head v5 port)', () => {
  it('frames the cube as the research code does: on bone, on soft tissue, or on the middle of an empty scan', () => {
    for (const vector of [...vectors.scans, ...vectors.centres]) close(frameCentre(scan(vector.name, vector.series)), vector.centre_ras, 1e-6, vector.name);
  });

  it('frames a file claiming an absurd height without a row for every 4 mm of it', () => {
    // Three slices of bone, each a kilometre and more apart: the file's positions are finite, so the engine takes them.
    const dims = [16, 16, 3], data = new Float32Array(16 * 16 * 3).fill(1000);
    const volume = { series: { dimensions: dims, spacing: [1, 1, 4e8], direction: [1, 0, 0, 0, 1, 0, 0, 0, 1], origin: [0, 0, 0], modality: 'CT', valueUnit: 'HU' } as unknown as Series, data } as Volume;
    const centre = frameCentre(volume);
    assert.ok(centre.every(Number.isFinite), `framed at ${centre}`);
  });

  it('samples the 2 mm cube in the RAS frame as the research code does, air beyond the last voxel', () => {
    for (const vector of vectors.scans) {
      const input = finderInput(scan(vector.name, vector.series), vector.centre_ras as Vec3), n = FINDER.n;
      // The research function hands its input on in float16: within half a float16 step near 1.
      for (const sample of vector.samples) {
        const [a, b, c] = sample.index, value = input[(a * n + b) * n + c];
        assert.ok(Math.abs(value - sample.value) < 6e-4, `${vector.name} ${sample.index}: ${value}, not ${sample.value}`);
      }
      const sum = input.reduce((total, value) => total + value, 0);
      assert.ok(Math.abs(sum - vector.sum) < 10, `${vector.name} sum ${sum}, not ${vector.sum}`);
    }
  });

  it('decodes each cochlea from the logits as the research code does', () => {
    const { decode } = vectors, pass = decodePass(logits(decode.peaks, decode.phases[0]));
    for (const [side, expected] of [['left', decode.single.cochlea_l], ['right', decode.single.cochlea_r]] as const) {
      close(pass[side].index, expected.vox_128, 1e-4, side);
      assert.ok(Math.abs(pass[side].confidence - expected.conf) < 1e-6, `${side} confidence`);
    }
  });

  it('joins the image and its mirror image as the research code does, and keeps only a plausible pair', () => {
    const { decode } = vectors, centre = decode.centre_ras as Vec3;
    const ears = joinViews(decodePass(logits(decode.peaks, decode.phases[0])), decodePass(logits(decode.flipped_peaks, decode.phases[1])), centre);
    for (const [side, expected, disagreement] of [['left', decode.fused.cochlea_l, decode.fused.disagreement_l_mm], ['right', decode.fused.cochlea_r, decode.fused.disagreement_r_mm]] as const) {
      close(ras(ears[side].point), expected.ras, 2e-4, side);
      assert.ok(Math.abs(ears[side].confidence - expected.conf) < 1e-6, `${side} confidence`);
      assert.ok(Math.abs(ears[side].disagreementMm - disagreement) < 2e-4, `${side} disagreement`);
    }
    assert.ok(Math.abs(ears.apartMm - decode.fused.inter_mm) < 2e-4);
    assert.equal(ears.plausible, decode.fused.plausible);
    // The patient's right is -x in DICOM's frame: the right cochlea lies at the smaller x.
    assert.ok(ears.right.point[0] < ears.left.point[0]);
    // Left and right swapped is not a pair: a mirrored grid or a confused network fails, never measures the wrong side.
    const swapped = decodePass(logits([decode.peaks[1], decode.peaks[0]], decode.phases[0]));
    assert.equal(joinViews(swapped, swapped, centre).plausible, decode.swapped_plausible);
    assert.equal(decode.swapped_plausible, false);
  });

  it('takes a pair only at peaks of 0.65 or more, each found again within 3.5 mm in the mirror image', () => {
    const ear = { point: [0, 0, 0] as Vec3, confidence: 0.9, disagreementMm: 1 };
    const pair = (left: Partial<typeof ear>, right: Partial<typeof ear> = {}, plausible = true): FoundEars => ({ left: { ...ear, ...left }, right: { ...ear, ...right }, apartMm: 66, plausible });
    assert.ok(trusted(pair({})));
    assert.ok(trusted(pair({ confidence: 0.65 }, { disagreementMm: 3.5 })), 'At the limits.');
    assert.ok(!trusted(pair({ confidence: 0.6499 })));
    assert.ok(!trusted(pair({}, { disagreementMm: 3.51 })));
    assert.ok(!trusted(pair({}, {}, false)), 'An implausible pair.');
    // What the finder gave on a CT of the brain above the ears: a plausible pair 70 mm apart that is no pair.
    assert.ok(!trusted(pair({ confidence: 0.314, disagreementMm: 13.19 }, { confidence: 0.174, disagreementMm: 88.1 })));
  });

  it('measures nothing when the inner-ear model finds its cochlea more than 5 mm from the finder\'s point', () => {
    assert.equal(AGREEMENT_MM, 5);
    const ear: Vec3 = [-47, -189, -200];
    const at = (offset: Vec3) => strayMm(ear, ear.map((value, axis) => value + offset[axis]) as Vec3);
    // The finder's 2.28 mm on its test and the locator's 2.04 mm on Wimmer F11, added.
    assert.equal(at([0, 2.28 + 2.04, 0]), null);
    assert.equal(at([0, 0, 5]), null, 'At the limit.');
    const beyond = at([0, 3, 4.01]);
    assert.ok(beyond !== null && Math.abs(beyond - Math.hypot(3, 4.01)) < 1e-9, `${beyond}`);
    // On the 1.5 mm CT the locator found its cochlea 10 to 25 mm from the finder's points.
    const coarse = at([6, -8, 2.9]);
    assert.ok(coarse !== null && coarse > 10, `${coarse}`);
  });

  it('mirrors the input from the patient\'s right to left', () => {
    const n = FINDER.n, input = Float32Array.from({ length: n ** 3 }, (_, index) => index), out = mirrored(input);
    assert.equal(out[0], n - 1);
    assert.equal(out[(5 * n + 7) * n + 3], (5 * n + 7) * n + n - 4);
    assert.deepEqual(mirrored(out), input);
  });

  it('looks for both ears only in a region at least 120 mm from right to left', () => {
    const series = (dimensions: number[], spacing: number[]) => ({ series: { dimensions, spacing, direction: [1, 0, 0, 0, 1, 0, 0, 0, 1], origin: [0, 0, 0] } as unknown as Series, data: new Float32Array(1) } as Volume);
    const head = series([512, 512, 300], [0.45, 0.45, 0.6]), bone = series([200, 200, 120], [0.3, 0.3, 0.3]);
    assert.ok(Math.abs(rightToLeftMm(head) - 230.4) < 1e-9);
    assert.ok(holdsBothEars(head));
    assert.ok(!holdsBothEars(bone), 'one temporal bone, 60 mm across');
    assert.ok(!holdsBothEars(head, { min: [300, 0, 0], max: [499, 511, 299] }), 'a crop about one ear');
    // A scan lying on its side reaches from right to left along its rows.
    const turned: Volume = { ...head, series: { ...head.series, direction: [0, 0, 1, 1, 0, 0, 0, 1, 0], dimensions: [512, 512, 100] } };
    assert.ok(Math.abs(rightToLeftMm(turned) - 60) < 1e-9);
  });
});
