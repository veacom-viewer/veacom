import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { assertClose } from './support';
import type { Series, ViewState } from '../src/model';
import { screenMapping, sourceFrameSeries, worldToScreen } from '../src/imaging/geometry';
import { deformity, filmKey, withPlan, type FilmPlans } from '../src/ui/deformityStore';
import {
  acceptSuggestions, addCoraCut, addFragmentVertex, applyAutoPlan, cancelDragRestore, clearSuggestions, deleteFragmentVertex, dragContinues,
  fragmentViews, fromUnchecked, imageSideOnScreen, LEG_AXIS, MEASURED_FROM, movedView, moveHandle, nextLandmark,
  pixelToWorld, place, planView, putBackSuggestion, removeOsteotomy, resetCutFragment, resetCutShifts,
  rotatedOsteotomy, selectOsteotomy, settleMoved, translatedOsteotomy, updateOsteotomy, withSuggestions, worldToPixel,
} from '../src/ui/deformityPlan';
import { MODEL, suggestionsFrom, suggestionTarget, UNSURE_PEAK, UNSURE_PEAK_V3, UNSURE_PRESENCE } from '../src/ui/landmarkSuggestions';
import { lateralOnImage, type Landmarks } from '../src/imaging/deformity/measure';
import { LANDMARKS } from '../src/imaging/deformity/landmarks';
import { UNCHECKED } from '../src/imaging/deformity/suggest';
import { parsePlanFile, planFile, PLAN_SCHEMA } from '../src/ui/deformityFile';
import { sharedPlan } from '../electron/study-share.mjs';
import { reportHeader, reportTableScale, type ReportSection } from '../src/ui/deformityReport';
import { composeRigid, type Point } from '../src/imaging/deformity/plane';
import { fragmentFor, moved, type Osteotomy } from '../src/imaging/deformity/osteotomy';

const deg = Math.PI / 180;
/** A DX film of 400 × 1000 pixels of 0.33 mm, at the detector, with Patient Orientation L\F. */
const series: Series = {
  id: 'dx', uid: '2.25.1', studyUid: '2.25.2', patientId: 'SYNTHETIC', patientName: 'Synthetic', studyDate: '', description: 'Long leg', modality: 'DX',
  seriesNumber: 1, dimensions: [400, 1000, 1], spacing: [0.33, 0.33, 1], origin: [0, 0, 0], direction: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  windowCenter: 2048, windowWidth: 4096, valueUnit: '', suvFactor: null, canReconstruct: false, spacingKnown: true, orientationKnown: false,
  warnings: [], photometricInterpretation: 'MONOCHROME2',
  frameMetadata: [{ origin: [0, 0, 0], direction: [1, 0, 0, 0, 1, 0, 0, 0, 1], spacing: [0.33, 0.33, 1], spacingKnown: true, sopInstanceUid: '2.25.1.1',
    projection: { basis: 'detector', spacing: [0.33, 0.33], imagerPixelSpacing: [0.33, 0.33], patientOrientation: ['L', 'F'], laterality: 'B' } }],
};
const frame = sourceFrameSeries(series, 0);
const view = (patch: Partial<ViewState> = {}): ViewState => ({ plane: 'axial', slice: 0, windowCenter: 0, windowWidth: 1, zoom: 1.7, pan: [12, -30], rotation: 0, flipX: false, flipY: false, inverted: false, mode: 'source', ...patch });

afterEach(() => { deformity.restore({}); deformity.connectUndo(null); deformity.setPlacing(null); });

describe('image pixels and the viewer\'s coordinates', () => {
  it('put the first pixel\'s centre at (0.5, 0.5)', () => {
    assert.deepEqual(pixelToWorld(frame, [0.5, 0.5]), [0, 0, 0]);
    const world = pixelToWorld(frame, [10.5, 20.5]);
    assertClose(world[0], 3.3, 12); assertClose(world[1], 6.6, 12);
    assert.deepEqual(worldToPixel(frame, world).map(v => Number(v.toFixed(12))), [10.5, 20.5]);
  });
});

describe('the fragment drawn as a view of the film', () => {
  for (const patch of [{}, { rotation: 30 }, { flipX: true }, { flipY: true, rotation: 90 }, { flipX: true, flipY: true, rotation: 200 }]) {
    it(`lands each point where the motion takes it (${JSON.stringify(patch)})`, () => {
      const base = view(patch), size: [number, number] = [640, 900];
      const hinge: Point = [180, 600], degrees = 8, shift: Point = [-14, 6];
      const moved = (p: Point): Point => {
        const c = Math.cos(degrees * deg), s = Math.sin(degrees * deg), x = p[0] - hinge[0], y = p[1] - hinge[1];
        return [hinge[0] + x * c - y * s + shift[0], hinge[1] + x * s + y * c + shift[1]];
      };
      const fragment = movedView(frame, base, size, hinge, moved(hinge), degrees);
      const before = screenMapping(frame, base, ...size), after = screenMapping(frame, fragment, ...size);
      for (const p of [[180, 600], [100, 950], [300, 700], [5, 999]] as Point[]) {
        const want = worldToScreen(before, pixelToWorld(frame, moved(p))), got = worldToScreen(after, pixelToWorld(frame, p));
        assertClose(got[0], want[0], 9); assertClose(got[1], want[1], 9);
      }
    });
  }
});

describe('the patient\'s right, answered on screen', () => {
  // The reader answers from the R/L marker as the pane shows it; the plan keeps the side of the stored image.
  it('follows the pane\'s flips and turns', () => {
    assert.equal(imageSideOnScreen('right', view({ rotation: 0, flipX: false })), 'right');
    assert.equal(imageSideOnScreen('right', view({ rotation: 0, flipX: true })), 'left');
    assert.equal(imageSideOnScreen('right', view({ rotation: 180, flipX: false })), 'left');
    assert.equal(imageSideOnScreen('right', view({ rotation: 180, flipX: true })), 'right');
    assert.equal(imageSideOnScreen('left', view({ rotation: 0, flipY: true })), 'left', 'An upside-down flip keeps left and right.');
    // Turned a quarter, the pane's left and right are the image's top and bottom: no answer.
    assert.equal(imageSideOnScreen('right', view({ rotation: 90 })), null);
  });
  it('gives the right leg the lateral side the reader saw, on a flipped pane', () => {
    // Patient's right on the screen's right of a pane flipped left to right: in the image, its left (−x).
    const stored = imageSideOnScreen('right', view({ flipX: true }))!;
    assert.deepEqual(lateralOnImage('R', undefined, stored), [-1, 0]);
    assert.deepEqual(lateralOnImage('R', undefined, imageSideOnScreen('left', view({ rotation: 180 }))!), [1, 0]);
  });
});

/** A film's plans as the store makes them, for the right leg only. */
function film(): FilmPlans {
  return deformity.ensure(series, 0, ['R']);
}

describe('the plans of a film', () => {
  it('stay with their image when a re-import reorders the series\' frames', () => {
    // Two films of one series; a re-import puts a new one first, so the first film is now the second frame.
    const meta = (uid: string) => ({ ...series.frameMetadata![0], sopInstanceUid: uid });
    const two: Series = { ...series, dimensions: [400, 1000, 2], frameMetadata: [meta('2.25.1.1'), meta('2.25.1.2')] };
    const key = filmKey(two, 0);
    deformity.ensure(two, 0, ['R']);
    deformity.change(key, current => place(current, { film: key, kind: 'landmark', name: 'kneeCentre' }, [200, 500], frame).film);
    const reordered: Series = { ...two, dimensions: [400, 1000, 3], frameMetadata: [meta('2.25.1.9'), meta('2.25.1.2'), meta('2.25.1.1')] };
    assert.equal(filmKey(reordered, 2), key, 'The first film\'s plans follow it to its new index.');
    assert.equal(deformity.get().films[filmKey(reordered, 0)], undefined, 'The new film at index 0 has none of them.');
    assert.equal(deformity.ensure(reordered, 0, ['R']).plans[0].points.kneeCentre, undefined);
    assert.deepEqual(deformity.get().films[filmKey(reordered, 2)]?.plans[0].points.kneeCentre, [[200, 500]]);
    const unidentified = { id: 'dx', sourceRevision: 1 };
    assert.notEqual(filmKey(unidentified, 1), filmKey({ ...unidentified, sourceRevision: 2 }, 1));
  });
});

describe('placing and moving landmarks', () => {
  it('asks for the landmarks in order, the head\'s outline taking three points', () => {
    let current = film(), placing = { film: filmKey(series, 0), kind: 'landmark' as const, name: nextLandmark(current.plans[0])! };
    assert.equal(placing.name, 'femoralHeadContour');
    const points: Point[] = [[100, 100], [120, 80], [140, 100], [150, 110], [200, 400]];
    const asked: string[] = [];
    for (const point of points) {
      const result = place(current, placing, point, frame);
      current = result.film; placing = result.placing as typeof placing;
      asked.push(placing.name);
    }
    assert.deepEqual(asked, ['femoralHeadContour', 'femoralHeadContour', 'greaterTrochanterTip', 'femoralShaftProximal', 'femoralShaftDistal']);
    assert.equal(current.plans[0].points.femoralHeadContour?.length, 3);
    assert.deepEqual(current.plans[0].provenance.greaterTrochanterTip, ['placed']);
    const moved = moveHandle(current, { kind: 'landmark', name: 'greaterTrochanterTip', index: 0 }, [151, 112]);
    assert.deepEqual(moved.plans[0].points.greaterTrochanterTip, [[151, 112]]);
    assert.deepEqual(moved.plans[0].provenance.greaterTrochanterTip, ['moved']);
  });

  it('moves a dragged point only on the film and plan the drag began on, with its pointer', () => {
    const held = { key: 'dx:a:1', plan: 'plan-1', pointer: 7 };
    assert.equal(dragContinues(held, { ...held }), 'move');
    assert.equal(dragContinues(held, { ...held, pointer: 8 }), 'ignore', 'Another pointer does not move it.');
    assert.equal(dragContinues(held, { ...held, key: 'dx:b:1' }), 'stop', 'Paged to another film, the drag stops.');
    assert.equal(dragContinues(held, { ...held, plan: 'plan-2' }), 'stop', 'On another plan, the drag stops.');
  });

  it('makes each change one Undo step, and a drag one step for all its moves', () => {
    film();
    let remembered = 0;
    deformity.connectUndo(() => { remembered++; });
    const key = filmKey(series, 0), handle = { kind: 'landmark' as const, name: 'kneeCentre' as const, index: 0 };
    deformity.change(key, current => place(current, { film: key, kind: 'landmark', name: 'kneeCentre' }, [200, 500], frame).film);
    const before = deformity.snapshot();
    for (const [index, point] of ([[201, 500], [202, 501], [203, 502]] as Point[]).entries()) deformity.change(key, current => moveHandle(current, handle, point), index === 0);
    assert.equal(remembered, 2);
    assert.deepEqual(deformity.get().films[key]?.plans[0].points.kneeCentre, [[203, 502]]);
    deformity.restore(before);
    assert.deepEqual(deformity.get().films[key]?.plans[0].points.kneeCentre, [[200, 500]]);
  });

  it('restores a cancelled drag on the dragged plan across a plan switch without clobbering Undo', () => {
    const both = deformity.ensure(series, 0, ['R', 'L']);
    const [planA, planB] = both.plans;
    const key = filmKey(series, 0);
    const placed = place(both, { film: key, kind: 'landmark', name: 'kneeCentre' }, [200, 500], frame).film;
    const handle = { kind: 'landmark' as const, name: 'kneeCentre' as const, index: 0 };
    const dragged = moveHandle(placed, handle, [240, 520]);

    // Switching active plan from A -> B mid-drag must still revert plan A while keeping active === B and plan B intact.
    const switchedToB: FilmPlans = { ...dragged, active: planB.id };
    const restoredAfterSwitch = cancelDragRestore(switchedToB, planA.id, placed, dragged, false);
    assert.equal(restoredAfterSwitch.active, planB.id);
    assert.deepEqual(restoredAfterSwitch.plans.find(p => p.id === planA.id)?.points.kneeCentre, [[200, 500]]);
    assert.equal(restoredAfterSwitch.plans.find(p => p.id === planB.id), planB);

    // If Undo already replaced plan A while the drag was still held, pointercancel must preserve the undone state.
    const undoneToEarlier = withPlan(placed, { ...placed.plans[0], points: {} });
    const afterCancel = cancelDragRestore(undoneToEarlier, planA.id, placed, dragged, false);
    assert.equal(afterCancel, undoneToEarlier);

    // Marker drags restore only marker when unchanged externally, and preserve Undo otherwise.
    const withMarker = place(placed, { film: key, kind: 'ruler' }, [10, 10], frame).film;
    const markerDragged = moveHandle(withMarker, { kind: 'marker', index: 0 }, [30, 40]);
    const markerRestored = cancelDragRestore({ ...markerDragged, active: planB.id }, planA.id, withMarker, markerDragged, true);
    assert.equal(markerRestored.active, planB.id);
    assert.deepEqual(markerRestored.marker?.points, [[10, 10]]);
    const markerUndone: FilmPlans = { ...markerDragged, marker: null };
    assert.equal(cancelDragRestore(markerUndone, planA.id, withMarker, markerDragged, true), markerUndone);
  });
});

describe('the plan file', () => {
  const planned = () => {
    const key = filmKey(series, 0);
    film();
    for (const [name, point] of [['kneeCentre', [200, 500]], ['ankleCentre', [205, 900]]] as const) deformity.change(key, current => place(current, { film: key, kind: 'landmark', name }, point, frame).film);
    return deformity.get().films[key]!;
  };

  it('writes labels in image pixels, with confidence, spacing, side and version, and no identifiers', async () => {
    const file = await planFile(planned(), frame, new Date('2026-01-01T00:00:00Z'));
    assert.equal(file.schema, PLAN_SCHEMA); assert.equal(file.version, 1); assert.equal(file.coordinates, 'dicom-image-relative');
    assert.equal(file.film.sopInstanceSha256.length, 64);
    assert.deepEqual(file.calibration.mmPerPixel, [0.33, 0.33]);
    assert.equal(file.calibration.state, 'detector');
    const knee = file.plans[0].landmarks.find(label => label.name === 'kneeCentre')!;
    assert.deepEqual(knee, { name: 'kneeCentre', points: [[200, 500]], confidence: 'manual', provenance: ['placed'], spacing: 'detector', side: 'R', software: 'unknown', suggestionShown: false });
    assert.doesNotMatch(JSON.stringify(file), /2\.25\.1|SYNTHETIC|Synthetic/);
    assertClose(file.plans[0].values.tibiaLength.value, Math.hypot(5, 400) * 0.33, 9);
  });

  it('is rebuilt for a study from named fields only: no plan name, no stray field, the film under a study key', async () => {
    const current = planned(), named = { ...current, plans: current.plans.map(plan => ({ ...plan, name: 'Bay Yilmaz sol diz' })) };
    const file = await planFile(named, frame, new Date('2026-01-01T00:00:00Z'), { openedAt: '2026-01-01T00:00:00.000Z', activeSeconds: 61.5 });
    const key = 'a'.repeat(64), saved = JSON.parse(JSON.stringify(file));
    const shared = sharedPlan(saved, key)!;
    // Everything the writer emits survives, except the plan's name and the film's own hash.
    assert.deepEqual(shared, { ...saved, film: { ...saved.film, sopInstanceSha256: key }, plans: saved.plans.map((plan: object) => ({ ...plan, name: '' })) });
    assert.doesNotMatch(JSON.stringify(shared), /Yilmaz/);
    assert.equal(JSON.stringify(shared).includes(file.film.sopInstanceSha256), false);
    // With the file's own hash put back, the app still opens it: the rebuilt plan is a plan file.
    const opened = await parsePlanFile(JSON.stringify(sharedPlan(saved, file.film.sopInstanceSha256)), current, frame);
    assert.ok('plans' in opened, JSON.stringify(opened));
    // A field the whitelist does not name stays behind, at every depth.
    const stray = JSON.parse(JSON.stringify(file));
    Object.assign(stray, { note: 'call the patient', fileName: 'ahmet-yilmaz.dcm' });
    Object.assign(stray.film, { path: '/Users/x/ahmet.dcm', patientName: 'YILMAZ^AHMET' });
    Object.assign(stray.plans[0], { comment: 'left knee, private' });
    Object.assign(stray.plans[0].landmarks[0], { label: 'drawn by Dr A' });
    assert.deepEqual(sharedPlan(stray, key), shared);
    // Every string that leaves is one of a fixed list or fits a tight pattern.
    const strings: string[] = [];
    (function walk(value: unknown) {
      if (typeof value === 'string') strings.push(value);
      else if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') Object.entries(value).forEach(([name, inner]) => { strings.push(name); walk(inner); });
    })(shared);
    const allowed = /^(?:[A-Za-z][A-Za-z0-9_%]{0,31}|[0-9a-f]{64}|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z|veacom\.deformity-plan|dicom-image-relative|veacom-landmarks-r\d+|\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?|°|%|)$/;
    assert.deepEqual(strings.filter(text => !allowed.test(text)), []);
    // A plan it cannot rebuild whole is refused, not sent in part.
    const broken = JSON.parse(JSON.stringify(file));
    broken.plans[0].landmarks[0].points = [[1, 'x']];
    assert.equal(sharedPlan(broken, key), null);
    assert.equal(sharedPlan({ ...saved, schema: 'something-else' }, key), null);
    assert.equal(sharedPlan(saved, 'not-a-key'), null);
  });

  it('restores the applied scale and its source independently of later marker edits and display units', async () => {
    const current = { ...planned(), marker: { method: 'ruler' as const, knownMm: 30, points: [[0, 0], [0, 100]] as Point[], depthConfirmed: false } };
    const applied = { method: 'ruler' as const, knownMm: 25, scale: 0.25 / 0.33, depthConfirmed: false };
    const calibrated = { ...frame, measurementUnits: 'px' as const, measurementScale: applied.scale, manualCalibration: applied };
    const file = await planFile(current, calibrated);
    assert.deepEqual(file.calibration.mmPerPixel, [0.25, 0.25]);
    const result = await parsePlanFile(JSON.stringify(file), current, frame);
    assert.ok(!('error' in result));
    assert.deepEqual(result.calibration, applied);
    assert.equal(result.marker?.knownMm, 30);
    assertClose(file.plans[0].values.tibiaLength.value, Math.hypot(5, 400) * 0.25, 9);
    delete file.calibration.appliedMarker;
    const legacy = await parsePlanFile(JSON.stringify(file), current, frame);
    assert.ok(!('error' in legacy));
    assert.deepEqual(legacy.calibration, { method: 'scale', scale: applied.scale });
    file.calibration.mmPerPixel = [0.25, 1];
    assert.deepEqual(await parsePlanFile(JSON.stringify(file), current, frame), { error: 'content' });
  });

  it('opens its own file, and refuses another film\'s, a broken or hostile one', async () => {
    const current = planned(), text = JSON.stringify(await planFile(current, frame));
    const opened = await parsePlanFile(text, current, frame);
    assert.ok(!('error' in opened));
    assert.deepEqual(opened.plans[0].points.kneeCentre, [[200, 500]]);
    const other = { ...current, sopInstanceUid: '2.25.9' };
    assert.deepEqual(await parsePlanFile(text, other, frame), { error: 'film' });
    assert.deepEqual(await parsePlanFile('{', current, frame), { error: 'json' });
    assert.deepEqual(await parsePlanFile('{"schema":"other"}', current, frame), { error: 'schema' });
    const value = JSON.parse(text);
    assert.deepEqual(await parsePlanFile(JSON.stringify({ ...value, version: 3 }), current, frame), { error: 'version' });
    const far = structuredClone(value); far.plans[0].landmarks[0].points = [[1e9, 0]];
    assert.deepEqual(await parsePlanFile(JSON.stringify(far), current, frame), { error: 'content' });
    const many = structuredClone(value); many.plans[0].landmarks[0].points = Array.from({ length: 13 }, () => [10, 10]);
    assert.deepEqual(await parsePlanFile(JSON.stringify(many), current, frame), { error: 'content' });
    const steep = structuredClone(value); steep.plans[0].osteotomy = { bone: 'tibia', cut: [[0, 0], [1, 1]], hinge: [1, 1], fragment: [[0, 0], [1, 0], [1, 1]], wedge: 'opening', direction: 'valgus', degrees: 90, shiftLateral: 0, shiftDistal: 0, lengthen: 0 };
    assert.deepEqual(await parsePlanFile(JSON.stringify(steep), current, frame), { error: 'content' });
    assert.deepEqual(await parsePlanFile(' '.repeat(2_000_001), current, frame), { error: 'size' });
    // Which plan was in front must be a whole index into the plans: half a plan is refused, not opened as nothing.
    for (const active of [0.5, -1, 1, '0', null]) assert.deepEqual(await parsePlanFile(JSON.stringify({ ...value, active }), current, frame), { error: 'content' }, `active ${String(active)}`);
    const { active: _active, ...unstated } = value;
    const first = await parsePlanFile(JSON.stringify(unstated), current, frame);
    assert.ok(!('error' in first)); assert.equal(first.active, 0);
    // Unknown landmarks and fields are left out; text is bounded.
    const extra = structuredClone(value); extra.plans[0].name = 'x'.repeat(500); extra.plans[0].landmarks.push({ name: '__proto__', points: [[1, 1]] });
    const read = await parsePlanFile(JSON.stringify(extra), current, frame);
    assert.ok(!('error' in read));
    assert.equal(read.plans[0].name.length, 64);
    assert.equal(Object.keys(read.plans[0].points).includes('__proto__'), false);
  });

  it('measures what the store holds', () => {
    const view = planView(planned(), frame);
    assert.equal(view.askRight, false);
    assert.deepEqual(view.lateral, [-1, 0]);
    assertClose(view.leg.values.tibiaLength.value, Math.hypot(5, 400) * 0.33, 9);
  });
});

describe('landmark suggestions', () => {
  const key = filmKey(series, 0);
  const ring: Point[] = [0, 90, 180, 270].map(degrees => [100 + 30 * Math.cos(degrees * deg), 120 + 30 * Math.sin(degrees * deg)]);
  const points = { femoralHeadContour: ring, kneeCentre: [[200, 500]] as Point[], femoralCondyleMedial: [[230, 520]] as Point[], femoralCondyleLateral: [[170, 520]] as Point[],
    tibialPlateauMedial: [[228, 530]] as Point[], tibialPlateauLateral: [[172, 532]] as Point[], ankleCentre: [[205, 900]] as Point[] };
  const suggested = () => { film(); deformity.change(key, current => withSuggestions(current, points, MODEL, UNCHECKED)); return deformity.get().films[key]!; };

  it('are drawn apart and measured only once the reader accepts or moves them', () => {
    let current = suggested(), plan = current.plans[0];
    assert.deepEqual(Object.keys(plan.suggested!.points).sort(), Object.keys(points).sort());
    assert.deepEqual(plan.points, {}, 'A suggestion is not a landmark.');
    assert.equal(planView(current, frame).leg.values.HKA.value, null, 'Nothing is measured from a suggestion.');
    assert.equal(nextLandmark(plan), 'greaterTrochanterTip', 'Placing asks first for what has no suggestion.');
    current = acceptSuggestions(current, ['kneeCentre']); plan = current.plans[0];
    assert.deepEqual(plan.points.kneeCentre, [[200, 500]]);
    assert.deepEqual(plan.provenance.kneeCentre, ['accepted']);
    assert.deepEqual(plan.origin?.kneeCentre, { shown: true, model: MODEL });
    assert.equal(plan.suggested?.points.kneeCentre, undefined);
    // Dragging one point of the suggested outline moves the suggestion, still unmeasured; let go, the outline is the
    // reader's: that point moved, the others accepted.
    current = moveHandle(current, { kind: 'suggestion', name: 'femoralHeadContour', index: 1 }, [101, 152]);
    current = moveHandle(current, { kind: 'suggestion', name: 'femoralHeadContour', index: 1 }, [101, 151]);
    assert.equal(current.plans[0].points.femoralHeadContour, undefined);
    assert.deepEqual(current.plans[0].suggested?.points.femoralHeadContour?.[1], [101, 151]);
    // A drag that did not finish (cancelled, or the reader switched plans) puts the point back, on its own plan.
    const other = { ...current, plans: [...current.plans, { ...current.plans[0], id: 'plan-other' }], active: 'plan-other' };
    const putBack = putBackSuggestion(other, current.plans[0].id, 'femoralHeadContour', 1, ring[1]);
    assert.deepEqual(putBack.plans[0].suggested?.points.femoralHeadContour?.[1], ring[1]);
    assert.deepEqual(putBack.plans[1].suggested?.points.femoralHeadContour?.[1], [101, 151], 'The other plan is left alone.');
    current = settleMoved(current, 'femoralHeadContour', 1);
    plan = current.plans[0];
    assert.deepEqual(plan.provenance.femoralHeadContour, ['accepted', 'moved', 'accepted', 'accepted']);
    assert.deepEqual(plan.points.femoralHeadContour?.[1], [101, 151]);
    assert.equal(plan.origin?.femoralHeadContour?.model, MODEL);
    current = acceptSuggestions(current); plan = current.plans[0];
    assert.equal(plan.suggested, undefined);
    assert.notEqual(planView(current, frame).leg.values.HKA.value, null);
  });

  it('give way to a point placed by hand, which stays marked as placed with a suggestion shown', () => {
    let current = suggested();
    current = place(current, { film: key, kind: 'landmark', name: 'ankleCentre' }, [210, 905], frame).film;
    const plan = current.plans[0];
    assert.deepEqual(plan.points.ankleCentre, [[210, 905]]);
    assert.deepEqual(plan.provenance.ankleCentre, ['placed']);
    assert.deepEqual(plan.origin?.ankleCentre, { shown: true });
    assert.equal(plan.suggested?.points.ankleCentre, undefined);
    // Placed again after accepting, a landmark is the reader's alone; cleared, the waiting suggestions go and the accepted stay.
    current = place(acceptSuggestions(current, ['kneeCentre']), { film: key, kind: 'landmark', name: 'kneeCentre' }, [199, 501], frame).film;
    assert.deepEqual(current.plans[0].origin?.kneeCentre, { shown: true });
    current = clearSuggestions(current);
    assert.equal(current.plans[0].suggested, undefined);
    assert.deepEqual(current.plans[0].points.kneeCentre, [[199, 501]]);
    // Suggested again, only what is not placed is suggested.
    assert.deepEqual(Object.keys(withSuggestions(current, points, MODEL, UNCHECKED).plans[0].suggested!.points).sort(),
      ['femoralCondyleLateral', 'femoralCondyleMedial', 'femoralHeadContour', 'tibialPlateauLateral', 'tibialPlateauMedial']);
  });

  it('stay marked as shown through Undo: a point placed after undoing them is labelled with a suggestion shown', async () => {
    film();
    const before = deformity.snapshot();
    deformity.change(key, current => withSuggestions(current, points, MODEL, UNCHECKED));
    deformity.restore(before);
    const undone = deformity.get().films[key]!.plans[0];
    assert.equal(undone.suggested, undefined, 'Undo takes the suggestions off the film.');
    assert.equal(undone.origin?.kneeCentre?.shown, true);
    deformity.change(key, current => place(current, { film: key, kind: 'landmark', name: 'kneeCentre' }, [200, 500], frame).film);
    const labels = (await planFile(deformity.get().films[key]!, frame)).plans[0].landmarks;
    assert.equal(labels.find(label => label.name === 'kneeCentre')?.suggestionShown, true);
  });

  it('are saved with the model and its hashes, accepted against moved, and opened again as they were', async () => {
    let current = suggested();
    current = acceptSuggestions(settleMoved(moveHandle(current, { kind: 'suggestion', name: 'tibialPlateauMedial', index: 0 }, [231, 529]), 'tibialPlateauMedial', 0));
    current = place(current, { film: key, kind: 'landmark', name: 'plafondMedial' }, [225, 890], frame).film;
    const file = await planFile(current, frame), labels = Object.fromEntries(file.plans[0].landmarks.map(label => [label.name, label]));
    assert.deepEqual(labels.kneeCentre.confidence, { model: MODEL.model, sha256: { stageA: MODEL.sha256.stageA, stageB: MODEL.sha256.stageB } });
    assert.match(MODEL.sha256.stageA, /^[0-9a-f]{64}$/);
    assert.deepEqual([labels.kneeCentre.provenance, labels.kneeCentre.suggestionShown], [['accepted'], true]);
    assert.deepEqual([labels.tibialPlateauMedial.provenance, labels.tibialPlateauMedial.confidence], [['moved'], MODEL]);
    assert.equal(labels.femoralHeadContour.construction, 'hipCentreRing');
    assert.deepEqual([labels.hipCentre.confidence, labels.hipCentre.suggestionShown, labels.hipCentre.derivedFrom], [MODEL, true, 'femoralHeadContour']);
    assert.deepEqual([labels.plafondMedial.confidence, labels.plafondMedial.provenance, labels.plafondMedial.suggestionShown], ['manual', ['placed'], false]);
    const text = JSON.stringify(file), opened = await parsePlanFile(text, current, frame);
    assert.ok(!('error' in opened));
    assert.deepEqual(opened.plans[0].origin, current.plans[0].origin);
    assert.deepEqual(opened.plans[0].provenance, current.plans[0].provenance);
    // Saved again, the labels are the same: a model's point is never laundered into the reader's.
    const reopened = await planFile({ ...current, plans: opened.plans, active: opened.plans[0].id }, frame);
    assert.deepEqual(reopened.plans[0].landmarks, file.plans[0].landmarks);
    // A model's outline saved without the ring's mark (a traced one) is not called a ring when saved again.
    const traced = structuredClone(JSON.parse(text));
    for (const label of traced.plans[0].landmarks) if (label.name === 'femoralHeadContour') delete label.construction;
    const tracedOpen = await parsePlanFile(JSON.stringify(traced), current, frame);
    assert.ok(!('error' in tracedOpen));
    const tracedSaved = await planFile({ ...current, plans: tracedOpen.plans, active: tracedOpen.plans[0].id }, frame);
    const head = tracedSaved.plans[0].landmarks.find(label => label.name === 'femoralHeadContour')!;
    assert.deepEqual([head.confidence, head.construction], [MODEL, undefined]);
    // A model's label that says no suggestion was shown keeps saying so.
    const unshown = structuredClone(JSON.parse(text));
    for (const label of unshown.plans[0].landmarks) if (label.name === 'kneeCentre') label.suggestionShown = false;
    const unshownOpen = await parsePlanFile(JSON.stringify(unshown), current, frame);
    assert.ok(!('error' in unshownOpen));
    const unshownLabel = (await planFile({ ...current, plans: unshownOpen.plans, active: unshownOpen.plans[0].id }, frame)).plans[0].landmarks.find(label => label.name === 'kneeCentre')!;
    assert.deepEqual([unshownLabel.confidence, unshownLabel.suggestionShown], [MODEL, false]);
    // A point claimed as accepted with no model, or a model with a malformed hash, is the reader's.
    const forged = structuredClone(JSON.parse(text));
    for (const label of forged.plans[0].landmarks) if (label.name === 'kneeCentre') label.confidence = 'manual';
    for (const label of forged.plans[0].landmarks) if (label.name === 'ankleCentre') label.confidence = { model: 'x', sha256: { stageA: 'zz', stageB: 'zz' } };
    const read = await parsePlanFile(JSON.stringify(forged), current, frame);
    assert.ok(!('error' in read));
    assert.deepEqual(read.plans[0].provenance.kneeCentre, ['placed']);
    assert.deepEqual(read.plans[0].origin?.kneeCentre, { shown: true });
    assert.deepEqual(read.plans[0].provenance.ankleCentre, ['placed']);
    assert.equal(read.plans[0].origin?.ankleCentre?.model, undefined);
  });

  it('mark the model\'s unchecked landmarks, and the values measured from them while they stay as suggested', async () => {
    film();
    const all = { ...points, greaterTrochanterTip: [[60, 140]] as Point[], femoralShaftProximal: [[150, 300]] as Point[], femoralShaftDistal: [[185, 420]] as Point[],
      plafondMedial: [[222, 895]] as Point[], plafondLateral: [[188, 897]] as Point[] };
    deformity.change(key, current => withSuggestions(current, all, MODEL, UNCHECKED));
    let current = deformity.get().films[key]!;
    assert.deepEqual(current.plans[0].suggested?.unchecked, ['greaterTrochanterTip', 'plafondMedial', 'plafondLateral']);
    assert.equal(fromUnchecked(current.plans[0]).size, 0, 'Nothing is measured from a suggestion, so nothing is marked yet.');
    current = acceptSuggestions(current);
    let plan = current.plans[0];
    assert.deepEqual(plan.origin?.plafondMedial, { shown: true, model: MODEL, unchecked: true });
    assert.deepEqual(plan.origin?.femoralShaftProximal, { shown: true, model: MODEL }, 'The shafts are checked on real films.');
    assert.deepEqual([...fromUnchecked(plan)].sort(), ['LDTA', 'coraFemur', 'coraTibia', 'mLPFA']);
    // Moved, the plafond is the reader's point: LDTA and the tibia's CORA lose the mark, and the label keeps the model and
    // that its channel is unchecked.
    current = moveHandle(current, { kind: 'landmark', name: 'plafondMedial', index: 0 }, [223, 894]);
    current = moveHandle(current, { kind: 'landmark', name: 'plafondLateral', index: 0 }, [187, 898]);
    assert.deepEqual([...fromUnchecked(current.plans[0])].sort(), ['coraFemur', 'mLPFA']);
    // Placed again by hand, the trochanter is the reader's alone.
    current = place(current, { film: key, kind: 'landmark', name: 'greaterTrochanterTip' }, [61, 141], frame).film;
    plan = current.plans[0];
    assert.deepEqual(plan.origin?.greaterTrochanterTip, { shown: true });
    assert.equal(fromUnchecked(plan).size, 0);
    // Saved, the model's confidence says its channel is unchecked; opened and saved again, the labels are the same.
    const file = await planFile(current, frame), labels = Object.fromEntries(file.plans[0].landmarks.map(label => [label.name, label]));
    assert.deepEqual([labels.femoralShaftProximal.confidence, labels.femoralShaftProximal.provenance], [MODEL, ['accepted']]);
    assert.deepEqual([labels.plafondMedial.confidence, labels.plafondMedial.provenance], [{ ...MODEL, unchecked: true }, ['moved']]);
    assert.deepEqual(labels.femoralShaftDistal.confidence, MODEL);
    assert.deepEqual([labels.greaterTrochanterTip.confidence, labels.greaterTrochanterTip.suggestionShown], ['manual', true]);
    assert.deepEqual(labels.hipCentre.confidence, MODEL, 'The hip centre is the model\'s checked channel.');
    const text = JSON.stringify(file), opened = await parsePlanFile(text, current, frame);
    assert.ok(!('error' in opened));
    assert.deepEqual(opened.plans[0].origin, plan.origin);
    assert.deepEqual((await planFile({ ...current, plans: opened.plans, active: opened.plans[0].id }, frame)).plans[0].landmarks, file.plans[0].landmarks);
    const edited = (edit: (label: Record<string, unknown>) => void) => {
      const copy = structuredClone(JSON.parse(text));
      for (const label of copy.plans[0].landmarks) edit(label);
      return parsePlanFile(JSON.stringify(copy), current, frame);
    };
    // A label of the model VEAcom ships keeps its channel's mark even when a file lost it (an older VEAcom drops fields it
    // does not know when it saves a file again).
    const dropped = await edited(label => { if (isModel(label.confidence)) delete label.confidence.unchecked; });
    assert.ok(!('error' in dropped));
    assert.equal(dropped.plans[0].origin?.plafondMedial?.unchecked, true);
    assert.equal(dropped.plans[0].origin?.femoralShaftProximal?.unchecked, undefined);
    // Another model's label is unchecked only where its file says so; a point the file gives no model is the reader's.
    const other = { model: 'other', sha256: { stageA: 'a'.repeat(64), stageB: 'b'.repeat(64) } };
    const foreign = await edited(label => {
      if (label.name === 'femoralShaftProximal') label.confidence = other;
      if (label.name === 'kneeCentre') label.confidence = { ...other, unchecked: true };
      if (label.name === 'ankleCentre') label.confidence = { model: 'x', sha256: { stageA: 'zz', stageB: 'zz' }, unchecked: true };
    });
    assert.ok(!('error' in foreign));
    assert.deepEqual(foreign.plans[0].origin?.femoralShaftProximal, { shown: true, model: other });
    assert.deepEqual(foreign.plans[0].origin?.kneeCentre, { shown: true, model: other, unchecked: true });
    assert.deepEqual([foreign.plans[0].origin?.ankleCentre, foreign.plans[0].provenance.ankleCentre], [{ shown: true }, ['placed']]);
    // Under the default two-point convention, the plateau points are checked so only femoral / combined values
    // depending on the unchecked kneeCentre (and subluxation's leg axis) are marked unchecked.
    assert.deepEqual([...fromUnchecked(foreign.plans[0])].sort(), ['AMA', 'HKA', 'coraFemur', 'femurLength',
      'mLDFA', 'mLPFA', 'subluxation']);
  });

  it('forget a landmark\'s model once the reader places it by hand, and an unchecked suggestion once it is taken', async () => {
    film();
    const all = { ...points, plafondMedial: [[222, 895]] as Point[], plafondLateral: [[188, 897]] as Point[] };
    deformity.change(key, current => withSuggestions(current, all, MODEL, UNCHECKED));
    let current = deformity.get().films[key]!;
    current = settleMoved(moveHandle(current, { kind: 'suggestion', name: 'plafondMedial', index: 0 }, [223, 894]), 'plafondMedial', 0);
    assert.deepEqual(current.plans[0].suggested?.unchecked, ['plafondLateral']);
    current = acceptSuggestions(current, ['plafondLateral']);
    assert.equal(current.plans[0].suggested?.unchecked, undefined, 'No unchecked suggestion is left, so the panel\'s line about them goes.');
    assert.ok(current.plans[0].suggested?.points.kneeCentre, 'The checked suggestions still wait.');
    // A file may name the model for a point no suggestion of which was shown: placed by hand, the point is the reader's.
    const file = structuredClone(await planFile(acceptSuggestions(current), frame));
    for (const label of file.plans[0].landmarks) if (label.name === 'plafondMedial') label.suggestionShown = false;
    const opened = await parsePlanFile(JSON.stringify(file), current, frame);
    assert.ok(!('error' in opened));
    assert.deepEqual(opened.plans[0].origin?.plafondMedial, { model: MODEL, unchecked: true });
    const placed = place({ ...current, plans: opened.plans, active: opened.plans[0].id }, { film: key, kind: 'landmark', name: 'plafondMedial' }, [224, 893], frame).film;
    assert.equal(placed.plans[0].origin?.plafondMedial, undefined);
    const label = (await planFile(placed, frame)).plans[0].landmarks.find(item => item.name === 'plafondMedial')!;
    assert.deepEqual([label.confidence, label.provenance, label.suggestionShown], ['manual', ['placed'], false]);
  });

  it('name exactly the landmarks each value and CORA is measured from', () => {
    const current = film(), plan = current.plans[0];
    const full: Landmarks = { femoralHeadContour: [[70, 120], [100, 90], [130, 120], [100, 150]], greaterTrochanterTip: [[40, 150]],
      femoralShaftProximal: [[125, 260]], femoralShaftDistal: [[180, 420]], kneeCentre: [[200, 500]], femoralCondyleMedial: [[232, 518]],
      femoralCondyleLateral: [[168, 522]], tibialPlateauMedial: [[228, 530]], tibialPlateauLateral: [[172, 532]], tibialShaftProximal: [[205, 600]],
      tibialShaftDistal: [[207, 800]], plafondMedial: [[224, 893]], plafondLateral: [[188, 899]], ankleCentre: [[205, 900]] };
    const measured = (points: Landmarks) => {
      const view = planView(withPlan(current, { ...plan, points }), frame);
      return (key: keyof typeof MEASURED_FROM) => key === 'coraFemur' ? view.cora.femur !== null : key === 'coraTibia' ? view.cora.tibia !== null
        : key === 'subluxation' ? typeof view.leg.jointOffsetMm === 'number' : view.leg.values[key].value !== null;
    };
    const keys = Object.keys(MEASURED_FROM) as Array<keyof typeof MEASURED_FROM>, complete = measured(full);
    for (const key of keys) assert.ok(complete(key), `${key} is measured on the full plan.`);
    for (const name of LANDMARKS) {
      const { [name]: _gone, ...rest } = full, without = measured(rest);
      // The subluxation step measures across the axis any two of the hip, knee and ankle give: no one of them is needed.
      const axisOnly = (key: keyof typeof MEASURED_FROM) => key === 'subluxation' && (LEG_AXIS as readonly string[]).includes(name);
      // Under two_point, LDTA, HKA, MAD and tibiaLength use the plateau midpoint when placed and fall back to kneeCentre otherwise.
      const plateauFallback = (key: keyof typeof MEASURED_FROM) =>
        (key === 'LDTA' || key === 'HKA' || key === 'MAD' || key === 'tibiaLength')
        && (name === 'tibialPlateauMedial' || name === 'tibialPlateauLateral');
      for (const key of keys) assert.equal(without(key), axisOnly(key) || plateauFallback(key) || !MEASURED_FROM[key].includes(name), `${key} without ${name}`);
    }
  });

  it('run only on a film the model can read, for the leg on its side of the image', () => {
    const current = film();
    assert.deepEqual(suggestionTarget(planView(current, frame), frame), { leg: 'left' }, 'L\\F: the right leg is on the image\'s left.');
    const mirrored = { ...frame, projection: { ...frame.projection!, patientOrientation: ['R', 'F'] as [string, string] } };
    assert.deepEqual(suggestionTarget(planView(current, mirrored), mirrored), { leg: 'right' });
    const upsideDown = { ...frame, projection: { ...frame.projection!, patientOrientation: ['L', 'H'] as [string, string] } };
    assert.deepEqual(suggestionTarget(planView(current, upsideDown), upsideDown), { block: 'upright' });
    const turned = { ...frame, projection: { ...frame.projection!, patientOrientation: ['F', 'R'] as [string, string] } };
    assert.deepEqual(suggestionTarget(planView(current, turned), turned), { block: 'upright' });
    const unoriented = { ...frame, projection: { ...frame.projection!, patientOrientation: undefined } };
    assert.deepEqual(suggestionTarget(planView(current, unoriented), unoriented), { block: 'side' });
    assert.deepEqual(suggestionTarget(planView({ ...current, patientRight: 'right' }, unoriented), unoriented), { leg: 'right' });
    const colour = { ...frame, components: 3 as const };
    assert.deepEqual(suggestionTarget(planView(current, colour), colour), { block: 'colour' });
    const tallFits = { ...frame, dimensions: [400, 5000, 1] as [number, number, number] };
    assert.deepEqual(suggestionTarget(planView(current, tallFits), tallFits), { leg: 'left' }, 'A 1650 mm tall film fits the 1728 mm v3 canvas.');
    const tooTall = { ...frame, dimensions: [400, 5500, 1] as [number, number, number] };
    assert.deepEqual(suggestionTarget(planView(current, tooTall), tooTall), { leg: 'left' }, 'A film larger than the canvas is read through windows, not refused.');
    const most = acceptSuggestions(withSuggestions(current, points, MODEL, UNCHECKED));
    assert.deepEqual(suggestionTarget(planView(most, frame), frame), { leg: 'left' }, 'The trochanter, shafts and plafond are still to suggest.');
    const rest = Object.fromEntries(LANDMARKS.filter(name => !(name in points)).map((name, i) => [name, [[150 + i, 300 + 80 * i]] as Point[]]));
    const done = acceptSuggestions(withSuggestions(most, rest, MODEL, UNCHECKED));
    assert.deepEqual(suggestionTarget(planView(done, frame), frame), { block: 'placed' });
  });

  it('are kept only when stage A is sure of the leg and found two legs, the leg\'s hip, knee and ankle down the film, and only on the film', () => {
    const channels = { kneeCentre: { point: [200, 500] as Point, confidence: 0.06 }, ankleCentre: { point: [205, 1001] as Point, confidence: 0.06 } };
    // The other leg's peak does not count: only the leg suggested must be sure.
    const right = { hip: [300, 120] as Point, knee: [290, 500] as Point, ankle: [295, 900] as Point, peak: 0.001 }, size = [400, 1000] as const, mm = [0.33, 0.33] as const;
    const legs = (left: { hip: Point; knee: Point; ankle: Point }, peak = 0.05) => ({ left: { ...left, peak }, right });
    assert.deepEqual(Object.keys(suggestionsFrom(legs({ hip: [100, 120], knee: [200, 500], ankle: [205, 900] }), 'left', channels, mm, size)!), ['kneeCentre'],
      'The ankle centre a pixel below the film is left out.');
    assert.equal(UNSURE_PEAK, 0.02);
    assert.deepEqual(Object.keys(suggestionsFrom(legs({ hip: [100, 120], knee: [200, 500], ankle: [205, 900] }, UNSURE_PEAK), 'left', channels, mm, size) as object), ['kneeCentre'],
      'At the cutoff, sure enough.');
    for (const peak of [0.0199, 0.004, Number.NaN]) {
      assert.equal(suggestionsFrom(legs({ hip: [100, 120], knee: [200, 500], ankle: [205, 900] }, peak), 'left', channels, mm, size), 'unsure', `Not sure of the leg at ${peak}.`);
    }
    assert.equal(suggestionsFrom(legs({ hip: [100, 520], knee: [200, 500], ankle: [205, 900] }, 0.004), 'left', channels, mm, size), 'unsure',
      'Not sure comes first: the panel says so, not that the legs were not found.');
    assert.equal(suggestionsFrom(legs({ hip: [100, 520], knee: [200, 500], ankle: [205, 900] }), 'left', channels, mm, size), null, 'The hip below the knee.');
    assert.equal(suggestionsFrom(legs({ hip: [310, 120], knee: [200, 500], ankle: [205, 900] }), 'left', channels, mm, size), null,
      'The image\'s left leg found right of its right leg: both on one leg.');
    assert.equal(suggestionsFrom(legs({ hip: [160, 120], knee: [200, 500], ankle: [205, 900] }), 'left', channels, mm, size), null,
      'Both hips found within 50 mm (140 px of 0.33 mm, 46 mm): both on one leg.');
    assert.deepEqual(suggestionsFrom(legs({ hip: [100, 120], knee: [200, 500], ankle: [205, 900] }), 'left', { femoralCondyleMedial: { point: [-1, 500] as Point, confidence: 0.06 } }, mm, size),
      {}, 'Every point off the film leaves nothing to suggest (the panel then says the model found nothing).');
    // Stage A v3 presence gate: uses presence >= UNSURE_PRESENCE and peak >= UNSURE_PEAK_V3 when presence is present.
    assert.equal(UNSURE_PRESENCE, 0.15);
    assert.equal(UNSURE_PEAK_V3, 0.005);
    const v3Legs = (presence: number, peak: number) => ({
      left: { hip: [100, 120] as Point, knee: [200, 500] as Point, ankle: [205, 900] as Point, peak, presence },
      right,
    });
    assert.deepEqual(Object.keys(suggestionsFrom(v3Legs(UNSURE_PRESENCE, UNSURE_PEAK_V3), 'left', channels, mm, size) as object), ['kneeCentre'],
      'v3 accepts a calibrated present leg even when peak is between 0.005 and 0.02.');
    for (const [presence, peak] of [[0.149, 0.08], [0.99, 0.0049], [Number.NaN, 0.08]] as const) {
      assert.equal(suggestionsFrom(v3Legs(presence, peak), 'left', channels, mm, size), 'unsure', `v3 rejects presence=${presence}, peak=${peak}.`);
    }
  });
});

/** A label's confidence when it names a model. */
const isModel = (value: unknown): value is { unchecked?: boolean } => typeof value === 'object' && value !== null;

describe('the A4 report table', () => {
  it('fits six cuts with a caution under every affected value', () => {
    const rows = (count: number, caution?: string): ReportSection['rows'] =>
      Array.from({ length: count }, () => ['Label', 'Value', '', caution]);
    const sections = [
      { title: 'Values', rows: rows(13, 'Unchecked') }, { title: 'Malalignment', rows: rows(5, 'Unchecked') },
      { title: 'CORA', rows: rows(2, 'Unchecked') }, { title: 'Osteotomy', rows: [...rows(13), ...rows(8, 'Unchecked')] },
    ];
    // At full size the last caution is 3,164 px below the header. The footer leaves 2,934 px for the table.
    assert.ok(3164 * reportTableScale(sections, 2934) < 2934);
    assert.equal(reportTableScale(sections.slice(0, 2), 2934), 1);
  });
});

describe('the report header', () => {
  const named: Series = { ...series, patientName: 'DOE^JANE', patientId: 'ID-77', studyDate: '20000101', studyTime: '120000', description: 'Long leg standing',
    studyDescription: 'Lower limbs', institutionName: 'Synthetic Hospital', accessionNumber: 'ACC-1', patientAgeText: '045Y', patientSex: 'F' };
  it('names the patient, the study and the film as the pane does', () => {
    const lines = reportHeader(named, sourceFrameSeries(named, 0), false).join('\n');
    assert.match(lines, /DOE JANE/); assert.match(lines, /01\.01\.2000/); assert.match(lines, /Long leg standing/);
    assert.match(lines, /Both sides · Detector plane, not corrected/);
  });
  it('leaves out what the pane hides with patient data hidden', () => {
    const lines = reportHeader(named, sourceFrameSeries(named, 0), true).join('\n');
    for (const hidden of ['DOE', 'JANE', 'ID-77', '2000', 'Long leg standing', 'Lower limbs', 'Synthetic Hospital', 'ACC-1']) assert.doesNotMatch(lines, new RegExp(hidden), hidden);
    assert.match(lines, /DX/); assert.match(lines, /Both sides · Detector plane, not corrected/);
  });
});

describe('multi-level osteotomies, backward-compatible files and direct canvas gestures', () => {
  const fullLandmarks = (): Landmarks => ({
    femoralHeadContour: [[120, 120], [150, 90], [180, 120], [150, 150]],
    greaterTrochanterTip: [[85, 130]],
    femoralShaftProximal: [[135, 250]], femoralShaftDistal: [[155, 420]],
    kneeCentre: [[160, 500]],
    femoralCondyleMedial: [[190, 510]], femoralCondyleLateral: [[130, 514]],
    tibialPlateauMedial: [[190, 520]], tibialPlateauLateral: [[130, 520]],
    tibialShaftProximal: [[165, 620]], tibialShaftDistal: [[175, 780]],
    plafondMedial: [[210, 898]], plafondLateral: [[170, 908]],
    ankleCentre: [[190, 895]],
  });

  const plannedLeg = () => {
    const base = film();
    return withPlan(base, { ...base.plans[0], points: fullLandmarks() });
  };

  it('rebuilds for a study every kind of plan the queue saves, unchanged but for the name and the film key', async () => {
    const base = plannedLeg(), leg = planView(base, frame).leg, key = 'b'.repeat(64);
    const htoCut: [Point, Point] = [[185, 590], [135, 590]], dfoCut: [Point, Point] = [[180, 380], [130, 380]];
    const hto: Osteotomy = { bone: 'tibia', cut: htoCut, hinge: htoCut[1], wedge: 'opening', degrees: 8.2, direction: 'valgus', shiftLateral: 0, shiftDistal: 1.5, lengthen: 3,
      fragment: fragmentFor(htoCut, 'tibia', leg, [0.33, 0.33])!, wedgeApproximate: true, provenance: 'moved' };
    const dfo: Osteotomy = { bone: 'femur', cut: dfoCut, hinge: dfoCut[1], wedge: 'closing', degrees: 5.5, direction: 'varus', shiftLateral: 2, shiftDistal: -1, lengthen: 0,
      fragment: fragmentFor(dfoCut, 'femur', leg, [0.33, 0.33])!, provenance: 'accepted' };
    const cortices = { medial: [186, 590] as Point, lateral: [134, 590] as Point, snappedMedial: true, snappedLateral: false };
    const ruler = { method: 'ruler' as const, knownMm: 30, points: [[0, 0], [0, 100]] as Point[], depthConfirmed: true };
    const model = acceptSuggestions(withSuggestions(film(), { femoralHeadContour: [[120, 120], [150, 90], [180, 120]], kneeCentre: [[200, 500]], ankleCentre: [[205, 900]] },
      MODEL, UNCHECKED, { kneeCentre: [1.1, 1.4], ankleCentre: [0.8, 0.9] }));
    const films = [
      { ...withPlan(base, { ...base.plans[0], osteotomies: [hto], tibialCortices: cortices, kneeCentreConvention: 'plateau_midpoint' as const, autoPlanShown: true }), marker: ruler, patientRight: 'left' as const },
      withPlan(base, { ...base.plans[0], osteotomies: [dfo, hto] }),
      model,
    ];
    for (const current of films) {
      const saved = JSON.parse(JSON.stringify(await planFile(current, frame, new Date('2026-01-01T00:00:00Z'), { openedAt: '2026-01-01T00:00:00.000Z', activeSeconds: 12.5 })));
      assert.deepEqual(sharedPlan(saved, key), { ...saved, film: { ...saved.film, sopInstanceSha256: key }, plans: saved.plans.map((plan: object) => ({ ...plan, name: '' })) });
    }
    // A cut saved before the queue recorded how it was made carries no such record, and none is made up for it.
    const old = JSON.parse(JSON.stringify(await planFile(withPlan(base, { ...base.plans[0], osteotomies: [hto] }), frame)));
    delete old.plans[0].osteotomy.provenance; delete old.plans[0].osteotomy.autoPlanShown;
    const shared = sharedPlan(old, key);
    assert.ok(shared);
    const [firstPlan] = shared.plans as Array<{ osteotomy: Record<string, unknown> }>;
    assert.equal('provenance' in firstPlan.osteotomy, false); assert.equal('autoPlanShown' in firstPlan.osteotomy, false);
    assert.equal(firstPlan.osteotomy.degrees, 8.2);
  });

  it('deserialises legacy single-osteotomy JSON and round-trips multi-level osteotomy files', async () => {
    const base = plannedLeg(), leg = planView(base, frame).leg;
    const dfoCut: [Point, Point] = [[180, 380], [130, 380]];
    const htoCut: [Point, Point] = [[185, 590], [135, 590]];
    const dfo: Osteotomy = {
      bone: 'femur', cut: dfoCut, hinge: dfoCut[1], wedge: 'opening', degrees: 5.5, direction: 'varus',
      shiftLateral: 2, shiftDistal: -1, lengthen: 0, fragment: fragmentFor(dfoCut, 'femur', leg, [0.33, 0.33])!,
    };
    const hto: Osteotomy = {
      bone: 'tibia', cut: htoCut, hinge: htoCut[1], wedge: 'opening', degrees: 8.2, direction: 'valgus',
      shiftLateral: 0, shiftDistal: 1.5, lengthen: 3, fragment: fragmentFor(htoCut, 'tibia', leg, [0.33, 0.33])!,
    };

    // Single-cut plan writes legacy `osteotomy` with no extra `osteotomies` array.
    const single = withPlan(base, { ...base.plans[0], osteotomies: [hto] });
    const singleFile = await planFile(single, frame);
    assert.equal(singleFile.version, 1);
    assert.equal(singleFile.plans[0].osteotomies, undefined);
    assert.equal(singleFile.plans[0].osteotomy?.degrees, 8.2);
    const openedLegacy = await parsePlanFile(JSON.stringify(singleFile), single, frame);
    assert.ok(!('error' in openedLegacy));
    assert.equal(openedLegacy.plans[0].osteotomies.length, 1);
    assert.equal(openedLegacy.plans[0].osteotomies[0].degrees, 8.2);

    // A single-cut reader refuses version 2 before it can show a partial plan.
    const double = withPlan(base, { ...base.plans[0], osteotomies: [dfo, hto] });
    const doubleFile = await planFile(double, frame);
    assert.equal(doubleFile.version, 2);
    assert.equal(doubleFile.plans[0].osteotomy, undefined);
    assert.equal(doubleFile.plans[0].osteotomies?.length, 2);
    const openedDouble = await parsePlanFile(JSON.stringify(doubleFile), double, frame);
    assert.ok(!('error' in openedDouble));
    assert.equal(openedDouble.plans[0].osteotomies.length, 2);
    assert.deepEqual(openedDouble.plans[0].osteotomies.map(c => [c.bone, c.degrees, c.direction]), [['femur', 5.5, 'varus'], ['tibia', 8.2, 'valgus']]);

    const mixed = { ...double, plans: [...single.plans, ...double.plans] };
    const mixedFile = await planFile(mixed, frame);
    assert.equal(mixedFile.version, 2);
    assert.deepEqual(mixedFile.plans.map(plan => plan.osteotomies?.length), [1, 2]);
    const missingList = { ...doubleFile, plans: [{ ...singleFile.plans[0] }] };
    assert.deepEqual(await parsePlanFile(JSON.stringify(missingList), double, frame), { error: 'content' });

    // Invalid multi-level payloads are refused cleanly.
    const tooMany = structuredClone(doubleFile);
    tooMany.plans[0].osteotomies = Array.from({ length: 7 }, () => hto);
    assert.deepEqual(await parsePlanFile(JSON.stringify(tooMany), double, frame), { error: 'content' });
    const badList = { ...doubleFile, plans: [{ ...doubleFile.plans[0], osteotomies: 'not-an-array' }] };
    assert.deepEqual(await parsePlanFile(JSON.stringify(badList), double, frame), { error: 'content' });
  });

  it('lands every pixel of a composed 2nd-level fragment via movedView on rotated and flipped panes', () => {
    const base = plannedLeg(), leg = planView(base, frame).leg;
    const dfoCut: [Point, Point] = [[180, 380], [130, 380]];
    const htoCut: [Point, Point] = [[185, 590], [135, 590]];
    const current = withPlan(base, {
      ...base.plans[0],
      osteotomies: [
        { bone: 'femur', cut: dfoCut, hinge: dfoCut[1], wedge: 'opening', degrees: 6, direction: 'valgus', shiftLateral: 4, shiftDistal: -2, lengthen: 0, fragment: fragmentFor(dfoCut, 'femur', leg, [0.33, 0.33])! },
        { bone: 'tibia', cut: htoCut, hinge: htoCut[1], wedge: 'opening', degrees: 9, direction: 'varus', shiftLateral: -3, shiftDistal: 5, lengthen: 2, fragment: fragmentFor(htoCut, 'tibia', leg, [0.33, 0.33])! },
      ],
    });
    const pv = planView(current, frame);
    const layers = fragmentViews(pv);
    assert.equal(layers.length, 2);
    const distal = layers[1];
    const composed = composeRigid(layers[0].cut.localMotion, layers[1].cut.localMotion);
    assertClose(distal.cut.totalMotion.degrees, composed.degrees, 9);
    for (const patch of [{}, { rotation: 25, flipX: true }, { flipY: true, rotation: 180 }]) {
      const baseView = view(patch), size: [number, number] = [640, 900];
      const fragView = movedView(frame, baseView, size, distal.hinge, distal.hingeMoved, distal.degrees);
      const before = screenMapping(frame, baseView, ...size), after = screenMapping(frame, fragView, ...size);
      for (const p of [[185, 590], [190, 895], [135, 760]] as Point[]) {
        const want = worldToScreen(before, pixelToWorld(frame, moved(distal.cut.totalMotion, p, pv.mm)));
        const got = worldToScreen(after, pixelToWorld(frame, p));
        assertClose(got[0], want[0], 8); assertClose(got[1], want[1], 8);
      }
    }
  });

  it('supports direct rotation, bone-axis translation, CORA preset, and editable polygon cutouts', () => {
    // Rotation helper: smooth, Shift-snapped, direction flip across 0°, and 45° clamping.
    assert.deepEqual(rotatedOsteotomy(5, 3.4, 1, 0, 'valgus'), { degrees: 8.4, direction: 'valgus' });
    assert.deepEqual(rotatedOsteotomy(5, 3.4, 1, 1, 'valgus'), { degrees: 8, direction: 'valgus' });
    assert.deepEqual(rotatedOsteotomy(4, -7.2, 1, 0, 'valgus'), { degrees: 3.2, direction: 'varus' });
    assert.deepEqual(rotatedOsteotomy(40, 15, 1, 0, 'valgus'), { degrees: 45, direction: 'valgus' });

    // Translation helper: projects along rotated bone axes, snaps with Shift, and clamps to 200.
    const movedShift = translatedOsteotomy(2, -1, [10, 0], [0, 1], [-1, 0], 0);
    assert.deepEqual(movedShift, { shiftLateral: -8, shiftDistal: -1 });
    assert.deepEqual(translatedOsteotomy(0, 0, [-3.6, 5.4], [0, 1], [-1, 0], 1), { shiftLateral: 4, shiftDistal: 5 });
    assert.deepEqual(translatedOsteotomy(190, 0, [-50, 0], [0, 1], [-1, 0], 0), { shiftLateral: 200, shiftDistal: 0 });

    // Plan actions: CORA preset refuses off-bone CORA and places in-bone CORA, multi-cut select/remove, shift reset, vertex insert/delete/reset.
    let current = plannedLeg();
    const corasBefore = planView(current, frame).cora;
    assert.ok(corasBefore.femur && corasBefore.femur.level < 0);
    assert.equal(addCoraCut(current, 'femur', frame).plans[0].osteotomies.length, 0);
    const coraBefore = corasBefore.tibia;
    assert.ok(coraBefore && coraBefore.magnitude >= 1.5 && coraBefore.level >= 0 && coraBefore.level <= 1);
    current = addCoraCut(current, 'tibia', frame);
    assert.equal(current.plans[0].osteotomies.length, 1);
    assert.equal(current.plans[0].osteotomies[0].bone, 'tibia');
    const rule = planView(current, frame).rule!;
    assert.equal(rule.rule, 1);

    // Add a second cut on femur via 2-click placement.
    const key = filmKey(series, 0);
    let step = place(current, { film: key, kind: 'cut', bone: 'femur' }, [180, 380], frame);
    step = place(step.film, step.placing!, [130, 380], frame);
    current = step.film;
    assert.equal(current.plans[0].osteotomies.length, 2);
    assert.equal(current.plans[0].activeCut, 1);

    // Edit polygon vertices & reset.
    const origCount = current.plans[0].osteotomies[1].fragment.length;
    current = addFragmentVertex(current, 1, 0, [155, 378]);
    assert.equal(current.plans[0].osteotomies[1].fragment.length, origCount + 1);
    current = moveHandle(current, { kind: 'fragment', cutIndex: 1, index: 1 }, [155, 372]);
    assert.deepEqual(current.plans[0].osteotomies[1].fragment[1], [155, 372]);
    current = deleteFragmentVertex(current, 1, 1);
    assert.equal(current.plans[0].osteotomies[1].fragment.length, origCount);
    current = resetCutFragment(current, 1, frame);
    assert.equal(current.plans[0].osteotomies[1].fragment.length, 4);

    // Shifts & reset shifts, select, and remove.
    current = updateOsteotomy(current, 1, { shiftLateral: 5, shiftDistal: -3, lengthen: 2 });
    current = resetCutShifts(current, 1);
    assert.deepEqual([current.plans[0].osteotomies[1].shiftLateral, current.plans[0].osteotomies[1].shiftDistal, current.plans[0].osteotomies[1].lengthen], [0, 0, 0]);
    current = selectOsteotomy(current, 0);
    assert.equal(current.plans[0].activeCut, 0);
    current = removeOsteotomy(current, 0);
    assert.equal(current.plans[0].osteotomies.length, 1);
    assert.equal(current.plans[0].osteotomies[0].bone, 'femur');
  });

  it('round-trips accepted model sigmaMm through planFile and parsePlanFile, while rejecting hostile sigmaMm', async () => {
    const base = film();
    const withSug = withSuggestions(
      base,
      { kneeCentre: [[200, 500]], ankleCentre: [[205, 900]] },
      MODEL,
      UNCHECKED,
      { kneeCentre: [1.1, 1.4], ankleCentre: [0.8, 0.9] },
    );
    const accepted = acceptSuggestions(withSug);
    const saved = await planFile(accepted, frame);
    const kneeLabel = saved.plans[0].landmarks.find(l => l.name === 'kneeCentre')!;
    assert.deepEqual(kneeLabel.sigmaMm, [1.1, 1.4]);

    const reopened = await parsePlanFile(JSON.stringify(saved), accepted, frame);
    assert.ok(!('error' in reopened));
    assert.deepEqual(reopened.plans[0].sigmaMm?.kneeCentre, [1.1, 1.4]);
    assert.deepEqual(reopened.plans[0].sigmaMm?.ankleCentre, [0.8, 0.9]);

    // Hostile out-of-range sigmaMm is rejected cleanly.
    const bad = structuredClone(saved);
    bad.plans[0].landmarks.find(l => l.name === 'kneeCentre')!.sigmaMm = [-1, 999];
    assert.deepEqual(await parsePlanFile(JSON.stringify(bad), accepted, frame), { error: 'content' });
  });

  it('widens WBL plateau by 0.46 while both model plateau points remain accepted and measures directly once moved', () => {
    const base = film();
    const withSug = withSuggestions(
      base,
      {
        femoralHeadContour: [[180, 100], [200, 80], [220, 100]],
        kneeCentre: [[200, 500]],
        ankleCentre: [[240, 900]],
        tibialPlateauMedial: [[224, 510]],
        tibialPlateauLateral: [[176, 510]],
      },
      MODEL,
      UNCHECKED,
    );
    const accepted = acceptSuggestions(withSug);
    const widenedView = planView(accepted, frame);
    assert.equal(widenedView.plateauRimExtensionSpanRatio, 0.46);
    assert.ok(widenedView.leg.values.WBL.value !== null);

    // Moving a plateau point to the rim turns off widening so WBL measures directly between the marked rims.
    const moved = moveHandle(accepted, { kind: 'landmark', name: 'tibialPlateauMedial', index: 0 }, [224, 510]);
    const directView = planView(moved, frame);
    assert.equal(directView.plateauRimExtensionSpanRatio, 0);
    assert.ok(directView.leg.values.WBL.value !== null);
    assert.ok(Math.abs(widenedView.leg.values.WBL.value - directView.leg.values.WBL.value) > 5);
  });

  it('tracks cut provenance and autoPlanShown across edits, Undo, and plan file round-trips', async () => {
    const key = filmKey(series, 0);
    const base = plannedLeg(), leg = planView(base, frame).leg;
    const htoCut: [Point, Point] = [[185, 590], [135, 590]];
    const autoCut: Osteotomy = {
      bone: 'tibia', cut: htoCut, hinge: htoCut[1], wedge: 'opening', degrees: 8.2, direction: 'valgus',
      shiftLateral: 0, shiftDistal: 0, lengthen: 0, fragment: fragmentFor(htoCut, 'tibia', leg, [0.33, 0.33])!,
    };

    // 1. Hand-placed cut with Auto-plan never shown stays provenance='placed', autoPlanShown=false even after angle/hinge edits.
    let step = place(base, { film: key, kind: 'cut', bone: 'tibia' }, htoCut[0], frame);
    step = place(step.film, step.placing!, htoCut[1], frame);
    let manual = updateOsteotomy(step.film, 0, { degrees: 7.5 });
    manual = moveHandle(manual, { kind: 'hinge', cutIndex: 0 }, [134, 591]);
    const manualFile = await planFile(manual, frame, new Date('2026-11-30T10:05:00.000Z'), { openedAt: '2026-11-30T10:00:00.000Z', activeSeconds: 42.34 });
    assert.equal(manualFile.openedAt, '2026-11-30T10:00:00.000Z');
    assert.equal(manualFile.activeSeconds, 42.3);
    assert.equal(manualFile.plans[0].osteotomy?.provenance, 'placed');
    assert.equal(manualFile.plans[0].osteotomy?.autoPlanShown, false);

    // 2. Auto-plan cut starts accepted + autoPlanShown=true; visual cutout edits keep accepted, cut geometry edits mark moved.
    const autoApplied = applyAutoPlan(base, [autoCut]);
    assert.equal(autoApplied.plans[0].autoPlanShown, true);
    assert.equal(autoApplied.plans[0].osteotomies[0].provenance, 'accepted');
    const cutoutOnly = addFragmentVertex(autoApplied, 0, 0, [160, 590]);
    assert.equal(cutoutOnly.plans[0].osteotomies[0].provenance, 'accepted');
    const sameAngle = updateOsteotomy(autoApplied, 0, { degrees: 8.2 });
    assert.equal(sameAngle.plans[0].osteotomies[0].provenance, 'accepted');
    const autoUntouchedFile = await planFile(autoApplied, frame);
    assert.equal(autoUntouchedFile.openedAt, undefined);
    assert.equal(autoUntouchedFile.activeSeconds, undefined);
    assert.equal(autoUntouchedFile.plans[0].osteotomy?.provenance, 'accepted');
    assert.equal(autoUntouchedFile.plans[0].osteotomy?.autoPlanShown, true);

    const autoMoved = updateOsteotomy(autoApplied, 0, { degrees: 9.0 });
    assert.equal(autoMoved.plans[0].osteotomies[0].provenance, 'moved');
    const autoMovedHinge = moveHandle(autoApplied, { kind: 'hinge', cutIndex: 0 }, [132, 592]);
    assert.equal(autoMovedHinge.plans[0].osteotomies[0].provenance, 'moved');
    const autoMovedFile = await planFile(autoMoved, frame);
    assert.equal(autoMovedFile.plans[0].osteotomy?.provenance, 'moved');
    assert.equal(autoMovedFile.plans[0].osteotomy?.autoPlanShown, true);

    // 3. Place at CORA starts accepted and flips to moved when edited.
    const cora = addCoraCut(base, 'tibia', frame);
    assert.equal(cora.plans[0].osteotomies[0].provenance, 'accepted');
    assert.equal(updateOsteotomy(cora, 0, { degrees: 6.5 }).plans[0].osteotomies[0].provenance, 'moved');

    // 4. markAutoPlanShown survives Undo via keepShown so a later hand-placed cut still records autoPlanShown=true.
    deformity.change(key, () => base);
    const beforeAuto = deformity.snapshot();
    deformity.markAutoPlanShown(key, base.plans[0].id);
    assert.equal(deformity.get().films[key]?.plans[0].autoPlanShown, true);
    deformity.restore(beforeAuto);
    assert.equal(deformity.get().films[key]?.plans[0].autoPlanShown, true);
    const afterUndo = deformity.get().films[key]!;
    let s2 = place(afterUndo, { film: key, kind: 'cut', bone: 'tibia' }, htoCut[0], frame);
    s2 = place(s2.film, s2.placing!, htoCut[1], frame);
    const handAfterAutoFile = await planFile(s2.film, frame);
    assert.equal(handAfterAutoFile.plans[0].osteotomy?.provenance, 'placed');
    assert.equal(handAfterAutoFile.plans[0].osteotomy?.autoPlanShown, true);

    // 5. Round-trip and untrusted input validation for openedAt, activeSeconds, cut provenance and autoPlanShown.
    const reopenedManual = await parsePlanFile(JSON.stringify(manualFile), manual, frame);
    assert.ok(!('error' in reopenedManual));
    assert.equal(reopenedManual.openedAt, '2026-11-30T10:00:00.000Z');
    assert.equal(reopenedManual.activeSeconds, 42.3);
    assert.equal(reopenedManual.plans[0].osteotomies[0].provenance, 'placed');
    assert.equal(reopenedManual.plans[0].osteotomies[0].autoPlanShown, false);
    assert.equal(reopenedManual.plans[0].autoPlanShown, undefined);

    const reopenedAuto = await parsePlanFile(JSON.stringify(autoMovedFile), autoMoved, frame);
    assert.ok(!('error' in reopenedAuto));
    assert.equal(reopenedAuto.plans[0].osteotomies[0].provenance, 'moved');
    assert.equal(reopenedAuto.plans[0].osteotomies[0].autoPlanShown, true);
    assert.equal(reopenedAuto.plans[0].autoPlanShown, true);

    // Older files lacking timing and cut provenance fields still parse cleanly.
    const legacy = structuredClone(manualFile);
    delete legacy.openedAt;
    delete legacy.activeSeconds;
    delete legacy.plans[0].osteotomy!.provenance;
    delete legacy.plans[0].osteotomy!.autoPlanShown;
    const reopenedLegacy = await parsePlanFile(JSON.stringify(legacy), manual, frame);
    assert.ok(!('error' in reopenedLegacy));
    assert.equal(reopenedLegacy.openedAt, undefined);
    assert.equal(reopenedLegacy.activeSeconds, undefined);

    // Hostile timing or cut metadata values are rejected cleanly.
    for (const badPatch of [
      { openedAt: 'not-a-date' },
      { openedAt: 12345 },
      { activeSeconds: -1 },
      { activeSeconds: 40_000_000 },
      { activeSeconds: '12' },
    ]) {
      assert.deepEqual(await parsePlanFile(JSON.stringify({ ...manualFile, ...badPatch }), manual, frame), { error: 'content' }, JSON.stringify(badPatch));
    }
    for (const badCutPatch of [{ provenance: 'auto' }, { provenance: 1 }, { autoPlanShown: 'yes' }, { autoPlanShown: 1 }]) {
      const hostile = structuredClone(manualFile);
      Object.assign(hostile.plans[0].osteotomy!, badCutPatch);
      assert.deepEqual(await parsePlanFile(JSON.stringify(hostile), manual, frame), { error: 'content' }, JSON.stringify(badCutPatch));
    }
  });
});
