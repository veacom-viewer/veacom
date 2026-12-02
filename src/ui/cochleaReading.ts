// What the checklist's cochlea rows give on one side (research): A and B as their calipers measured them and, when the
// two lie in one cochlear view, the lengths and insertion angles estimated from them (src/imaging/cochlea.ts).
import { cochleaEstimate, pairCochlea, type CochleaCaution, type CochleaEstimate } from '../imaging/cochlea';
import type { Notes, SliceNote } from './preopChecklist';

export interface CochleaReading {
  /** A and B in mm, where measured. */
  a?: number; b?: number;
  /** Why there is no estimate: A or B not measured yet, B not on A's plane, or sizes no electrode path fits in. */
  why?: 'measure' | 'plane' | 'size';
  /** When they lie on one plane: the angle between A and B (0° to 90°), and what limits the estimate (B far from right
   * angles to A, or the two not crossing). */
  pair?: { angle: number; cautions: CochleaCaution[] };
  estimate?: CochleaEstimate;
}

/** A side's measurement on a cochlea row: its series, size and line, or nothing when unmeasured or unavailable. */
function measured(note: SliceNote | undefined) {
  const caliper = note?.caliper, result = caliper?.result;
  return note && caliper && result && 'reading' in result && result.reading.kind === 'cochlea' && caliper.points.length === 2
    ? { seriesId: note.seriesId, size: result.reading.size, line: { points: [caliper.points[0], caliper.points[1]] as const, normal: caliper.normal } } : null;
}

/** The cochlea reading of one side from the checklist's notes. */
export function cochleaReading(notes: Notes, side: 'right' | 'left'): CochleaReading {
  const a = measured(notes['cochlea-a']?.[side]), b = measured(notes['cochlea-b']?.[side]);
  const sizes = { ...(a ? { a: a.size } : {}), ...(b ? { b: b.size } : {}) };
  if (!a || !b) return { ...sizes, why: 'measure' };
  // Separate acquisitions can have distinct patient coordinate spaces, so A and B must come from the same series.
  if (a.seriesId !== b.seriesId) return { ...sizes, why: 'plane' };
  const pair = pairCochlea(a.line, b.line);
  if ('unavailable' in pair) return { ...sizes, why: 'plane' };
  const estimate = cochleaEstimate(a.size, b.size);
  if ('unavailable' in estimate) return { ...sizes, why: 'size', pair };
  return { ...sizes, pair, estimate };
}
