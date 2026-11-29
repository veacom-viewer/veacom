import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  axisBounds,
  createSoftwareSliceScratch,
  createSoftwareSliceState,
  rasterizeSoftwareSlice2D,
} from '../src/imaging/softwareSlice2D.ts';

function readGray(rgba32: Uint32Array, width: number, x: number, y: number): number {
  const bytes = new Uint8Array(rgba32.buffer, (y * width + x) * 4, 4);
  assert.equal(bytes[0], bytes[1]);
  assert.equal(bytes[1], bytes[2]);
  assert.equal(bytes[3], 255);
  return bytes[0];
}

describe('softwareSlice2D', () => {
  it('computes exact pixel-centre spans in axisBounds for positive, negative, zero, and clipped steps', () => {
    assert.deepEqual(axisBounds(0, 1, 8, 8), [0, 8]);
    assert.deepEqual(axisBounds(-2, 1, 10, 4), [1, 6]);
    assert.deepEqual(axisBounds(5, -1, 10, 4), [1, 6]);
    assert.deepEqual(axisBounds(0, 0, 5, 4), [0, 5]);
    assert.deepEqual(axisBounds(10, 0, 5, 4), [0, 0]);
    assert.deepEqual(axisBounds(10, 1, 5, 4), [0, 0]);
  });

  it('rasterizes 1:1 storedPixels, populates and hits the sample cache, and supports threshold and invert', () => {
    const w = 4, h = 4;
    const rgba32 = new Uint32Array(w * h);
    const state = createSoftwareSliceState(w, h, rgba32);
    const scratch = createSoftwareSliceScratch();
    const pixels = new Uint16Array(16);
    for (let i = 0; i < 16; i++) pixels[i] = i * 4000;

    // 1st draw: storedPixels linear window (no sample cache yet).
    const base = {
      pixels, nx: 4, ny: 4, sourceKey: 's1:0',
      windowCenter: 32000, windowWidth: 64001, invert: false,
      topLeftIndex: [-0.5, -0.5, 0] as [number, number, number],
      indexRight: [1, 0, 0] as [number, number, number],
      indexDown: [0, 1, 0] as [number, number, number],
      storedPixels: true, sampleBudget: 1024,
    };
    const d1 = rasterizeSoftwareSlice2D(state, scratch, base, true);
    assert.deepEqual(d1, { x: 0, y: 0, width: 4, height: 4 });
    assert.equal(state.samples, null);
    assert.equal(readGray(rgba32, w, 0, 0), 0);
    assert.equal(readGray(rgba32, w, 3, 3), 239);

    // 2nd draw with same slice+geometry: threshold mode populates sample cache.
    const d2 = rasterizeSoftwareSlice2D(state, scratch, { ...base, windowCenter: 30000, windowWidth: 1 }, false);
    assert.deepEqual(d2, { x: 0, y: 0, width: 4, height: 4 });
    assert.notEqual(state.samples, null);
    assert.equal(readGray(rgba32, w, 0, 0), 0);
    assert.equal(readGray(rgba32, w, 3, 3), 255);

    // 3rd draw: hits sample cache for linear inverted window.
    rasterizeSoftwareSlice2D(state, scratch, { ...base, windowCenter: 32000, windowWidth: 64001, invert: true }, false);
    assert.equal(readGray(rgba32, w, 0, 0), 255);
    assert.equal(readGray(rgba32, w, 3, 3), 16);

    // 4th draw: hits sample cache for inverted threshold mode.
    rasterizeSoftwareSlice2D(state, scratch, { ...base, windowCenter: 30000, windowWidth: 1, invert: true }, false);
    assert.equal(readGray(rgba32, w, 0, 0), 255);
    assert.equal(readGray(rgba32, w, 3, 3), 0);

    // 2nd draw on a new geometry in non-threshold storedPixels populates sample cache too.
    const moved = { ...base, sourceKey: 's1:1' };
    rasterizeSoftwareSlice2D(state, scratch, moved, false);
    rasterizeSoftwareSlice2D(state, scratch, { ...moved, windowCenter: 20000, windowWidth: 40001 }, false);
    assert.equal(state.hits, 2);
    assert.equal(state.sampleWidth, 4);
  });

  it('rasterizes axis-aligned bilinear, respects sampleBudget, and clears shrunk borders on all four sides', () => {
    const w = 10, h = 10;
    const rgba32 = new Uint32Array(w * h);
    const state = createSoftwareSliceState(w, h, rgba32);
    const scratch = createSoftwareSliceScratch();
    const pixels = new Int16Array([0, 200, 100, 300]);

    // Fill entire 10x10 viewport first.
    const full = {
      pixels, nx: 2, ny: 2, sourceKey: 'b:0',
      windowCenter: 150, windowWidth: 301, invert: false,
      topLeftIndex: [-0.45, -0.45, 0] as [number, number, number],
      indexRight: [0.19, 0, 0] as [number, number, number],
      indexDown: [0, 0.19, 0] as [number, number, number],
      storedPixels: false, sampleBudget: 16, // too small for 10x10x4 = 400 bytes
    };
    rasterizeSoftwareSlice2D(state, scratch, full, true);
    // 2nd hit with budget exceeded must not allocate samples.
    rasterizeSoftwareSlice2D(state, scratch, { ...full, windowCenter: 100, windowWidth: 201 }, false);
    assert.equal(state.samples, null);

    // Shrink image into center box [2..8) x [2..8): all four margins must clear back to black.
    const inset = {
      ...full, sampleBudget: 4096,
      topLeftIndex: [-1.5, -1.5, 0] as [number, number, number],
      indexRight: [0.5, 0, 0] as [number, number, number],
      indexDown: [0, 0.5, 0] as [number, number, number],
    };
    const dirty = rasterizeSoftwareSlice2D(state, scratch, inset, false);
    assert.deepEqual(dirty, { x: 0, y: 0, width: 10, height: 10 });
    assert.equal(readGray(rgba32, w, 0, 0), 0);
    assert.equal(readGray(rgba32, w, 9, 9), 0);
    assert.equal(readGray(rgba32, w, 0, 5), 0);
    assert.equal(readGray(rgba32, w, 9, 5), 0);
    assert.ok(readGray(rgba32, w, 4, 4) > 0);

    // Populate bilinear sample cache on 2nd hit, then test threshold mode on fresh geometry.
    rasterizeSoftwareSlice2D(state, scratch, { ...inset, windowCenter: 120, windowWidth: 251 }, false);
    assert.notEqual(state.samples, null);
    rasterizeSoftwareSlice2D(state, scratch, { ...inset, sourceKey: 'b:thresh', windowCenter: 150, windowWidth: 1 }, false);
    assert.equal(readGray(rgba32, w, 3, 3), 0);
    assert.equal(readGray(rgba32, w, 5, 5), 255);

    // Out-of-plane oz clears the previously drawn box back to black.
    const emptyDirty = rasterizeSoftwareSlice2D(state, scratch, {
      ...inset, sourceKey: 'b:oz', topLeftIndex: [-1.5, -1.5, 2],
    }, false);
    assert.ok(emptyDirty !== null);
    assert.equal(readGray(rgba32, w, 4, 4), 0);
    // Drawing an already empty frame again returns null (nothing changed).
    assert.equal(rasterizeSoftwareSlice2D(state, scratch, {
      ...inset, sourceKey: 'b:oz', topLeftIndex: [-1.5, -1.5, 2],
    }, false), null);
  });

  it('rasterizes rotated frames with both bilinear and storedPixels and caches NaN outside pixels', () => {
    const w = 8, h = 8;
    const rgba32 = new Uint32Array(w * h);
    const state = createSoftwareSliceState(w, h, rgba32);
    const scratch = createSoftwareSliceScratch();
    const pixels = new Uint8Array(16);
    for (let i = 0; i < 16; i++) pixels[i] = i * 16;

    const angle = Math.PI / 6;
    const c = Math.cos(angle) * 0.5, s = Math.sin(angle) * 0.5;
    const rotated = {
      pixels, nx: 4, ny: 4, sourceKey: 'rot:0',
      windowCenter: 128, windowWidth: 256, invert: false,
      topLeftIndex: [1.5 - 4 * c + 4 * s, 1.5 - 4 * s - 4 * c, 0] as [number, number, number],
      indexRight: [c, s, 0] as [number, number, number],
      indexDown: [-s, c, 0] as [number, number, number],
      storedPixels: false, sampleBudget: 4096,
    };
    // 1st draw: rotated bilinear; corners lie outside the 4x4 image and must be black.
    rasterizeSoftwareSlice2D(state, scratch, rotated, true);
    assert.equal(readGray(rgba32, w, 0, 0), 0);
    assert.ok(readGray(rgba32, w, 4, 4) > 0);

    // 2nd draw: populates rotated sample cache (with NaN for outside pixels).
    rasterizeSoftwareSlice2D(state, scratch, { ...rotated, windowCenter: 100, windowWidth: 200 }, false);
    assert.notEqual(state.samples, null);
    assert.ok(Number.isNaN(state.samples![0]));

    // 3rd draw: hits sample cache for linear and threshold modes, keeping NaN pixels black.
    rasterizeSoftwareSlice2D(state, scratch, { ...rotated, windowCenter: 140, windowWidth: 220 }, false);
    assert.equal(readGray(rgba32, w, 0, 0), 0);
    rasterizeSoftwareSlice2D(state, scratch, { ...rotated, windowCenter: 120, windowWidth: 1 }, false);
    assert.equal(readGray(rgba32, w, 0, 0), 0);

    // Rotated 90 deg with storedPixels and threshold mode.
    const rot90 = {
      pixels, nx: 4, ny: 4, sourceKey: 'rot:90',
      windowCenter: 120, windowWidth: 1, invert: false,
      topLeftIndex: [-0.5, 3.5, 0] as [number, number, number],
      indexRight: [0, -1, 0] as [number, number, number],
      indexDown: [1, 0, 0] as [number, number, number],
      storedPixels: true, sampleBudget: 4096,
    };
    rasterizeSoftwareSlice2D(state, scratch, rot90, false);
    assert.equal(readGray(rgba32, w, 0, 0), 255); // pixel (0, 3) = 12 * 16 = 192 > 119.5
    assert.equal(readGray(rgba32, w, 3, 0), 0); // pixel (0, 0) = 0 <= 119.5
  });

  it('matches Float32 sample cache precision on direct bilinear threshold draws', () => {
    const rgba32 = new Uint32Array(1);
    const state = createSoftwareSliceState(1, 1, rgba32);
    const scratch = createSoftwareSliceScratch();
    const pixels = new Uint16Array([0, 65535, 0, 65535]);
    const params = {
      pixels, nx: 2, ny: 2, sourceKey: 'prec:axis',
      windowCenter: 6554, windowWidth: 1, invert: false,
      topLeftIndex: [0, 0, 0] as [number, number, number],
      indexRight: [0.2, 0, 0] as [number, number, number],
      indexDown: [0, 0.2, 0] as [number, number, number],
      storedPixels: false, sampleBudget: 4,
    };
    rasterizeSoftwareSlice2D(state, scratch, params, true);
    const draw1 = readGray(rgba32, 1, 0, 0);
    rasterizeSoftwareSlice2D(state, scratch, params, false);
    const draw2 = readGray(rgba32, 1, 0, 0);
    assert.notEqual(state.samples, null);
    rasterizeSoftwareSlice2D(state, scratch, params, false);
    const draw3 = readGray(rgba32, 1, 0, 0);
    assert.equal(draw1, draw3);
    assert.equal(draw2, draw3);

    // Same boundary consistency on the rotated bilinear branch.
    const rotated = {
      ...params,
      sourceKey: 'prec:rot',
      indexRight: [0.2, 1e-3, 0] as [number, number, number],
      indexDown: [0, 0.2, 0] as [number, number, number],
    };
    rasterizeSoftwareSlice2D(state, scratch, rotated, false);
    const rot1 = readGray(rgba32, 1, 0, 0);
    rasterizeSoftwareSlice2D(state, scratch, rotated, false);
    const rot2 = readGray(rgba32, 1, 0, 0);
    rasterizeSoftwareSlice2D(state, scratch, rotated, false);
    const rot3 = readGray(rgba32, 1, 0, 0);
    assert.equal(rot1, rot3);
    assert.equal(rot2, rot3);
  });
});
