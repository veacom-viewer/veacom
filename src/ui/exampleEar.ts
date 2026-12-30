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
const ANATOMY_GROUPS = ['inner_ear', 'nerve', 'ossicle', 'membrane', 'canal', 'artery', 'vein'] as const;
export type AnatomyGroup = typeof ANATOMY_GROUPS[number];
/** The list's sections, in order, and the file's groups each holds. */
export const ANATOMY_SECTIONS = [
  { key: 'innerEar', groups: ['inner_ear'] }, { key: 'nerves', groups: ['nerve'] }, { key: 'ossicles', groups: ['ossicle'] },
  { key: 'vessels', groups: ['artery', 'vein'] }, { key: 'canalDrum', groups: ['canal', 'membrane'] },
] as const satisfies ReadonlyArray<{ key: string; groups: readonly AnatomyGroup[] }>;
/** What the recess line's distances are measured to: the surfaces drawn in the file, nearest point on any triangle. */
const RECESS_NEIGHBOURS = ['facial_nerve', 'chorda_tympani', 'ear_canal', 'incus', 'tympanic_membrane', 'sinus_dura'] as const;
export type RecessNeighbour = typeof RECESS_NEIGHBOURS[number];
/** Bounds that keep a broken or hostile file from exhausting memory: the largest mesh of the two ears holds 61,876 vertices. */
const MAX_STRUCTURES = 32, MAX_VERTICES = 400_000, MAX_TRIANGLES = 800_000;

export interface Structure {
  id: string; label: string; group: AnatomyGroup; shownAtStart: boolean;
  /** "less_certain" in the file: the outline's agreement with experts' is lower (a median under 0.65 over seven bones). */
  lessCertain: boolean;
  /** Overlap of this outline with an expert's, 0 to 1, on this ear and as the median over seven bones. */
  overlap: { thisEar: number; median: number };
  positions: Float32Array; indices: Uint32Array;
  /** The first this-many triangles are the substantial pieces; the rest are stray bits, drawn hatched. */
  solidTriangles: number;
  /** Two or more substantial pieces: the outline was not found everywhere between them. */
  hasGaps: boolean;
}
interface RecessLine {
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

/** Why an ear's file is refused, as the reader is told (i18n `anatomy.reason.*`). From the checks here: it is not JSON,
 * it is another kind of file, it holds another ear, or a value is missing or out of range, named as the file names it.
 * From the main process, of the file on disk (electron/example-ears.cjs): it is too large, or it is there and could not
 * be opened, with the system's error code. */
type EarFileProblem = { reason: 'json' | 'format' | 'ear' | 'size' } | { reason: 'content'; field: string } | { reason: 'unreadable'; code: string };

class EarFileError extends Error {
  readonly problem: EarFileProblem;
  constructor(problem: EarFileProblem) {
    super('field' in problem ? `${problem.reason}: ${problem.field}` : problem.reason);
    this.problem = problem;
  }
}
const refuse = (reason: 'json' | 'format' | 'ear'): never => { throw new EarFileError({ reason }); };
/** Refuses the file for the value `field`, missing or out of range. */
const bad = (field: string): never => { throw new EarFileError({ reason: 'content', field }); };
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const finite = (value: unknown, field: string): number => typeof value === 'number' && Number.isFinite(value) ? value : bad(field);
const point = (value: unknown, field: string): Vec3 => Array.isArray(value) && value.length === 3 ? [finite(value[0], field), finite(value[1], field), finite(value[2], field)] : bad(field);
/** An overlap score, 0 to 1: the file gives both of every structure (the hand-over's README). */
const score = (value: unknown, field: string): number => { const overlap = finite(value, field); return overlap >= 0 && overlap <= 1 ? overlap : bad(field); };

/** A 3 × 3 rotation from the file (rows), checked to be one: orthonormal with determinant 1. */
function rotation(value: unknown): number[][] {
  const field = 'to_patient_lps';
  if (!Array.isArray(value) || value.length !== 3) return bad(field);
  const rows = value.map(row => Array.isArray(row) && row.length === 3 ? row.map(entry => finite(entry, field)) : bad(field));
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    const dot = rows[i][0] * rows[j][0] + rows[i][1] * rows[j][1] + rows[i][2] * rows[j][2];
    if (Math.abs(dot - (i === j ? 1 : 0)) > 1e-3) bad(field);
  }
  const [r0, r1, r2] = rows, det = r0[0] * (r1[1] * r2[2] - r1[2] * r2[1]) - r0[1] * (r1[0] * r2[2] - r1[2] * r2[0]) + r0[2] * (r1[0] * r2[1] - r1[1] * r2[0]);
  // A reflection would show the ear mirrored, left as right.
  if (det < 0) bad(field);
  return rows;
}
const turn = (matrix: number[][] | null, at: Vec3): Vec3 => matrix ? [0, 1, 2].map(row => matrix[row][0] * at[0] + matrix[row][1] * at[1] + matrix[row][2] * at[2]) as Vec3 : at;

function structure(value: unknown, index: number, matrix: number[][] | null): Structure {
  const at = `structures[${index}]`;
  if (!isRecord(value)) return bad(at);
  const id = typeof value.id === 'string' && /^[a-z][a-z0-9_]{0,47}$/.test(value.id) ? value.id : bad(`${at}.id`);
  const label = typeof value.label === 'string' && value.label.length > 0 && value.label.length <= 80 ? value.label : bad(`${at}.label`);
  const group = ANATOMY_GROUPS.find(name => name === value.group) ?? bad(`${at}.group`);
  if (typeof value.shown_at_start !== 'boolean') bad(`${at}.shown_at_start`);
  if (value.certainty !== 'solid' && value.certainty !== 'less_certain') bad(`${at}.certainty`);
  const vertices = value.vertices_mm, triangles = value.triangles;
  if (!Array.isArray(vertices) || vertices.length % 3 || vertices.length / 3 > MAX_VERTICES) return bad(`${at}.vertices_mm`);
  if (!Array.isArray(triangles) || triangles.length % 3 || triangles.length / 3 > MAX_TRIANGLES || !triangles.length) return bad(`${at}.triangles`);
  const count = vertices.length / 3, positions = new Float32Array(vertices.length);
  for (let vertex = 0; vertex < count; vertex++) {
    positions.set(turn(matrix, point(vertices.slice(3 * vertex, 3 * vertex + 3), `${at}.vertices_mm`)), 3 * vertex);
  }
  const indices = new Uint32Array(triangles.length);
  // A triangle must lie inside the structure's own vertices.
  triangles.forEach((entry, place) => { indices[place] = Number.isInteger(entry) && (entry as number) >= 0 && (entry as number) < count ? entry as number : bad(`${at}.triangles`); });
  const solid = value.solid_triangle_count ?? triangles.length / 3;
  if (!Number.isInteger(solid) || (solid as number) < 0 || (solid as number) > triangles.length / 3) bad(`${at}.solid_triangle_count`);
  if (value.has_gaps !== undefined && typeof value.has_gaps !== 'boolean') bad(`${at}.has_gaps`);
  return { id, label, group, shownAtStart: value.shown_at_start === true, lessCertain: value.certainty === 'less_certain',
    overlap: { thisEar: score(value.dice_this_ear, `${at}.dice_this_ear`), median: score(value.dice_median_7_bones, `${at}.dice_median_7_bones`) }, positions, indices,
    solidTriangles: solid as number, hasGaps: value.has_gaps === true };
}

/** The example ear `name` from its file's bytes; throws with the reason (earFileProblem) when the file is not one. */
export function readExampleEar(bytes: ArrayBuffer, name: ExampleEarName): ExampleEar {
  let file: unknown;
  try { file = JSON.parse(new TextDecoder().decode(bytes)); } catch { return refuse('json'); }
  if (!isRecord(file) || file.format !== FORMAT) return refuse('format');
  if (file.ear !== name) refuse('ear');
  if (file.side !== 'L' && file.side !== 'R') bad('side');
  if ((file.side === 'L' ? 'left' : 'right') !== EXAMPLE_EAR_SIDES[name]) refuse('ear');
  const matrix = file.to_patient_lps === undefined ? null : rotation(file.to_patient_lps);
  const cochlea = isRecord(file.cochlea) ? file.cochlea : bad('cochlea');
  const size = (key: string) => { const mm = finite(cochlea[key], `cochlea.${key}`); return mm > 0 && mm < 100 ? mm : bad(`cochlea.${key}`); };
  let recess: RecessLine | null = null;
  if (isRecord(file.facial_recess_line)) {
    const line = file.facial_recess_line, distances: RecessLine['distances'] = {}, closest: RecessLine['closest'] = {}, at = 'facial_recess_line';
    const given = isRecord(line.centre_line_distance_mm) ? line.centre_line_distance_mm : {}, points = isRecord(line.closest_points_mm) ? line.closest_points_mm : {};
    for (const neighbour of RECESS_NEIGHBOURS) {
      if (given[neighbour] !== undefined) distances[neighbour] = finite(given[neighbour], `${at}.centre_line_distance_mm.${neighbour}`);
      const pair = points[neighbour];
      if (isRecord(pair)) closest[neighbour] = { onLine: turn(matrix, point(pair.on_line, `${at}.closest_points_mm.${neighbour}.on_line`)), onStructure: turn(matrix, point(pair.on_structure, `${at}.closest_points_mm.${neighbour}.on_structure`)) };
    }
    // A line without its drill is refused: no diameter is assumed for its clearances.
    const drill = finite(line.drill_diameter_mm, `${at}.drill_diameter_mm`);
    if (drill <= 0 || drill > 10) bad(`${at}.drill_diameter_mm`);
    recess = { target: turn(matrix, point(line.target_mm, `${at}.target_mm`)), entry: turn(matrix, point(line.entry_mm, `${at}.entry_mm`)), drillMm: drill, distances, closest };
  }
  const list = Array.isArray(file.structures) && file.structures.length && file.structures.length <= MAX_STRUCTURES ? file.structures : bad('structures');
  const structures = list.map((value, index) => structure(value, index, matrix));
  const repeated = structures.findIndex((item, index) => structures.findIndex(other => other.id === item.id) !== index);
  if (repeated >= 0) bad(`structures[${repeated}].id`);
  return { name, side: file.side === 'L' ? 'left' : 'right', oriented: matrix !== null,
    cochlea: { a: size('A_mm'), b: size('B_mm'), firstTurn: size('first_turn_length_mm') },
    recess, roundWindow: file.round_window_mm === undefined ? null : turn(matrix, point(file.round_window_mm, 'round_window_mm')), structures };
}

/** The clearance a drill of `drill` mm leaves around the line's centre: the distance less the drill's radius. */
export const clearance = (distance: number, drill: number) => distance - drill / 2;

/** Why the file could not be read: a refusal of the checks here, or what the main process said of the file on disk
 * (`size`, or `unreadable` and the system's error code); else nothing. */
export function earFileProblem(error: unknown): EarFileProblem | null {
  if (error instanceof EarFileError) return error.problem;
  const said = error instanceof Error ? error.message : '';
  if (said === 'size') return { reason: 'size' };
  const code = /^unreadable ([A-Z0-9_]+)$/.exec(said)?.[1];
  return code ? { reason: 'unreadable', code } : null;
}
