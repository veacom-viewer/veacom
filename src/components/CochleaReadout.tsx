import { useState } from 'react';
import { ANGLE_ERROR_DEGREES, ARRAY_LENGTHS_MM, LENGTH_ERROR_MM, READER_SPREAD_A_MM, type CochleaEstimate, type Reach } from '../imaging/cochlea';
import { arrayById, type AngleRange, type ArrayPoint, type ContactResult } from '../imaging/electrodes';
import { useTranslation } from '../i18n/react';
import type { MessageKey } from '../i18n';
import { cochleaReading, type CochleaReading } from '../ui/cochleaReading';
import { arraysByMaker, depthName, depthsOf, electrodeReading, electrodeRows, NO_ESTIMATE_REASONS, positionSources, type RowValue } from '../ui/electrodeReading';
import type { Notes } from '../ui/preopChecklist';
import { WarningBox } from './WarningBox';

const SIDES = ['right', 'left'] as const;
const one = (value: number) => value.toFixed(1);
/** Where an array's first-channel distance from the tip comes from when the maker does not state it (fit.py's
 * anchor_status), in the reader's language. */
const ANCHOR_NOTES: Readonly<Partial<Record<string, MessageKey>>> = { medel_standard: 'electrode.anchor.standard', medel_flex28: 'electrode.anchor.flex28' };
const WHY: Record<Exclude<NonNullable<CochleaReading['why']>, 'measure'>, MessageKey> = { plane: 'cochlea.notOnPlane', size: 'cochlea.tooSmall' };

/** Under the checklist's cochlea rows (research): what A and B give on each side, in the list's Right and Left columns.
 * Every number is an estimate from A and B, marked so beside it, with its published error on its line; a limit is said
 * beside the angle in a word. The box under it says where the estimates come from and what they leave out
 * (docs/cochlear-view.md). `study` keeps a dismissed box to its study. */
export function CochleaReadout({ notes, study }: { notes: Notes; study: string }) {
  const { t } = useTranslation();
  const readings = SIDES.map(side => ({ side, reading: cochleaReading(notes, side) }));
  const spread = readings.find(({ reading }) => reading.estimate)?.reading.estimate?.spread;
  /** A side's cell for a value of its estimate: the value marked as an estimate, a word where there is none (beyond the
   * fitted range, or unavailable), else –. */
  const cell = (side: 'right' | 'left', reading: CochleaReading, value: (estimate: CochleaEstimate) => { text: string; estimate: boolean }) => {
    if (!reading.estimate) return <td key={side} data-side={side} className="is-empty">{reading.why === 'plane' || reading.why === 'size' ? t('caliper.unavailable') : '–'}</td>;
    const shown = value(reading.estimate);
    return <td key={side} data-side={side} className={shown.estimate ? undefined : 'is-caution'}>
      {shown.estimate && <span className="cochlea-estimate" role="img" data-tooltip={t('cochlea.estimated')} aria-label={t('cochlea.estimated')}>≈</span>}{shown.text}</td>;
  };
  const length = (mm: number) => ({ text: `${one(mm)} mm`, estimate: true });
  const reach = (value: Reach) => 'unavailable' in value ? { text: t('caliper.unavailable'), estimate: false }
    : value.beyond ? { text: t('cochlea.beyond'), estimate: false } : { text: `${Math.round(value.degrees)}°`, estimate: true };
  // What keeps a side's estimate out, or limits it, in words beside the box's sources.
  const reasons = readings.flatMap(({ side, reading }) => {
    const name = t(side === 'right' ? 'checklist.right' : 'checklist.left'), lines: string[] = [];
    if (reading.why === 'plane' || reading.why === 'size') lines.push(t(WHY[reading.why], { side: name }));
    if (reading.pair?.cautions.includes('square')) lines.push(t('cochlea.notSquare', { side: name, angle: Math.round(reading.pair.angle) }));
    if (reading.pair?.cautions.includes('cross')) lines.push(t('cochlea.notCrossing', { side: name }));
    return lines;
  });
  const estimated = readings.some(({ reading }) => reading.estimate);
  // The electrode array and depth the reader chose: for this study while it is open, never written to it or the report.
  const [arrayId, setArrayId] = useState('');
  const [depth, setDepth] = useState('full');
  const array = arrayId ? arrayById(arrayId) : undefined, depths = array ? depthsOf(array) : [];
  const scenario = depths.some(([name]) => name === depth) ? depth : 'full';
  const contacts = SIDES.map(side => ({ side, result: array ? electrodeReading(notes, side, array, scenario) : null }));
  const placed = contacts.map(({ result }) => result).find((result): result is Extract<ContactResult, { status: 'ok' }> => result?.status === 'ok');
  const rows = placed ? electrodeRows(placed) : [];
  /** An angle as the contacts table writes it: the estimate, a word where there is none. */
  const angleWord = (point: ArrayPoint) => point.status === 'estimate' && point.degrees !== null ? `${Math.round(point.degrees)}°`
    : t(point.status === 'beyond_fit' ? 'cochlea.beyond' : point.status === 'before_fit_start' ? 'electrode.roundWindow' : 'electrode.outside');
  const rangeWord = (range: AngleRange) => range.highBeyondFit ? t('electrode.rangeOver', { low: Math.round(range.low) })
    : t('electrode.range', { low: Math.round(range.low), high: Math.round(range.high) });
  /** A side's cell in the contacts table. */
  const contactCell = (side: 'right' | 'left', result: ContactResult | null, value: RowValue | null) => {
    const reading = readings.find(item => item.side === side)?.reading;
    if (!result || result.status !== 'ok' || !value) return <td key={side} data-side={side} className="is-empty">{reading?.why === 'plane' || reading?.why === 'size' ? t('caliper.unavailable') : '–'}</td>;
    if ('unplaced' in value) return <td key={side} data-side={side} className="is-empty">{t('electrode.notPlaced')}</td>;
    if ('bracket' in value) {
      const [last, first] = value.bracket, both = last.status === 'estimate' && first.status === 'estimate';
      const tip = t('electrode.bracketTip', { last: last.range ? `${angleWord(last)} (${rangeWord(last.range)})` : angleWord(last), first: first.range ? `${angleWord(first)} (${rangeWord(first.range)})` : angleWord(first) });
      return <td key={side} data-side={side} data-tooltip={tip}>
        {both ? <><span className="cochlea-estimate" aria-label={t('cochlea.estimated')}>≈</span>{`${Math.round(last.degrees ?? 0)}°–${Math.round(first.degrees ?? 0)}°`}</>
          : [last, first].map((end, index) => <span key={index}>{index > 0 && ' – '}{end.status === 'estimate' && <span className="cochlea-estimate" aria-label={t('cochlea.estimated')}>≈</span>}{angleWord(end)}</span>)}</td>;
    }
    const point = value.point, estimate = point.status === 'estimate';
    return <td key={side} data-side={side} className={estimate ? undefined : point.status === 'outside' ? 'is-empty' : 'is-caution'}>
      {estimate && <span className="cochlea-estimate" data-tooltip={t('cochlea.estimated')} aria-label={t('cochlea.estimated')}>≈</span>}{angleWord(point)}
      {estimate && point.range && <small>{rangeWord(point.range)}</small>}</td>;
  };
  // What the chosen array adds to the box: where its contacts come from, what the range holds, and its own limits.
  const apical = placed && (placed.contacts?.[0] ?? placed.placements?.first_at_tip?.[0] ?? placed.tip);
  const arrayNotes = !array ? [] : !array.estimate.available ? [t('electrode.noEstimate', { name: array.name, reason: t(NO_ESTIMATE_REASONS[array.id]) })] : [
    t('electrode.source', { source: positionSources(array) }), t('electrode.rangeNote', { spread: READER_SPREAD_A_MM }), t('electrode.shared'), t('electrode.depthNote'),
    ...(array.estimate.mode === 'bracket' ? [t('electrode.bracket', { name: array.name })] : []),
    ...(array.estimate.mode === 'tip_only' ? [t('electrode.tipOnly', { name: array.name, mm: array.last_contact_from_tip_mm?.value ?? '' })] : []),
    ...(array.anchor_status ? [t(ANCHOR_NOTES[array.id] ?? 'electrode.anchor.other', { name: array.name })] : []),
    ...(array.validated_with_formula !== true && apical?.radiusChange ? [t('electrode.borrowed', { name: array.name,
      tip: Math.round(apical.radiusChange.tip ?? 0), base: Math.round(apical.radiusChange.base ?? 0) })] : []),
  ];
  return <div className="cochlea-readout">
    <table aria-label={t('cochlea.title')}>
      <colgroup><col /><col className="cochlea-side" /><col className="cochlea-side" /></colgroup>
      {/* The checklist names its Right and Left columns above the list, for the eye only. A screen reader gets the
          table's own column headers, in a row that takes no room. */}
      <thead><tr><td />{SIDES.map(side => <th key={side} scope="col"><span className="sr-only">{t(side === 'right' ? 'checklist.right' : 'checklist.left')}</span></th>)}</tr></thead>
      <tbody>
        <tr data-row="angle"><th scope="row">{t('cochlea.angle')}</th>
          {readings.map(({ side, reading: { pair } }) => <td key={side} data-side={side} className={!pair ? 'is-empty' : pair.cautions.length ? 'is-caution' : undefined}>
            {pair ? `${Math.round(pair.angle)}°` : '–'}
            {pair?.cautions.includes('square') && <small>{t('cochlea.notSquareShort')}</small>}
            {pair?.cautions.includes('cross') && <small>{t('cochlea.notCrossingShort')}</small>}</td>)}</tr>
        <tr data-row="first-turn"><th scope="row">{t('cochlea.firstTurn')}<small>{t('cochlea.meanError', { value: `${LENGTH_ERROR_MM[360]} mm` })}</small></th>
          {readings.map(({ side, reading }) => cell(side, reading, estimate => length(estimate.firstTurn)))}</tr>
        <tr data-row="two-turns"><th scope="row">{t('cochlea.twoTurns')}<small>{t('cochlea.meanError', { value: `${LENGTH_ERROR_MM[720]} mm` })}</small></th>
          {readings.map(({ side, reading }) => cell(side, reading, estimate => length(estimate.twoTurns)))}</tr>
        <tr className="cochlea-group"><th scope="rowgroup" colSpan={3}>{t('cochlea.reach')}<small>{t('cochlea.meanError', { value: `${ANGLE_ERROR_DEGREES}°` })}</small></th></tr>
        {ARRAY_LENGTHS_MM.map((inserted, row) => <tr key={inserted} data-row={`reach-${inserted}`}><th scope="row">{t('cochlea.arrayLength', { length: inserted })}</th>
          {readings.map(({ side, reading }) => cell(side, reading, estimate => reach(estimate.reach[row].reach)))}</tr>)}
      </tbody>
    </table>
    {/* A maker's array: where each contact lands, from the same A and B (src/imaging/electrodes.ts). */}
    <div className="electrode-choice">
      <label>{t('electrode.array')}<select value={arrayId} onChange={event => { setArrayId(event.target.value); setDepth('full'); }}>
        <option value="">{t('electrode.choose')}</option>
        {arraysByMaker().map(([maker, list]) => <optgroup key={maker} label={maker}>
          {list.map(item => <option key={item.id} value={item.id}>{t(item.estimate.available ? 'electrode.option' : 'electrode.optionNone', { maker: item.maker, name: item.name })}</option>)}
        </optgroup>)}</select></label>
      {depths.length > 0 && <label>{t('electrode.depth')}<select value={scenario} onChange={event => setDepth(event.target.value)}>
        {depths.map(([name, mm]) => { const named = depthName(name, mm); return <option key={name} value={name}>{t(named.key, named.params)}</option>; })}</select></label>}
    </div>
    {array && !array.estimate.available && <p className="electrode-none">{arrayNotes[0]}</p>}
    {array?.estimate.available && !placed && <p className="cochlea-empty">{t('electrode.needsAB')}</p>}
    {placed && <table className="electrode-contacts" aria-label={t('electrode.title')}>
      <colgroup><col /><col className="cochlea-side" /><col className="cochlea-side" /></colgroup>
      <tbody>
        <tr className="cochlea-group"><th scope="rowgroup" colSpan={3}>{t('electrode.title')}{placed.placements && <small>{t('electrode.bracketNote')}</small>}</th></tr>
        {rows.map(row => <tr key={row.key} data-row={row.key}><th scope="row">{t(row.label.key, row.label.params)}</th>
          {contacts.map(({ side, result }) => contactCell(side, result, result?.status === 'ok' ? row.value(result) : null))}</tr>)}
      </tbody>
    </table>}
    {!estimated && !reasons.length && <p className="cochlea-empty">{t('cochlea.empty')}</p>}
    {(estimated || reasons.length > 0) && <WarningBox title={t('cochlea.cautionTitle')} className="cochlea-cautions"
      dismissKey={`cochlea:${study}:${reasons.join('|')}:${spread ? one(spread.firstTurn) : ''}:${arrayId}`}>
      {reasons.map(reason => <p key={reason}>{reason}</p>)}
      <p>{t('cochlea.source', { one: LENGTH_ERROR_MM[360], two: LENGTH_ERROR_MM[720] })}</p>
      {spread && <p>{t('cochlea.spread', { spread: READER_SPREAD_A_MM, first: one(spread.firstTurn), two: one(spread.twoTurns) })}</p>}
      <p>{t('cochlea.angles', { error: ANGLE_ERROR_DEGREES })}</p>
      {array?.estimate.available && arrayNotes.map(note => <p key={note}>{note}</p>)}
    </WarningBox>}
  </div>;
}
