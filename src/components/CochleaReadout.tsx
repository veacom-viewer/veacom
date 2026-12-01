import { ANGLE_ERROR_DEGREES, ARRAY_LENGTHS_MM, LENGTH_ERROR_MM, READER_SPREAD_A_MM, type CochleaEstimate, type Reach } from '../imaging/cochlea';
import { useTranslation } from '../i18n/react';
import type { MessageKey } from '../i18n';
import { cochleaReading, type CochleaReading } from '../ui/cochleaReading';
import type { Notes } from '../ui/preopChecklist';
import { ElectrodeTable, electrodeNotes, electrodeResults, useElectrodeChoice, type ElectrodeSide } from './ElectrodeTable';
import { WarningBox } from './WarningBox';

const SIDES = ['right', 'left'] as const;
const one = (value: number) => value.toFixed(1);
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
  // A maker's array, placed from the same A and B; the reader drew them, so the range takes a reader's spread.
  const choice = useElectrodeChoice();
  const sides: ElectrodeSide[] = readings.map(({ side, reading }) => ({ side, ...(reading.estimate ? { a: reading.estimate.a, b: reading.estimate.b } : {}), unavailable: reading.why === 'plane' || reading.why === 'size' }));
  const { contacts, placed } = electrodeResults(choice, sides, 'hand'), arrayNotes = electrodeNotes(t, choice, placed, 'hand');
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
    <ElectrodeTable choice={choice} sides={sides} contacts={contacts} placed={placed} notes={arrayNotes} inputs="hand" />
    {!estimated && !reasons.length && <p className="cochlea-empty">{t('cochlea.empty')}</p>}
    {(estimated || reasons.length > 0) && <WarningBox title={t('cochlea.cautionTitle')} className="cochlea-cautions"
      dismissKey={`cochlea:${study}:${reasons.join('|')}:${spread ? one(spread.firstTurn) : ''}:${choice.arrayId}`}>
      {reasons.map(reason => <p key={reason}>{reason}</p>)}
      <p>{t('cochlea.source', { one: LENGTH_ERROR_MM[360], two: LENGTH_ERROR_MM[720] })}</p>
      {spread && <p>{t('cochlea.spread', { spread: READER_SPREAD_A_MM, first: one(spread.firstTurn), two: one(spread.twoTurns) })}</p>}
      <p>{t('cochlea.angles', { error: ANGLE_ERROR_DEGREES })}</p>
      {choice.array?.estimate.available && arrayNotes.map(note => <p key={note}>{note}</p>)}
    </WarningBox>}
  </div>;
}
