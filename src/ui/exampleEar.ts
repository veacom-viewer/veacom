// An example ear of the cochlea screen's surrounding-anatomy preview (research, not for clinical use): the file the cochlea
// research repository writes (phase0/surgeon_view_mock/anatomy_handover, format "veacom-cochlea-anatomy-example/1"),
// read and checked here before anything is drawn. Its structures are meshes in mm in one frame, with a planned facial
// recess line and the cochlea's A, B and first-turn length. electron/example-ears.cjs reads the file from this computer.
import type { Vec3 } from '../model';

export const EXAMPLE_EARS = ['GAMMA', 'ZETA'] as const;
export type ExampleEarName = typeof EXAMPLE_EARS[number];
/** Each ear's side, as the hand-over gives it, so the way in can name it before the file is read; the file must agree. */
export const EXAMPLE_EAR_SIDES: Readonly<Record<ExampleEarName, 'left' | 'right'>> = { GAMMA: 'left', ZETA: 'right' };
const FORMAT = 'veacom-cochlea-anatomy-example/1';
export const ANATOMY_GROUPS = ['inner_ear', 'nerve', 'ossicle', 'membrane', 'canal', 'artery', 'vein'] as const;
export type AnatomyGroup = typeof ANATOMY_GROUPS[number];
/** The list's sections, in order, and the file's groups each holds. */
export const ANATOMY_SECTIONS = [
  { key: 'innerEar', groups: ['inner_ear'] }, { key: 'nerves', groups: ['nerve'] }, { key: 'ossicles', groups: ['ossicle'] },
  { key: 'vessels', groups: ['artery', 'vein'] }, { key: 'canalDrum', groups: ['canal', 'membrane'] },
] as const satisfies ReadonlyArray<{ key: string; groups: readonly AnatomyGroup[] }>;
/** What the recess line's distances are measured to: the surfaces drawn in the file, nearest point on any triangle. */
export const RECESS_NEIGHBOURS = ['facial_nerve', 'chorda_tympani', 'ear_canal', 'incus', 'tympanic_membrane', 'sinus_dura'] as const;
export type RecessNeighbour = typeof RECESS_NEIGHBOURS[number];
/** The drill a clearance is given for when the file names none, mm: the hand-over's 1.8 mm. */
export const DRILL_MM = 1.8;
/** Bounds that keep a broken or hostile file from exhausting memory: the largest mesh of the two ears holds 61,876 vertices. */
const MAX_STRUCTURES = 32, MAX_VERTICES = 400_000, MAX_TRIANGLES = 800_000;

export interface Structure {
  id: string; label: string; group: AnatomyGroup; shownAtStart: boolean;
  /** "less_certain" in the file: the outline's agreement with experts' is lower (a median under 0.65 over seven bones). */
  lessCertain: boolean;
  /** Overlap of this outline with an expert's, 0 to 1, on this ear and as the median over seven bones; null if absent. */
  overlap: { thisEar: number | null; median: number | null };
  positions: Float32Array; indices: Uint32Array;
  /** The first this-many triangles are the substantial pieces; the rest are stray bits, drawn hatched. */
  solidTriangles: number;
  /** Two or more substantial pieces: the outline was not found everywhere between them. */
  hasGaps: boolean;
}
export interface RecessLine {
  target: Vec3; entry: Vec3;
  /** The drill's diameter the clearances are for, mm. */
  drillMm: number;
  /** From the line's centre to each neighbour, mm, and the two points that distance runs between. */
  distances: Partial<Record<RecessNeighbour, number>>;
  closest: Partial<Record<RecessNeighbour, { onLine: Vec3; onStructure: Vec3 }>>;
}
export interface ExampleEar {
  name: ExampleEarName; side: 'left' | 'right';
  /** True when the file says how its frame lies in the patient (`to_patient_lps`); everything below is then in patient
   * LPS mm, else in the frame of the file's crop, which is not the patient's. */
  oriented: boolean;
  cochlea: { a: number; b: number; firstTurn: number };
  recess: RecessLine | null;
  /** The round window, when the file gives one. */
  roundWindow: Vec3 | null;
  structures: Structure[];
}

class EarFileError extends Error {}
const fail = (what: string): never => { throw new EarFileError(what); };
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const finite = (value: unknown, what: string): number => typeof value === 'number' && Number.isFinite(value) ? value : fail(`${what} is not a number`);
const point = (value: unknown, what: string): Vec3 => Array.isArray(value) && value.length === 3 ? [finite(value[0], what), finite(value[1], what), finite(value[2], what)] : fail(`${what} is not a point`);
const optionalScore = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;

/** A 3 × 3 rotation from the file (rows), checked to be one: orthonormal with determinant 1. */
function rotation(value: unknown): number[][] {
  if (!Array.isArray(value) || value.length !== 3) return fail('to_patient_lps is not a 3 × 3 matrix');
  const rows = value.map(row => Array.isArray(row) && row.length === 3 ? row.map(entry => finite(entry, 'to_patient_lps')) : fail('to_patient_lps is not a 3 × 3 matrix'));
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    const dot = rows[i][0] * rows[j][0] + rows[i][1] * rows[j][1] + rows[i][2] * rows[j][2];
    if (Math.abs(dot - (i === j ? 1 : 0)) > 1e-3) fail('to_patient_lps is not a rotation');
  }
  const [r0, r1, r2] = rows, det = r0[0] * (r1[1] * r2[2] - r1[2] * r2[1]) - r0[1] * (r1[0] * r2[2] - r1[2] * r2[0]) + r0[2] * (r1[0] * r2[1] - r1[1] * r2[0]);
  // A reflection would show the ear mirrored, left as right.
  if (det < 0) fail('to_patient_lps mirrors the ear');
  return rows;
}
const turn = (matrix: number[][] | null, at: Vec3): Vec3 => matrix ? [0, 1, 2].map(row => matrix[row][0] * at[0] + matrix[row][1] * at[1] + matrix[row][2] * at[2]) as Vec3 : at;

function structure(value: unknown, index: number, matrix: number[][] | null): Structure {
  if (!isRecord(value)) return fail(`structure ${index} is not an object`);
  const id = typeof value.id === 'string' && /^[a-z][a-z0-9_]{0,47}$/.test(value.id) ? value.id : fail(`structure ${index} has no id`);
  const label = typeof value.label === 'string' && value.label.length > 0 && value.label.length <= 80 ? value.label : fail(`${id} has no label`);
  const group = ANATOMY_GROUPS.find(name => name === value.group) ?? fail(`${id} has an unknown group`);
  if (typeof value.shown_at_start !== 'boolean') fail(`${id} does not say whether it shows at start`);
  if (value.certainty !== 'solid' && value.certainty !== 'less_certain') fail(`${id} has an unknown certainty`);
  const vertices = value.vertices_mm, triangles = value.triangles;
  if (!Array.isArray(vertices) || vertices.length % 3 || vertices.length / 3 > MAX_VERTICES) return fail(`${id} has no vertices`);
  if (!Array.isArray(triangles) || triangles.length % 3 || triangles.length / 3 > MAX_TRIANGLES || !triangles.length) return fail(`${id} has no triangles`);
  const count = vertices.length / 3, positions = new Float32Array(vertices.length);
  for (let vertex = 0; vertex < count; vertex++) {
    const at = turn(matrix, point(vertices.slice(3 * vertex, 3 * vertex + 3), `${id} vertex`));
    positions.set(at, 3 * vertex);
  }
  const indices = new Uint32Array(triangles.length);
  triangles.forEach((entry, at) => { indices[at] = Number.isInteger(entry) && (entry as number) >= 0 && (entry as number) < count ? entry as number : fail(`${id} has a triangle outside its vertices`); });
  const solid = value.solid_triangle_count ?? triangles.length / 3;
  if (!Number.isInteger(solid) || (solid as number) < 0 || (solid as number) > triangles.length / 3) fail(`${id} has a solid triangle count outside its triangles`);
  if (value.has_gaps !== undefined && typeof value.has_gaps !== 'boolean') fail(`${id} does not say plainly whether it has gaps`);
  return { id, label, group, shownAtStart: value.shown_at_start === true, lessCertain: value.certainty === 'less_certain',
    overlap: { thisEar: optionalScore(value.dice_this_ear), median: optionalScore(value.dice_median_7_bones) }, positions, indices,
    solidTriangles: solid as number, hasGaps: value.has_gaps === true };
}

/** The example ear `name` from its file's bytes; throws with the reason when the file is not one. */
export function readExampleEar(bytes: ArrayBuffer, name: ExampleEarName): ExampleEar {
  let file: unknown;
  try { file = JSON.parse(new TextDecoder().decode(bytes)); } catch { return fail('it is not JSON'); }
  if (!isRecord(file)) return fail('it is not an object');
  if (file.format !== FORMAT) fail(`its format is not ${FORMAT}`);
  if (file.ear !== name) fail(`it holds ear ${String(file.ear)}, not ${name}`);
  if (file.side !== 'L' && file.side !== 'R') fail('its side is neither L nor R');
  if ((file.side === 'L' ? 'left' : 'right') !== EXAMPLE_EAR_SIDES[name]) fail(`it holds a ${file.side === 'L' ? 'left' : 'right'} ear, not ${EXAMPLE_EAR_SIDES[name]}`);
  const matrix = file.to_patient_lps === undefined ? null : rotation(file.to_patient_lps);
  const cochlea = isRecord(file.cochlea) ? file.cochlea : fail('it has no cochlea');
  const size = (value: unknown, what: string) => { const mm = finite(value, what); return mm > 0 && mm < 100 ? mm : fail(`${what} is out of range`); };
  let recess: RecessLine | null = null;
  if (isRecord(file.facial_recess_line)) {
    const line = file.facial_recess_line, distances: RecessLine['distances'] = {}, closest: RecessLine['closest'] = {};
    const given = isRecord(line.centre_line_distance_mm) ? line.centre_line_distance_mm : {}, points = isRecord(line.closest_points_mm) ? line.closest_points_mm : {};
    for (const neighbour of RECESS_NEIGHBOURS) {
      if (given[neighbour] !== undefined) distances[neighbour] = finite(given[neighbour], `distance to ${neighbour}`);
      const pair = points[neighbour];
      if (isRecord(pair)) closest[neighbour] = { onLine: turn(matrix, point(pair.on_line, `the line’s point nearest ${neighbour}`)), onStructure: turn(matrix, point(pair.on_structure, `${neighbour}’s point nearest the line`)) };
    }
    const drill = line.drill_diameter_mm === undefined ? DRILL_MM : finite(line.drill_diameter_mm, 'the drill');
    if (drill <= 0 || drill > 10) fail('the drill is out of range');
    recess = { target: turn(matrix, point(line.target_mm, 'the line’s target')), entry: turn(matrix, point(line.entry_mm, 'the line’s entry')), drillMm: drill, distances, closest };
  }
  const list = Array.isArray(file.structures) && file.structures.length && file.structures.length <= MAX_STRUCTURES ? file.structures : fail('it has no structures');
  const structures = list.map((value, index) => structure(value, index, matrix));
  if (new Set(structures.map(item => item.id)).size !== structures.length) fail('two structures share an id');
  return { name, side: file.side === 'L' ? 'left' : 'right', oriented: matrix !== null,
    cochlea: { a: size(cochlea.A_mm, 'A'), b: size(cochlea.B_mm, 'B'), firstTurn: size(cochlea.first_turn_length_mm, 'the first turn') },
    recess, roundWindow: file.round_window_mm === undefined ? null : turn(matrix, point(file.round_window_mm, 'the round window')), structures };
}

/** The clearance a drill of `drill` mm leaves around the line's centre: the distance less the drill's radius. */
export const clearance = (distance: number, drill = DRILL_MM) => distance - drill / 2;

/** Why the file could not be read, for the reader: the checks' own words, else nothing. */
export const earFileReason = (error: unknown): string | null => error instanceof EarFileError ? error.message : null;
