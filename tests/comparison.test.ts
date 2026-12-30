import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { matchComparison } from '../src/arrangements';
import { COMPARISONS } from '../src/arrangements/builtin';
import { bestCounterpart, counterpart } from '../src/arrangements/counterpart';
import { ctContrast } from '../src/domain/clinical';
import { levelSlice, patientMatch } from '../src/imaging/linking';
import { sequenceGuess } from '../src/ui/seriesNames';
import { en } from '../src/i18n/en';
import type { Series, ViewState } from '../src/model';

const series = (overrides: Partial<Series> = {}): Series => ({
  id: 's', uid: 'u', studyUid: 'now', patientKey: 'synthetic-patient', patientId: 'P', patientName: 'Synthetic', studyDate: '20000601', description: '', modality: 'CT',
  seriesNumber: 1, dimensions: [64, 64, 21], spacing: [1, 1, 5], origin: [0, 0, 0], direction: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  windowCenter: 40, windowWidth: 400, valueUnit: 'HU', suvFactor: null, canReconstruct: true, warnings: [], photometricInterpretation: 'MONOCHROME2',
  frameOfReferenceUid: 'frame-now', orientationKnown: true, positionKnown: true, ...overrides,
});
const view = (extra: Partial<ViewState> = {}): ViewState => ({ mode: 'source', windowMode: 'dicom', plane: 'axial', slice: 0, windowCenter: 40, windowWidth: 400, zoom: 1, pan: [0, 0], rotation: 0, flipX: false, flipY: false, inverted: false, ...extra });
const SAGITTAL = [0, 0, 1, 1, 0, 0, 0, 1, 0];
const mr = (id: string, kind: 't1' | 't1c' | 't2', extra: Partial<Series> = {}) => series({ id, modality: 'MR', valueUnit: '', description: kind,
  ...(kind === 't2' ? { repetitionTime: 4000, echoTime: 100 } : { repetitionTime: 500, echoTime: 10 }), ...(kind === 't1c' ? { contrastBolusAgent: 'Gadolinium' } : {}), ...extra });
/** A series of an earlier study of the same patient. */
const earlier = (item: Series, date = '19991201') => ({ ...item, id: `${item.id}@${date}`, studyUid: `study-${date}`, studyDate: date, frameOfReferenceUid: `frame-${date}` });

describe('the comparison arrangements', () => {
  it('are plain data whose names and notices exist', () => {
    assert.deepEqual(JSON.parse(JSON.stringify(COMPARISONS)), COMPARISONS);
    for (const arrangement of COMPARISONS) {
      assert.ok(arrangement.name && arrangement.name in en, arrangement.id);
      assert.ok(arrangement.notice && arrangement.notice.key in en, arrangement.id);
      // With a counterpart beside the series, the note says which study it is from.
      assert.equal(/\{date\}/.test(en[arrangement.notice.key]), arrangement.panes.length === 2, `${arrangement.id} says the other study's date`);
      for (const pane of arrangement.panes) assert.ok(pane.role in arrangement.roles, `${arrangement.id}: ${pane.role}`);
      assert.equal(arrangement.panes.filter(pane => pane.asShown).length, 1, `${arrangement.id} keeps the reader's pane as shown`);
    }
  });
});

describe('the counterpart of a series in another study', () => {
  const t1 = mr('t1', 't1'), t1c = mr('t1c', 't1c'), t2 = mr('t2', 't2');
  it('reads the fixtures as the sequences they are meant to be', () => {
    assert.deepEqual([t1, t1c, t2].map(item => sequenceGuess(item)?.role), ['t1', 't1c', 't2']);
  });
  it('for MR is the same likely sequence in the same plane, whatever it is called', () => {
    assert.ok(counterpart(t2, earlier({ ...t2, description: 'AX T2 TSE' })));
    assert.equal(counterpart(t2, earlier(t1)), null);
    assert.equal(counterpart(t1, earlier(t1c)), null, 'T1 with contrast is not T1');
    assert.equal(counterpart(t2, earlier({ ...t2, direction: SAGITTAL })), null);
  });
  it('for the b = 0 part of a diffusion series is the b = 0 part, told by the other parts loaded', () => {
    // As the reader lists a diffusion series: a part for each b-value, sharing the Series Instance UID.
    const part = (b: number) => series({ id: `b${b}`, uid: 'diffusion', modality: 'MR', valueUnit: '', description: 'Site code 7', repetitionTime: 5000, echoTime: 90, diffusionBValue: b });
    const b0 = part(0), b1000 = part(1000), before = [earlier(b0), earlier(b1000), earlier(t2)];
    const session = [b0, b1000, t2, ...before];
    assert.equal(sequenceGuess(b0)?.label, 'T2 Axial', 'by itself its timing is that of a T2 series');
    assert.equal(sequenceGuess(b0, undefined, session)?.label, 'DWI b0');
    assert.equal(sequenceGuess(b1000, undefined, session)?.label, 'DWI b1000');
    assert.equal(bestCounterpart(b0, before, session)?.id, before[0].id);
    assert.equal(bestCounterpart(b1000, before, session)?.id, before[1].id);
    assert.equal(bestCounterpart(t2, before, session)?.id, before[2].id, 'a T2 series is not paired with the b = 0 part');
    assert.equal(matchComparison(b0, session)!.roles.prior.id, before[0].id);
  });
  it('for an MR whose sequence cannot be told is only a series of the same description and plane', () => {
    const unknown = series({ id: 'x', modality: 'MR', valueUnit: '', description: 'Site code 7' });
    assert.equal(sequenceGuess(unknown), null);
    assert.ok(counterpart(unknown, earlier(unknown)));
    assert.equal(counterpart(unknown, earlier({ ...unknown, description: 'Site code 8' })), null);
    assert.equal(counterpart(unknown, earlier(t2)), null);
    // One of the two studies names a set its text is not in, so its Turkish letters are read another way.
    const turkish = { ...unknown, description: 'Göğüs ışın' };
    assert.ok(counterpart(turkish, earlier({ ...turkish, description: 'GÖÐÜS_IÞIN' })));
  });
  it('for CT prefers the same contrast state, then the same name, the same stored look and the nearer thickness', () => {
    const soft = series({ id: 'soft', description: 'Abdomen 5.0 B31f', sliceThickness: 5 });
    const lung = series({ id: 'lung', description: 'Lung 1.0 B70f', sliceThickness: 1, windowCenter: -600, windowWidth: 1500, dimensions: [64, 64, 101], spacing: [1, 1, 1] });
    const enhanced = { ...soft, id: 'venous', description: 'Venous 5.0', contrastBolusAgent: 'Iohexol' };
    const before = [soft, lung, enhanced].map(item => earlier(item));
    assert.equal(bestCounterpart(soft, before)?.id, 'soft@19991201');
    assert.equal(bestCounterpart(lung, before)?.id, 'lung@19991201');
    assert.equal(bestCounterpart(enhanced, before)?.id, 'venous@19991201');
    // Renamed between the two scans: the stored look and the thickness still tell lung from soft tissue.
    const renamed = before.map(item => ({ ...item, description: `${item.description} (old protocol)` }));
    assert.equal(bestCounterpart(lung, renamed)?.id, 'lung@19991201');
    assert.equal(bestCounterpart(soft, renamed)?.id, 'soft@19991201');
    assert.equal(counterpart(soft, earlier({ ...soft, direction: SAGITTAL })), null, 'another plane is not a counterpart');
    assert.equal(counterpart(soft, earlier({ ...soft, canReconstruct: false })), null, 'a scout is not a volume\'s counterpart');
  });
  it('is never a series of another part of the body, where both record theirs', () => {
    const brain = { ...t2, bodyPartExamined: 'BRAIN' };
    assert.ok(counterpart(brain, earlier({ ...brain, bodyPartExamined: 'HEAD' })), 'HEAD and BRAIN are one part');
    assert.ok(counterpart(brain, earlier(t2)), 'a part that is not recorded decides nothing');
    assert.equal(counterpart(brain, earlier({ ...brain, bodyPartExamined: 'KNEE' })), null);
    const chest = series({ bodyPartExamined: 'CHEST' });
    assert.ok(counterpart(chest, earlier({ ...chest, bodyPartExamined: 'CHESTABDPELVIS' })));
    assert.ok(counterpart(chest, earlier({ ...chest, bodyPartExamined: 'Thorax' })));
    assert.equal(counterpart(chest, earlier({ ...chest, bodyPartExamined: 'ABDOMEN' })), null);
    const spine = series({ bodyPartExamined: 'L-SPINE' });
    assert.ok(counterpart(spine, earlier({ ...spine, bodyPartExamined: 'SPINE' })));
    assert.equal(counterpart(spine, earlier({ ...spine, bodyPartExamined: 'TSPINE' })), null);
    assert.equal(counterpart(series({ bodyPartExamined: 'EAR' }), earlier(series({ bodyPartExamined: 'HEART' }))), null, 'a name inside another name is not that part');
    // Nor is a name that only begins or ends with another; a whole word in common is, but not the side.
    const part = (name: string) => series({ bodyPartExamined: name });
    assert.equal(counterpart(part('HIP'), earlier(part('HIPPOCAMPUS'))), null);
    assert.equal(counterpart(part('ARM'), earlier(part('FOREARM'))), null);
    assert.equal(counterpart(part('KNEE LEFT'), earlier(part('KNEE RIGHT'))), null);
    assert.equal(counterpart(part('RT KNEE'), earlier(part('KNEE L'))), null);
    assert.ok(counterpart(part('KNEE LEFT'), earlier(part('LT KNEE'))));
    assert.ok(counterpart(part('KNEE LEFT'), earlier(part('KNEE'))));
    assert.ok(counterpart(part('KNEE LEFT'), earlier(part('BILATERAL KNEE'))));
    assert.equal(counterpart(part('KNEE LEFT'), earlier(part('ANKLE LEFT'))), null);
    assert.ok(counterpart(part('ABDOMEN_PELVIS'), earlier(part('ABDOMENPELVIS'))));
    assert.ok(counterpart(part('LUMBAR SPINE'), earlier(part('LSPINE'))));
    assert.ok(counterpart(part('TLSPINE'), earlier(part('LSPINE'))));
    assert.equal(counterpart(part('C SPINE'), earlier(part('L SPINE'))), null, 'two levels of the spine share only the word');
    // A series whose files name several parts (the engine keeps them all) is of each of them, and of no other.
    const two = series({ bodyPartExamined: 'KNEE\\ANKLE\\FOOT' });
    assert.ok(counterpart(two, earlier({ ...two, bodyPartExamined: 'ANKLE' })));
    assert.equal(counterpart(two, earlier({ ...two, bodyPartExamined: 'HIP' })), null);
  });
  it('for other modalities is only a series of the same description; never another modality or a segmentation', () => {
    const chest = series({ id: 'cr', modality: 'CR', description: 'Chest PA', canReconstruct: false });
    assert.ok(counterpart(chest, earlier({ ...chest, description: 'chest  pa' })));
    assert.equal(counterpart(chest, earlier({ ...chest, description: 'Chest LAT' })), null);
    assert.equal(counterpart(chest, earlier({ ...chest, modality: 'DX' })), null);
    assert.equal(bestCounterpart(chest, []), null);
  });
});

describe('the comparison screen', () => {
  const t1 = mr('t1', 't1'), t2 = mr('t2', 't2', { seriesNumber: 2 }), now = [t1, t2];
  const plan = (picked: Series, session: Series[]) => matchComparison(picked, session);
  it('puts the earlier study\'s counterpart on the left and keeps the reader\'s series on the right', () => {
    const found = plan(t2, [...now, earlier(t1), earlier(t2)])!;
    assert.equal(found.arrangement.id, 'compare-prior');
    assert.deepEqual(found.grid, [1, 2]);
    assert.deepEqual(found.panes.map(pane => pane.series.id), ['t2@19991201', 't2']);
    assert.deepEqual(found.panes.map(pane => Boolean(pane.spec.asShown)), [false, true]);
    assert.equal(found.arrangement.link, 'level');
    assert.equal(found.arrangement.view, 'shared');
  });
  it('leaves the opposite knee out when side is recorded separately from Body Part Examined', () => {
    const left = series({ bodyPartExamined: 'KNEE', description: 'KNEE LEFT' });
    const right = earlier({ ...left, description: 'KNEE RIGHT' });
    assert.deepEqual(plan(left, [left, right])!.panes.map(pane => pane.series.id), [left.id]);
    const coded = { ...left, description: 'Axial', laterality: 'L' };
    const wrong = { ...right, description: 'Axial', laterality: 'R' };
    const correct = earlier(coded, '19980101');
    assert.equal(plan(coded, [coded, wrong, correct])!.roles.prior.id, correct.id);
    assert.ok(counterpart(coded, { ...wrong, laterality: 'L\\R' }));
  });
  it('takes the most recent earlier study that has a counterpart', () => {
    const found = plan(t2, [...now, earlier(t1, '19991201'), earlier(t2, '19980301'), earlier(t2, '19970101')])!;
    assert.equal(found.arrangement.id, 'compare-prior');
    assert.equal(found.roles.prior.id, 't2@19980301');
  });
  it('takes, of two copies of the earlier study, the one whose file names the patient as the series\' own does', () => {
    const misread = { keptPatientKey: 'misread' }, unicode = earlier(t2), latin5 = { ...unicode, ...misread, id: 'latin5' };
    for (const copies of [[unicode, latin5], [latin5, unicode]]) {
      assert.equal(plan(t2, [...now, ...copies])!.roles.prior.id, unicode.id);
      assert.equal(plan({ ...t2, ...misread }, [...copies, { ...t2, ...misread }])!.roles.prior.id, latin5.id);
    }
    assert.equal(plan(t2, [...now, latin5])!.roles.prior.id, latin5.id, 'the only copy');
  });
  it('passes over a nearer study of another part of the body', () => {
    const brain = { ...t2, bodyPartExamined: 'BRAIN' };
    const knee = earlier({ ...brain, bodyPartExamined: 'KNEE' }, '20000101');
    const found = plan(brain, [brain, knee, earlier(brain, '19990101')])!;
    assert.equal(found.roles.prior.id, 't2@19990101');
  });
  it('is not offered between two PET studies, which the PET follow-up screen compares', () => {
    const ct = series({ id: 'ct' }), pet = series({ id: 'pet', modality: 'PT', description: 'PET AC', valueUnit: 'BQML' });
    const both = [ct, pet, earlier(ct), earlier(pet)];
    assert.equal(plan(ct, both), null);
    assert.equal(plan(pet, both), null);
    assert.equal(plan(earlier(ct), both), null, 'nor from the earlier of the two');
    // A PET/CT is compared with an earlier CT alone, also when a PET/CT lies between the two.
    assert.equal(plan(ct, [ct, pet, earlier(ct)])?.roles.prior.id, 'ct@19991201');
    assert.equal(plan(ct, [...both, earlier(ct, '19980101')])?.roles.prior.id, 'ct@19980101');
  });
  it('leaves the left side empty when the earlier study has no counterpart: nothing of another kind is put there', () => {
    const found = plan(t2, [...now, earlier(t1)])!;
    assert.equal(found.arrangement.id, 'compare-prior-empty');
    assert.equal(found.arrangement.lead, 1);
    assert.deepEqual(found.panes.map(pane => pane.series.id), ['t2']);
    assert.equal(found.roles.other.studyDate, '19991201');
  });
  it('from the earlier study, puts the later study\'s counterpart on the right', () => {
    const old = earlier(t2), found = plan(old, [...now, earlier(t1), old])!;
    assert.equal(found.arrangement.id, 'compare-later');
    assert.deepEqual(found.panes.map(pane => pane.series.id), ['t2@19991201', 't2']);
    assert.deepEqual(found.panes.map(pane => Boolean(pane.spec.asShown)), [true, false]);
  });
  it('is not offered without another study of the same patient', () => {
    assert.equal(plan(t2, now), null);
    const stranger = { ...earlier(t2), patientId: 'Q', patientName: 'Other', patientKey: 'other-patient' };
    assert.equal(plan(t2, [...now, stranger]), null);
    assert.equal(plan(t2, [...now, { ...earlier(t2), studyDate: '' }]), null, 'a study without a date is neither earlier nor later');
  });
});

describe('whether a CT series was taken before or after contrast', () => {
  const ct = (id: string, extra: Partial<Series> = {}) => series({ id, description: 'Abdomen 5.0 B31f', ...extra });
  const agent = { contrastBolusAgent: 'Iohexol' };
  it('reads the series\' name, in Turkish and English, before an agent the scanner may have copied onto it', () => {
    for (const name of ['ABDOMEN KONTRASTSIZ', 'Abdomen native', 'Thorax NC', 'BATIN IVKM\'SİZ', 'Coronary artery calcium', 'Abdomen no contrast', 'THORAX NO-CONTRAST']) {
      assert.equal(ctContrast(ct('x', { description: name, ...agent }), []), 'pre', name);
    }
    for (const name of ['Abdomen arteriyel', 'PORTAL VENÖZ FAZ', 'Thorax +C', 'BT anjiyo', 'GEÇ FAZ']) {
      assert.equal(ctContrast(ct('x', { description: name }), []), 'post', name);
    }
  });
  it('compares the time of the take with the start of the injection', () => {
    const at = (time: string) => ct('x', { acquisitionTime: time, contrastBolusStartTime: '101700', ...agent });
    assert.equal(ctContrast(at('101500'), []), 'pre');
    assert.equal(ctContrast(at('101830'), []), 'post');
  });
  it('takes a series of a later take for one after contrast, where the study records contrast', () => {
    const takes = [ct('first', { acquisitionTime: '101500', ...agent }), ct('second', { acquisitionTime: '101700', ...agent }), ct('third', { acquisitionTime: '101800', ...agent })];
    assert.deepEqual(takes.map(item => ctContrast(item, takes)), [null, 'post', 'post'], 'the agent on the first take may have been copied from the later ones');
    // Another reconstruction of the first take is of the first take too; a scout before it is no take.
    const lung = ct('lung', { description: 'Lung 1.0 B70f', acquisitionTime: '101500', ...agent });
    const scout = ct('scout', { description: 'Topogram', acquisitionTime: '101200', canReconstruct: false, ...agent });
    assert.equal(ctContrast(lung, [scout, ...takes, lung]), null);
    assert.equal(ctContrast(takes[0], [scout, takes[0]]), 'post', 'a study taken once is as its agent says');
    // Taken twice with no contrast on record (inspiration and expiration): nothing is told.
    const plain = takes.map(item => ({ ...item, contrastBolusAgent: undefined }));
    assert.deepEqual(plain.map(item => ctContrast(item, plain)), [null, null, null]);
  });
  it('is not told for a series with no record of contrast, and is after contrast for one taken once with an agent', () => {
    assert.equal(ctContrast(ct('x'), []), null);
    assert.equal(ctContrast(ct('x', agent), []), 'post');
    // An agent element that says none was given is no record of contrast, on the series or for its study.
    const none = { contrastBolusAgent: 'NONE' };
    assert.equal(ctContrast(ct('x', none), []), null);
    const takes = [ct('first', { acquisitionTime: '101500', ...none }), ct('second', { acquisitionTime: '101700', ...none })];
    assert.deepEqual(takes.map(item => ctContrast(item, takes)), [null, null]);
  });
  it('puts a later take beside the earlier study\'s later take, though both studies name every take alike', () => {
    const now = [ct('n1', { acquisitionTime: '101500', ...agent }), ct('n2', { acquisitionTime: '101700', ...agent })];
    const before = now.map(item => earlier(item)), session = [...now, ...before];
    assert.equal(bestCounterpart(now[1], before, session)?.id, 'n2@19991201');
    // The first take, whose contrast is not told, is neither like nor unlike either: the first listed stands.
    assert.equal(bestCounterpart(now[0], before, session)?.id, 'n1@19991201');
  });
});

describe('whether two series are of one patient', () => {
  const one = series({ patientKey: 'key-one' });
  it('is the same for one patient, and different where an ID, a name or a birth date both record differs', () => {
    assert.equal(patientMatch(one, earlier(one)), 'same');
    assert.equal(patientMatch(one, { ...earlier(one), patientId: 'Q', patientKey: 'key-two' }), 'different');
    assert.equal(patientMatch(one, { ...earlier(one), patientName: 'Other', patientKey: 'key-two' }), 'different');
    assert.equal(patientMatch({ ...one, patientBirthDate: '19700101' }, { ...earlier(one), patientBirthDate: '19800101', patientKey: 'key-two' }), 'different');
  });
  it('takes both readings of a Turkish letter for the same one, as one of the two can name a set its text is not in', () => {
    const turkish = { ...one, patientId: 'Ş1', patientName: 'ŞAĞDIÇ^İnci Işık Tuğ' }, misread = { ...earlier(one), patientId: 'Þ1', patientName: 'ÞAÐDIÇ^Ýnci Iþýk Tuð' };
    assert.equal(patientMatch(turkish, misread), 'same');
    // Keys that hold for one study alone tell nothing, and neither does the letter.
    assert.equal(patientMatch(turkish, { ...misread, patientKey: 'key-two' }), 'unknown');
    assert.equal(patientMatch(turkish, { ...misread, patientName: 'ÐAÐDIÇ^Ýnci Iþýk Tuð', patientKey: 'key-two' }), 'different');
    // Without keys, the ID and the name in one study tell.
    assert.equal(patientMatch({ ...turkish, patientKey: undefined }, { ...misread, studyUid: turkish.studyUid, patientKey: undefined }), 'same');
  });
  it('is unknown, never different, where the field that would tell is missing in one of them', () => {
    // The same name, but only one of the two records an ID: nothing says they are two patients.
    assert.equal(patientMatch(one, { ...earlier(one), patientId: '', patientKey: 'key-no-id' }), 'unknown');
    assert.equal(patientMatch({ ...one, patientName: '' }, { ...earlier(one), patientKey: 'key-no-name' }), 'unknown');
    const unnamed = { ...earlier(one), patientId: '', patientName: ' ', patientKey: 'key-unnamed' };
    assert.equal(patientMatch(one, unnamed), 'unknown');
    assert.equal(patientMatch(unnamed, one), 'unknown');
    assert.equal(patientMatch(unnamed, { ...unnamed, studyUid: 'another-study', patientKey: 'key-other' }), 'unknown');
    // One ID and one name: the engine's keys alone, or two studies without keys, do not make two patients.
    assert.equal(patientMatch(one, { ...earlier(one), patientKey: 'key-two' }), 'unknown');
    assert.equal(patientMatch({ ...one, patientKey: undefined }, { ...earlier(one), patientKey: undefined }), 'unknown');
    assert.equal(patientMatch({ ...one, patientBirthDate: '19700101' }, { ...earlier(one), patientKey: 'key-two' }), 'unknown');
  });
});

describe('the level a series opens at beside another study', () => {
  const stack = (slices: number, extra: Partial<Series> = {}) => series({ dimensions: [64, 64, slices], ...extra });
  it('is as far through its own stack as the other is through its own', () => {
    assert.equal(levelSlice({ series: stack(21), view: view({ slice: 10 }) }, { series: stack(41), view: view() }), 20);
    assert.equal(levelSlice({ series: stack(21), view: view({ slice: 0 }) }, { series: stack(41), view: view({ slice: 7 }) }), 0);
    assert.equal(levelSlice({ series: stack(21), view: view({ slice: 20 }) }, { series: stack(41), view: view() }), 40);
  });
  it('goes the same way in the patient when one stack is stored the other way round', () => {
    const reversed = stack(41, { direction: [1, 0, 0, 0, 1, 0, 0, 0, -1], origin: [0, 0, 200] });
    assert.equal(levelSlice({ series: stack(21), view: view({ slice: 5 }) }, { series: reversed, view: view() }), 30);
  });
  it('keeps the slice of a stack too short to place', () => {
    assert.equal(levelSlice({ series: stack(1), view: view() }, { series: stack(41), view: view({ slice: 12 }) }), 12);
    assert.equal(levelSlice({ series: stack(21), view: view({ slice: 10 }) }, { series: stack(1), view: view() }), 0);
  });
});
