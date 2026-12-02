// The plan file (docs/deformity-labels.md): one film's plans as versioned JSON, which the reader saves and opens again,
// and the labelled landmarks a landmark model can later learn from. It names no patient: the film is known by a
// SHA-256 of its SOP Instance UID and its frame. Opened files are untrusted: every field is checked before use.
import type { Series } from '../model';
import { calibrationState, manualCalibration, millimetresPerPixel, projectionOf, type CalibrationState, type FilmCalibration } from '../imaging/radiograph';
import { t } from '../i18n';
import { KNEE_CENTRE_CONVENTIONS } from '../imaging/deformity/autoplanRules';
import type { TibialCortexSnap } from '../imaging/deformity/cortexSnap';
import { CONTOUR_MAXIMUM, isContour, LANDMARKS, type LandmarkName } from '../imaging/deformity/landmarks';
import type { KneeCentreConvention } from '../imaging/deformity/measure';
import { MAX_FRAGMENT_POINTS, MAX_OSTEOTOMIES, type Osteotomy } from '../imaging/deformity/osteotomy';
import type { Point } from '../imaging/deformity/plane';
import { activePlan, newCutId, newPlan, type FilmPlans, type LegPlan, type Marker, type ModelRef, type Provenance } from './deformityStore';
import { planView } from './deformityPlan';
import { UNCHECKED } from '../imaging/deformity/suggest';
import { MODEL } from './landmarkSuggestions';

const sameModel = (a: ModelRef, b: ModelRef) => a.model === b.model && a.sha256.stageA === b.sha256.stageA && a.sha256.stageB === b.sha256.stageB;

export const PLAN_SCHEMA = 'veacom.deformity-plan';
export const isPlanVersion = (value: unknown): value is 1 | 2 => value === 1 || value === 2;
/** The kernel's version: a change to what a value means (src/imaging/deformity) raises it. */
export const KERNEL_VERSION = 1;
const MAX_BYTES = 2_000_000;
export const MAX_PLANS = 16;

/** One landmark as a training label: where it is, what it is, and how far it can be trusted. */
export interface LandmarkLabel {
  name: LandmarkName | 'hipCentre';
  /** Image pixels, DICOM image-relative: (0, 0) is the top left corner of the top left pixel. */
  points: Array<[number, number]>;
  /** `manual` when the reader placed every point; otherwise the landmark model the points came from, with `unchecked`
   * when the model's channel for this landmark has no check against readers on real films. */
  confidence: 'manual' | (ModelRef & { unchecked?: true });
  provenance: Array<Provenance | 'derived'>;
  /** What the film's millimetres stood for when the label was made (imaging/radiograph.ts). */
  spacing: CalibrationState;
  side: 'R' | 'L';
  software: string;
  /** Whether a suggestion of this landmark was on screen while its points were made (CLOSE checklist design, PR #31). */
  suggestionShown: boolean;
  /** For a derived point: how it was made. */
  derivedFrom?: 'femoralHeadContour';
  /** A femoral head outline from the model: its accepted points lie on a circle around the model's hip centre, not on
   * the head's outline as the reader traced it (suggest.ts kitSuggestions). */
  construction?: 'hipCentreRing';
  /** Accepted Stage B v3 per-landmark 1-sigma uncertainty (σ_x, σ_y) in mm; omitted for manual landmarks. */
  sigmaMm?: [number, number];
}

export type SerializedOsteotomy = Omit<Osteotomy, 'id' | 'cortexMarked' | 'cortexSnapped'>;

/** Per-film activity timing written by the labelling queue; omitted outside a queue run and ignored by older readers. */
export interface PlanTiming {
  /** ISO 8601 timestamp when the film was first opened in the labelling queue. */
  openedAt: string;
  /** Seconds of pointer or keyboard activity on the pane or panel across visits (gaps longer than 60 s excluded). */
  activeSeconds: number;
}

export interface PlanFile {
  schema: typeof PLAN_SCHEMA; version: 1 | 2;
  software: { name: 'VEAcom'; version: string; kernel: number };
  savedAt: string;
  /** Written by the labelling queue: when the film was first opened in the queue. */
  openedAt?: string;
  /** Written by the labelling queue: cumulative seconds of activity on the film across visits. */
  activeSeconds?: number;
  coordinates: 'dicom-image-relative';
  film: { sopInstanceSha256: string; frame: number; columns: number; rows: number; modality: string; patientOrientation?: [string, string]; laterality?: string;
    /** The reader's answer when the film records no Patient Orientation. */
    patientRight?: 'left' | 'right' };
  calibration: { state: CalibrationState; mmPerPixel: [number, number] | null; pixelSpacing?: [number, number]; imagerPixelSpacing?: [number, number];
    nominalScannedPixelSpacing?: [number, number]; magnification?: number; calibrationType?: string; marker: Marker | null;
    appliedMarker?: { method: Marker['method']; knownMm: number; depthConfirmed?: boolean } };
  active: number;
  plans: Array<{ name: string; side: 'R' | 'L'; landmarks: LandmarkLabel[];
    /** Selected knee-centre convention when non-default (`two_point` is omitted). */
    kneeCentreConvention?: KneeCentreConvention;
    /** Film-snapped tibial cut cortices when present on the plan. */
    tibialCortices?: { medial: [number, number]; lateral: [number, number]; snappedMedial: boolean; snappedLateral: boolean };
    /** Version 1 stores one cut per plan. */
    osteotomy?: SerializedOsteotomy | null;
    /** Version 2 stores every cut for every plan in the file. */
    osteotomies?: SerializedOsteotomy[];
    /** The values as measured when saved, for reading the file without VEAcom; ignored when it is opened. */
    values: Record<string, { value: number | null; unit: string }> }>;
}

function serializeOsteotomy(o: Osteotomy, autoPlanShown: boolean): SerializedOsteotomy {
  return {
    bone: o.bone, cut: [[o.cut[0][0], o.cut[0][1]], [o.cut[1][0], o.cut[1][1]]], hinge: [o.hinge[0], o.hinge[1]],
    wedge: o.wedge, degrees: o.degrees, direction: o.direction,
    shiftLateral: o.shiftLateral, shiftDistal: o.shiftDistal, lengthen: o.lengthen,
    fragment: o.fragment.map(p => [p[0], p[1]]),
    ...(o.wedgeApproximate ? { wedgeApproximate: true } : {}),
    provenance: o.provenance ?? 'placed',
    autoPlanShown: Boolean(autoPlanShown || o.autoPlanShown),
  };
}

export async function sha256(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

const software = () => (typeof window !== 'undefined' && window.veacom?.getVersion()) || 'unknown';

/** The plan file of a film. `frame` is the film's frame series (sourceFrameSeries). */
export async function planFile(film: FilmPlans, frame: Series, now = new Date(), timing?: PlanTiming): Promise<PlanFile> {
  if (!film.sopInstanceUid) throw new Error(t('deformity.noFilmIdentity'));
  const projection = projectionOf(frame), state = calibrationState(frame, 'auto'), version = software(), applied = manualCalibration(frame);
  const fileVersion = film.plans.some(plan => plan.osteotomies.length > 1) ? 2 : 1;
  return {
    schema: PLAN_SCHEMA, version: fileVersion, software: { name: 'VEAcom', version, kernel: KERNEL_VERSION }, savedAt: now.toISOString(),
    ...(timing ? { openedAt: timing.openedAt, activeSeconds: Math.round(Math.max(0, timing.activeSeconds) * 10) / 10 } : {}),
    coordinates: 'dicom-image-relative',
    film: { sopInstanceSha256: await sha256(film.sopInstanceUid), frame: film.frameNumber, columns: frame.dimensions[0], rows: frame.dimensions[1], modality: frame.modality,
      ...(projection?.patientOrientation ? { patientOrientation: projection.patientOrientation } : {}), ...(projection?.laterality ? { laterality: projection.laterality } : {}),
      ...(film.patientRight ? { patientRight: film.patientRight } : {}) },
    calibration: { state, mmPerPixel: millimetresPerPixel(frame), ...(projection?.pixelSpacing ? { pixelSpacing: projection.pixelSpacing } : {}),
      ...(projection?.nominalScannedPixelSpacing ? { nominalScannedPixelSpacing: projection.nominalScannedPixelSpacing } : {}),
      ...(projection?.imagerPixelSpacing ? { imagerPixelSpacing: projection.imagerPixelSpacing } : {}), ...(projection?.magnification ? { magnification: projection.magnification } : {}),
      ...(projection?.calibrationType ? { calibrationType: projection.calibrationType } : {}), marker: film.marker,
      ...(applied ? { appliedMarker: { method: applied.method, knownMm: applied.knownMm, depthConfirmed: applied.depthConfirmed } } : {}) },
    active: Math.max(0, film.plans.findIndex(plan => plan.id === film.active)),
    plans: film.plans.map(plan => {
      const view = planView(film, frame, plan);
      const label = (name: LandmarkLabel['name'], points: readonly Point[], provenance: LandmarkLabel['provenance'], origin = plan.origin?.[name === 'hipCentre' ? 'femoralHeadContour' : name]): LandmarkLabel => {
        const sigma = name === 'hipCentre' ? undefined : plan.sigmaMm?.[name];
        return {
          name, points: points.map(p => [p[0], p[1]]), confidence: origin?.model ? { ...origin.model, ...(origin.unchecked ? { unchecked: true as const } : {}) } : 'manual',
          provenance, spacing: state, side: plan.side, software: version,
          suggestionShown: Boolean(origin?.shown),
          ...(name === 'femoralHeadContour' && origin?.model && origin.construction ? { construction: origin.construction } : {}),
          ...(sigma && origin?.model ? { sigmaMm: [sigma[0], sigma[1]] } : {}),
        };
      };
      const landmarks = LANDMARKS.filter(name => plan.points[name]?.length).map(name => label(name, plan.points[name]!, plan.provenance[name] ?? plan.points[name]!.map(() => 'placed' as const)));
      if (view.leg.hip) landmarks.push({ ...label('hipCentre', [view.leg.hip.centre], ['derived']), derivedFrom: 'femoralHeadContour' });
      const serialized = plan.osteotomies.map(cut => serializeOsteotomy(cut, Boolean(plan.autoPlanShown)));
      return { name: plan.name, side: plan.side, landmarks,
        ...(plan.kneeCentreConvention ? { kneeCentreConvention: plan.kneeCentreConvention } : {}),
        ...(plan.tibialCortices ? {
          tibialCortices: {
            medial: [plan.tibialCortices.medial[0], plan.tibialCortices.medial[1]] as [number, number],
            lateral: [plan.tibialCortices.lateral[0], plan.tibialCortices.lateral[1]] as [number, number],
            snappedMedial: plan.tibialCortices.snappedMedial,
            snappedLateral: plan.tibialCortices.snappedLateral,
          },
        } : {}),
        ...(fileVersion === 2 ? { osteotomies: serialized } : { osteotomy: serialized[0] ?? null }),
        values: Object.fromEntries(Object.values(view.leg.values).map(value => [value.key, { value: value.value, unit: value.unit }])) };
    }),
  };
}

export type ParseError = 'size' | 'json' | 'schema' | 'version' | 'film' | 'content';
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_ACTIVE_SECONDS = 31_536_000;

/** Reads a plan file for this film: its plans and marker, or why it cannot be used. Points must lie within the film
 * or half its size around it; text is bounded; unknown fields are ignored. Accepts both multi-level `osteotomies` and
 * legacy single-cut `osteotomy` schemas. */
export async function parsePlanFile(text: string, film: FilmPlans, frame: Series): Promise<{ plans: LegPlan[]; active: number; marker: Marker | null; calibration: FilmCalibration; patientRight?: 'left' | 'right'; openedAt?: string; activeSeconds?: number } | { error: ParseError }> {
  if (text.length > MAX_BYTES) return { error: 'size' };
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { error: 'json' }; }
  if (!isObject(value) || value.schema !== PLAN_SCHEMA) return { error: 'schema' };
  if (!isPlanVersion(value.version)) return { error: 'version' };
  const recorded = value.film;
  if (!film.sopInstanceUid || !isObject(recorded) || recorded.sopInstanceSha256 !== await sha256(film.sopInstanceUid) || recorded.frame !== film.frameNumber
    || recorded.columns !== frame.dimensions[0] || recorded.rows !== frame.dimensions[1]) return { error: 'film' };
  let openedAt: string | undefined;
  if (value.openedAt !== undefined) {
    if (typeof value.openedAt !== 'string' || value.openedAt.length > 64 || !ISO_TIMESTAMP.test(value.openedAt) || !Number.isFinite(Date.parse(value.openedAt))) {
      return { error: 'content' };
    }
    openedAt = value.openedAt;
  }
  let activeSeconds: number | undefined;
  if (value.activeSeconds !== undefined) {
    if (!finite(value.activeSeconds) || value.activeSeconds < 0 || value.activeSeconds > MAX_ACTIVE_SECONDS) return { error: 'content' };
    activeSeconds = value.activeSeconds;
  }
  const [columns, rows] = frame.dimensions;
  const point = (p: unknown): Point | null => Array.isArray(p) && p.length === 2 && finite(p[0]) && finite(p[1])
    && p[0] >= -columns / 2 && p[0] <= columns * 1.5 && p[1] >= -rows / 2 && p[1] <= rows * 1.5 ? [p[0], p[1]] : null;
  const points = (list: unknown, max: number): Point[] | null => {
    if (!Array.isArray(list) || list.length > max) return null;
    const parsed = list.map(point);
    return parsed.every(Boolean) ? parsed as Point[] : null;
  };
  const PROVENANCE: readonly unknown[] = ['placed', 'accepted', 'moved'] satisfies Provenance[];
  const parseCut = (o: unknown): Osteotomy | null => {
    if (!isObject(o)) return null;
    const cut = points(o.cut, 2), hinge = point(o.hinge), fragment = points(o.fragment, MAX_FRAGMENT_POINTS);
    const numbers = [o.degrees, o.shiftLateral, o.shiftDistal, o.lengthen];
    if (!cut || cut.length !== 2 || !hinge || !fragment || fragment.length < 3 || !numbers.every(finite)
      || (o.bone !== 'femur' && o.bone !== 'tibia') || (o.wedge !== 'opening' && o.wedge !== 'closing')
      || (o.direction !== 'valgus' && o.direction !== 'varus') || Math.abs(o.degrees as number) > 45
      || numbers.slice(1).some(n => Math.abs(n) > 200)) return null;
    if (o.provenance !== undefined && !PROVENANCE.includes(o.provenance)) return null;
    if (o.autoPlanShown !== undefined && typeof o.autoPlanShown !== 'boolean') return null;
    return {
      id: newCutId(), bone: o.bone, cut: [cut[0], cut[1]], hinge, wedge: o.wedge,
      degrees: Math.abs(o.degrees as number), direction: o.direction,
      shiftLateral: o.shiftLateral as number, shiftDistal: o.shiftDistal as number, lengthen: o.lengthen as number, fragment,
      ...(o.wedgeApproximate === true ? { wedgeApproximate: true } : {}),
      ...(o.provenance !== undefined ? { provenance: o.provenance as Provenance } : {}),
      ...(o.autoPlanShown !== undefined ? { autoPlanShown: o.autoPlanShown } : {}),
    };
  };
  const text64 = (s: unknown) => typeof s === 'string' ? s.slice(0, 64) : '';
  const hash = (h: unknown) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h);
  const model = (c: unknown): ModelRef | undefined => isObject(c) && typeof c.model === 'string' && c.model && isObject(c.sha256) && hash(c.sha256.stageA) && hash(c.sha256.stageB)
    ? { model: text64(c.model), sha256: { stageA: c.sha256.stageA as string, stageB: c.sha256.stageB as string } } : undefined;
  if (!Array.isArray(value.plans) || !value.plans.length || value.plans.length > MAX_PLANS) return { error: 'content' };
  const plans: LegPlan[] = [];
  for (const entry of value.plans) {
    if (!isObject(entry) || (entry.side !== 'R' && entry.side !== 'L') || !Array.isArray(entry.landmarks)) return { error: 'content' };
    const plan = newPlan(entry.side, text64(entry.name));
    for (const label of entry.landmarks) {
      if (!isObject(label) || label.name === 'hipCentre') continue;
      const name = label.name as LandmarkName;
      if (!LANDMARKS.includes(name)) continue;
      const list = points(label.points, isContour(name) ? CONTOUR_MAXIMUM : 1);
      if (!list || !list.length) return { error: 'content' };
      // A point counts as the model's only with the model named; anything unknown is the reader's.
      const from = label.confidence === 'manual' ? undefined : model(label.confidence);
      const provenance = list.map((_, i): Provenance => {
        const given = Array.isArray(label.provenance) ? (label.provenance as unknown[])[i] : undefined;
        return PROVENANCE.includes(given) && (given !== 'accepted' || from) ? given as Provenance : 'placed';
      });
      plan.points = { ...plan.points, [name]: list }; plan.provenance = { ...plan.provenance, [name]: provenance };
      const shown = label.suggestionShown === true;
      const ring = from && name === 'femoralHeadContour' && label.construction === 'hipCentreRing';
      // A model's point is unchecked as the file says, and always where the model is the one this VEAcom ships and its
      // channel is one with no real-film check: a file saved again by a VEAcom that drops the mark never makes it checked.
      const unchecked = from && ((isObject(label.confidence) && label.confidence.unchecked === true) || (sameModel(from, MODEL) && (UNCHECKED as readonly string[]).includes(name)));
      // Where the points came from and whether a suggestion was shown are kept apart, each as the file says.
      // Clear any earlier metadata for the same landmark name so duplicate entries cannot leave stale origin or sigma.
      if (plan.origin && name in plan.origin) {
        const { [name]: _oldOrigin, ...restOrigin } = plan.origin;
        plan.origin = Object.keys(restOrigin).length ? restOrigin : undefined;
      }
      if (plan.sigmaMm && name in plan.sigmaMm) {
        const { [name]: _oldSigma, ...restSigma } = plan.sigmaMm;
        plan.sigmaMm = Object.keys(restSigma).length ? restSigma : undefined;
      }
      if (shown || from) plan.origin = { ...plan.origin, [name]: { ...(shown ? { shown: true as const } : {}), ...(from ? { model: from } : {}), ...(unchecked ? { unchecked: true as const } : {}),
        ...(ring ? { construction: 'hipCentreRing' as const } : {}) } };
      if (label.sigmaMm !== undefined) {
        if (!Array.isArray(label.sigmaMm) || label.sigmaMm.length !== 2 || !finite(label.sigmaMm[0]) || !finite(label.sigmaMm[1])
          || label.sigmaMm[0] < 0 || label.sigmaMm[1] < 0 || label.sigmaMm[0] > 50 || label.sigmaMm[1] > 50) return { error: 'content' };
        if (from && provenance.every(p => p === 'accepted')) {
          plan.sigmaMm = { ...plan.sigmaMm, [name]: [label.sigmaMm[0], label.sigmaMm[1]] };
        }
      }
    }
    if (entry.kneeCentreConvention !== undefined) {
      if (typeof entry.kneeCentreConvention !== 'string' || !(KNEE_CENTRE_CONVENTIONS as readonly string[]).includes(entry.kneeCentreConvention)) {
        return { error: 'content' };
      }
      if (entry.kneeCentreConvention !== 'two_point') {
        plan.kneeCentreConvention = entry.kneeCentreConvention as KneeCentreConvention;
      }
    }
    if (entry.tibialCortices !== undefined) {
      if (!isObject(entry.tibialCortices)) return { error: 'content' };
      const medial = point(entry.tibialCortices.medial);
      const lateral = point(entry.tibialCortices.lateral);
      if (!medial || !lateral
        || typeof entry.tibialCortices.snappedMedial !== 'boolean'
        || typeof entry.tibialCortices.snappedLateral !== 'boolean') {
        return { error: 'content' };
      }
      const cortices: TibialCortexSnap = {
        medial,
        lateral,
        snappedMedial: entry.tibialCortices.snappedMedial,
        snappedLateral: entry.tibialCortices.snappedLateral,
      };
      plan.tibialCortices = cortices;
    }
    if (value.version === 2 || entry.osteotomies !== undefined) {
      if (!Array.isArray(entry.osteotomies) || entry.osteotomies.length > MAX_OSTEOTOMIES) return { error: 'content' };
      const parsed: Osteotomy[] = [];
      for (const item of entry.osteotomies) {
        const cut = parseCut(item);
        if (!cut) return { error: 'content' };
        parsed.push(cut);
      }
      plan.osteotomies = parsed;
    } else if (entry.osteotomy !== undefined && entry.osteotomy !== null) {
      const cut = parseCut(entry.osteotomy);
      if (!cut) return { error: 'content' };
      plan.osteotomies = [cut];
    }
    if (plan.osteotomies.some(cut => cut.autoPlanShown === true)) plan.autoPlanShown = true;
    plans.push(plan);
  }
  let marker: Marker | null = null;
  const m = isObject(value.calibration) ? value.calibration.marker : null;
  if (isObject(m)) {
    const list = points(m.points, 8);
    if (!list || (m.method !== 'ball' && m.method !== 'ruler') || !finite(m.knownMm) || m.knownMm <= 0 || m.knownMm > 2000) return { error: 'content' };
    marker = { method: m.method, points: list, knownMm: m.knownMm, depthConfirmed: m.depthConfirmed === true };
  }
  // Which plan was in front: a whole index into the plans, or the first when the file leaves it out.
  if (value.active !== undefined && !(Number.isInteger(value.active) && (value.active as number) >= 0 && (value.active as number) < plans.length)) return { error: 'content' };
  const active = (value.active as number | undefined) ?? 0;
  const right = isObject(recorded) && (recorded.patientRight === 'left' || recorded.patientRight === 'right') ? recorded.patientRight : undefined;
  const saved = value.calibration;
  if (!isObject(saved)) return { error: 'content' };
  let calibration: FilmCalibration = { method: 'dicom' };
  if (saved.state === 'manual') {
    // A version 1 file always records the applied spacing. Older files lack appliedMarker, so only the scale is known.
    const mm = saved.mmPerPixel;
    if (!Array.isArray(mm) || mm.length !== 2 || !finite(mm[0]) || !finite(mm[1]) || mm[0] <= 0 || mm[1] <= 0) return { error: 'content' };
    const scale = mm[0] / frame.spacing[0], yScale = mm[1] / frame.spacing[1];
    if (!finite(scale) || !finite(yScale) || scale <= 0 || yScale <= 0 || Math.abs(scale - yScale) > 1e-9 * scale) return { error: 'content' };
    const applied = saved.appliedMarker;
    if (applied === undefined) calibration = { method: 'scale', scale };
    else {
      if (!isObject(applied) || (applied.method !== 'ball' && applied.method !== 'ruler') ||
        !finite(applied.knownMm) || applied.knownMm <= 0 || applied.knownMm > 2000) return { error: 'content' };
      calibration = { method: applied.method, knownMm: applied.knownMm, depthConfirmed: applied.depthConfirmed === true, scale };
    }
  } else if (typeof saved.state !== 'string' || !['detector', 'scanned', 'calibrated', 'unstated', 'magnification', 'pixels', 'patient'].includes(saved.state)) return { error: 'content' };
  return {
    plans, active, marker, calibration,
    ...(right ? { patientRight: right } : {}),
    ...(openedAt ? { openedAt } : {}),
    ...(activeSeconds !== undefined ? { activeSeconds } : {}),
  };
}

export { activePlan };
