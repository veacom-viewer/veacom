// The 3D view's inner-ear panel (research, not for clinical use), beside the scene: A, B and the first turn's length
// measured on the outline found in this CT, the drawing's legend, the glass and bone switches, and the electrode table
// from that A and B. Its angles carry no range: fit.py states no error for the model that drew this outline. What the
// model searched and how long it took wait in a closed section; on a whole head, also what the ear finder found. These A
// and B are the model's and stay apart from the reader's in the temporal-bone checklist.
import { useTranslation } from '../i18n/react';
import { FINDER } from '../imaging/earFinder';
import { OUTLINE_MM, SEARCH_MM, type Ears, type InnerEarResult } from '../ui/innerEar3d';
import { ANGLE_STOPS } from '../ui/innerEarScene';
import { ElectrodeTable, electrodeNotes, electrodeResults, useElectrodeChoice, type ElectrodeSide } from './ElectrodeTable';

const css = (colour: number) => `#${colour.toString(16).padStart(6, '0')}`;
const WALL_GRADIENT = `linear-gradient(90deg, ${ANGLE_STOPS.map(([degrees, colour]) => `${css(colour)} ${degrees / 3.6}%`).join(', ')})`;

export function InnerEarPanel({ result, ears, boneShown, onBone, glass, onGlass }: {
  result: InnerEarResult; ears?: Ears; boneShown: boolean; onBone: (shown: boolean) => void; glass: boolean; onGlass: (glass: boolean) => void;
}) {
  const { t } = useTranslation();
  const { measures } = result.scene;
  const choice = useElectrodeChoice();
  const sides: ElectrodeSide[] = measures.A_mm !== null && measures.B_mm !== null ? [{ side: 'one', a: measures.A_mm, b: measures.B_mm }] : [];
  const { contacts, placed } = electrodeResults(choice, sides, null), notes = electrodeNotes(t, choice, placed, null), rangeLine = t('electrode.rangeNone');
  const { timings } = result, seconds = (ms: number) => (ms / 1000).toFixed(1);
  const model = timings.sessions + timings.locatorInput + timings.locator + timings.measurerInput + timings.measurer + timings.outline;
  const picked = ears?.side && ears.found[ears.side], mm = (value: number) => value.toFixed(1);
  const fromFinder = Math.hypot(...result.found.map((value, axis) => value - result.searched[axis]));
  const finder = ears ? ears.found.timings.input + ears.found.timings.session + ears.found.timings.finder : 0;
  return <>
    <section>
      <h3>{t('innerEar.fromOutline')}</h3>
      <dl className="v3d-inner-ear-values">
        <dt>A</dt><dd>{measures.A_mm?.toFixed(2)} mm</dd>
        <dt>B</dt><dd>{measures.B_mm?.toFixed(2)} mm</dd>
        <dt>{t('cochlea.firstTurn')}</dt><dd>{measures.L360_mm?.toFixed(2)} mm</dd>
      </dl>
      <p className="field-help">{t('innerEar.firstTurnNote')}</p>
    </section>
    <section>
      <ul className="v3d-inner-ear-legend">
        <li><span className="v3d-swatch-wall" style={{ background: WALL_GRADIENT }} />{t('innerEar.legendWall')}</li>
        <li><span className="v3d-swatch-dots" />{t('innerEar.legendBeyond')}</li>
      </ul>
      <label className="anatomy-row">
        <span className="anatomy-name">{t('innerEar.glass')}</span>
        <input type="checkbox" role="switch" checked={glass} onChange={event => onGlass(event.target.checked)} />
      </label>
      <label className="anatomy-row">
        <span className="anatomy-name">{t('innerEar.bone')}</span>
        <input type="checkbox" role="switch" checked={boneShown} onChange={event => onBone(event.target.checked)} />
      </label>
    </section>
    <section className="cochlea-readout">
      <ElectrodeTable choice={choice} sides={sides} contacts={contacts} placed={placed} notes={notes} inputs={null} />
      {choice.array?.estimate.available && <>
        <p className="field-help">{rangeLine}</p>
        <details className="anatomy-details"><summary>{t('anatomy.details')}</summary>{notes.filter(note => note !== rangeLine).map(note => <p key={note} className="field-help">{note}</p>)}</details>
      </>}
    </section>
    <details className="anatomy-about">
      <summary>{t('innerEar.about')}</summary>
      {ears && picked ? <>
        <p className="field-help">{t('innerEar.finderFound', { cube: FINDER.n * FINDER.mm, apart: mm(ears.found.apartMm), mirror: mm(picked.disagreementMm) })}</p>
        <p className="field-help">{t('innerEar.windowEar', { search: SEARCH_MM.toFixed(1), distance: mm(fromFinder), outline: OUTLINE_MM.toFixed(1) })}</p>
      </> : <p className="field-help">{t('innerEar.window', { search: SEARCH_MM.toFixed(1), outline: OUTLINE_MM.toFixed(1) })}</p>}
      <p className="field-help" data-timings={JSON.stringify({ ...timings, threads: result.threads, isolated: result.isolated, ...(ears ? { finder: ears.found.timings } : {}) })}>
        {ears && t('innerEar.finderTime', { finder: seconds(finder) })}
        {t('innerEar.timings', { model: seconds(model), surface: seconds(timings.surface), measurement: seconds(timings.measurement), threads: result.threads })}
      </p>
    </details>
  </>;
}
