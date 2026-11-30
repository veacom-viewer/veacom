// The 3D view's inner-ear panel (research, not for clinical use): what the engine measured on the model's outline, the
// electrode ruler's estimate with its range, the legend of the drawing, its look, and how long the model took. Kept
// apart from the reader's own A and B in the temporal-bone checklist: these come from the model.
import { angleRange } from '../imaging/electrodes';
import { useTranslation } from '../i18n/react';
import { OUTLINE_MM, SEARCH_MM, type InnerEarResult } from '../ui/innerEar3d';
import { ANGLE_STOPS, ESTIMATE_COLOUR } from '../ui/innerEarScene';

const css = (colour: number) => `#${colour.toString(16).padStart(6, '0')}`;
const WALL_GRADIENT = `linear-gradient(90deg, ${ANGLE_STOPS.map(([degrees, colour]) => `${css(colour)} ${degrees / 3.6}%`).join(', ')})`;

export function InnerEarPanel({ result, bone, opacity, ruler, onBone, onOpacity, onRuler, onDownAxis, onExport }: {
  result: InnerEarResult; bone: number; opacity: number; ruler: number;
  onBone: (value: number) => void; onOpacity: (value: number) => void; onRuler: (index: number) => void;
  onDownAxis: () => void; onExport: () => void;
}) {
  const { t } = useTranslation();
  const { measures, electrode } = result.scene, length = electrode.lengths.at(ruler);
  const range = measures.A_mm !== null && measures.B_mm !== null && length ? angleRange(measures.A_mm, measures.B_mm, length.length_mm, 'model') : null;
  const rangeWord = range ? range.highBeyondFit ? t('electrode.rangeOver', { low: Math.round(range.low) }) : t('electrode.range', { low: Math.round(range.low), high: Math.round(range.high) }) : null;
  const tip = !length || length.tip_deg === null ? t('electrode.roundWindow') : length.tip_status === 'beyond_fit' ? t('cochlea.beyond')
    : rangeWord ? t('innerEar.tip', { degrees: Math.round(length.tip_deg), range: rangeWord }) : t('innerEar.tipAlone', { degrees: Math.round(length.tip_deg) });
  const { timings } = result, seconds = (ms: number) => (ms / 1000).toFixed(1);
  const model = timings.sessions + timings.locatorInput + timings.locator + timings.measurerInput + timings.measurer + timings.outline;
  return <>
    <p className="v3d-inner-ear-head">{t('innerEar.fromOutline')}</p>
    <dl className="v3d-inner-ear-values">
      <dt>A</dt><dd>{measures.A_mm?.toFixed(2)} mm</dd>
      <dt>B</dt><dd>{measures.B_mm?.toFixed(2)} mm</dd>
      <dt>{t('cochlea.firstTurn')}</dt><dd>{measures.L360_mm?.toFixed(2)} mm</dd>
    </dl>
    <p className="field-help">{t('innerEar.firstTurnNote')}</p>
    <label className="v3d-inner-ear-field">{t('innerEar.ruler')}
      <select value={ruler} onChange={event => onRuler(Number(event.target.value))}>
        {electrode.lengths.map((item, index) => <option key={item.length_mm} value={index}>{t('cochlea.arrayLength', { length: item.length_mm })}</option>)}
      </select>
    </label>
    <p className="v3d-inner-ear-tip">{tip}</p>
    <p className="field-help">{t('innerEar.rangeNote')}</p>
    <ul className="v3d-inner-ear-legend">
      <li><span className="v3d-swatch-wall" style={{ background: WALL_GRADIENT }} />{t('innerEar.legendWall')}</li>
      <li><span className="v3d-swatch-dots" style={{ borderColor: css(ESTIMATE_COLOUR) }} />{t('innerEar.legendBeyond')}</li>
      <li><span className="v3d-swatch-bead" />{t('innerEar.legendBead')}</li>
      <li><span className="v3d-swatch-bead hollow" style={{ borderColor: css(ESTIMATE_COLOUR) }} />{t('innerEar.legendHollow')}</li>
    </ul>
    <label className="v3d-inner-ear-field">{t('innerEar.bone')}
      <input type="range" min={0} max={1} step={0.05} value={bone} onChange={event => onBone(Number(event.target.value))} /></label>
    <label className="v3d-inner-ear-field">{t('innerEar.opacity')}
      <input type="range" min={0.08} max={1} step={0.01} value={opacity} onChange={event => onOpacity(Number(event.target.value))} /></label>
    <div className="v3d-inner-ear-actions">
      <button type="button" className="secondary-button compact" onClick={onDownAxis}>{t('innerEar.downAxis')}</button>
      <button type="button" className="secondary-button compact" onClick={onExport}>{t('innerEar.stl')}</button>
    </div>
    <p className="field-help">{t('innerEar.window', { search: SEARCH_MM.toFixed(1), outline: OUTLINE_MM.toFixed(1) })}</p>
    <p className="field-help" data-timings={JSON.stringify({ ...timings, threads: result.threads, isolated: result.isolated })}>
      {t('innerEar.timings', { model: seconds(model), surface: seconds(timings.surface), measurement: seconds(timings.measurement), threads: result.threads })}
    </p>
  </>;
}
