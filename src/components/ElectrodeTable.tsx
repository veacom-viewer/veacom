// A maker's electrode array placed from A and B (research): the array and depth the reader chooses, and where each
// contact lands on each side given, as an angle from the round window with its range (src/imaging/electrodes.ts, a port
// of the research repository's fit.py). Under the checklist's cochlea rows (CochleaReadout) and in the example ears'
// panel (ExampleEarView).
import { useState } from 'react';
import { READER_SPREAD_A_MM } from '../imaging/cochlea';
import { arrayById, contactAngles, type AngleRange, type ArrayPoint, type ContactResult, type Inputs } from '../imaging/electrodes';
import type { Translator } from '../i18n';
import { useTranslation } from '../i18n/react';
import { arraysByMaker, depthName, depthsOf, electrodeRows, NO_ESTIMATE_REASONS, positionSources, type RowValue } from '../ui/electrodeReading';
// The table's styles (.cochlea-readout, .electrode-*) live with the checklist's; the 3D view and the example ears need them too.
import './PreopChecklist.css';

/** A side's A and B, when it has them, and whether it has none because they cannot give one (not on one plane, too
 * small) rather than because they are not measured yet. `one` is a single ear whose side the view does not know. */
export interface ElectrodeSide { side: 'right' | 'left' | 'one'; a?: number; b?: number; unavailable?: boolean }
/** Whose spread the range takes: a reader's (`hand`), the research model's (`model`), or none stated (null: no range). */
export type RangeInputs = Inputs | null;
type Placed = Extract<ContactResult, { status: 'ok' }>;

/** Where an array's first-channel distance from the tip comes from when the maker does not state it (fit.py's
 * anchor_status), in the reader's language. */
const ANCHOR_NOTES = { medel_standard: 'electrode.anchor.standard', medel_flex28: 'electrode.anchor.flex28' } as const;
const anchorNote = (id: string) => (Object.hasOwn(ANCHOR_NOTES, id) ? ANCHOR_NOTES[id as keyof typeof ANCHOR_NOTES] : 'electrode.anchor.other');

/** The array and depth the reader chose: for this view while it is open, never written to the study or the report. */
export function useElectrodeChoice() {
  const [arrayId, setArrayId] = useState('');
  const [depth, setDepth] = useState('full');
  const array = arrayId ? arrayById(arrayId) : undefined, depths = array ? depthsOf(array) : [];
  return { arrayId, array, depths, scenario: depths.some(([name]) => name === depth) ? depth : 'full',
    choose: (id: string) => { setArrayId(id); setDepth('full'); }, setDepth };
}
export type ElectrodeChoice = ReturnType<typeof useElectrodeChoice>;

/** Each side's contacts for the chosen array and depth, and the first side placed (the rows and the notes follow it). */
export function electrodeResults(choice: ElectrodeChoice, sides: readonly ElectrodeSide[], inputs: RangeInputs) {
  const contacts = sides.map(({ side, a, b }) => ({ side, result: choice.array && a !== undefined && b !== undefined
    // Without a stated spread the angles are the same; only their range is left out.
    ? contactAngles(a, b, choice.array, choice.scenario, inputs ?? 'model') : null }));
  return { contacts, placed: contacts.map(({ result }) => result).find((result): result is Placed => result?.status === 'ok') };
}

/** What the chosen array adds to the notes: where its contacts come from, what the range holds, and its own limits. */
export function electrodeNotes(t: Translator, choice: ElectrodeChoice, placed: Placed | undefined, inputs: RangeInputs): string[] {
  const { array } = choice;
  if (!array) return [];
  if (!array.estimate.available) return [t('electrode.noEstimate', { name: array.name, reason: t(NO_ESTIMATE_REASONS[array.id]) })];
  const apical = placed && (placed.contacts?.[0] ?? placed.placements?.first_at_tip?.[0] ?? placed.tip);
  return [
    t('electrode.source', { source: positionSources(array) }),
    inputs === 'hand' ? t('electrode.rangeNote', { spread: READER_SPREAD_A_MM }) : inputs === 'model' ? t('electrode.rangeNoteModel') : t('electrode.rangeNone'),
    t('electrode.shared'), t('electrode.depthNote'),
    ...(array.estimate.mode === 'bracket' ? [t('electrode.bracket', { name: array.name })] : []),
    ...(array.estimate.mode === 'tip_only' ? [t('electrode.tipOnly', { name: array.name, mm: array.last_contact_from_tip_mm?.value ?? '' })] : []),
    ...(array.anchor_status ? [t(anchorNote(array.id), { name: array.name })] : []),
    ...(array.validated_with_formula !== true && apical?.radiusChange ? [t('electrode.borrowed', { name: array.name,
      tip: Math.round(apical.radiusChange.tip ?? 0), base: Math.round(apical.radiusChange.base ?? 0) })] : []),
  ];
}

/** The array and depth choice, and the table of where its contacts land on each side, one column a side. */
export function ElectrodeTable({ choice, sides, contacts, placed, notes, inputs }: {
  choice: ElectrodeChoice; sides: readonly ElectrodeSide[]; contacts: ReturnType<typeof electrodeResults>['contacts']; placed: Placed | undefined;
  notes: readonly string[]; inputs: RangeInputs;
}) {
  const { t } = useTranslation();
  const { array, depths, scenario } = choice, rows = placed ? electrodeRows(placed) : [];
  /** An angle as the contacts table writes it: the estimate, a word where there is none. */
  const angleWord = (point: ArrayPoint) => point.status === 'estimate' && point.degrees !== null ? `${Math.round(point.degrees)}°`
    : t(point.status === 'beyond_fit' ? 'cochlea.beyond' : point.status === 'before_fit_start' ? 'electrode.roundWindow' : 'electrode.outside');
  const rangeWord = (range: AngleRange | null | undefined) => !range || inputs === null ? null : range.highBeyondFit ? t('electrode.rangeOver', { low: Math.round(range.low) })
    : t('electrode.range', { low: Math.round(range.low), high: Math.round(range.high) });
  /** A side's cell in the contacts table. */
  const contactCell = (side: ElectrodeSide['side'], result: ContactResult | null, value: RowValue | null) => {
    if (!result || result.status !== 'ok' || !value) return <td key={side} data-side={side} className="is-empty">{sides.find(item => item.side === side)?.unavailable ? t('caliper.unavailable') : '–'}</td>;
    if ('unplaced' in value) return <td key={side} data-side={side} className="is-empty">{t('electrode.notPlaced')}</td>;
    if ('bracket' in value) {
      const [last, first] = value.bracket, both = last.status === 'estimate' && first.status === 'estimate';
      const end = (point: ArrayPoint) => { const range = rangeWord(point.range); return range ? `${angleWord(point)} (${range})` : angleWord(point); };
      return <td key={side} data-side={side} data-tooltip={t('electrode.bracketTip', { last: end(last), first: end(first) })}>
        {both ? <><span className="cochlea-estimate" aria-label={t('cochlea.estimated')}>≈</span>{`${Math.round(last.degrees ?? 0)}°–${Math.round(first.degrees ?? 0)}°`}</>
          : [last, first].map((point, index) => <span key={index}>{index > 0 && ' – '}{point.status === 'estimate' && <span className="cochlea-estimate" aria-label={t('cochlea.estimated')}>≈</span>}{angleWord(point)}</span>)}</td>;
    }
    const point = value.point, estimate = point.status === 'estimate', range = estimate ? rangeWord(point.range) : null;
    return <td key={side} data-side={side} className={estimate ? undefined : point.status === 'outside' ? 'is-empty' : 'is-caution'}>
      {estimate && <span className="cochlea-estimate" data-tooltip={t('cochlea.estimated')} aria-label={t('cochlea.estimated')}>≈</span>}{angleWord(point)}
      {range && <small>{range}</small>}</td>;
  };
  return <>
    <div className="electrode-choice">
      <label>{t('electrode.array')}<select value={choice.arrayId} onChange={event => choice.choose(event.target.value)}>
        <option value="">{t('electrode.choose')}</option>
        {arraysByMaker().map(([maker, list]) => <optgroup key={maker} label={maker}>
          {list.map(item => <option key={item.id} value={item.id}>{t(item.estimate.available ? 'electrode.option' : 'electrode.optionNone', { maker: item.maker, name: item.name })}</option>)}
        </optgroup>)}</select></label>
      {depths.length > 0 && <label>{t('electrode.depth')}<select value={scenario} onChange={event => choice.setDepth(event.target.value)}>
        {depths.map(([name, mm]) => { const named = depthName(name, mm); return <option key={name} value={name}>{t(named.key, named.params)}</option>; })}</select></label>}
    </div>
    {array && !array.estimate.available && <p className="electrode-none">{notes[0]}</p>}
    {array?.estimate.available && !placed && <p className="cochlea-empty">{t('electrode.needsAB')}</p>}
    {placed && <table className="electrode-contacts" aria-label={t('electrode.title')}>
      <colgroup><col />{sides.map(({ side }) => <col key={side} className="cochlea-side" />)}</colgroup>
      <tbody>
        <tr className="cochlea-group"><th scope="rowgroup" colSpan={sides.length + 1}>{t('electrode.title')}{placed.placements && <small>{t('electrode.bracketNote')}</small>}</th></tr>
        {rows.map(row => <tr key={row.key} data-row={row.key}><th scope="row">{t(row.label.key, row.label.params)}</th>
          {contacts.map(({ side, result }) => contactCell(side, result, result?.status === 'ok' ? row.value(result) : null))}</tr>)}
      </tbody>
    </table>}
  </>;
}
