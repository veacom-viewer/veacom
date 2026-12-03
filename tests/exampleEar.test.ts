import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getLocale, setLocale, t } from '../src/i18n';
import { clearance, earFileProblem, readExampleEar } from '../src/ui/exampleEar';

/** A synthetic ear in the hand-over's format: two tetrahedra, a recess line along x. No real ear's mesh. */
function earFile(change: (file: Record<string, unknown>) => void = () => {}): ArrayBuffer {
  const tetra = (x: number) => ({ vertices_mm: [x, 0, 0, x + 1, 0, 0, x, 1, 0, x, 0, 1], triangles: [0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3] });
  const file: Record<string, unknown> = {
    format: 'veacom-cochlea-anatomy-example/1', ear: 'GAMMA', side: 'L', research_only: 'Research preview. Not for clinical use.',
    frame: 'millimetres; crop axes', cochlea: { A_mm: 8.8, B_mm: 7.4, first_turn_length_mm: 23.2, wall_curve: null },
    facial_recess_line: { status: 'preview', target_mm: [0, 0, 0], entry_mm: [0, 0, -18], drill_diameter_mm: 1.8, centre_line_distance_mm: { facial_nerve: 1.47, chorda_tympani: 1.4 },
      closest_points_mm: { facial_nerve: { on_line: [0, 0, -5], on_structure: [1.47, 0, -5] } } },
    structures: [
      { id: 'facial_nerve', label: 'Facial nerve', group: 'nerve', shown_at_start: true, certainty: 'solid', dice_this_ear: 0.66, dice_median_7_bones: 0.68, solid_triangle_count: 3, has_gaps: true, ...tetra(2) },
      { id: 'chorda_tympani', label: 'Chorda tympani', group: 'nerve', shown_at_start: true, certainty: 'less_certain', dice_this_ear: 0.53, dice_median_7_bones: 0.4, ...tetra(-3) },
    ],
  };
  change(file);
  return new TextEncoder().encode(JSON.stringify(file)).buffer;
}
/** Why the file is refused: the reason, with the value it names when one is missing or out of range. */
const reason = (bytes: ArrayBuffer, name: 'GAMMA' | 'ZETA' = 'GAMMA') => {
  try { readExampleEar(bytes, name); return null; } catch (error) {
    const problem = earFileProblem(error);
    assert.ok(problem, String(error));
    return 'field' in problem ? `${problem.reason}: ${problem.field}` : problem.reason;
  }
};
type Fields = Record<string, unknown>;
const structures = (file: Fields) => file.structures as Fields[];

describe('example ears (the surrounding-anatomy preview’s files)', () => {
  it('reads an ear: its side, its cochlea, its recess line and its structures as typed meshes', () => {
    const ear = readExampleEar(earFile(), 'GAMMA');
    assert.equal(ear.side, 'left');
    assert.equal(ear.oriented, false);
    assert.deepEqual(ear.cochlea, { a: 8.8, b: 7.4, firstTurn: 23.2 });
    assert.deepEqual(ear.recess, { target: [0, 0, 0], entry: [0, 0, -18], drillMm: 1.8, distances: { facial_nerve: 1.47, chorda_tympani: 1.4 },
      closest: { facial_nerve: { onLine: [0, 0, -5], onStructure: [1.47, 0, -5] } } });
    assert.equal(ear.roundWindow, null);
    const [nerve, chorda] = ear.structures;
    assert.deepEqual([nerve.id, nerve.group, nerve.shownAtStart, nerve.lessCertain, chorda.lessCertain], ['facial_nerve', 'nerve', true, false, true]);
    assert.deepEqual(nerve.overlap, { thisEar: 0.66, median: 0.68 });
    assert.deepEqual([nerve.solidTriangles, nerve.hasGaps, chorda.solidTriangles, chorda.hasGaps], [3, true, 4, false], 'Without the fields, every triangle is solid and there are no gaps.');
    assert.ok(nerve.positions instanceof Float32Array && nerve.indices instanceof Uint32Array);
    assert.deepEqual([...nerve.positions.slice(0, 3)], [2, 0, 0]);
  });

  it('turns everything into the patient’s frame when the file says how, and never mirrors', () => {
    // A quarter turn about z: crop x becomes patient y.
    const turned = readExampleEar(earFile(file => { file.to_patient_lps = [[0, -1, 0], [1, 0, 0], [0, 0, 1]]; file.round_window_mm = [1, 0, 0]; }), 'GAMMA');
    assert.equal(turned.oriented, true);
    assert.deepEqual([...turned.structures[0].positions.slice(0, 3)], [0, 2, 0]);
    assert.deepEqual(turned.roundWindow, [0, 1, 0]);
    assert.deepEqual(turned.recess?.closest.facial_nerve?.onStructure, [0, 1.47, -5], 'The labels’ points turn with the meshes.');
    assert.equal(reason(earFile(file => { file.to_patient_lps = [[-1, 0, 0], [0, 1, 0], [0, 0, 1]]; })), 'content: to_patient_lps', 'A mirror image is refused.');
    assert.equal(reason(earFile(file => { file.to_patient_lps = [[2, 0, 0], [0, 1, 0], [0, 0, 1]]; })), 'content: to_patient_lps', 'So is a matrix that is no rotation.');
  });

  it('refuses a file that is not an ear of this format, with a reason the reader can be told in their language', () => {
    assert.equal(reason(new TextEncoder().encode('{').buffer), 'json');
    assert.equal(reason(new TextEncoder().encode('[]').buffer), 'format');
    assert.equal(reason(earFile(file => { file.format = 'other/2'; })), 'format');
    assert.equal(reason(earFile(), 'ZETA'), 'ear');
    assert.equal(reason(earFile(file => { file.side = 'R'; })), 'ear', 'GAMMA is a left ear.');
    assert.equal(reason(earFile(file => { file.side = 'left'; })), 'content: side');
    assert.equal(reason(earFile(file => { structures(file)[0].triangles = [0, 1, 9]; })), 'content: structures[0].triangles');
    assert.equal(reason(earFile(file => { structures(file)[0].vertices_mm = [0, 0, 'x']; })), 'content: structures[0].vertices_mm');
    assert.equal(reason(earFile(file => { structures(file)[1].group = 'bone'; })), 'content: structures[1].group');
    assert.equal(reason(earFile(file => { structures(file)[1].id = 'facial_nerve'; })), 'content: structures[1].id', 'Two structures share an id.');
    assert.equal(reason(earFile(file => { (file.cochlea as Fields).A_mm = -1; })), 'content: cochlea.A_mm');
    assert.equal(reason(earFile(file => { structures(file)[0].solid_triangle_count = 5; })), 'content: structures[0].solid_triangle_count');
    assert.equal(reason(earFile(file => { structures(file)[0].has_gaps = 'yes'; })), 'content: structures[0].has_gaps');
    assert.equal(reason(earFile(file => { file.structures = []; })), 'content: structures');
  });

  it('refuses a structure whose overlap score is missing or no score, rather than showing none', () => {
    assert.equal(reason(earFile(file => { delete structures(file)[0].dice_this_ear; })), 'content: structures[0].dice_this_ear');
    assert.equal(reason(earFile(file => { structures(file)[1].dice_this_ear = '0.5'; })), 'content: structures[1].dice_this_ear');
    assert.equal(reason(earFile(file => { structures(file)[0].dice_median_7_bones = 1.2; })), 'content: structures[0].dice_median_7_bones');
    assert.equal(reason(earFile(file => { structures(file)[0].dice_median_7_bones = null; })), 'content: structures[0].dice_median_7_bones');
  });

  it('takes what the main process says of the file on disk, and nothing else, as a reason', () => {
    assert.deepEqual(earFileProblem(new Error('size')), { reason: 'size' });
    assert.deepEqual(earFileProblem(new Error('unreadable EACCES')), { reason: 'unreadable', code: 'EACCES' });
    assert.equal(earFileProblem(new Error('unreadable /Users/someone/ear_GAMMA.json')), null, 'A path is never shown as a code.');
    assert.equal(earFileProblem(new Error('Unknown example ear.')), null);
  });

  it('has each reason in English and Turkish', () => {
    const before = getLocale();
    try {
      for (const key of ['size', 'unreadable', 'json', 'format', 'ear', 'content'] as const) {
        setLocale('en'); const english = t(`anatomy.reason.${key}`, { code: 'EACCES', field: 'cochlea.A_mm' });
        setLocale('tr'); const turkish = t(`anatomy.reason.${key}`, { code: 'EACCES', field: 'cochlea.A_mm' });
        assert.notEqual(turkish, english, key);
        assert.ok(!/[{}]/.test(english + turkish), key);
      }
    } finally { setLocale(before); }
  });

  it('gives a drill’s clearance as the distance less its radius, for the file’s drill, and refuses a line with none', () => {
    assert.ok(Math.abs(clearance(1.471, 1.8) - 0.571) < 1e-12);
    assert.ok(Math.abs(clearance(1.246, 2.2) - 0.146) < 1e-12);
    assert.equal(reason(earFile(file => { delete (file.facial_recess_line as Fields).drill_diameter_mm; })), 'content: facial_recess_line.drill_diameter_mm');
    assert.equal(reason(earFile(file => { (file.facial_recess_line as Fields).drill_diameter_mm = 0; })), 'content: facial_recess_line.drill_diameter_mm');
  });
});
