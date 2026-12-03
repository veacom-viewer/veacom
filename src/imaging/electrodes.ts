// Where each contact of a maker's electrode array lands, as an angle from the round window, from the cochlea's A and B
// (research, not for clinical use). A port of cochlea-autoresearch fit/fit.py, whose rules, range and depth scenarios
// are fixed in its FIT_PROTOCOL.md; tests/electrodes.test.ts checks it against fit.py's own vectors.
//
// The arrays come from electrode-arrays.json, shipped unchanged from the research repository so that every value keeps
// its source: each fact is { value, unit, status (stated, derived or empty) } with, for a stated one, the document, the
// page, the day it was read and a short quote. Model: Schurzig et al. 2018 (OTO Open, PMC6348517), Equations 1 and 4
// to 7, as in cochlea.ts.
import table from './electrode-arrays.json';
import { ANGLE_ERROR_DEGREES, angleAtLength, basalTurnLength, FIT_MAX_DEGREES } from './cochlea';

/** Equations 3 to 5: a lateral-wall array runs this far inside the lateral wall, "the average radius of a MED-EL FLEX
 * electrode" (after Alexiades). The published and validated offset: an array's own radius is shown beside the
 * estimate as `radiusChange`, never in its place. */
export const OFFSET_MM = 0.35;
/** The formula's error at the most apical contact: mean absolute deviation 27° (47 patients, depth known, A and B by
 * hand), as a normal-equivalent standard deviation, MAD × √(π/2). */
export const FORMULA_SD_DEG = ANGLE_ERROR_DEGREES * Math.sqrt(Math.PI / 2);
/** A range is ± 1.645 standard deviations: the central 90% if the errors were normal. Not a calibrated interval. */
export const Z_RANGE = 1.645;

/** Where A and B came from, and how far they spread, as standard deviations from the statistic each source states. */
export const INPUTS = {
  /** A and B drawn by a reader: four specialists' mean absolute difference on A, 0.90 mm (Iyaniwura 2017, PMID
   * 28383464); B not measured, so the range is a lower bound. */
  hand: { sdA: 0.9 * Math.sqrt(Math.PI) / 2, sdB: 0, complete: false },
  /** A and B from the research model: mean absolute error 0.246 and 0.109 mm on 15 cadaver ears it never saw. */
  model: { sdA: 0.246 * Math.sqrt(Math.PI / 2), sdB: 0.109 * Math.sqrt(Math.PI / 2), complete: true },
} as const;
export type Inputs = keyof typeof INPUTS;

/** One fact of the table. */
interface Fact<T> { value: T | null; status: string; source?: string; inputs?: readonly string[] }
interface Marker { label: string; distance_from_tip_mm: number | null; is_full?: boolean }
/** An array as the table describes it: the facts the estimate reads (fit.py's field names). */
export interface ElectrodeArray {
  id: string; maker: string; name: string;
  estimate: { available: boolean; mode: string; reason?: string };
  validated_with_formula?: boolean;
  anchor_status?: string;
  tip_to_marker_mm?: Fact<number>;
  n_channels?: Fact<number>;
  contact_spacing_mm?: Fact<number | readonly number[]>;
  tip_to_apical_contact_mm?: Fact<number>;
  marker_to_basal_contact_mm?: Fact<number>;
  markers?: Fact<readonly Marker[]>;
  contacts_from_tip_mm?: Fact<readonly number[]>;
  bracket_from_tip_mm?: Fact<Readonly<Record<string, readonly number[]>>>;
  maker_numbers_apical_first?: Fact<readonly number[]>;
  last_contact_from_tip_mm?: Fact<number>;
  radius_tip_mm?: Fact<number>;
  radius_base_mm?: Fact<number>;
  alternative_readings?: Readonly<Record<string, { shift_mm?: number; first_from_tip_mm?: number; spacing_mm?: number }>>;
}
interface ArrayTable { sources: Readonly<Partial<Record<string, { title: string }>>>; arrays: readonly ElectrodeArray[] }
/** The table as shipped. */
export const ARRAY_TABLE: ArrayTable = table;

/** The array of `id`, or undefined. */
export const arrayById = (id: string): ElectrodeArray | undefined => ARRAY_TABLE.arrays.find(item => item.id === id);

/** Equation 4: the basal turn of a path `offset` mm inside the lateral wall, mm; null when A and B cannot hold it. */
export function electrodeTurnLength(a: number, b: number, offset = OFFSET_MM): number | null {
  if (![a, b, offset].every(Number.isFinite)) return null;
  const ia = a - 2 * offset, ib = b - 2 * offset;
  if (!(ia > 0 && ib > 0)) return null;
  const turn = basalTurnLength(ia, ib);
  return turn > 0 ? turn : null;
}

/** Where a length along the path ends: before the fit's start (3.7% of the turn at 0°, about 0.8 mm), an estimate, or
 * past the fitted 900°. */
type PointStatus = 'estimate' | 'beyond_fit' | 'before_fit_start' | 'outside';
function angleAt(turn: number, length: number): { status: PointStatus; degrees: number | null } {
  const reach = angleAtLength(turn, length);
  if ('unavailable' in reach) return { status: 'before_fit_start', degrees: null };
  return { status: reach.beyond ? 'beyond_fit' : 'estimate', degrees: reach.degrees };
}

/** The range of one angle (FIT_PROTOCOL.md section 4): the formula's error and the input spread, combined in quadrature
 * on each side. `lowClamped`: the low end fell below 0° and reads 0°; `highBeyondFit`: the high end passes 900°. */
export interface AngleRange { low: number; high: number; lowClamped: boolean; highBeyondFit: boolean; inputUp: number; inputDown: number }

/** The angle used to build a range: the estimate, or 0° where the shifted path puts it before the fit's start. */
function angleForRange(turn: number | null, length: number): number | null {
  if (turn === null) return null;
  return angleAt(turn, length).degrees ?? 0;
}

/** The range of the angle `length` mm along the path, A and B shifted by the inputs' spread with the depth held. */
function angleRange(a: number, b: number, length: number, inputs: Inputs, offset = OFFSET_MM): AngleRange | null {
  const turn = electrodeTurnLength(a, b, offset);
  if (turn === null) return null;
  const theta = angleAt(turn, length).degrees;
  if (theta === null) return null;
  const spread = INPUTS[inputs];
  const up = angleForRange(electrodeTurnLength(a - spread.sdA, b - spread.sdB, offset), length);
  const down = angleForRange(electrodeTurnLength(a + spread.sdA, b + spread.sdB, offset), length);
  if (up === null || down === null) return null;
  const inputUp = Math.max(0, up - theta), inputDown = Math.max(0, theta - down);
  const low = theta - Z_RANGE * Math.hypot(FORMULA_SD_DEG, inputDown), high = theta + Z_RANGE * Math.hypot(FORMULA_SD_DEG, inputUp);
  return { low: Math.max(0, low), high, lowClamped: low < 0, highBeyondFit: high > FIT_MAX_DEGREES, inputUp, inputDown };
}

/** Anchored arrays: each channel's centre from the tip, mm, the most apical first; else null. */
const contactPositions = (array: ElectrodeArray): readonly number[] | null => { const value = array.contacts_from_tip_mm?.value; return value?.length ? value : null; };
/** Bracketed arrays: the two extreme placements the public facts allow, each like contactPositions; else null. */
const bracketPositions = (array: ElectrodeArray): Readonly<Record<string, readonly number[]>> | null => { const value = array.bracket_from_tip_mm?.value; return value && Object.keys(value).length ? value : null; };

/** How deep the tip lies past the centre of the round window in each named scenario, mm (FIT_PROTOCOL.md section 5):
 * `full` (tip to the marker), `marker:<label>` for each further marker, and `out_k`, the round window midway between
 * the k-th and (k+1)-th most basal contacts, left out where it would be deeper than `full`. In this order. */
export function scenarioDepths(array: ElectrodeArray): Array<[string, number]> {
  const depths: Array<[string, number]> = [];
  const full = array.tip_to_marker_mm?.value ?? null;
  if (full !== null) depths.push(['full', full]);
  for (const marker of array.markers?.value ?? []) {
    if (marker.distance_from_tip_mm !== null && marker.label && !marker.is_full) depths.push([`marker:${marker.label}`, marker.distance_from_tip_mm]);
  }
  // With the round window between two contacts, a contact's depth needs only the spacing, not the tip offset, so a
  // bracketed array has these too; either placement gives the same contacts.
  const positions = contactPositions(array) ?? bracketPositions(array)?.first_at_tip;
  if (positions) {
    const count = positions.length;
    for (const k of [1, 2, 3]) {
      if (count - k - 1 < 0) break;
      const depth = (positions[count - k - 1] + positions[count - k]) / 2;
      if (full !== null && depth > full + 1e-9) continue;
      depths.push([`out_${k}`, depth]);
    }
  }
  return depths;
}

/** One point of the array (a contact, the tip): its path from the round window, where it ends, the range of its angle,
 * and how far the angle moves with the array's own tip and base radius in place of 0.35 mm. */
export interface ArrayPoint {
  fromTipMm: number; pathMm: number; status: PointStatus; degrees: number | null; range: AngleRange | null;
  radiusChange: { tip?: number | null; base?: number | null } | null;
}
export interface Contact extends ArrayPoint {
  /** 1 is the most apical. */
  fromApex: number;
  /** The maker's own number for the contact, where the table has it. */
  makerNumber: number | null;
}

function arrayPoint(a: number, b: number, turn: number, depth: number, fromTip: number, inputs: Inputs, radii: ReadonlyArray<['tip' | 'base', number]>): ArrayPoint {
  const pathMm = depth - fromTip;
  if (pathMm < 0) return { fromTipMm: fromTip, pathMm, status: 'outside', degrees: null, range: null, radiusChange: null };
  const here = angleAt(turn, pathMm);
  const range = here.degrees === null ? null : angleRange(a, b, pathMm, inputs);
  let radiusChange: ArrayPoint['radiusChange'] = null;
  if (here.degrees !== null && radii.length) {
    radiusChange = {};
    for (const [key, radius] of radii) {
      const other = electrodeTurnLength(a, b, radius), moved = other === null ? null : angleAt(other, pathMm).degrees;
      radiusChange[key] = moved === null ? null : moved - here.degrees;
    }
  }
  return { fromTipMm: fromTip, pathMm, status: here.status, degrees: here.degrees, range, radiusChange };
}

type ContactCaution = 'research_only' | 'range_shared_by_all_contacts' | 'borrowed_formula' | 'anchor_not_from_maker'
  | 'tip_unplaced' | 'bracket_tip_offset_not_public' | 'contact_positions_not_public' | 'input_range_A_only' | 'beyond_fit';
export type ContactResult =
  | { status: 'no_estimate'; array: ElectrodeArray; reason: string; scenario?: string }
  | {
    status: 'ok'; array: ElectrodeArray; mode: 'anchored' | 'bracket' | 'tip_only'; scenario: string; depthMm: number;
    btl: number; btlI: number;
    /** Where the tip lands; null for a bracketed array with contacts outside, whose tip offset is not public. */
    tip: ArrayPoint | null;
    /** Anchored arrays, and bracketed ones with contacts outside: one per channel, the most apical first. */
    contacts?: Contact[];
    /** Bracketed arrays to a marker: the two extreme placements (`first_at_tip`, `last_at_marker`). */
    placements?: Partial<Record<string, Contact[]>>;
    /** Tip-only arrays: the stated points besides the tip (the last contact). */
    points?: ArrayPoint[];
    /** Other readings of the maker's figures, as the change of each contact's angle (AB HiFocus SlimJ). */
    readingChanges?: Record<string, Array<number | null>>;
    cautions: ContactCaution[];
  };

/** Where an array's contacts land, as angles from the round window, with ranges (FIT_PROTOCOL.md sections 1 to 5), for
 * the tip `depth` past the round window: a scenario of scenarioDepths, or mm. */
export function contactAngles(a: number, b: number, array: ElectrodeArray, depth: string | number = 'full', inputs: Inputs = 'model'): ContactResult {
  if (!array.estimate.available) return { status: 'no_estimate', array, reason: array.estimate.reason ?? 'no estimate for this array' };
  const btlI = electrodeTurnLength(a, b);
  if (btlI === null || !(basalTurnLength(a, b) > 0)) return { status: 'no_estimate', array, reason: 'A and B too small for an electrode path 0.7 mm inside them' };
  const depths = scenarioDepths(array);
  let tipDepth: number, scenario: string;
  if (typeof depth === 'string') {
    const found = depths.find(([name]) => name === depth);
    if (!found) return { status: 'no_estimate', array, scenario: depth, reason: `scenario '${depth}' not available for this array` };
    [scenario, tipDepth] = found;
  } else { tipDepth = depth; scenario = 'depth'; }
  const radii: Array<['tip' | 'base', number]> = [];
  for (const [key, fact] of [['tip', array.radius_tip_mm], ['base', array.radius_base_mm]] as const) {
    if (fact?.value !== undefined && fact.value !== null) radii.push([key, fact.value]);
  }
  const mode = array.estimate.mode;
  if (mode !== 'anchored' && mode !== 'bracket' && mode !== 'tip_only') return { status: 'no_estimate', array, reason: array.estimate.reason ?? 'no estimate for this array' };
  const numbers = array.maker_numbers_apical_first?.value ?? null;
  const channels = (positions: readonly number[]): Contact[] => positions.map((fromTip, index) => ({
    fromApex: index + 1, makerNumber: numbers?.[index] ?? null, ...arrayPoint(a, b, btlI, tipDepth, fromTip, inputs, radii),
  }));
  const result: Extract<ContactResult, { status: 'ok' }> = {
    status: 'ok', array, mode, scenario, depthMm: tipDepth, btl: basalTurnLength(a, b), btlI,
    tip: arrayPoint(a, b, btlI, tipDepth, 0, inputs, radii), cautions: [],
  };
  const groups: ArrayPoint[][] = [];
  // fit.py raises where the table lacks what an array's mode needs; so does this, and no position is made up.
  const need = <T>(value: T | null | undefined, what: string): T => {
    if (value === null || value === undefined) throw new Error(`The array table gives ${array.id} no ${what}.`);
    return value;
  };
  if (mode === 'anchored') {
    const positions = need(contactPositions(array), 'contact positions');
    result.contacts = channels(positions);
    groups.push(result.contacts);
    const readings = Object.entries(array.alternative_readings ?? {});
    if (readings.length) {
      // Other readings of the maker's figures (FIT_PROTOCOL.md, dated additions 4 and 11), as each contact's change.
      result.readingChanges = {};
      for (const [name, reading] of readings) {
        const shifted = positions.map((fromTip, index) => reading.shift_mm !== undefined ? fromTip + reading.shift_mm
          : need(reading.first_from_tip_mm, `first contact for the reading ${name}`) + index * need(reading.spacing_mm, `spacing for the reading ${name}`));
        result.readingChanges[name] = result.contacts.map((contact, index) => {
          const path = tipDepth - shifted[index], moved = path >= 0 ? angleAt(btlI, path).degrees : null;
          return contact.degrees === null || moved === null ? null : moved - contact.degrees;
        });
      }
    }
  } else if (mode === 'bracket' && scenario.startsWith('out_')) {
    result.contacts = channels(need(bracketPositions(array)?.first_at_tip, 'placement with the first channel at the tip'));
    result.tip = null;
    groups.push(result.contacts);
  } else if (mode === 'bracket') {
    const placements = Object.entries(need(bracketPositions(array), 'bracket placements')).map(([name, positions]): [string, Contact[]] => [name, channels(positions)]);
    result.placements = Object.fromEntries(placements);
    groups.push(...placements.map(([, group]) => group));
  } else {
    const last = array.last_contact_from_tip_mm?.value ?? null;
    result.points = last === null ? [] : [arrayPoint(a, b, btlI, tipDepth, last, inputs, radii)];
    groups.push(result.points);
  }
  if (result.tip) groups.push([result.tip]);
  const cautions: ContactCaution[] = ['research_only', 'range_shared_by_all_contacts'];
  if (array.validated_with_formula !== true) cautions.push('borrowed_formula');
  if (array.anchor_status) cautions.push('anchor_not_from_maker');
  if (mode === 'bracket') cautions.push(result.tip === null ? 'tip_unplaced' : 'bracket_tip_offset_not_public');
  if (mode === 'tip_only') cautions.push('contact_positions_not_public');
  if (!INPUTS[inputs].complete) cautions.push('input_range_A_only');
  if (groups.flat().some(point => point.status === 'beyond_fit' || point.range?.highBeyondFit)) cautions.push('beyond_fit');
  result.cautions = cautions;
  return result;
}
