import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { assertClose, assertFields } from './support';
import type { Series, ViewState, Volume } from '../src/model';
import { patchView, renderedView, resolveView, voiGrey, windowGrey } from '../src/imaging/viewState';

const series: Series = {
  id: 'source', uid: 'source', studyUid: 'study', patientId: '', patientName: '', studyDate: '', description: '', modality: 'MR', seriesNumber: 1,
  dimensions: [2, 2, 3], origin: [0, 0, 0], direction: [1, 0, 0, 0, 1, 0, 0, 0, 1], spacing: [1, 1, 2],
  windowCenter: 100, windowWidth: 200, canReconstruct: true, valueUnit: '', suvFactor: null, warnings: [], photometricInterpretation: 'MONOCHROME2',
  frameMetadata: [0, 1, 2].map(index => ({ origin: [0, index, index * 2], direction: [1, 0, 0, 0, 1, 0, 0, 0, 1], spacing: [1, 1, 2],
    windowCenter: 100 + index * 100, windowWidth: 40 + index * 20 })),
};
const volume: Volume = { series, data: new Int16Array(12) };
const initial: ViewState = { mode: 'source', windowMode: 'dicom', plane: 'axial', slice: 0, windowCenter: 100, windowWidth: 40,
  zoom: 1, pan: [0, 0], rotation: 0, flipX: false, flipY: false, inverted: false };

describe('acquired-frame window state', () => {
  it('uses each acquired frame window while paging', () => {
    assertFields(patchView(volume, initial, { slice: 2 }), { mode: 'source', slice: 2, windowCenter: 300, windowWidth: 80, windowMode: 'dicom' });
  });
  it('keeps manual window adjustments across source frames', () => {
    const manual = patchView(volume, initial, { windowCenter: 75, windowWidth: 90 });
    assertFields(patchView(volume, manual, { slice: 2 }), { windowCenter: 75, windowWidth: 90, windowMode: 'manual' });
    assertFields(patchView(volume, { ...manual, slice: 2 }, { windowMode: 'dicom' }), { windowCenter: 300, windowWidth: 80, windowMode: 'dicom' });
  });
  it('keeps a requested MIP turn while displaying the acquired preview frame', () => {
    const preview = { ...volume, data: new Int16Array(4), sourceFrameIndex: 1 };
    const mip: ViewState = { ...initial, mode: 'mpr', plane: 'coronal', projection: 'mip', slice: 0 };
    const paged = patchView(preview, mip, { slice: 7 });
    assertFields(paged, { mode: 'mpr', plane: 'coronal', slice: 7, projection: 'mip' });
    assertFields(renderedView(preview, paged), { mode: 'source', plane: 'axial', slice: 1 });
    assertFields(renderedView(volume, paged), { mode: 'mpr', plane: 'coronal', slice: 7, projection: 'mip' });
  });
  it('normalizes source frame indices without converting irregular acquisitions into MPR', () => {
    const irregular = { ...volume, series: { ...series, canReconstruct: false } };
    assertFields(resolveView(irregular, { ...initial, mode: 'mpr', plane: 'coronal', slice: 200, oblique: [20, 30] }), { mode: 'source', plane: 'axial', slice: 2, oblique: undefined });
  });
  it('keeps requested and displayed partial frame windows separate', () => {
    const partial = { ...volume, sourceFrameIndex: 0, data: new Int16Array(4) };
    const requested = patchView(partial, initial, { slice: 2 });
    assertFields(requested, { slice: 2, windowCenter: 300, windowWidth: 80 });
    assertFields(renderedView(partial, requested), { slice: 0, windowCenter: 100, windowWidth: 40 });
    assert.equal(requested.slice, 2);
    assertFields(resolveView(partial, { ...requested, mode: 'mpr', plane: 'coronal', slice: 99 }), { mode: 'source', plane: 'axial', slice: 2 });
  });
  it('keeps the current contrast when entering MPR and resumes frame defaults on return', () => {
    const source = patchView(volume, initial, { slice: 2 });
    const mpr = patchView(volume, source, { mode: 'mpr', plane: 'coronal', slice: 1 });
    assertFields(mpr, { windowCenter: 300, windowWidth: 80, windowMode: 'dicom' });
    assertFields(patchView(volume, mpr, { mode: 'source', slice: 1 }), { windowCenter: 200, windowWidth: 60 });
  });
  it('retains legacy explicitly supplied MPR windows and avoids unchanged-state allocations', () => {
    const legacy = { ...initial, mode: undefined, windowMode: undefined, plane: 'coronal' as const, slice: 7 };
    assert.equal(resolveView(volume, legacy), legacy);
    assert.equal(resolveView(volume, initial), initial);
  });
  it('falls back to the series window when a frame has invalid defaults', () => {
    const invalid = { ...volume, series: { ...series, frameMetadata: [{ ...series.frameMetadata![0], windowCenter: NaN, windowWidth: 0 }] } };
    assertFields(resolveView(invalid, initial), { windowCenter: 100, windowWidth: 200 });
  });
});

describe('VOI LUT display', () => {
  const lut = { first: 10, bits: 8, data: [0, 51, 255] };
  const frames = [0, 1, 2].map(index => ({ origin: [0, 0, index * 2], direction: [1, 0, 0, 0, 1, 0, 0, 0, 1], spacing: [1, 1, 2] }));
  const lutSeries: Series = { ...series, windowCenter: 11.5, windowWidth: 3, voiLuts: [lut],
    frameMetadata: [{ ...frames[0], voiLut: 0 }, { ...frames[1], windowCenter: 40, windowWidth: 80 }, { ...frames[2], voiLut: 0 }] as Series['frameMetadata'] };
  const lutVolume: Volume = { series: lutSeries, data: new Int16Array(12) };

  it('maps values to the nearest entry over the output range, clamped at both ends', () => {
    assert.deepEqual([5, 10, 10.6, 12, 99].map(value => voiGrey(lut, value)), [0, 0, 0.2, 1, 1]);
  });
  it('shows a frame without a window with its VOI LUT in DICOM mode, starting manual changes from its range', () => {
    assertFields(resolveView(lutVolume, initial), { voiLut: 0, windowCenter: 11.5, windowWidth: 3 });
    assertFields(patchView(lutVolume, initial, { slice: 1 }), { windowCenter: 40, windowWidth: 80 });
    assert.equal(patchView(lutVolume, initial, { slice: 1 }).voiLut, undefined);
    assertFields(patchView(lutVolume, initial, { slice: 2 }), { voiLut: 0 });
    const manual = patchView(lutVolume, resolveView(lutVolume, initial), { windowWidth: 9 });
    assertFields(manual, { windowMode: 'manual', windowCenter: 11.5, windowWidth: 9 });
    assert.equal(manual.voiLut, undefined);
    assertFields(patchView(lutVolume, manual, { windowMode: 'dicom' }), { voiLut: 0 });
  });
  it('never applies a VOI LUT to reconstructed planes', () => {
    assert.equal(resolveView(lutVolume, { ...initial, mode: 'mpr', plane: 'coronal' }).voiLut, undefined);
  });
});

describe('window curves (VOI LUT Function)', () => {
  it('follow PS3.3 C.11.2.1.2–3: LINEAR, LINEAR_EXACT and SIGMOID', () => {
    // LINEAR keeps the renderer's established half-unit offsets.
    const linear = [-0.5, 100, 199.5].map(value => windowGrey(value, 100, 201));
    [0, 0.5025, 1].forEach((expected, index) => assertClose(linear[index], expected, 10));
    assert.deepEqual([0, 49.5, 100, 150.5, 200].map(value => windowGrey(value, 100, 101, 'LINEAR_EXACT')), [0, 0, 0.5, 1, 1]);
    assert.equal(windowGrey(100, 100, 400, 'SIGMOID'), 0.5);
    assertClose(windowGrey(200, 100, 400, 'SIGMOID'), 1 / (1 + Math.exp(-1)), 12);
    assertClose(windowGrey(-1e6, 100, 400, 'SIGMOID'), 0, 12);
  });

  it('retains subunit widths for stored and manual exact and sigmoid windows', () => {
    for (const curve of ['LINEAR_EXACT', 'SIGMOID'] as const) {
      const narrow = { ...volume, series: { ...series, frameMetadata: series.frameMetadata!.map(frame => ({
        ...frame, windowCenter: 0.5, windowWidth: 0.125, voiFunction: curve,
      })) } };
      const stored = resolveView(narrow, initial);
      assertFields(stored, { windowWidth: 0.125, windowCenter: 0.5, voiFunction: curve });
      const calibrated = patchView(narrow, stored, { windowMode: 'manual', sharedWindow: true, windowCenter: 3, windowWidth: 6 });
      assert.equal(calibrated.voiFunction, undefined);
      const restored = patchView(narrow, calibrated, { windowMode: 'dicom' });
      assert.equal(restored.voiFunction, curve);
      assert.equal(patchView(narrow, restored, { windowWidth: 0.25 }).voiFunction, curve);
      assertFields(patchView(narrow, stored, { windowWidth: 0.005 }), { windowWidth: 0.005, windowMode: 'manual', voiFunction: curve });
    }
    assert.equal(windowGrey(0.46875, 0.5, 0.125, 'LINEAR_EXACT'), 0.25);
    assertClose(windowGrey(0.46875, 0.5, 0.125, 'SIGMOID'), 1 / (1 + Math.E), 12);
    assert.equal(windowGrey(0, 0.5, 1), 0);
  });

  const curved: Series = { ...series, frameMetadata: series.frameMetadata!.map((frame, index) => index === 2 ? frame : { ...frame, voiFunction: 'SIGMOID' as const }) };
  const curvedVolume: Volume = { series: curved, data: new Int16Array(12) };
  it('shape the displayed frame\'s window, manual changes included, and never reconstructed planes', () => {
    assertFields(resolveView(curvedVolume, initial), { voiFunction: 'SIGMOID', windowCenter: 100, windowWidth: 40 });
    const manual = patchView(curvedVolume, resolveView(curvedVolume, initial), { windowWidth: 90 });
    assertFields(manual, { windowMode: 'manual', windowWidth: 90, voiFunction: 'SIGMOID' });
    assert.equal(patchView(curvedVolume, manual, { slice: 2 }).voiFunction, undefined);
    assert.equal(resolveView(curvedVolume, { ...initial, mode: 'mpr', plane: 'coronal' }).voiFunction, undefined);
  });

  it('inherits series-level voiFunction and subunit width when a frame has no per-frame window', () => {
    const inherited: Series = {
      ...series,
      windowCenter: 0.5,
      windowWidth: 0.25,
      voiFunction: 'LINEAR_EXACT',
      frameMetadata: [
        { origin: [0, 0, 0], direction: [1, 0, 0, 0, 1, 0, 0, 0, 1], spacing: [1, 1, 2], windowCenter: 0.5, windowWidth: 0.25, voiFunction: 'LINEAR_EXACT' },
        { origin: [0, 0, 2], direction: [1, 0, 0, 0, 1, 0, 0, 0, 1], spacing: [1, 1, 2] },
        { origin: [0, 0, 4], direction: [1, 0, 0, 0, 1, 0, 0, 0, 1], spacing: [1, 1, 2], windowCenter: 100, windowWidth: 200 },
      ],
    };
    const inheritedVolume: Volume = { series: inherited, data: new Int16Array(12) };
    // Frame 1 has no per-frame window: falls back to series window and keeps series voiFunction + subunit width.
    assertFields(resolveView(inheritedVolume, { ...initial, slice: 1 }), { windowCenter: 0.5, windowWidth: 0.25, voiFunction: 'LINEAR_EXACT' });
    // Frame 2 defines its own LINEAR window without voiFunction: does not inherit the series curve.
    assertFields(resolveView(inheritedVolume, { ...initial, slice: 2 }), { windowCenter: 100, windowWidth: 200 });
    assert.equal(resolveView(inheritedVolume, { ...initial, slice: 2 }).voiFunction, undefined);
  });
});

describe('a window measured on small values', () => {
  const exact = { windowCenter: 0.0015, windowWidth: 0.002, voiFunction: 'LINEAR_EXACT' as const };
  const bare = series.frameMetadata!.map(({ windowCenter: _center, windowWidth: _width, ...frame }) => frame);
  const map: Volume = { series: { ...series, ...exact, windowFromPixels: true, frameMetadata: bare }, data: new Float32Array(12) };
  const opened: ViewState = { ...initial, windowCenter: exact.windowCenter, windowWidth: exact.windowWidth };
  const coronal = { mode: 'mpr' as const, plane: 'coronal' as const, slice: 1 };

  it('stays exact on frames and planes, opened and changed by hand', () => {
    for (const start of [resolveView(map, opened), patchView(map, opened, coronal)]) {
      assertFields(start, { ...exact, exactWindow: true });
      const dragged = patchView(map, start, { windowWidth: 0.0004, windowCenter: 0.001 });
      assertFields(dragged, { windowMode: 'manual', windowWidth: 0.0004, windowCenter: 0.001, voiFunction: 'LINEAR_EXACT' });
      assertFields(patchView(map, dragged, coronal), { windowWidth: 0.0004, voiFunction: 'LINEAR_EXACT' });
      assertFields(patchView(map, dragged, { mode: 'source', plane: 'axial', slice: 2 }), { windowWidth: 0.0004, voiFunction: 'LINEAR_EXACT' });
      assertFields(patchView(map, dragged, { windowMode: 'dicom', windowCenter: exact.windowCenter, windowWidth: exact.windowWidth }), exact);
    }
    const settled = resolveView(map, opened);
    assert.equal(resolveView(map, settled), settled);
  });
  it('is exact where the reader measures it, whatever window the series states, until it is reset', () => {
    // The file states 100/200; the reader asks for the automatic window of a frame and of a plane.
    for (const start of [initial, patchView(volume, initial, coronal)]) {
      const measured = patchView(volume, start, { windowCenter: 0.0015, windowWidth: 0.002, exactWindow: true });
      assertFields(measured, { ...exact, windowMode: 'manual' });
      assertFields(patchView(volume, measured, { windowWidth: 0.001 }), { windowWidth: 0.001, voiFunction: 'LINEAR_EXACT' });
      const reset = patchView(volume, measured, { windowMode: 'dicom', windowCenter: 100, windowWidth: 40 });
      assertFields(reset, { windowCenter: 100, windowWidth: 40, voiFunction: undefined, exactWindow: undefined });
    }
  });
  it('gives way to a calibrated range, which is linear, and comes back over one', () => {
    const calibrated = patchView(map, resolveView(map, opened), { windowMode: 'manual', sharedWindow: true, exactWindow: false, windowCenter: 3, windowWidth: 6 });
    assertFields(calibrated, { windowWidth: 6, voiFunction: undefined });
    assertFields(patchView(map, calibrated, coronal), { windowWidth: 6, voiFunction: undefined });
    assertFields(patchView(map, calibrated, { windowCenter: 0.0015, windowWidth: 0.002, exactWindow: true }), exact);
  });
  it('is drawn on planes too where the file states it for small values', () => {
    const stated: Volume = { ...map, series: { ...map.series, windowFromPixels: undefined, frameMetadata: bare.map(frame => ({ ...frame, ...exact })) } };
    assertFields(patchView(stated, resolveView(stated, opened), coronal), exact);
    // A map from 0 to 3: LINEAR would leave its upper third white. Whole numbers and wide windows are linear on planes.
    const states = (windowWidth: number, pixelType: Series['pixelType']): Volume => ({ ...stated, series: { ...stated.series, windowWidth, pixelType } });
    const onPlane = (windowWidth: number, pixelType: Series['pixelType']) => patchView(states(windowWidth, pixelType), { ...opened, windowWidth }, coronal).voiFunction;
    assert.deepEqual([onPlane(3, 'float32'), onPlane(3, 'int16'), onPlane(400, 'float32')], ['LINEAR_EXACT', undefined, undefined]);
    const dragged = patchView(states(3, 'float32'), { ...opened, voiFunction: 'LINEAR_EXACT' }, { windowCenter: 0.3, windowWidth: 0.4 });
    assertFields(patchView(states(3, 'float32'), dragged, coronal), { windowWidth: 0.4, voiFunction: 'LINEAR_EXACT' });
  });
});
