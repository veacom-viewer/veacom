import { ANGLE_ERROR_DEGREES, ARRAY_LENGTHS_MM, LENGTH_ERROR_MM, READER_SPREAD_A_MM, type CochleaEstimate, type Reach } from '../imaging/cochlea';
import { useTranslation } from '../i18n/react';
import type { MessageKey } from '../i18n';
import { cochleaReading, type CochleaReading } from '../ui/cochleaReading';
import type { Notes } from '../ui/preopChecklist';
import { WarningBox } from './WarningBox';

const SIDES = ['right', 'left'] as const;
const one = (value: number) => value.toFixed(1);
const WHY: Record<Exclude<NonNullable<CochleaReading['why']>, 'measure'>, MessageKey> = { plane: 'cochlea.notOnPlane', size: 'cochlea.tooSmall' };

/** Under the checklist's cochlea rows (research): what A and B give on each side, in the list's Right and Left columns.
 * Every number is an estimate from A and B, marked so beside it, with its published error on its line. The box under it
 * says where the estimates come from and what they leave out (docs/cochlear-view.md). */
export function CochleaReadout({ notes }: { notes: Notes }) {
  const { t } = useTranslation();
  const readings = SIDES.map(side => ({ side, reading: cochleaReading(notes, side) }));
  const spread = readings.find(({ reading }) => reading.estimate)?.reading.estimate?.spread;
  /** A side's cell for a value of its estimate: the value marked as an estimate, else – or why there is none. */
  const cell = (side: 'right' | 'left', reading: CochleaReading, value: (estimate: CochleaEstimate) => string) => reading.estimate
    ? <td key={side} data-side={side}><span className="cochlea-estimate" data-tooltip={t('cochlea.estimated')} aria-label={t('cochlea.estimated')}>≈</span>{value(reading.estimate)}</td>
    : <td key={side} data-side={side} className="is-empty">{reading.why === 'plane' || reading.why === 'size' ? t('caliper.unavailable') : '–'}</td>;
  const reach = (value: Reach) => 'unavailable' in value ? t('caliper.unavailable') : value.beyond ? t('cochlea.beyond') : `${Math.round(value.degrees)}°`;
  // What keeps a side's estimate out, or limits it, in words beside the box's sources.
  const reasons = readings.flatMap(({ side, reading }) => {
    const name = t(side === 'right' ? 'checklist.right' : 'checklist.left'), lines: string[] = [];
    if (reading.why === 'plane' || reading.why === 'size') lines.push(t(WHY[reading.why], { side: name }));
    if (reading.cautions?.includes('square')) lines.push(t('cochlea.notSquare', { side: name, angle: Math.round(reading.angle ?? 0) }));
    if (reading.cautions?.includes('cross')) lines.push(t('cochlea.notCrossing', { side: name }));
    return lines;
  });
  const estimated = readings.some(({ reading }) => reading.estimate);
  return <div className="cochlea-readout" data-testid="cochlea-readout">
    <table aria-label={t('cochlea.title')}>
      <colgroup><col /><col className="cochlea-side" /><col className="cochlea-side" /></colgroup>
      <tbody>
        <tr data-row="angle"><th scope="row">{t('cochlea.angle')}</th>
          {readings.map(({ side, reading }) => <td key={side} data-side={side} className={reading.angle === undefined ? 'is-empty' : reading.cautions?.includes('square') ? 'is-caution' : undefined}>
            {reading.angle === undefined ? '–' : `${Math.round(reading.angle)}°`}</td>)}</tr>
        <tr data-row="first-turn"><th scope="row">{t('cochlea.firstTurn')}<small>{t('cochlea.meanError', { value: `${LENGTH_ERROR_MM[360]} mm` })}</small></th>
          {readings.map(({ side, reading }) => cell(side, reading, estimate => `${one(estimate.firstTurn)} mm`))}</tr>
        <tr data-row="two-turns"><th scope="row">{t('cochlea.twoTurns')}<small>{t('cochlea.meanError', { value: `${LENGTH_ERROR_MM[720]} mm` })}</small></th>
          {readings.map(({ side, reading }) => cell(side, reading, estimate => `${one(estimate.twoTurns)} mm`))}</tr>
        <tr className="cochlea-group"><th scope="rowgroup" colSpan={3}>{t('cochlea.reach')}<small>{t('cochlea.meanError', { value: `${ANGLE_ERROR_DEGREES}°` })}</small></th></tr>
        {ARRAY_LENGTHS_MM.map((length, row) => <tr key={length} data-row={`reach-${length}`}><th scope="row">{t('cochlea.arrayLength', { length })}</th>
          {readings.map(({ side, reading }) => cell(side, reading, estimate => reach(estimate.reach[row].reach)))}</tr>)}
      </tbody>
    </table>
    {!estimated && !reasons.length && <p className="cochlea-empty">{t('cochlea.empty')}</p>}
    {(estimated || reasons.length > 0) && <WarningBox title={t('cochlea.cautionTitle')} className="cochlea-cautions" testId="cochlea-cautions"
      dismissKey={`cochlea:${reasons.join('|')}:${spread ? one(spread.firstTurn) : ''}`}>
      {reasons.map(reason => <p key={reason}>{reason}</p>)}
      <p>{t('cochlea.source', { one: LENGTH_ERROR_MM[360], two: LENGTH_ERROR_MM[720] })}</p>
      {spread && <p>{t('cochlea.spread', { spread: READER_SPREAD_A_MM, first: one(spread.firstTurn), two: one(spread.twoTurns) })}</p>}
      <p>{t('cochlea.angles', { error: ANGLE_ERROR_DEGREES })}</p>
    </WarningBox>}
  </div>;
}

export default CochleaReadout;
