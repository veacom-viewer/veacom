import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { BUNDLE_SCHEMA, filmKeyInput, parseStudyCode, SHARED_CALIBRATION, SHARED_KNEE_CENTRE, SHARED_LANDMARKS, SHARED_UNITS, sharedPlan, studyBundle } from '../electron/study-share.mjs';
import { LANDMARKS } from '../src/imaging/deformity/landmarks';
import { KNEE_CENTRE_CONVENTIONS } from '../src/imaging/deformity/autoplanRules';
import type { CalibrationState } from '../src/imaging/radiograph';
import { sharedPlans, studyFile } from '../src/ui/studyShare';

const suffix = 'A2'.repeat(10);

describe('a study code', () => {
  it('names the study, the centre and the reader, and carries 20 random characters', () => {
    assert.deepEqual(parseStudyCode(` align-ist01-r2-${suffix.toLowerCase()} `), { code: `ALIGN-IST01-R2-${suffix}`, study: 'ALIGN', site: 'IST01', reader: 'R2' });
    // Without its random part a code is a guessable name, not a code.
    for (const text of ['ALIGN-IST01-R2', `ALIGN-IST01-${suffix}`, `ALIGN-IST01-R2-${suffix}X`, `ALIGN-IST01-R2-${suffix.slice(1)}`, `ALIGN-IST 01-R2-${suffix}`, `1LIGN-IST01-R2-${suffix}`, '', null, 7])
      assert.equal(parseStudyCode(text), null, String(text));
  });
  it('gives a film one key per study and centre, whoever reads it', () => {
    const sop = 'f'.repeat(64);
    assert.equal(filmKeyInput('ALIGN', 'IST01', sop), `veacom-study|ALIGN|IST01|${sop}`);
    assert.notEqual(filmKeyInput('ALIGN', 'IST01', sop), filmKeyInput('ALIGN', 'ANK02', sop));
  });
  it('labels a study file with the code\'s first three parts only', () => {
    const code = parseStudyCode(`ALIGN-IST01-R2-${suffix}`)!;
    const bundle = studyBundle(code, [], '2026-01-01T00:00:00.000Z');
    assert.deepEqual(bundle, { schema: BUNDLE_SCHEMA, version: 1, study: 'ALIGN', site: 'IST01', reader: 'R2', createdAt: '2026-01-01T00:00:00.000Z', plans: [] });
    assert.equal(JSON.stringify(bundle).includes(suffix), false);
  });
});

describe('a folder\'s plans shared with a study', () => {
  const makePlan = (sop: string, patch: (file: Record<string, unknown>) => void = () => {}) => {
    const file = { schema: 'veacom.deformity-plan', version: 1, software: { name: 'VEAcom', version: '0.1.0-beta.4', kernel: 1 }, savedAt: '2026-01-01T00:00:00.000Z',
      coordinates: 'dicom-image-relative', film: { sopInstanceSha256: sop, frame: 1, columns: 400, rows: 1000, modality: 'DX' },
      calibration: { state: 'detector', mmPerPixel: [0.3, 0.3], marker: null }, active: 0,
      plans: [{ name: 'Bay Yilmaz sol diz', side: 'R', osteotomy: null, values: { HKA: { value: 2.1, unit: '°' } },
        landmarks: [{ name: 'kneeCentre', points: [[200, 500]], confidence: 'manual', provenance: ['placed'], spacing: 'detector', side: 'R', software: '0.1.0-beta.4', suggestionShown: false }] }] };
    patch(file);
    return file;
  };
  const saved = (sop: string, patch: (plan: Record<string, unknown>) => void = () => {}) =>
    JSON.stringify(makePlan(sop, file => patch((file.plans as Record<string, unknown>[])[0])));

  it('rebuilds each saved plan, counts what it cannot rebuild, and keys a film by study and centre', async () => {
    const reader2 = parseStudyCode(`ALIGN-IST01-R2-${suffix}`)!, reader3 = parseStudyCode(`ALIGN-IST01-R3-${suffix}`)!, elsewhere = parseStudyCode(`ALIGN-ANK02-R1-${suffix}`)!;
    const sop = 'c'.repeat(64);
    const broken = saved(sop, plan => { (plan.landmarks as Array<{ points: unknown }>)[0].points = [[1, 'x']]; });
    const { plans, refused } = await sharedPlans(reader2, [saved(sop), null, 'not json', broken, saved('d'.repeat(64))]);
    assert.equal(plans.length, 2); assert.equal(refused, 2, 'A film with no plan is not counted; a file that is not a plan and one that cannot be rebuilt are.');
    const key = plans[0].film.sopInstanceSha256;
    assert.match(key, /^[0-9a-f]{64}$/); assert.notEqual(key, sop);
    assert.equal((await sharedPlans(reader3, [saved(sop)])).plans[0].film.sopInstanceSha256, key, 'Two readers of one centre: the same film, the same key.');
    assert.notEqual((await sharedPlans(elsewhere, [saved(sop)])).plans[0].film.sopInstanceSha256, key);
    assert.doesNotMatch(JSON.stringify(plans), /Yilmaz/);
  });

  it('writes one study file named by the code\'s first parts and the minute', async () => {
    const code = parseStudyCode(`ALIGN-IST01-R2-${suffix}`)!;
    const { plans } = await sharedPlans(code, [saved('c'.repeat(64))]);
    const file = studyFile(code, plans, new Date('2026-03-04T05:06:07Z'));
    assert.equal(file.name, 'ALIGN-IST01-R2-202603040506.veacom-study.json');
    const bundle = JSON.parse(file.text);
    assert.deepEqual({ schema: bundle.schema, version: bundle.version, study: bundle.study, site: bundle.site, reader: bundle.reader, plans: bundle.plans.length },
      { schema: BUNDLE_SCHEMA, version: 1, study: 'ALIGN', site: 'IST01', reader: 'R2', plans: 1 });
    assert.equal(file.text.includes(suffix), false);
  });

  it('preserves browser version and refuses malformed clinical, calibration, coordinate or array-coerced fields', () => {
    const sop = 'a'.repeat(64), key = 'b'.repeat(64);
    const webPlan = makePlan(sop, file => {
      (file.software as Record<string, unknown>).version = 'web';
      ((file.plans as Record<string, unknown>[])[0].landmarks as Record<string, unknown>[])[0].software = 'web';
    });
    const rebuilt = sharedPlan(webPlan, key);
    assert.ok(rebuilt);
    assert.equal((rebuilt.software as { version: string }).version, 'web');
    assert.equal(((rebuilt.plans as Array<{ landmarks: Array<{ software: string }> }>)[0]).landmarks[0].software, 'web');

    // Non-string array coercion must not pass HEX64 checks.
    assert.equal(sharedPlan(makePlan(sop, file => { (file.film as Record<string, unknown>).sopInstanceSha256 = [[[sop]]]; }), key), null);
    assert.equal(sharedPlan(makePlan(sop), [[[key]]] as unknown as string), null);
    // Malformed or unknown clinical/calibration fields must refuse the plan instead of silently dropping or altering them.
    assert.equal(sharedPlan(makePlan(sop, file => { file.coordinates = 'dicom-mm'; }), key), null);
    assert.equal(sharedPlan(makePlan(sop, file => { file.savedAt = '2026-99-99T00:00:00.000Z'; }), key), null);
    assert.equal(sharedPlan(makePlan(sop, file => { file.active = 5; }), key), null);
    assert.equal(sharedPlan(makePlan(sop, file => { (file.calibration as Record<string, unknown>).marker = { method: 'future', knownMm: 25, points: [[0, 0]] }; }), key), null);
    assert.equal(sharedPlan(makePlan(sop, file => { (file.calibration as Record<string, unknown>).appliedMarker = { method: 'ball', knownMm: -5 }; }), key), null);
    assert.equal(sharedPlan(makePlan(sop, file => { (file.calibration as Record<string, unknown>).mmPerPixel = [0, 0.3]; }), key), null);
    assert.equal(sharedPlan(makePlan(sop, file => { (file.calibration as Record<string, unknown>).pixelSpacing = [-0.3, 0.3]; }), key), null);
    assert.equal(sharedPlan(makePlan(sop, file => { (file.calibration as Record<string, unknown>).magnification = 0; }), key), null);
    assert.equal(sharedPlan(makePlan(sop, file => { (file.plans as Record<string, unknown>[])[0].kneeCentreConvention = 'future_convention'; }), key), null);
    assert.equal(sharedPlan(makePlan(sop, file => { ((file.plans as Record<string, unknown>[])[0].landmarks as Record<string, unknown>[])[0].sigmaMm = [-1, 1]; }), key), null);
  });
});

describe('the whitelist\'s own lists', () => {
  it('name every landmark, calibration state, knee-centre convention and unit the app writes', () => {
    // A value the whitelist has not heard of makes every plan that uses it "could not be included".
    for (const name of [...LANDMARKS, 'hipCentre']) assert.ok(SHARED_LANDMARKS.includes(name), name);
    for (const convention of KNEE_CENTRE_CONVENTIONS) assert.ok(SHARED_KNEE_CENTRE.includes(convention), convention);
    const states: Record<CalibrationState, true> = { calibrated: true, magnification: true, detector: true, scanned: true, unstated: true, manual: true, pixels: true, patient: true };
    for (const state of Object.keys(states)) assert.ok(SHARED_CALIBRATION.includes(state), state);
    const kernel = path.join(import.meta.dirname, '../src/imaging/deformity');
    const units = new Set(fs.readdirSync(kernel).filter(name => name.endsWith('.ts')).flatMap(name => [...fs.readFileSync(path.join(kernel, name), 'utf8').matchAll(/unit: '([^']*)'/g)].map(match => match[1])));
    assert.ok(units.size >= 3);
    for (const unit of units) assert.ok(SHARED_UNITS.includes(unit), unit);
  });
});
