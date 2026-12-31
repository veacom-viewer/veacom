import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { assertClose } from './support';
import type { Series, Vec3, ViewState, VoiFunction } from '../src/model';
import { getPlaneFrame } from '../src/imaging/geometry';
import { cutAway, cutGrey, sliceCut } from '../src/imaging/sliceCut';
import { windowGrey } from '../src/imaging/viewState';

const series: Series = {
  id: 'cut', uid: '1', studyUid: '2', patientId: 'synthetic', patientName: 'Synthetic phantom', studyDate: '', description: '', modality: 'CT', seriesNumber: 1,
  dimensions: [9, 9, 9], origin: [0, 0, 0], direction: [1, 0, 0, 0, 1, 0, 0, 0, 1], spacing: [1, 1, 2],
  windowCenter: 40, windowWidth: 400, canReconstruct: true, valueUnit: 'HU', suvFactor: null, warnings: [], photometricInterpretation: 'MONOCHROME2',
};
const view: ViewState = { mode: 'mpr', plane: 'axial', slice: 4, windowCenter: 40, windowWidth: 400, zoom: 1, pan: [0, 0], rotation: 0, flipX: false, flipY: false, inverted: false };
const cutOf = (patch: Partial<ViewState> = {}, side: 'behind' | 'front' = 'behind', photometricInterpretation = 'MONOCHROME2') =>
  sliceCut(getPlaneFrame(series, view), { ...view, ...patch }, side, { photometricInterpretation });

describe('3D view cut at a slice', () => {
  it('leaves what lies behind the slice as the pane sees it, mirrored or not', () => {
    const goesOn = (patch: Partial<ViewState>, side: 'behind' | 'front') => Math.sign(cutOf(patch, side).away[2]);
    assert.deepEqual([goesOn({}, 'behind'), goesOn({}, 'front')], [1, -1]);
    for (const mirrored of [{ flipX: true }, { flipY: true }]) assert.deepEqual([goesOn(mirrored, 'behind'), goesOn(mirrored, 'front')], [-1, 1]);
    // Both ways at once is a half turn of the picture, seen from the same side.
    assert.deepEqual([goesOn({ flipX: true, flipY: true }, 'behind'), goesOn({ flipX: true, flipY: true }, 'front')], [1, -1]);
  });

  it('takes away the points off the slice on the other side alone', () => {
    const at = (z: number): Vec3 => [3, 4, z], behind = cutOf(), front = cutOf({}, 'front');
    // The slice lies at 8 mm and the next ones 2 mm from it: a point up to 1 mm off belongs to it.
    assert.deepEqual([4, 6.9, 7, 8, 9, 12].map(z => cutAway(behind, at(z))), [true, true, false, false, false, false]);
    assert.deepEqual([4, 7, 8, 9, 9.1, 12].map(z => cutAway(front, at(z))), [false, false, false, false, true, true]);
  });

  it("draws the pane's greys, for every window curve and for narrow windows", () => {
    // The ray march's own expression: its GLSL reads as JavaScript too.
    const glsl = { exp: Math.exp, clamp: (value: number, low: number, high: number) => Math.min(high, Math.max(low, value)) };
    for (const voiFunction of [undefined, 'LINEAR_EXACT', 'SIGMOID'] as Array<VoiFunction | undefined>) for (const windowWidth of [0.5, 1, 2, 20, 400]) {
      const [center, width, curve, inverted] = cutOf({ voiFunction, windowWidth }).window;
      assert.equal(inverted, 0);
      for (const value of [-400, 30, 39, 39.5, 40, 41, 45, 50, 300]) {
        assertClose(runInNewContext(cutGrey, { ...glsl, value, center, width, curve }), windowGrey(value, 40, windowWidth, voiFunction), 12);
      }
    }
  });

  it('is inverted with the pane, which draws MONOCHROME1 the other way round', () => {
    const inverted = (value: boolean, photometric: string) => cutOf({ inverted: value }, 'behind', photometric).window[3];
    assert.deepEqual([inverted(false, 'MONOCHROME2'), inverted(true, 'MONOCHROME2'), inverted(false, 'MONOCHROME1'), inverted(true, 'MONOCHROME1')], [0, 1, 1, 0]);
  });

  it('says when the pane draws through a palette or a VOI LUT', () => {
    assert.deepEqual([{}, { palette: 'gray' }, { palette: 'hot' }, { voiLut: 0 }].map(patch => cutOf(patch as Partial<ViewState>).plain), [false, false, true, true]);
  });
});
