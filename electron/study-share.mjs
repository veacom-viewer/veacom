// What a deformity plan may carry when a reader shares it with a study (docs/deformity-labels.md, "Sharing with a
// study"). The page, the desktop's main process and the intake service (telemetry/study-intake) all use this one
// file. A shared plan is never the saved file's bytes: it is rebuilt here field by field, so a value this file does
// not name cannot leave the computer, and every string in the result is one of a fixed list or fits a tight pattern.
// The plan's name (free text) is dropped, no file name is taken, and the film's identity is replaced by a hash that
// only links reads of the same film within one study and site.

export const PLAN_SCHEMA = 'veacom.deformity-plan';
export const BUNDLE_SCHEMA = 'veacom.study-bundle';
/** A shared plan is small: points and numbers. The service takes one per request and refuses anything larger. */
export const MAX_SHARED_PLAN_BYTES = 200_000;

export const SHARED_LANDMARKS = ['femoralHeadContour', 'greaterTrochanterTip', 'femoralShaftProximal', 'femoralShaftDistal', 'kneeCentre',
  'femoralCondyleMedial', 'femoralCondyleLateral', 'tibialPlateauMedial', 'tibialPlateauLateral',
  'tibialShaftProximal', 'tibialShaftDistal', 'plafondMedial', 'plafondLateral', 'ankleCentre', 'hipCentre'];
export const SHARED_CALIBRATION = ['calibrated', 'magnification', 'detector', 'scanned', 'unstated', 'manual', 'pixels', 'patient'];
export const SHARED_KNEE_CENTRE = ['two_point', 'plateau_midpoint', 'intercondylar_notch_top'];
export const SHARED_UNITS = ['°', 'mm', '%', 'px', 'cm', 'ratio', 'count', ''];
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-(?:alpha|beta|rc)\.\d{1,4})?$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const HEX64 = /^[0-9a-f]{64}$/;

/** A study code: the study, the centre, the reader, and 20 random characters (base 32, 100 bits) that make it a
 * secret. Only the first three parts are ever stored with a plan. */
const CODE = /^([A-Z][A-Z0-9]{1,11})-([A-Z0-9]{2,12})-([A-Z0-9]{1,8})-([A-Z2-7]{20})$/;
export function parseStudyCode(text) {
  const match = typeof text === 'string' ? CODE.exec(text.trim().toUpperCase()) : null;
  return match ? { code: match[0], study: match[1], site: match[2], reader: match[3] } : null;
}

/** What is hashed (SHA-256) into a shared plan's film key: the same film read by two readers of one site in one study
 * gets one key; elsewhere it gets another, and the saved file's own hash is not sent. */
export const filmKeyInput = (study, site, sopInstanceSha256) => `veacom-study|${study}|${site}|${sopInstanceSha256}`;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hex64 = value => typeof value === 'string' && HEX64.test(value);
const isoTime = value => typeof value === 'string' && TIME.test(value) && Number.isFinite(Date.parse(value));
const num = value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1e7;
const positiveNum = value => num(value) && value > 0;
const nonNegNum = value => num(value) && value >= 0;
const int = (value, low, high) => Number.isInteger(value) && value >= low && value <= high;
const point = value => Array.isArray(value) && value.length === 2 && num(value[0]) && num(value[1]) ? [value[0], value[1]] : null;
const points = (value, most) => {
  if (!Array.isArray(value) || value.length > most) return null;
  const out = value.map(point);
  return out.every(Boolean) ? out : null;
};
const positivePair = value => Array.isArray(value) && value.length === 2 && positiveNum(value[0]) && positiveNum(value[1]) ? [value[0], value[1]] : null;
const nonNegPair = value => Array.isArray(value) && value.length === 2 && nonNegNum(value[0]) && nonNegNum(value[1]) ? [value[0], value[1]] : null;
const softwareVersion = value => value === 'web' || (typeof value === 'string' && VERSION.test(value)) ? value : 'unknown';

function landmark(value) {
  if (!isObject(value) || !SHARED_LANDMARKS.includes(value.name) || !['R', 'L'].includes(value.side) || !SHARED_CALIBRATION.includes(value.spacing)) return null;
  const pts = points(value.points, 64);
  if (!pts || !pts.length || !Array.isArray(value.provenance) || value.provenance.length > 64
    || !value.provenance.every(p => ['placed', 'accepted', 'moved', 'derived'].includes(p))) return null;
  let confidence = 'manual';
  if (value.confidence !== 'manual') {
    const c = value.confidence;
    if (!isObject(c) || typeof c.model !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,39}$/.test(c.model) || !isObject(c.sha256)
      || !hex64(c.sha256.stageA) || !hex64(c.sha256.stageB)) return null;
    confidence = { model: c.model, sha256: { stageA: c.sha256.stageA, stageB: c.sha256.stageB }, ...(c.unchecked === true ? { unchecked: true } : {}) };
  }
  if (value.derivedFrom !== undefined && value.derivedFrom !== 'femoralHeadContour') return null;
  if (value.construction !== undefined && value.construction !== 'hipCentreRing') return null;
  const sigma = value.sigmaMm === undefined ? undefined : nonNegPair(value.sigmaMm);
  if (sigma === null) return null;
  return { name: value.name, points: pts, confidence, provenance: [...value.provenance], spacing: value.spacing, side: value.side,
    software: softwareVersion(value.software), ...(typeof value.suggestionShown === 'boolean' ? { suggestionShown: value.suggestionShown } : {}),
    ...(value.derivedFrom === 'femoralHeadContour' ? { derivedFrom: 'femoralHeadContour' } : {}),
    ...(value.construction === 'hipCentreRing' ? { construction: 'hipCentreRing' } : {}),
    ...(sigma ? { sigmaMm: sigma } : {}) };
}

function osteotomy(value) {
  if (!isObject(value) || !['femur', 'tibia'].includes(value.bone) || !['opening', 'closing'].includes(value.wedge)
    || !['valgus', 'varus'].includes(value.direction)) return null;
  const cut = points(value.cut, 2), hinge = point(value.hinge), fragment = points(value.fragment, 512);
  if (!cut || cut.length !== 2 || !hinge || !fragment || ![value.degrees, value.shiftLateral, value.shiftDistal, value.lengthen].every(num)) return null;
  return { bone: value.bone, cut, hinge, wedge: value.wedge, degrees: value.degrees, direction: value.direction,
    shiftLateral: value.shiftLateral, shiftDistal: value.shiftDistal, lengthen: value.lengthen, fragment,
    ...(value.wedgeApproximate === true ? { wedgeApproximate: true } : {}),
    // Written since the labelling queue records them. A plan saved before that has neither, and none is made up:
    // whether a cut was placed unaided is what a study reads these for.
    ...(['placed', 'accepted', 'moved'].includes(value.provenance) ? { provenance: value.provenance } : {}),
    ...(typeof value.autoPlanShown === 'boolean' ? { autoPlanShown: value.autoPlanShown } : {}) };
}

function legPlan(value, version) {
  if (!isObject(value) || !['R', 'L'].includes(value.side) || !Array.isArray(value.landmarks) || value.landmarks.length > 40 || !isObject(value.values)) return null;
  if (value.kneeCentreConvention !== undefined && !SHARED_KNEE_CENTRE.includes(value.kneeCentreConvention)) return null;
  const landmarks = value.landmarks.map(landmark);
  if (!landmarks.every(Boolean)) return null;
  const values = Object.create(null);
  for (const [key, entry] of Object.entries(value.values).slice(0, 64)) {
    // A value the list of units or the key's pattern does not cover is left out; the points it came from are sent.
    if (!/^[A-Za-z][A-Za-z0-9_%]{0,23}$/.test(key) || !isObject(entry) || !SHARED_UNITS.includes(entry.unit) || !(entry.value === null || num(entry.value))) continue;
    values[key] = { value: entry.value, unit: entry.unit };
  }
  let cuts;
  if (version === 2) {
    if (!Array.isArray(value.osteotomies) || value.osteotomies.length > 6) return null;
    cuts = value.osteotomies.map(osteotomy);
    if (!cuts.every(Boolean)) return null;
  } else if (value.osteotomy !== null && value.osteotomy !== undefined) {
    cuts = osteotomy(value.osteotomy);
    if (!cuts) return null;
  }
  const cortices = value.tibialCortices;
  let tibialCortices;
  if (cortices !== undefined) {
    const medial = isObject(cortices) ? point(cortices.medial) : null, lateral = isObject(cortices) ? point(cortices.lateral) : null;
    if (!medial || !lateral) return null;
    if (typeof cortices.snappedMedial !== 'boolean' || typeof cortices.snappedLateral !== 'boolean') return null;
    tibialCortices = { medial, lateral, snappedMedial: cortices.snappedMedial, snappedLateral: cortices.snappedLateral };
  }
  // The name is the reader's own text and stays behind.
  return { name: '', side: value.side, landmarks,
    ...(value.kneeCentreConvention !== undefined ? { kneeCentreConvention: value.kneeCentreConvention } : {}),
    ...(tibialCortices ? { tibialCortices } : {}),
    ...(version === 2 ? { osteotomies: cuts } : { osteotomy: cuts ?? null }),
    values: { ...values } };
}

function marker(value) {
  if (!isObject(value) || !['ball', 'ruler'].includes(value.method) || !positiveNum(value.knownMm)) return null;
  if (value.depthConfirmed !== undefined && typeof value.depthConfirmed !== 'boolean') return null;
  const pts = points(value.points, 8);
  return pts ? { method: value.method, points: pts, knownMm: value.knownMm, ...(typeof value.depthConfirmed === 'boolean' ? { depthConfirmed: value.depthConfirmed } : {}) } : null;
}

/**
 * A saved plan file rebuilt for sharing, or null when it is not a plan this file can rebuild whole. `filmKey` (64 hex
 * characters, the SHA-256 of `filmKeyInput`) takes the place of the file's own film hash; the intake service, which
 * receives a plan that already carries its key, passes that key back in.
 */
export function sharedPlan(file, filmKey) {
  if (!isObject(file) || file.schema !== PLAN_SCHEMA || ![1, 2].includes(file.version) || file.coordinates !== 'dicom-image-relative' || !hex64(filmKey)) return null;
  const { software, film, calibration } = file;
  if (!isObject(software) || !isObject(film) || !isObject(calibration) || !isoTime(file.savedAt)
    || !hex64(film.sopInstanceSha256) || !int(film.frame, 0, 100000) || !int(film.columns, 1, 100000) || !int(film.rows, 1, 100000)
    || !SHARED_CALIBRATION.includes(calibration.state) || !Array.isArray(file.plans) || !file.plans.length || file.plans.length > 16) return null;
  if (!int(file.active, 0, file.plans.length - 1)) return null;
  const mmPerPixel = calibration.mmPerPixel === null ? null : positivePair(calibration.mmPerPixel);
  if (calibration.mmPerPixel !== null && !mmPerPixel) return null;
  const spacings = {};
  for (const key of ['pixelSpacing', 'imagerPixelSpacing', 'nominalScannedPixelSpacing']) {
    if (calibration[key] === undefined) continue;
    const value = positivePair(calibration[key]);
    if (!value) return null;
    spacings[key] = value;
  }
  if (calibration.magnification !== undefined && !positiveNum(calibration.magnification)) return null;
  let sharedMarker = null;
  if (calibration.marker !== null && calibration.marker !== undefined) {
    sharedMarker = marker(calibration.marker);
    if (!sharedMarker) return null;
  }
  let appliedMarker;
  if (calibration.appliedMarker !== undefined) {
    const applied = calibration.appliedMarker;
    if (!isObject(applied) || !['ball', 'ruler'].includes(applied.method) || !positiveNum(applied.knownMm)
      || (applied.depthConfirmed !== undefined && typeof applied.depthConfirmed !== 'boolean')) return null;
    appliedMarker = { method: applied.method, knownMm: applied.knownMm, ...(typeof applied.depthConfirmed === 'boolean' ? { depthConfirmed: applied.depthConfirmed } : {}) };
  }
  const plans = file.plans.map(plan => legPlan(plan, file.version));
  if (!plans.every(Boolean)) return null;
  const orientation = film.patientOrientation;
  return {
    schema: PLAN_SCHEMA, version: file.version,
    software: { name: 'VEAcom', version: softwareVersion(software.version), ...(int(software.kernel, 0, 1000) ? { kernel: software.kernel } : {}) },
    savedAt: file.savedAt,
    ...(isoTime(file.openedAt) && nonNegNum(file.activeSeconds)
      ? { openedAt: file.openedAt, activeSeconds: file.activeSeconds } : {}),
    coordinates: 'dicom-image-relative',
    film: { sopInstanceSha256: filmKey, frame: film.frame, columns: film.columns, rows: film.rows,
      ...(typeof film.modality === 'string' && /^[A-Z]{2,4}$/.test(film.modality) ? { modality: film.modality } : {}),
      ...(Array.isArray(orientation) && orientation.length === 2 && orientation.every(v => typeof v === 'string' && /^[APRLHF]{1,3}$/.test(v))
        ? { patientOrientation: [orientation[0], orientation[1]] } : {}),
      ...(typeof film.laterality === 'string' && /^[RLBU]$/.test(film.laterality) ? { laterality: film.laterality } : {}),
      ...(['left', 'right'].includes(film.patientRight) ? { patientRight: film.patientRight } : {}) },
    calibration: { state: calibration.state, mmPerPixel, ...spacings,
      ...(calibration.magnification !== undefined ? { magnification: calibration.magnification } : {}),
      ...(typeof calibration.calibrationType === 'string' && /^[A-Z_]{1,16}$/.test(calibration.calibrationType) ? { calibrationType: calibration.calibrationType } : {}),
      marker: sharedMarker,
      ...(appliedMarker ? { appliedMarker } : {}) },
    active: file.active,
    plans,
  };
}

/** The study file a reader saves or sends: who it is from (the code's first three parts, never its secret part) and
 * the rebuilt plans. `createdAt` is an ISO time. */
export function studyBundle(code, plans, createdAt) {
  return { schema: BUNDLE_SCHEMA, version: 1, study: code.study, site: code.site, reader: code.reader, createdAt, plans };
}
