import { comparedPrior, movedForRestoration, petStorageKeys, previousMeasurements, reconstructedSeriesDigest, keptAnnotations, mergeRestored, seriesRecord } from '../src/imaging/usePetStudies';
import { comparisonTracer, sameTracer } from '../src/imaging/petTracer';
import { sphereOf } from '../src/imaging/voi';
import type { Annotation, Series, Volume } from '../src/model';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isKept, patientDigest, priorRecord, readPetStudies, sameSeriesRecord, storedAcquisition, uidDigest, withPetSeries, withSeriesMoved, withStudyGlucose, type PetSeriesRecord, type PetStudyRecords } from '../src/domain/petStudies';

const study = 'a'.repeat(64), series = 'b'.repeat(64), other = 'c'.repeat(64);
const liver: PetSeriesRecord = { references: { liver: { center: [-80, -10, -218], radius: 15 } } };
const lesion: Annotation = { id: 'drawn', type: 'sphere', label: 'L9', points: [[0, 0, 0], [5, 0, 0]], plane: 'axial', slice: 0 };

describe('PET study records kept on this computer', () => {
  it('know studies and series only by a SHA-256 digest of their UIDs', async () => {
    assert.equal(await uidDigest('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    assert.deepEqual(readPetStudies(JSON.stringify({ '1.2.840.113619.2.55': { savedAt: 1, series: { [series]: liver } } })), {});
    assert.deepEqual(readPetStudies(JSON.stringify({ [study]: { savedAt: 1, series: { '1.2.3': liver } } })), {});
  });

  it('finds only the matching pre-upgrade reconstruction or UID-only record for manual recovery', async () => {
    const pet = { id: 'new-reconstruction', previousPetId: 'old-reconstruction', uid: '1.2.3.4', studyUid: '1.2.3',
      patientId: 'patient', patientName: 'Synthetic', patientKey: 'a'.repeat(64), studyDate: '20000101' } as Series;
    const key = await petStorageKeys(pet);
    const oldPatient = await uidDigest('patient\u0000SYNTHETIC'), oldStudy = await uidDigest(pet.studyUid);
    const oldSeries = await reconstructedSeriesDigest({ uid: pet.uid, id: pet.previousPetId! });
    const legacy = withPetSeries({}, oldStudy, oldSeries, liver, 1, { patient: oldPatient, date: pet.studyDate });
    assert.ok(!legacy[key.study], 'no automatic restore under the issuer-aware key');
    assert.deepEqual(previousMeasurements(legacy, key), { study: oldStudy, series: oldSeries });
    assert.equal(previousMeasurements(legacy, await petStorageKeys({ ...pet, previousPetId: 'other-phase' })), undefined);
    assert.equal(previousMeasurements(legacy, await petStorageKeys({ ...pet, patientName: 'Other' })), undefined);
    assert.equal(previousMeasurements(legacy, await petStorageKeys({ ...pet, studyDate: '20010101' })), undefined);
    const uid = await uidDigest(pet.uid);
    assert.deepEqual(previousMeasurements(withPetSeries({}, oldStudy, uid, liver, 0), key), { study: oldStudy, series: uid });
  });

  it('moves what was kept under a study\'s own key to the key that joins an ID without an issuer across studies', async () => {
    const pet = { id: 'joined-reconstruction', studyScopedPetId: 'scoped-reconstruction', studyScopedPatientKey: 'e'.repeat(64), uid: '1.2.3.4',
      studyUid: '1.2.3', patientId: 'P1', patientName: 'SENTETIK^HASTA', patientKey: 'f'.repeat(64), studyDate: '20000101' } as Series;
    const key = await petStorageKeys(pet);
    const scopedStudy = await uidDigest(JSON.stringify([pet.studyScopedPatientKey, pet.studyUid]));
    const scopedSeries = await reconstructedSeriesDigest({ uid: pet.uid, id: pet.studyScopedPetId! });
    assert.deepEqual([key.scopedStudy, key.scopedSeries], [scopedStudy, scopedSeries]);
    assert.equal((await petStorageKeys({ ...pet, studyScopedPetId: undefined })).scopedStudy, undefined);
    const measured: PetSeriesRecord = { ...liver, tracer: 'fdg', lesions: [{ name: 'L1', center: [0, 0, 0], radius: 5 }], limitedView: true };
    const from = { study: scopedStudy, series: scopedSeries };
    const earlier = withStudyGlucose(withPetSeries({}, scopedStudy, scopedSeries, measured, 1, { patient: pet.studyScopedPatientKey, date: pet.studyDate }), scopedStudy, 6, 1);
    const moved = withSeriesMoved(earlier, from, key, 2, key);
    assert.deepEqual(moved, { [key.study]: { savedAt: 2, series: { [key.series]: measured }, patient: pet.patientKey, date: '20000101', glucose: 6 } });
    // A later study of the patient finds it as its prior by the joined key.
    assert.equal(priorRecord(moved, patientDigest(pet), '20010101', 'fdg')?.date, '20000101');
    // What the joined key already keeps stays, and a study that kept only a typed glucose moves too.
    assert.deepEqual(withSeriesMoved(withPetSeries(earlier, key.study, key.series, liver, 3, key), from, key, 4, key)[key.study].series[key.series], liver);
    assert.deepEqual(withSeriesMoved(withStudyGlucose({}, scopedStudy, 7, 1), from, key, 2, key), { [key.study]: { savedAt: 2, series: {}, patient: pet.patientKey, date: '20000101', glucose: 7 } });
    assert.equal(withSeriesMoved(earlier, { study: other, series: scopedSeries }, key, 2, key), earlier);
    // A series-UID-only record there is offered for the reader to confirm, as other earlier ones are.
    const uid = await uidDigest(pet.uid);
    assert.deepEqual(previousMeasurements(withPetSeries({}, scopedStudy, uid, liver, 0), key), { study: scopedStudy, series: uid });
  });

  const joinedPet = { id: 'joined-reconstruction', studyScopedPetId: 'scoped-reconstruction', studyScopedPatientKey: 'e'.repeat(64), uid: '1.2.3.4',
    studyUid: '1.2.3', patientId: 'P1', patientName: 'SENTETIK^HASTA', patientKey: 'f'.repeat(64), studyDate: '20000101' } as Series;

  it('takes in what a study\'s own key kept once: cleared under the joined key, it does not come back', async () => {
    const key = await petStorageKeys(joinedPet), from = { study: key.scopedStudy!, series: key.scopedSeries! };
    const old: PetSeriesRecord = { ...liver, lesions: [{ name: 'L1', center: [0, 0, 0], radius: 5 }], limitedView: true };
    const own: PetSeriesRecord = { references: { liver: { center: [-70, -10, -200], radius: 15 } } };
    const earlier = withStudyGlucose(withPetSeries({}, from.study, from.series, old, 1), from.study, 6, 1);
    // The joined key keeps measurements of its own: they stay, and the study's own key is emptied.
    const moved = withSeriesMoved(withPetSeries(earlier, key.study, key.series, own, 2, key), from, key, 3, key);
    assert.deepEqual(moved[key.study].series[key.series], own);
    assert.equal(moved[key.study].glucose, 6);
    assert.equal(moved[from.study], undefined);
    // Cleared there, and the study opened again: nothing comes back.
    const cleared = withPetSeries(moved, key.study, key.series, null, 4, key);
    assert.equal(withSeriesMoved(cleared, from, key, 5, key)[key.study]?.series[key.series], undefined);
    // Where the joined key keeps only the series' acquisition, the measurements join it.
    const acquisition = { uptakeSeconds: 3600, scannerModel: 'SYNTHETIC' };
    const joined = withSeriesMoved(withPetSeries(earlier, key.study, key.series, { references: {}, acquisition }, 2, key), from, key, 3, key);
    assert.deepEqual(joined[key.study].series[key.series], { ...old, acquisition });
    assert.equal(joined[from.study], undefined);
  });

  it('keeps a study whose Turkish letters were misread in the place earlier builds gave it, and finds it as a prior', async () => {
    // The same series as those builds read it, as it is read now, and in a copy whose text is in Unicode.
    const then: Series = { ...joinedPet, patientName: 'ÞAÐDIÇ^Ýnci Iþýk Tuð', patientKey: 'd'.repeat(64), previousPetId: 'old-reconstruction' };
    const now: Series = { ...then, patientName: 'ŞAĞDIÇ^İnci Işık Tuğ', patientKey: 'f'.repeat(64), keptPatientKey: then.patientKey };
    const earlier = await petStorageKeys(then), key = await petStorageKeys(now), copy = await petStorageKeys({ ...now, id: 'unicode-reconstruction', keptPatientKey: undefined });
    assert.deepEqual(key, { ...earlier, joinedPatient: now.patientKey, joinedStudy: copy.study });
    assert.deepEqual([copy.patient, copy.joinedPatient], [now.patientKey, undefined]);
    // Before issuer-aware keys the patient was a digest of the ID and the name as read.
    assert.equal(key.previousPatient, await uidDigest('P1\u0000ÞAÐDIÇ^ÝNCI IÞÝK TUÐ'));
    const measured = (name: string): PetSeriesRecord => ({ ...liver, tracer: 'fdg', lesions: [{ name, center: [0, 0, 0], radius: 5 }] });
    // The lesion that a later study in each set, and one those builds read, is compared with.
    const priors = (records: PetStudyRecords) => [key, copy, earlier].map(of =>
      priorRecord(readPetStudies(JSON.stringify(records)), of.patient, '20010101', 'fdg', false, of.joinedPatient)?.series.lesions?.[0].name);
    const stored = withPetSeries({}, earlier.study, earlier.series, measured('L1'), 1, earlier);
    assert.deepEqual(priors(stored), ['L1', undefined, 'L1']);
    assert.equal(isKept(stored, earlier, measured('L1')), true);
    assert.equal(isKept(stored, key, measured('L1')), false, 'the digest as read now is still to be kept');
    assert.equal(isKept(stored, { ...key, series: copy.series }, { references: {} }), false, 'whichever of its series is opened');
    assert.equal(isKept({}, key, { references: {} }), true, 'nothing to keep');
    // Kept again, it is found from either set, and still by those builds.
    const again = withPetSeries(stored, key.study, key.series, measured('L1'), 2, key);
    assert.deepEqual(priors(again), ['L1', 'L1', 'L1']);
    assert.equal(isKept(again, key, measured('L1')), true);
    const { joinedPatient, joinedStudy } = withStudyGlucose(again, key.study, 6, 3)[key.study];
    assert.deepEqual([joinedPatient, joinedStudy], [now.patientKey, copy.study]);
    // Opened from both copies the study has a record for each: a later study finds the one of its own set.
    const both = withPetSeries(again, copy.study, copy.series, measured('L2'), 3, copy);
    assert.deepEqual(priors(both), ['L1', 'L2', 'L1']);
    // A glucose typed for one copy counts for one that has none, but not one typed for another study of that day.
    const glucose = (records: PetStudyRecords, preferMeasured = false) => [key, copy].map(of =>
      priorRecord(readPetStudies(JSON.stringify(records)), of.patient, '20010101', 'fdg', preferMeasured, of.joinedPatient)?.glucose);
    const typed = withStudyGlucose(both, key.study, 12, 4, key), another = await petStorageKeys({ ...now, studyUid: '1.2.9' });
    assert.deepEqual([both, typed, withStudyGlucose(typed, copy.study, 6, 5, copy)].map(records => glucose(records)), [[undefined, undefined], [12, 12], [12, 6]]);
    assert.deepEqual(glucose(withStudyGlucose(both, another.study, 7, 4, another)), [undefined, undefined]);
    // One typed in those builds counts for the other copy once the study was opened in this one: until then it can be another study's.
    const old = withStudyGlucose(withPetSeries({}, copy.study, copy.series, measured('L2'), 1, copy), earlier.study, 12, 2, earlier);
    assert.deepEqual([old, withStudyGlucose(old, key.study, 12, 3, key)].map(records => glucose(records, true)), [[undefined, undefined], [12, 12]]);
    // A more recent study counts whatever its set. Of two on one day neither does: then the latest of its own set.
    const later = withPetSeries(both, await uidDigest('later'), copy.series, measured('L3'), 4, { ...copy, date: '20000601' });
    assert.deepEqual(priors(later), ['L3', 'L3', 'L1']);
    assert.deepEqual(priors(withPetSeries(later, await uidDigest('that day'), copy.series, measured('L4'), 5, { ...copy, date: '20000601' })), ['L1', undefined, 'L1']);
    // Those builds misread a tracer's name too, which is compared where it has no code. They kept it in capitals.
    const tracer = (name: string) => comparisonTracer({ tracer: name });
    for (const [kept, misread, name, another] of [['ÝYOT-124', 'Ýyot-124', 'İyot-124', 'İyot-123'], ['BAKÝR-64', 'Bakýr-64', 'Bakır-64', 'Bakır-61']]) {
      const records = withPetSeries({}, earlier.study, earlier.series, { ...measured('L1'), tracer: kept }, 1, earlier);
      const found = (current: string): string | undefined => priorRecord(records, key.patient, '20010101', tracer(current), false, key.joinedPatient)?.date;
      assert.deepEqual([misread, name, another].map(found), ['20000101', '20000101', undefined]);
      assert.deepEqual([misread, another].map(current => sameTracer(tracer(current), tracer(name))), [true, false]);
    }
    const unnamed = withPetSeries({}, earlier.study, earlier.series, measured('L1'), 1, { date: earlier.date });
    assert.deepEqual(priors(unnamed), [undefined, undefined, undefined], 'a study without a patient is no one\'s prior');
  });

  it('compares a PET with the patient\'s earlier study in another character set, open or only kept', async () => {
    const unicode = { ...joinedPet, petAcquisition: { tracer: 'Bakır-64' } } as Series, latin5: Series = { ...unicode, keptPatientKey: 'd'.repeat(64) };
    const stranger: Series = { ...unicode, patientKey: 'e'.repeat(64) };
    for (const [first, second] of [[latin5, unicode], [unicode, latin5], [latin5, latin5], [stranger, latin5], [latin5, stranger]]) {
      const next: Series = { ...second, id: 'next-reconstruction', studyUid: '1.2.4', studyDate: '20010101' };
      const keys = new Map(await Promise.all([first, next].map(async item => [item.id, await petStorageKeys(item)] as const))), key = keys.get(first.id)!;
      const kept = withPetSeries({}, key.study, key.series, { ...liver, tracer: 'BAKÝR-64', acquisition: { uptakeSeconds: 3600 } }, 1, key);
      const expected = first.patientKey === second.patientKey ? '20000101' : undefined;
      assert.deepEqual([first, null].map(live => comparedPrior(kept, keys, next, live)?.date), [expected, expected]);
      // Once the PET has a lesion, the latest study with one goes before a later study without.
      const measured = withPetSeries(kept, await uidDigest('earlier'), key.series, { ...liver, tracer: 'BAKÝR-64', lesions: [{ name: 'L1', center: [0, 0, 0], radius: 5 }] }, 1,
        { patient: key.patient, joinedPatient: key.joinedPatient, date: '19990101' });
      assert.deepEqual([{}, { [next.id]: [lesion] }].map(drawn => comparedPrior(measured, keys, next, null, drawn)?.date), [expected, expected && '19990101']);
    }
  });

  it('lists what was kept of the closed copy of the earlier study that is open', async () => {
    const unicode = { ...joinedPet, petAcquisition: { tracer: 'FDG' } } as Series, latin5: Series = { ...unicode, keptPatientKey: 'd'.repeat(64) };
    const measured = (name: string): PetSeriesRecord => ({ ...liver, tracer: 'fdg', lesions: [{ name, center: [0, 0, 0], radius: 5 }], acquisition: { reconstruction: 'TOF' } });
    const unmeasured: PetSeriesRecord = { references: {}, tracer: 'fdg', acquisition: { uptakeSeconds: 3600 } };
    type Keys = Awaited<ReturnType<typeof petStorageKeys>>;
    const keep = (records: PetStudyRecords, key: Keys, record: PetSeriesRecord, glucose?: number, series = key.series) => {
      const next = withPetSeries(records, key.study, series, record, 1, key);
      return glucose === undefined ? next : withStudyGlucose(next, key.study, glucose, 1, key);
    };
    for (const [open, closed] of [[latin5, unicode], [unicode, latin5]]) for (const set of [open, closed]) {
      const next: Series = { ...set, id: 'next-reconstruction', studyUid: '1.2.4', studyDate: '20010101' };
      const keys = new Map(await Promise.all([open, next].map(async item => [item.id, await petStorageKeys(item)] as const)));
      const own = keys.get(open.id)!, other = await petStorageKeys(closed);
      const prior = (records: PetStudyRecords, drawn = [next]) => comparedPrior(records, keys, next, open, Object.fromEntries(drawn.map(item => [item.id, [lesion]])));
      // The lesion listed, the glucose, and whether they come from the closed copy.
      const found = (records: PetStudyRecords, drawn?: Series[]) => { const kept = prior(records, drawn); return kept && [kept.series.lesions?.[0].name, kept.glucose, kept.copy]; };
      const acquired = keep({}, own, unmeasured), both = keep(keep(acquired, other, measured('L1'), 6.1), other, unmeasured, undefined, 'b'.repeat(64));
      assert.deepEqual([both, withStudyGlucose(both, own.study, 5.2, 2, own)].map(records => found(records)), [['L1', 6.1, true], ['L1', 5.2, true]]);
      assert.deepEqual(prior(both)!.series.acquisition, { reconstruction: 'TOF' }, 'the series it was measured on, not the open one');
      // No earlier lesion is listed before the later PET has one, or where one is drawn on the open study and could not be kept.
      for (const drawn of [[], [next, open]]) assert.deepEqual([found(both, drawn), prior(both, drawn)!.series.acquisition], [[undefined, 6.1, undefined], unmeasured.acquisition]);
      // The open study's own lesions go first.
      const marked = keep(both, own, measured('L2'));
      assert.deepEqual([marked, withStudyGlucose(marked, own.study, 5.2, 2, own)].map(records => found(records)), [['L2', 6.1, undefined], ['L2', 5.2, undefined]]);
      // Without a lesion on either, its own record stands, if there is one.
      const unmarked = keep({}, other, unmeasured, 6.1);
      assert.deepEqual([unmarked, keep(unmarked, own, { ...liver, tracer: 'fdg' })].map(records => [found(records), prior(records)!.series.references]),
        [[[undefined, 6.1, undefined], {}], [[undefined, 6.1, undefined], liver.references]]);
      assert.equal(prior(withStudyGlucose({}, own.study, 5.2, 1, own)), null);
      // Another reconstruction of the open study, another study of that day, another patient's and another day's are not looked at.
      const nothing = [undefined, undefined, undefined], day = await petStorageKeys({ ...closed, studyUid: '1.2.9' });
      const stranger = await petStorageKeys({ ...closed, patientKey: 'e'.repeat(64), ...(closed.keptPatientKey ? { keptPatientKey: 'c'.repeat(64) } : {}) });
      assert.deepEqual(found(keep(acquired, own, measured('L3'), undefined, 'e'.repeat(64))), nothing);
      for (const key of [day, stranger]) assert.deepEqual(found(keep(acquired, key, measured('L3'), 7)), nothing);
      // Earlier builds kept a misread copy without the digests of now: its day tells, and only for a later study in its set.
      const before = (key: Keys): Keys => ({ ...key, joinedPatient: undefined, joinedStudy: undefined }), byDay = closed.keptPatientKey && set.keptPatientKey;
      assert.deepEqual(found(keep(acquired, before(other), measured('L1'), 6.1)), closed.keptPatientKey && !byDay ? nothing : ['L1', 6.1, true]);
      assert.deepEqual(found(keep(acquired, before(day), measured('L3'), 7)), byDay ? ['L3', 7, true] : nothing);
      for (const key of [before(stranger), { ...before(day), date: '19991231' }]) assert.deepEqual(found(keep(acquired, key, measured('L3'), 7)), nothing);
      const two = (record: PetSeriesRecord) => found(keep(keep(acquired, before(other), record, 6.1), before(day), unmeasured, 7));
      assert.deepEqual(two(unmeasured), [undefined, closed.keptPatientKey ? undefined : 6.1, undefined], 'two of that day with a glucose each');
      assert.deepEqual(two(measured('L1')), closed.keptPatientKey && !byDay ? nothing : ['L1', 6.1, true]);
    }
  });

  it('never takes the glucose typed for another study of that day', async () => {
    // Two studies of one day: `a` in Unicode, and `b`, which an earlier build kept from ISO_IR 148. The later study is in that set too.
    const a = { ...joinedPet, petAcquisition: { tracer: 'FDG' } } as Series, latin5: Series = { ...a, keptPatientKey: 'd'.repeat(64) };
    const next: Series = { ...latin5, id: 'next-reconstruction', studyUid: '1.2.4', studyDate: '20010101' };
    const keys = new Map(await Promise.all([a, next].map(async item => [item.id, await petStorageKeys(item)] as const)));
    const keyA = keys.get(a.id)!, { joinedPatient: _patient, joinedStudy: _study, ...keyB } = await petStorageKeys({ ...latin5, studyUid: '1.2.9' });
    const measured = (name: string): PetSeriesRecord => ({ ...liver, tracer: 'fdg', lesions: [{ name, center: [0, 0, 0], radius: 5 }] });
    const unmeasured = (tracer: string): PetSeriesRecord => ({ references: {}, tracer, acquisition: { uptakeSeconds: 3600 } });
    const found = (records: PetStudyRecords, live: Series | null, drawn: Series[] = [next]) => {
      const kept = comparedPrior(readPetStudies(JSON.stringify(records)), keys, next, live, Object.fromEntries(drawn.map(item => [item.id, [lesion]])));
      return kept && [kept.series.lesions?.[0].name, kept.glucose];
    };
    const lesionInA = withPetSeries({}, keyA.study, keyA.series, measured('A'), 1, keyA);
    // Typed for `b`, whichever its tracer: not for `a`, open or only kept.
    for (const tracer of ['fdg', 'psma']) {
      const records = withStudyGlucose(withPetSeries(lesionInA, keyB.study, keyB.series, unmeasured(tracer), 1, keyB), keyB.study, 12, 1, keyB);
      assert.deepEqual(found(records, a, [next, a]), ['A', undefined], tracer);
    }
    assert.deepEqual(found(withStudyGlucose(lesionInA, keyB.study, 12, 1, keyB), null), ['A', undefined]);
    // Typed for `a`: not for the lesion of `b`, which has its own or none.
    const lesionInB = withPetSeries(withStudyGlucose({}, keyA.study, 5, 1, keyA), keyB.study, keyB.series, measured('B'), 1, keyB);
    assert.deepEqual([lesionInB, withStudyGlucose(lesionInB, keyB.study, 12, 1, keyB)].map(records => found(records, a)), [['B', undefined], ['B', 12]]);
  });

  it('keeps the limit on kept studies once the moves are done, and moves nothing it cannot write', async () => {
    const one = await petStorageKeys(joinedPet), two = await petStorageKeys({ ...joinedPet, id: 'joined-second', studyScopedPetId: 'scoped-second' });
    // 299 other studies, saved after the one whose two series move: 300 in all.
    let records: PetStudyRecords = {};
    for (let index = 1; index < 300; index++) records = withPetSeries(records, index.toString(16).padStart(64, '0'), series, liver, 10 + index, {}, Infinity);
    records = withPetSeries(records, one.scopedStudy!, one.scopedSeries!, liver, 1, {}, Infinity);
    records = withPetSeries(records, two.scopedStudy!, two.scopedSeries!, liver, 1, {}, Infinity);
    assert.equal(Object.keys(records).length, 300);
    // Between the two moves there are 301 studies; after them, 300 again, and no other study has gone.
    const written: PetStudyRecords[] = [];
    const moved = movedForRestoration(records, [one, two], next => { written.push(next); return true; }, 500)!;
    assert.equal(Object.keys(moved).length, 300);
    assert.equal(Object.keys(records).filter(study => study !== one.scopedStudy).every(study => Object.hasOwn(moved, study)), true);
    assert.deepEqual(Object.keys(moved[one.study].series).sort(), [one.series, two.series].sort());
    assert.deepEqual(written, [moved]);
    // A write that fails leaves the moves to the next time: nothing is put back from them.
    assert.equal(movedForRestoration(records, [one, two], () => false, 500), null);
    // With nothing to move, nothing is written.
    assert.equal(movedForRestoration(records, [{ ...one, scopedStudy: undefined }], () => assert.fail('nothing to write'), 500), records);
  });

  it('stores each reconstructed phase separately and restores a 30 mm liver reference', async () => {
    const first = await reconstructedSeriesDigest({ uid: '1.2.3', id: 'phase-a' });
    const second = await reconstructedSeriesDigest({ uid: '1.2.3', id: 'phase-b' });
    assert.notEqual(first, second);
    assert.notEqual(first, await uidDigest('1.2.3'));
    let records = withPetSeries({}, study, first, liver, 1);
    const next: PetSeriesRecord = { references: { liver: { center: [20, 30, 40], radius: 23 } } };
    records = withPetSeries(records, study, second, next, 2);
    assert.deepEqual(records[study].series[first], liver);
    const [restored] = keptAnnotations(records[study].series[second], {} as Series);
    assert.deepEqual(sphereOf(restored), { center: [20, 30, 40], radius: 15 });
  });

  it('read back what was written and drop anything malformed', () => {
    const records = withPetSeries({}, study, series, { references: { ...liver.references, bloodPool: { center: [0, -20, -150], radius: 5 } } }, 10);
    assert.deepEqual(readPetStudies(JSON.stringify(records)), records);
    assert.deepEqual(readPetStudies('not json'), {});
    assert.deepEqual(readPetStudies('[1, 2]'), {});
    const broken = { [study]: { savedAt: 1, series: { [series]: { references: { liver: { center: [0, 0], radius: 15 }, bloodPool: { center: [0, 0, 0], radius: -1 }, spleen: { center: [0, 0, 0], radius: 5 } } } } } };
    assert.deepEqual(readPetStudies(JSON.stringify(broken)), {});
    const half = { [study]: { savedAt: 1, series: { [series]: { references: { liver: { center: [0, 0, 0], radius: 15 }, bloodPool: { center: [0, 0, 'x'], radius: 5 } } } } } };
    assert.deepEqual(readPetStudies(JSON.stringify(half)), { [study]: { savedAt: 1, series: { [series]: { references: { liver: { center: [0, 0, 0], radius: 15 } } } } } });
  });

  it('remove a series that holds nothing, and a study with no series left', () => {
    let records = withPetSeries({}, study, series, liver, 1);
    records = withPetSeries(records, study, other, liver, 2);
    assert.deepEqual(Object.keys(records[study].series), [series, other]);
    records = withPetSeries(records, study, series, { references: {} }, 3);
    assert.deepEqual(Object.keys(records[study].series), [other]);
    assert.deepEqual(withPetSeries(records, study, other, null, 4), {});
  });

  it('keep the studies saved most recently when there are too many', () => {
    let records = {};
    for (let n = 0; n < 5; n++) records = withPetSeries(records, n.toString(16).repeat(64), series, liver, n, {}, 3);
    assert.deepEqual(Object.keys(records).sort(), ['2', '3', '4'].map(n => n.repeat(64)));
  });

  it('compare records by their spheres', () => {
    assert.equal(sameSeriesRecord(liver, { references: { liver: { center: [-80, -10, -218], radius: 15 } } }), true);
    assert.equal(sameSeriesRecord(liver, { references: { liver: { center: [-80, -10, -218], radius: 14 } } }), false);
    assert.equal(sameSeriesRecord(liver, null), false);
    assert.equal(sameSeriesRecord({ references: {} }, undefined), true);
  });
});

describe('the lesion table kept with a study', () => {
  const lesions: PetSeriesRecord = { references: {}, tracer: 'fdg', sulPerBw: 1.25,
    lesions: [{ name: 'L1', center: [-80, -20, -100], radius: 20, threshold: 'max41', fdgLymphoma: true, deauvilleBasis: 'test-basis', deauville: 5, values: { max: 7, mean: 3.2, peak: 7, mtv: 14.1, tlg: 98.7 } }] };

  it('reads back lesions with their names, thresholds, scores and values, and drops what is malformed', () => {
    const records = withPetSeries({}, study, series, lesions, 1, { patient: other, date: '20000101' });
    assert.deepEqual(readPetStudies(JSON.stringify(records)), records);
    const broken = { [study]: { savedAt: 1, patient: 'Jane Doe', date: '1.1.2000', series: { [series]: { references: {}, sulPerBw: -1,
      lesions: [{ name: '', center: [0, 0, 0], radius: 5 }, { name: 'L2', center: [0, 0, 0], radius: 5, threshold: 'max50', deauville: 7, values: { max: 'high' } }] } } } };
    assert.deepEqual(readPetStudies(JSON.stringify(broken)), { [study]: { savedAt: 1, series: { [series]: { references: {}, lesions: [{ name: 'L2', center: [0, 0, 0], radius: 5 }] } } } });
  });

  it('reads a record kept before lesions were, as it was', () => {
    const kept = { [study]: { savedAt: 1, series: { [series]: liver } } };
    assert.deepEqual(readPetStudies(JSON.stringify(kept)), kept);
  });

  it('finds the patient\'s most recent earlier study with lesions', () => {
    const patient = 'd'.repeat(64);
    let records = withPetSeries({}, '1'.repeat(64), series, lesions, 1, { patient, date: '19990101' });
    records = withPetSeries(records, '2'.repeat(64), series, { ...lesions, sulPerBw: 1.3 }, 2, { patient, date: '19991001' });
    records = withPetSeries(records, '3'.repeat(64), series, liver, 3, { patient, date: '19991101' });
    records = withPetSeries(records, '4'.repeat(64), series, lesions, 4, { patient: 'e'.repeat(64), date: '19991201' });
    records = withPetSeries(records, '5'.repeat(64), series, lesions, 5, { patient, date: '20000101' });
    assert.deepEqual(priorRecord(records, patient, '20000101', 'fdg'), { date: '19991001', series: { ...lesions, sulPerBw: 1.3 } });
    assert.equal(priorRecord(records, patient, '19990101', 'fdg'), null);
  });

  it('uses an unmarked prior for acquisition QC without displacing a measured lesion comparison', () => {
    const acquisition = { references: {}, tracer: 'fdg', acquisition: { uptakeSeconds: 3600 } };
    let records = withPetSeries({}, study, series, lesions, 1, { patient: other, date: '19990101' });
    records = withPetSeries(records, '1'.repeat(64), series, acquisition, 2, { patient: other, date: '19991001' });
    assert.equal(priorRecord(records, other, '20000101', 'fdg')?.date, '19991001');
    assert.equal(priorRecord(records, other, '20000101', 'fdg', true)?.date, '19990101');
    records = withPetSeries(records, study, '2'.repeat(64), lesions, 3);
    assert.equal(priorRecord(records, other, '20000101', 'fdg', true), null, 'Ambiguous measured reconstructions need an open prior.');
  });

  it('keeps what a later study is compared on beside the lesions, from the files, and drops what is malformed', () => {
    const pet = { id: 'pet', uid: '1', modality: 'PT', dimensions: [9, 9, 9], spacing: [2, 2, 2], direction: [1, 0, 0, 0, 1, 0, 0, 0, 1], origin: [0, 0, 0],
      canReconstruct: true, spacingKnown: true, valueUnit: 'SUVbw', suvFactor: 1,
      petAcquisition: { tracer: 'FDG', uptakeSeconds: 4320, scannerModel: ' Synthetic PET 1 ', reconstruction: 'OSEM 3i24s', glucose: 5.4, weight: 70 } } as Series;
    const volume: Volume = { series: pet, data: new Float32Array(9 ** 3).fill(2) };
    const drawn: Annotation[] = [{ type: 'sphere', id: 'l1', label: 'L1', slice: 4, plane: 'axial', mode: 'mpr', points: [[8, 8, 8], [12, 8, 8]] }];
    const record = seriesRecord(drawn, pet, volume)!;
    // Only what is compared: no weight, height or times of day.
    assert.deepEqual(record.acquisition, { uptakeSeconds: 4320, scannerModel: 'Synthetic PET 1', reconstruction: 'OSEM 3i24s', glucose: 5.4 });
    const records = withPetSeries({}, study, series, record, 1, { patient: other, date: '19991001' });
    assert.deepEqual(readPetStudies(JSON.stringify(records))[study].series[series].acquisition, record.acquisition);
    // The uptake record survives without a drawn lesion, including a zero-second interval.
    const unmarked = seriesRecord([], pet, undefined)!;
    assert.deepEqual(unmarked.acquisition, record.acquisition);
    const earlier = withPetSeries({}, study, series, { ...unmarked, limitedView: true }, 1, { patient: other, date: '19991001' });
    assert.deepEqual(priorRecord(readPetStudies(JSON.stringify(earlier)), other, '20000101', 'fdg')?.series, { ...unmarked, limitedView: true });
    assert.deepEqual(storedAcquisition({ uptakeSeconds: 0 }), { uptakeSeconds: 0 });
    // Malformed parts are dropped, the rest kept.
    const broken = { ...record, acquisition: { uptakeSeconds: -60, scannerModel: 42, reconstruction: 'OSEM\u0000', glucose: 6.1 } };
    assert.deepEqual(readPetStudies(JSON.stringify(withPetSeries({}, study, series, broken as unknown as PetSeriesRecord, 1)))[study].series[series].acquisition, { glucose: 6.1 });
    assert.equal(storedAcquisition({ tracer: 'FDG' }), undefined);
    // A changed acquisition is a changed record, so it is saved.
    assert.equal(sameSeriesRecord(record, { ...record, acquisition: { ...record.acquisition, uptakeSeconds: 3600 } }), false);
  });

  it('keeps the glucose typed for a study, with or without its series, and gives it back with the prior', () => {
    const patient = 'd'.repeat(64);
    let records = withStudyGlucose({}, study, 6, 1, { patient, date: '19991001' });
    assert.deepEqual(records, { [study]: { savedAt: 1, series: {}, patient, date: '19991001', glucose: 6 } });
    assert.deepEqual(readPetStudies(JSON.stringify(records)), records);
    // Saving the study's lesions keeps it, and the prior comes back with it.
    records = withPetSeries(records, study, series, lesions, 2, { patient, date: '19991001' });
    assert.equal(records[study].glucose, 6);
    assert.deepEqual(priorRecord(records, patient, '20000101', 'fdg'), { date: '19991001', series: lesions, glucose: 6 });
    // Removing the lesions keeps the glucose; clearing the glucose too removes the study.
    records = withPetSeries(records, study, series, null, 3);
    assert.deepEqual(records[study].series, {});
    assert.deepEqual(withStudyGlucose(records, study, null, 4), {});
    // Only positive, finite glucose values are kept.
    assert.deepEqual(withStudyGlucose({}, study, -1, 1), {});
    assert.deepEqual(readPetStudies(JSON.stringify({ [study]: { savedAt: 1, series: {}, glucose: 0 } })), {});
  });

  it('keeps patients with the same local ID at different issuers out of each other’s priors', () => {
    const patient = 'd'.repeat(64);
    const records = withPetSeries({}, '1'.repeat(64), series, lesions, 1, { patient, date: '19990101' });
    assert.equal(patientDigest({ patientId: 'LOCAL-1', patientKey: patient }), patient);
    assert.equal(priorRecord(records, patientDigest({ patientId: 'LOCAL-1', patientKey: 'c'.repeat(64) }), '20010101', 'fdg'), null);
    assert.equal(patientDigest({ patientId: 'LOCAL-1' }), undefined);
  });
});

it('does not use anonymous or tracer-incompatible stored priors', async () => {
  const unknown = patientDigest({ patientId: '' });
  assert.equal(unknown, undefined);
  const record = { references: {}, tracer: 'fdg', lesions: [{ name: 'L1', center: [0,0,0], radius: 3 }] } as PetSeriesRecord;
  const oldEmptyDigest = await uidDigest('\u0000');
  const records = withPetSeries({}, study, series, record, 0, { patient: oldEmptyDigest, date: '20000101' });
  assert.equal(priorRecord(records, unknown, '20010101', 'fdg'), null);
  assert.equal(priorRecord(records, oldEmptyDigest, '20010101', 'PSMA'), null);
});
it('restores every lesion with its own identity and refuses an unverified score', () => {
  const pet = { id: 'pet', uid: '1', modality: 'PT', dimensions: [9,9,9], spacing: [2,2,2], direction: [1,0,0,0,1,0,0,0,1], origin: [0,0,0],
    canReconstruct: true, spacingKnown: true, valueUnit: 'SUVbw', suvFactor: 1, petAcquisition: { tracer: 'FDG' } } as Series;
  const volume: Volume = { series: pet, data: new Float32Array(9**3).fill(2) };
  const drawings: Annotation[] = Array.from({length:51}, (_,n) => ({ type:'sphere', id: 'draw-'+n, label: 'L'+(n+1), slice:4, plane:'axial', points:[[8,8,8],[10,8,8]], deauville:5 }));
  const record = seriesRecord(drawings, pet, volume)!;
  const stored = readPetStudies(JSON.stringify(withPetSeries({}, study, series, record, 1)));
  const restored = keptAnnotations(stored[study].series[series],pet);
  assert.deepEqual(restored.map(item=>item.id),drawings.map(item=>item.id));
  assert.ok(restored.every(item=>item.deauville === undefined));
  const edits = mergeRestored([{...drawings[0], id:'new'}], restored);
  assert.equal(edits.length,52);
  assert.equal(edits.find(item=>item.id==='new')?.label,'L52');
  assert.equal(edits.find(item=>item.id==='draw-0')?.label,'L1');
});
