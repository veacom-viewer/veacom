import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vectors from './fixtures/inner-ear-preprocess-vectors.json';
import { averageDown, cOrder, locatorInput, measurerInput, modelBlock, peak, toWorld, upsample, volumeAffine, type Grid, type Vec3 } from '../src/imaging/innerEar';
import type { Series, Volume } from '../src/model';

// Written by the research repository's own functions (sim.locator_input, sim.crop_to_working, t1_post.peak,
// t1_post.upsample), run read only on a formula scan with an oblique, mirrored, anisotropic affine: the inputs the two
// networks see and the steps after them must match, or the model sees another image than it learned from.
const formula = (i: number, j: number, k: number) => Math.fround(2000 * Math.sin(0.37 * i + 0.2) * Math.cos(0.29 * j) + 1200 * Math.cos(0.41 * k) + 300);
const shape = vectors.scan.shape as Vec3;
/** The scan stored x fastest, as VEAcom keeps a volume, and read through its strides. */
const scan: Grid = (() => {
  const [nx, ny, nz] = shape, data = new Float32Array(nx * ny * nz);
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) data[(k * ny + j) * nx + i] = formula(i, j, k);
  return { data, shape, strides: [1, nx, nx * ny], affine: vectors.scan.affine };
})();
const middle = toWorld(scan.affine, shape.map(n => (n - 1) / 2));
const closeAffine = (actual: number[][], expected: number[][]) => actual.forEach((row, r) => row.forEach((value, c) => assert.ok(Math.abs(value - expected[r][c]) < 1e-9, `affine ${r},${c}`)));
const at = (values: Float32Array, n: number, index: number[]) => values[cOrder([n, n, n]).reduce((sum, stride, axis) => sum + stride * index[axis], 0)];

describe('inner ear model inputs and outputs (sim.py and t1_post.py port)', () => {
  it('lays the locator’s canvas as the research code does, blurred and normalised', () => {
    const { input, affine } = locatorInput(scan, middle);
    closeAffine(affine, vectors.locator.affine);
    for (const sample of vectors.locator.samples) assert.ok(Math.abs(at(input, 64, sample.index) - sample.value) < 2e-5, `canvas ${sample.index}: ${at(input, 64, sample.index)}, not ${sample.value}`);
    const sum = input.reduce((total, value) => total + value, 0);
    assert.ok(Math.abs(sum - vectors.locator.sum) < 1e-5 * Math.abs(vectors.locator.sum), `sum ${sum}, not ${vectors.locator.sum}`);
  });

  it('cuts the measurer’s crop as the research code does', () => {
    const { input, affine } = measurerInput(scan, vectors.crop.centre as Vec3);
    closeAffine(affine, vectors.crop.affine);
    for (const sample of vectors.crop.samples) assert.ok(Math.abs(at(input, 96, sample.index) - sample.value) < 2e-5, `crop ${sample.index}: ${at(input, 96, sample.index)}, not ${sample.value}`);
    const sum = input.reduce((total, value) => total + value, 0);
    assert.ok(Math.abs(sum - vectors.crop.sum) < 1e-5 * Math.abs(vectors.crop.sum), `sum ${sum}, not ${vectors.crop.sum}`);
  });

  it('reads from a whole head only the block the model can reach, and sees in it what it would see in the whole scan', () => {
    // A scan wider than the canvas and a crop beyond it: 96 x 88 x 60 mm, x fastest, on an oblique grid.
    const dims: Vec3 = [120, 110, 50], spacing: Vec3 = [0.8, 0.8, 1.2], c = Math.cos(0.2), s = Math.sin(0.2);
    const direction = [c, -s, 0, s, c, 0, 0, 0, 1];
    const data = new Float32Array(dims[0] * dims[1] * dims[2]);
    for (let k = 0; k < dims[2]; k++) for (let j = 0; j < dims[1]; j++) for (let i = 0; i < dims[0]; i++) data[(k * dims[1] + j) * dims[0] + i] = formula(i * 0.4, j * 0.5, k * 0.7);
    const volume = { series: { dimensions: dims, spacing, origin: [-40, -30, 10], direction } as unknown as Series, data } as Volume;
    const whole: Grid = { data, shape: dims, strides: [1, dims[0], dims[0] * dims[1]], affine: volumeAffine(volume) };
    const block = modelBlock(volume);
    assert.ok(block.scan.shape[0] < dims[0] && block.scan.shape[1] < dims[1], `cut to ${block.scan.shape}`);
    // The block is handed to the worker by transfer, so it must never share the viewer's pixels, even when it is all
    // of a small scan.
    const small = { ...volume, series: { ...volume.series, dimensions: [20, 20, 10] as Vec3 }, data: data.subarray(0, 4000) } as Volume;
    assert.notEqual((modelBlock(small).scan.data as Float32Array).buffer, data.buffer);
    assert.notEqual((block.scan.data as Float32Array).buffer, data.buffer);
    // A crop is taken as the scan: the model sees what it would see in a scan holding only those voxels.
    const crop = { min: [70, 10, 4], max: [119, 74, 45] }, cut: Vec3 = [50, 65, 42];
    const cutData = new Float32Array(cut[0] * cut[1] * cut[2]);
    for (let k = 0; k < cut[2]; k++) for (let j = 0; j < cut[1]; j++) for (let i = 0; i < cut[0]; i++) cutData[(k * cut[1] + j) * cut[0] + i] = data[((k + 4) * dims[1] + j + 10) * dims[0] + i + 70];
    const cutOrigin = toWorld(volumeAffine(volume), crop.min);
    const alone = modelBlock({ series: { ...volume.series, dimensions: cut, origin: cutOrigin }, data: cutData }), inCrop = modelBlock(volume, crop);
    inCrop.centre.forEach((value, axis) => assert.ok(Math.abs(value - alone.centre[axis]) < 1e-9, 'the canvas lies on the crop’s middle'));
    const aloneInput = locatorInput(alone.scan, alone.centre).input, cropInput = locatorInput(inCrop.scan, inCrop.centre).input;
    let cropLargest = 0;
    for (let index = 0; index < aloneInput.length; index++) cropLargest = Math.max(cropLargest, Math.abs(aloneInput[index] - cropInput[index]));
    assert.ok(cropLargest < 1e-6, `cropped canvas differs by ${cropLargest}`);
    const centre = toWorld(whole.affine, dims.map(n => (n - 1) / 2));
    block.centre.forEach((value, axis) => assert.ok(Math.abs(value - centre[axis]) < 1e-9, 'the canvas lies on the whole scan’s middle'));
    const fromWhole = locatorInput(whole, centre).input, fromBlock = locatorInput(block.scan, block.centre).input;
    let largest = 0;
    for (let index = 0; index < fromWhole.length; index++) largest = Math.max(largest, Math.abs(fromWhole[index] - fromBlock[index]));
    assert.ok(largest < 1e-6, `canvas differs by ${largest}`);
    // A crop about the canvas' far corner, the farthest the locator's peak can lie from the middle.
    const corner = toWorld(whole.affine, dims.map((n, axis) => (n - 1) / 2 + 25.2 / spacing[axis] * (axis === 1 ? -1 : 1)));
    const cropWhole = measurerInput(whole, corner).input, cropBlock = measurerInput(block.scan, corner).input;
    for (let index = 0; index < cropWhole.length; index += 997) assert.ok(Math.abs(cropWhole[index] - cropBlock[index]) < 1e-6);
    // On a CT of both ears the canvas lies on the ear finder's point, off the middle and here over the scan's edge.
    const ear = toWorld(whole.affine, [30.4, 70.2, 20.6]), onEar = modelBlock(volume, undefined, ear);
    assert.deepEqual(onEar.centre, ear);
    const earWhole = locatorInput(whole, ear).input, earBlock = locatorInput(onEar.scan, ear).input;
    let earLargest = 0;
    for (let index = 0; index < earWhole.length; index++) earLargest = Math.max(earLargest, Math.abs(earWhole[index] - earBlock[index]));
    assert.ok(earLargest < 1e-6, `canvas on the ear differs by ${earLargest}`);
  });

  it('finds a heat-map’s peak to a fraction of a voxel', () => {
    const hs = vectors.peak.shape as Vec3, heat = new Float32Array(hs[0] * hs[1] * hs[2]);
    const gaussian = (c: Vec3, sigma: number, i: number, j: number, k: number) => Math.exp(-0.5 * ((i - c[0]) / sigma) ** 2) * Math.exp(-0.5 * ((j - c[1]) / sigma) ** 2) * Math.exp(-0.5 * ((k - c[2]) / sigma) ** 2);
    for (let i = 0; i < hs[0]; i++) for (let j = 0; j < hs[1]; j++) for (let k = 0; k < hs[2]; k++) {
      heat[(i * hs[1] + j) * hs[2] + k] = 0.8 * gaussian([7.3, 9.6, 4.2], 1.5, i, j, k) + 0.3 * gaussian([15, 3, 12], 1, i, j, k);
    }
    const found = peak(heat, hs);
    found.index.forEach((value, axis) => assert.ok(Math.abs(value - vectors.peak.index[axis]) < 1e-5, `peak ${axis}`));
    assert.ok(Math.abs(found.height - vectors.peak.height) < 1e-6);
  });

  it('upsamples the outline twice along each axis, edges repeated', () => {
    const us = vectors.upsample.shape as Vec3, field = new Float32Array(us[0] * us[1] * us[2]);
    for (let i = 0; i < us[0]; i++) for (let j = 0; j < us[1]; j++) for (let k = 0; k < us[2]; k++) {
      field[(i * us[1] + j) * us[2] + k] = Math.min(1, Math.max(0, 0.5 + 0.4 * Math.sin(0.9 * i + 0.3) * Math.cos(0.7 * j) - 0.15 * k / 5));
    }
    const out = upsample(field, us, vectors.upsample.affine, 2);
    assert.deepEqual(out.shape, [10, 8, 12]);
    closeAffine(out.affine, vectors.upsample.out_affine);
    vectors.upsample.out.forEach((value, index) => assert.ok(Math.abs(out.field[index] - value) < 1e-6, `upsampled ${index}`));
  });

  it('averages blocks back to the grid the outline was upsampled from', () => {
    // 4 × 2 × 3 holding its flat index: the 2 × 2 × 2 blocks are cells 0, 1, 3, 4, 6, 7, 9, 10 and 12, 13, 15, 16, 18,
    // 19, 21, 22; the third column of k is cut.
    const down = averageDown(Float32Array.from({ length: 24 }, (_, index) => index), [4, 2, 3], [[0, 0, 0.5, 10], [0.4, 0, 0, -3], [0, -0.3, 0, 7], [0, 0, 0, 1]], 2);
    assert.deepEqual(down.shape, [2, 1, 1]);
    assert.deepEqual([...down.field], [5, 17]);
    closeAffine(down.affine, [[0, 0, 1, 10.25], [0.8, 0, 0, -2.8], [0, -0.6, 0, 6.85], [0, 0, 0, 1]]);
    // Upsampled and averaged back, the affine is the one it started from.
    const affine = vectors.upsample.affine, us = vectors.upsample.shape as Vec3, up = upsample(new Float32Array(us[0] * us[1] * us[2]), us, affine, 2);
    closeAffine(averageDown(up.field, up.shape, up.affine, 2).affine, affine);
  });
});
