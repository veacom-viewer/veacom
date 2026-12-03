// The electrode contacts table's words and rows (research): the arrays by maker, the depths' names, the rows of each mode
// and where the positions come from (src/imaging/electrodes.ts). components/ElectrodeTable.tsx draws the table.
import type { MessageKey } from '../i18n';
import { ARRAY_TABLE, scenarioDepths, type ArrayPoint, type ContactResult, type ElectrodeArray } from '../imaging/electrodes';

/** The arrays as the table lists them, grouped by maker in its order. */
export function arraysByMaker(): Array<[string, ElectrodeArray[]]> {
  const groups = new Map<string, ElectrodeArray[]>();
  for (const array of ARRAY_TABLE.arrays) groups.set(array.maker, [...groups.get(array.maker) ?? [], array]);
  return [...groups];
}

/** A depth scenario's name on screen: to the marker, to a further marker, or a count of contacts left outside. */
export function depthName(name: string, depthMm: number): { key: MessageKey; params: Record<string, string | number> } {
  if (name === 'full') return { key: 'electrode.depthFull', params: { mm: depthMm } };
  if (name.startsWith('marker:')) return { key: 'electrode.depthMarker', params: { label: name.slice('marker:'.length) } };
  const count = Number(name.slice('out_'.length));
  return count === 1 ? { key: 'electrode.depthOutOne', params: {} } : { key: 'electrode.depthOut', params: { count } };
}
export const depthsOf = (array: ElectrodeArray) => array.estimate.available ? scenarioDepths(array) : [];

/** The note on an array whose formula is borrowed: how far its apical contact moves with the array's own tip and base
 * radius, or that this cannot be computed for these A and B (a radius they cannot hold gives no angle). */
export function borrowedNote(name: string, change: NonNullable<ArrayPoint['radiusChange']>): { key: MessageKey; params: Record<string, string | number> } {
  const { tip, base } = change;
  return typeof tip === 'number' && typeof base === 'number'
    ? { key: 'electrode.borrowed', params: { name, tip: Math.round(tip), base: Math.round(base) } }
    : { key: 'electrode.borrowedNoChange', params: { name } };
}

/** One row of the contacts table and what it reads on a side: one point, the two extremes of a bracketed channel (last
 * channel at the marker, first channel at the tip), or a tip whose offset is not public. */
export type RowValue = { point: ArrayPoint } | { bracket: [ArrayPoint, ArrayPoint] } | { unplaced: true };
export interface ElectrodeRow { key: string; label: { key: MessageKey; params?: Record<string, string | number> }; value: (result: Extract<ContactResult, { status: 'ok' }>) => RowValue | null }

/** The rows for a result, the tip first, then the contacts from the apex. Both sides of one array and depth have the
 * same rows. */
export function electrodeRows(result: Extract<ContactResult, { status: 'ok' }>): ElectrodeRow[] {
  const rows: ElectrodeRow[] = [{ key: 'tip', label: { key: 'electrode.tip' }, value: shown => shown.tip ? { point: shown.tip } : { unplaced: true } }];
  const contactLabel = (makerNumber: number | null, fromApex: number) => ({ key: (fromApex === 1 ? 'electrode.apex' : 'electrode.contact') as MessageKey, params: { number: makerNumber ?? fromApex } });
  if (result.contacts) {
    result.contacts.forEach((contact, index) => rows.push({ key: `contact-${contact.fromApex}`, label: contactLabel(contact.makerNumber, contact.fromApex),
      value: shown => shown.contacts?.[index] ? { point: shown.contacts[index] } : null }));
  } else if (result.placements?.first_at_tip && result.placements.last_at_marker) {
    result.placements.first_at_tip.forEach((contact, index) => rows.push({ key: `channel-${contact.fromApex}`, label: contactLabel(contact.makerNumber, contact.fromApex),
      value: shown => {
        const last = shown.placements?.last_at_marker?.[index], first = shown.placements?.first_at_tip?.[index];
        return last && first ? { bracket: [last, first] } : null;
      } }));
  } else if (result.points) {
    result.points.forEach((point, index) => rows.push({ key: `point-${index}`, label: { key: 'electrode.lastContact', params: { mm: point.fromTipMm } },
      value: shown => shown.points?.[index] ? { point: shown.points[index] } : null }));
  }
  return rows;
}

/** Why an array gives no estimate, in the reader's language: the table's own reason, by array. */
export const NO_ESTIMATE_REASONS: Readonly<Record<string, MessageKey>> = {
  medel_form24: 'electrode.reason.form24', medel_form19: 'electrode.reason.form19', medel_medium: 'electrode.reason.medium',
  medel_compressed: 'electrode.reason.compressed', cochlear_slim_modiolar: 'electrode.reason.precurved',
  cochlear_contour_advance: 'electrode.reason.precurved', cochlear_hybrid_l24: 'electrode.reason.hybrid', ab_midscala: 'electrode.reason.midscala',
  oticon_classic: 'electrode.reason.oticon', oticon_evo: 'electrode.reason.oticon',
};

/** The documents the contacts' distances from the tip come from: the positions' own source, else the sources of the
 * facts they were derived from, each once. */
export function positionSources(array: ElectrodeArray): string {
  const fact = array.contacts_from_tip_mm?.value ? array.contacts_from_tip_mm : array.bracket_from_tip_mm?.value ? array.bracket_from_tip_mm : array.last_contact_from_tip_mm;
  const inputs: Readonly<Record<string, { source?: string } | undefined>> = {
    contact_spacing_mm: array.contact_spacing_mm, n_channels: array.n_channels, tip_to_marker_mm: array.tip_to_marker_mm,
    tip_to_apical_contact_mm: array.tip_to_apical_contact_mm, marker_to_basal_contact_mm: array.marker_to_basal_contact_mm,
  };
  const keys = fact?.source ? [fact.source] : (fact?.inputs ?? []).map(name => inputs[name]?.source).filter((key): key is string => Boolean(key));
  return [...new Set(keys)].map(key => ARRAY_TABLE.sources[key]?.title ?? key).join('; ');
}
