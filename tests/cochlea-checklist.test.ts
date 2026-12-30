import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { restoreGlobals, stubGlobal } from './support';
import { readSettings } from '../src/ui/workspaceHelpers';
import { caliperLabel, caliperReport, caliperResult, caliperShort, caliperView, onCaliperPlane, sectionView } from '../src/imaging/calipers';
import { cochleaEstimate, pairCochlea, SAME_PLANE_MM } from '../src/imaging/cochlea';
import { slabSampling, slabThicknesses, SLAB_THICKNESSES } from '../src/imaging/slab';
import { cochleaReading } from '../src/ui/cochleaReading';
import { keepCaliper, keepChecklist, keptChecklist } from '../src/ui/checklistStore';
import { answerByKey, caliperNote, checklistGroups, checklistRows, checklistSummary, CHECKLISTS, isCochleaItem, recordCaliper, startingKind, unmarkedItems, type ChecklistState, type Notes, type SliceNote } from '../src/ui/preopChecklist';
import { researchFeatures, withResearch } from '../src/ui/research';
import { translate } from '../src/i18n';
import type { CaliperTag, Series, Vec3, ViewState } from '../src/model';

const close = (actual: number, expected: number, tolerance: number, what: string) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual}, not ${expected} ± ${tolerance}`);
// A doubly tilted cochlear view: its normal 20° out of the axial plane and 35° round from coronal.
const radians = (degrees: number) => degrees * Math.PI / 180;
const NORMAL: Vec3 = [Math.sin(radians(35)) * Math.cos(radians(20)), Math.cos(radians(35)) * Math.cos(radians(20)), Math.sin(radians(20))];
/** Two unit directions in that plane, square to each other. */
const U: Vec3 = (() => { const n = Math.hypot(NORMAL[1], NORMAL[0]); return [NORMAL[1] / n, -NORMAL[0] / n, 0]; })();
const V: Vec3 = [NORMAL[1] * U[2] - NORMAL[2] * U[1], NORMAL[2] * U[0] - NORMAL[0] * U[2], NORMAL[0] * U[1] - NORMAL[1] * U[0]];
const CENTRE: Vec3 = [-30, 0, 0];
/** A point of the plane `along` U and `across` V from the centre, `off` mm along its normal. */
const at = (along: number, across: number, off = 0): Vec3 => [0, 1, 2].map(i => CENTRE[i] + along * U[i] + across * V[i] + off * NORMAL[i]) as Vec3;
const tag = (kind: 'cochleaA' | 'cochleaB', side: 'right' | 'left' = 'right', normal: Vec3 = NORMAL): CaliperTag => ({ kind, item: kind === 'cochleaA' ? 'cochlea-a' : 'cochlea-b', side, up: V, normal });
/** The note a cochlea caliper drawing leaves on a side, as the app records it. */
function noted(kind: 'cochleaA' | 'cochleaB', points: Vec3[], side: 'right' | 'left' = 'right', normal: Vec3 = NORMAL): SliceNote & { caliper: NonNullable<SliceNote['caliper']> } {
  const caliperTag = tag(kind, side, normal), result = caliperResult(caliperTag, points, 1);
  return { seriesId: 'ct', slice: 40, shown: '41/120', plane: 'coronal', mode: 'mpr', oblique: [20, -35], tilt: 40, caliper: caliperNote(`${kind}-${side}`, caliperTag, points, result) };
}
// A of 9.08 mm from the round window through the axis, B of 7.28 mm square to it through the axis.
const A_POINTS: [Vec3, Vec3] = [at(-5.2, 0), at(3.88, 0)], B_POINTS: [Vec3, Vec3] = [at(-0.6, -3.9), at(-0.6, 3.38)];

describe('research flag', () => {
  afterEach(restoreGlobals);

  it('is off by default and kept with the workspace settings', () => {
    assert.deepEqual(readSettings().research, [], 'Off where nothing is stored, or storage is unavailable.');
    const stored = (value: unknown) => stubGlobal('localStorage', { getItem: (key: string) => key === 'veacom:workspace:v2' ? JSON.stringify(value) : null });
    stored({ linked: false });
    assert.deepEqual(readSettings().research, [], 'Settings saved before the feature existed leave it off.');
    stored({ research: ['cochlea', 'unknown'] });
    assert.deepEqual(readSettings().research, ['cochlea'], 'Turned on, it is read back after a restart.');
    stored({ research: 'cochlea' });
    assert.deepEqual(readSettings().research, []);
  });

  it('turns on only the features a stored setting names', () => {
    for (const stored of [undefined, null, '', 'cochlea', true, {}, [], ['cochlear'], [1]]) assert.deepEqual(researchFeatures(stored), [], JSON.stringify(stored));
    assert.deepEqual(researchFeatures(['other', 'cochlea', 'cochlea']), ['cochlea']);
    assert.deepEqual(withResearch([], 'cochlea', true), ['cochlea']);
    assert.deepEqual(withResearch(['cochlea'], 'cochlea', true), ['cochlea']);
    assert.deepEqual(withResearch(['cochlea'], 'cochlea', false), []);
  });

  it('says in both languages that it is a research feature, not for clinical use', () => {
    assert.equal(translate('en', 'research.cochleaOn'), 'Cochlea measurement is on: a research feature, not for clinical use.');
    assert.equal(translate('tr', 'research.cochleaOn'), 'Koklea ölçümü açık: araştırma özelliğidir, klinik kullanım için değildir.');
    assert.match(translate('en', 'research.cochleaHelp'), /Research feature, not for clinical use\.$/);
    assert.match(translate('tr', 'research.cochleaHelp'), /Araştırma özelliğidir, klinik kullanım için değildir\.$/);
    assert.equal(translate('tr', 'research.cochlea'), 'Koklea ölçümü');
  });

  it('leaves the checklists and the slab menu as they are while off', () => {
    assert.deepEqual(checklistGroups('temporal'), CHECKLISTS.temporal.groups);
    assert.deepEqual(checklistGroups('temporal', false), CHECKLISTS.temporal.groups);
    assert.deepEqual(checklistGroups('pns', true), CHECKLISTS.pns.groups, 'Only the temporal-bone list takes the cochlea rows.');
    assert.deepEqual(slabThicknesses(false), SLAB_THICKNESSES);
    assert.deepEqual(slabThicknesses(true), [1, ...SLAB_THICKNESSES]);
    const off = checklistRows('temporal', {}, {}, 'en').flatMap(group => group.items).map(item => item.id);
    assert.ok(!off.includes('cochlea-a') && !off.includes('cochlea-b'));
  });

  it('adds A and B to every view of the temporal-bone list together, never to one alone', () => {
    const groups = checklistGroups('temporal', true), ids = groups.flatMap(group => group.items).map(item => item.id);
    assert.deepEqual(ids.slice(-2), ['cochlea-a', 'cochlea-b']);
    assert.equal(groups.at(-1)?.title.en, 'Cochlea · research');
    assert.deepEqual(checklistRows('temporal', {}, {}, 'en', true).flatMap(group => group.items).map(item => item.id), ids);
    assert.deepEqual(unmarkedItems('temporal', {}, {}, true), ids);
    // Measured on the right, the rows go into the copy, the left as –; the estimates stay out of it.
    const notes: Notes = { 'cochlea-a': { right: noted('cochleaA', A_POINTS) }, 'cochlea-b': { right: noted('cochleaB', B_POINTS) } };
    const unmarked = unmarkedItems('temporal', {}, notes, true);
    assert.ok(!unmarked.includes('cochlea-a') && !unmarked.includes('cochlea-b'), 'A measured row is no longer unmarked.');
    const text = checklistSummary('temporal', {}, notes, 'en', true);
    assert.ok(text.includes('Cochlea A: Right 9.08 mm (slice 41/120, coronal oblique 40°), Left –'), text);
    assert.ok(text.includes('Cochlea B: Right 7.28 mm (slice 41/120, coronal oblique 40°), Left –'), text);
    assert.ok(!/turn|mean error|≈/.test(text), 'No estimate goes into the copy.');
    assert.ok(!checklistSummary('temporal', {}, notes, 'en').includes('Cochlea'), 'With the feature off, its rows are not copied.');
    assert.ok(checklistSummary('temporal', {}, notes, 'tr', true).includes('Koklea A: Sağ 9.08 mm (kesit 41/120, koronal oblik 40°), Sol –'));
  });

  it('knows exactly the rows it adds', () => {
    const ids = (research: boolean) => checklistGroups('temporal', research).flatMap(group => group.items).map(item => item.id);
    const added = ids(true).filter(id => !ids(false).includes(id));
    assert.deepEqual(ids(true).filter(isCochleaItem), added, 'Exactly the rows the switch adds.');
    assert.deepEqual(CHECKLISTS.pns.groups.flatMap(group => group.items).map(item => item.id).filter(isCochleaItem), []);
  });
});

describe('cochlea calipers', () => {
  it('measure A and B as the distance between the two points, on any plane but a projection', () => {
    assert.ok(onCaliperPlane('cochleaA', V, NORMAL) && onCaliperPlane('cochleaB', [0, 0, 1], [0, 0, 1]));
    const measured = caliperResult(tag('cochleaA'), A_POINTS, 1);
    assert.ok('reading' in measured && measured.reading.kind === 'cochlea');
    close(measured.reading.size, 9.08, 1e-9, 'A');
    assert.equal(caliperShort(measured, 'en'), '9.08 mm');
    assert.equal(caliperReport(measured, 'en'), '9.08 mm');
    assert.equal(caliperLabel(tag('cochleaA'), measured, 'en'), 'Cochlea A right 9.08 mm');
    assert.equal(caliperLabel(tag('cochleaB', 'left'), caliperResult(tag('cochleaB', 'left'), B_POINTS, 1), 'tr'), 'Koklea B sol 7.28 mm');
    // A calibration scales it; unknown spacing, a missing point or one point twice give nothing.
    const scaled = caliperResult(tag('cochleaA'), A_POINTS, 1.1);
    assert.ok('reading' in scaled && scaled.reading.kind === 'cochlea');
    close(scaled.reading.size, 9.988, 1e-9, 'calibrated A');
    assert.deepEqual(caliperResult(tag('cochleaA'), A_POINTS, null), { unavailable: 'caliper.noSpacing', side: 'right' });
    assert.deepEqual(caliperResult(tag('cochleaA'), [A_POINTS[0]], 1), { unavailable: 'caliper.incomplete', side: 'right' });
    assert.deepEqual(caliperResult(tag('cochleaA'), [A_POINTS[0], A_POINTS[0]], 1), { unavailable: 'caliper.samePoint', side: 'right' });
  });

  it('keep the plane the reader set, and only ask for the bone window and a section', () => {
    const series = { valueUnit: 'HU', canReconstruct: true, sourceFramesOnly: false, components: 1 } as Series;
    const view = { plane: 'coronal', mode: 'mpr', oblique: [20, -35], slice: 40, windowWidth: 400, windowCenter: 40 } as ViewState;
    assert.deepEqual(sectionView(series, view), { plane: false, window: true, patch: { windowWidth: 1500, windowCenter: 300, windowMode: 'manual' } });
    assert.equal(sectionView(series, { ...view, windowWidth: 4000, windowCenter: 700 }), null);
    assert.deepEqual(sectionView(series, { ...view, projection: 'mip' }), { blocked: 'caliper.needsSection' });
    assert.deepEqual(caliperView('cochleaB', series, view, CENTRE, true), sectionView(series, view));
  });

  it('record each side apart, and never take an answer from the reader', () => {
    let state: ChecklistState = { kind: 'temporal', answers: {}, notes: {} };
    state = recordCaliper(state, 'cochlea-a', 'right', noted('cochleaA', A_POINTS));
    state = recordCaliper(state, 'cochlea-a', 'left', noted('cochleaA', [at(0, 0), at(8.5, 0)], 'left'));
    assert.deepEqual(state.answers['cochlea-a'], {});
    const items = checklistGroups('temporal', true).flatMap(group => group.items);
    assert.equal(answerByKey(state, items, { row: items.length - 2, side: 'right' }, 0, false), null, 'Alt+1 answers nothing on a measured row.');
    const rows = checklistRows('temporal', state.answers, state.notes, 'en', true).at(-1)?.items ?? [];
    assert.deepEqual(rows.map(row => row.sides.map(side => [side.word, side.marked])), [[['9.08 mm', true], ['8.50 mm', true]], [['–', false], ['–', false]]]);
  });

  it('never count a line that could not be measured, and say why in the copy beside a measured side', () => {
    const same = noted('cochleaA', [A_POINTS[0], A_POINTS[0]], 'left');
    assert.deepEqual(same.caliper.result, { unavailable: 'caliper.samePoint', side: 'left' });
    const sides = (notes: Notes) => checklistRows('temporal', {}, notes, 'en', true).at(-1)?.items[0].sides.map(side => [side.word, side.marked]);
    // Alone, it leaves the row unmarked and out of the copy.
    const alone: Notes = { 'cochlea-a': { left: same } };
    assert.deepEqual(sides(alone), [['–', false], ['Unavailable: both points are the same', false]]);
    assert.ok(unmarkedItems('temporal', {}, alone, true).includes('cochlea-a'));
    assert.ok(!checklistSummary('temporal', {}, alone, 'en', true).includes('Cochlea A'));
    // Beside a measured side, the copy says why this one has no value; the readout has nothing to estimate from.
    const beside: Notes = { 'cochlea-a': { right: noted('cochleaA', A_POINTS), left: same } };
    assert.ok(checklistSummary('temporal', {}, beside, 'en', true).includes('Cochlea A: Right 9.08 mm (slice 41/120, coronal oblique 40°), Left Unavailable: both points are the same (slice 41/120, coronal oblique 40°)'));
    assert.deepEqual(cochleaReading(beside, 'left'), { why: 'measure' });
  });
});

describe('a CT whose descriptions name no checklist', () => {
  const ct = (description: string) => ({ modality: 'CT', description } as Series);

  it('starts on the temporal-bone list only when the cochlea rows are wanted', () => {
    assert.equal(startingKind(ct('Head 1.0 H70h'), false), 'pns');
    assert.equal(startingKind(ct('Head 1.0 H70h'), true), 'temporal');
    // Where the descriptions name a list, they decide.
    assert.equal(startingKind(ct('Paranasal sinus'), true), 'pns');
    assert.equal(startingKind(ct('Temporal bone'), false), 'temporal');
  });

  it('keeps a cochlea caliper’s record on the temporal-bone list, where its row is', () => {
    keepCaliper('unnamed-study', ct('Head 1.0 H70h'), 'cochlea-a', 'right', noted('cochleaA', A_POINTS));
    assert.equal(keptChecklist('unnamed-study')?.kind, 'temporal');
    assert.equal(checklistRows('temporal', {}, keptChecklist('unnamed-study')?.notes ?? {}, 'en', true).at(-1)?.items[0].sides[0].word, '9.08 mm');
  });

  it('leaves a study with something kept on the list it is on', () => {
    keepChecklist('sinus-list-study', { kind: 'pns', answers: { keros: { right: '1' } }, notes: {} });
    keepCaliper('sinus-list-study', ct('Head 1.0 H70h'), 'cochlea-a', 'right', noted('cochleaA', A_POINTS));
    assert.equal(keptChecklist('sinus-list-study')?.kind, 'pns');
  });
});

describe('A and B together', () => {
  it('estimate the lengths and angles when B lies on A’s plane, square to it and crossing it', () => {
    const pair = pairCochlea({ points: A_POINTS, normal: NORMAL }, { points: B_POINTS, normal: NORMAL });
    assert.ok(!('unavailable' in pair));
    close(pair.angle, 90, 1e-6, 'angle');
    assert.deepEqual(pair.cautions, []);
    const notes: Notes = { 'cochlea-a': { right: noted('cochleaA', A_POINTS) }, 'cochlea-b': { right: noted('cochleaB', B_POINTS) } };
    const reading = cochleaReading(notes, 'right'), expected = cochleaEstimate(9.08, 7.28);
    assert.ok(reading.estimate && !('unavailable' in expected));
    close(reading.estimate.firstTurn, expected.firstTurn, 1e-6, 'first turn');
    close(reading.estimate.twoTurns, 36.283, 0.0005, 'two turns');
    assert.deepEqual(cochleaReading(notes, 'left'), { why: 'measure' });
    assert.deepEqual(cochleaReading({ 'cochlea-a': notes['cochlea-a'] }, 'right'), { a: reading.a, why: 'measure' });
  });

  it('give nothing when B is drawn on another plane or another series', () => {
    const tilted: Vec3 = [NORMAL[0] + 0.1, NORMAL[1], NORMAL[2]];
    assert.deepEqual(pairCochlea({ points: A_POINTS, normal: NORMAL }, { points: B_POINTS, normal: tilted }), { unavailable: 'plane' });
    const shift = ([x, y, z]: Vec3): Vec3 => [x + NORMAL[0] * (SAME_PLANE_MM + 0.1), y + NORMAL[1] * (SAME_PLANE_MM + 0.1), z + NORMAL[2] * (SAME_PLANE_MM + 0.1)];
    const offPlane: [Vec3, Vec3] = [shift(B_POINTS[0]), shift(B_POINTS[1])];
    assert.deepEqual(pairCochlea({ points: A_POINTS, normal: NORMAL }, { points: offPlane, normal: NORMAL }), { unavailable: 'plane' });
    const notes: Notes = { 'cochlea-a': { right: noted('cochleaA', A_POINTS) }, 'cochlea-b': { right: noted('cochleaB', offPlane) } };
    assert.equal(cochleaReading(notes, 'right').why, 'plane');
    assert.equal(cochleaReading(notes, 'right').estimate, undefined);
    const otherSeries: Notes = {
      'cochlea-a': { right: noted('cochleaA', A_POINTS) },
      'cochlea-b': { right: { ...noted('cochleaB', B_POINTS), seriesId: 'ct-other' } },
    };
    assert.equal(cochleaReading(otherSeries, 'right').why, 'plane');
    assert.equal(cochleaReading(otherSeries, 'right').estimate, undefined);
  });

  it('say when B is not square to A, or the two do not cross', () => {
    const slanted: [Vec3, Vec3] = [at(-3, -3.6), at(1.8, 3.6)];
    const pair = pairCochlea({ points: A_POINTS, normal: NORMAL }, { points: slanted, normal: NORMAL });
    assert.ok(!('unavailable' in pair) && pair.angle < 80);
    assert.deepEqual(pair.cautions, ['square']);
    const beside: [Vec3, Vec3] = [at(5, -3.9), at(5, 3.38)];
    const apart = pairCochlea({ points: A_POINTS, normal: NORMAL }, { points: beside, normal: NORMAL });
    assert.ok(!('unavailable' in apart));
    assert.deepEqual(apart.cautions, ['cross'], 'B beyond A’s end does not cross it.');
    // Still estimated, with what limits it said beside the numbers.
    const reading = cochleaReading({ 'cochlea-a': { right: noted('cochleaA', A_POINTS) }, 'cochlea-b': { right: noted('cochleaB', beside) } }, 'right');
    assert.ok(reading.estimate);
    assert.deepEqual(reading.pair?.cautions, ['cross']);
  });
});

describe('cochlea measurements kept', () => {
  it('are saved and recovered with their role, whatever the research flag', async () => {
    const direction = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const frames = [1, 2, 3].map((number, index) => ({ sopInstanceUid: '1.2.345.10', sourceFrameNumber: number, origin: [0, 0, index] as Vec3, spacing: [1, 1, 1] as Vec3,
      direction, spacingKnown: true, positionKnown: true, orientationKnown: true }));
    const series = { id: 'stack', patientId: 'TEST-A', patientName: 'SYNTHETIC^SAME', patientKey: 'issued-test-id', studyUid: '1.2.345', uid: '1.2.345.2',
      frameOfReferenceUid: '1.2.345.11', seriesNumber: 1, studyDate: '', description: '', modality: 'CT', dimensions: [8, 8, 3], spacing: [1, 1, 1], origin: [0, 0, 0],
      direction, windowCenter: 40, windowWidth: 400, valueUnit: 'HU', suvFactor: null, canReconstruct: true, warnings: [], photometricInterpretation: 'MONOCHROME2',
      frameMetadata: frames } as Series;
    const { measurementScope, recoverMeasurement, saveMeasurement } = await import('../src/domain/measurementRecovery');
    const scope = await measurementScope(series);
    assert.ok(scope);
    for (const kind of ['cochleaA', 'cochleaB'] as const) {
      const line = { id: `line-${kind}`, type: 'length' as const, mode: 'source' as const, sourceSopInstanceUid: frames[1].sopInstanceUid, sourceFrame: 1, sourceFrameNumber: 2,
        slice: 1, plane: 'axial' as const, points: [[1, 2, 1], [5, 2, 1]] as Vec3[], caliper: { kind, item: kind === 'cochleaA' ? 'cochlea-a' : 'cochlea-b', side: 'left' as const, up: [0, -1, 0] as Vec3, normal: [0, 0, 1] as Vec3 } };
      const record = await saveMeasurement(series, scope, line);
      assert.deepEqual(await recoverMeasurement(series, scope, record), line);
    }
  });
});

describe('the cochlear view slab', () => {
  it('takes three samples on a doubly tilted plane of a 0.3 × 0.3 × 0.4 mm temporal-bone grid', () => {
    const series = { id: 't', dimensions: [101, 101, 61], spacing: [0.3, 0.3, 0.4], origin: [-45, -15, -12], direction: [1, 0, 0, 0, 1, 0, 0, 0, 1],
      canReconstruct: true, valueUnit: 'HU', components: 1 } as Series;
    const view = { plane: 'coronal', mode: 'mpr', oblique: [20, -35], slice: 50, slab: { mode: 'minip', thickness: 1 } } as ViewState;
    const sampling = slabSampling(series, view);
    assert.equal(sampling.mode, 2);
    assert.ok(sampling.half >= 1, `half ${sampling.half}`);
  });
});
