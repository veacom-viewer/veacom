import type { Series, Vec3, ViewState } from '../model';
import type { PlaneFrame } from './geometry';
import { displayWindowWidth } from './viewState';

/** Where a slice lies: its middle, the way it faces and how far the next one is. */
export type SlicePlane = Pick<PlaneFrame, 'center' | 'normal' | 'step'>;
/** The half of space from a plane on, in patient mm: a point of the plane, and the unit direction in which the half goes on. */
export interface HalfSpace { point: Vec3; away: Vec3 }
/** The 3D view cut at a slice: the half that shows, and how the slice itself is drawn on the cut. */
export interface SliceCut extends HalfSpace {
  /** The distance to the next slice in mm. A point within half of it belongs to this one. */
  step: number;
  /** The pane's window, as `cutGrey` reads it: centre, width, curve (0 LINEAR, 1 LINEAR_EXACT, 2 SIGMOID) and
   * 1 when inverted. */
  window: [number, number, number, number];
  /** The pane draws through a palette or a VOI LUT, which the cut does not. */
  plain: boolean;
}

/** `windowGrey` (viewState.ts) for the ray march, as a GLSL expression of floats: value, center, width and curve. */
export const cutGrey = `curve > 1.5 ? 1.0 / (1.0 + exp(-4.0 * (value - center) / width))
    : curve > 0.5 ? clamp((value - center) / width + 0.5, 0.0, 1.0)
    : width <= 1.0 ? (value > center - 0.5 ? 1.0 : 0.0) : clamp((value - (center - 0.5)) / (width - 1.0) + 0.5, 0.0, 1.0)`;

/** The view cut at a slice, in the greys of the pane that shows it: what lies behind the slice as the pane sees it stays,
 * or what lies in front of it. A pane mirrored one way sees the slice from its other side. */
export function sliceCut({ center, normal, step }: SlicePlane, view: ViewState, side: 'behind' | 'front', { photometricInterpretation }: Pick<Series, 'photometricInterpretation'>): SliceCut {
  const along = (side === 'behind') === (view.flipX === view.flipY);
  const inverted = view.inverted !== (photometricInterpretation.toUpperCase() === 'MONOCHROME1');
  return {
    point: center, away: along ? normal : normal.map(value => -value) as Vec3, step,
    window: [view.windowCenter, displayWindowWidth(view.windowWidth, view.voiFunction), view.voiFunction === 'SIGMOID' ? 2 : view.voiFunction === 'LINEAR_EXACT' ? 1 : 0, Number(inverted)],
    plain: view.voiLut !== undefined || (view.palette ?? 'gray') !== 'gray',
  };
}

/** Whether the cut takes a point out of view. One on the slice stays, also where it was rounded to that slice. */
export function cutAway({ point, away, step }: SliceCut, place: Vec3): boolean {
  return away.reduce((sum, value, axis) => sum + value * (place[axis] - point[axis]), 0) < -step / 2 - 1e-6;
}
