import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { clearance, DRILL_MM, earFileReason, readExampleEar } from '../src/ui/exampleEar';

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
const reason = (bytes: ArrayBuffer, name: 'GAMMA' | 'ZETA' = 'GAMMA') => {
  try { readExampleEar(bytes, name); return null; } catch (error) { return earFileReason(error); }
};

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
    assert.match(reason(earFile(file => { file.to_patient_lps = [[-1, 0, 0], [0, 1, 0], [0, 0, 1]]; })) ?? '', /mirrors/);
    assert.match(reason(earFile(file => { file.to_patient_lps = [[2, 0, 0], [0, 1, 0], [0, 0, 1]]; })) ?? '', /not a rotation/);
  });

  it('refuses a file that is not an ear of this format, with the reason', () => {
    assert.match(reason(new TextEncoder().encode('{').buffer) ?? '', /not JSON/);
    assert.match(reason(earFile(file => { file.format = 'other/2'; })) ?? '', /format/);
    assert.match(reason(earFile(), 'ZETA') ?? '', /holds ear GAMMA, not ZETA/);
    assert.match(reason(earFile(file => { (file.structures as Array<Record<string, unknown>>)[0].triangles = [0, 1, 9]; })) ?? '', /triangle outside its vertices/);
    assert.match(reason(earFile(file => { (file.structures as Array<Record<string, unknown>>)[0].vertices_mm = [0, 0, 'x']; })) ?? '', /vertex is not a number/);
    assert.match(reason(earFile(file => { (file.structures as Array<Record<string, unknown>>)[1].group = 'bone'; })) ?? '', /unknown group/);
    assert.match(reason(earFile(file => { (file.structures as Array<Record<string, unknown>>)[1].id = 'facial_nerve'; })) ?? '', /share an id/);
    assert.match(reason(earFile(file => { (file.cochlea as Record<string, unknown>).A_mm = -1; })) ?? '', /A is out of range/);
    assert.match(reason(earFile(file => { (file.structures as Array<Record<string, unknown>>)[0].solid_triangle_count = 5; })) ?? '', /solid triangle count/);
    assert.match(reason(earFile(file => { (file.structures as Array<Record<string, unknown>>)[0].has_gaps = 'yes'; })) ?? '', /gaps/);
  });

  it('gives a drill’s clearance as the distance less its radius, for the file’s drill or else 1.8 mm', () => {
    assert.equal(DRILL_MM, 1.8);
    assert.ok(Math.abs(clearance(1.471) - 0.571) < 1e-12);
    assert.ok(Math.abs(clearance(1.246, 2.2) - 0.146) < 1e-12);
    assert.equal(readExampleEar(earFile(file => { delete (file.facial_recess_line as Record<string, unknown>).drill_diameter_mm; }), 'GAMMA').recess?.drillMm, 1.8);
    assert.match(reason(earFile(file => { (file.facial_recess_line as Record<string, unknown>).drill_diameter_mm = 0; })) ?? '', /drill is out of range/);
  });
});
