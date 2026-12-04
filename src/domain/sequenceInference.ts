// MR sequence and CT contrast inference from DICOM metadata and series names.
// Kept separate from src/domain/clinical.ts so startup UI (series labels and study arrangements)
// does not pull the lesion assessment and ROI ranking module into the initial browser bundle.
import { studyKey } from './patient';
import type { Series } from '../model';
import { cross } from '../imaging/geometry';
import { t } from '../i18n';

export type SequenceRole = 't1' | 't1c' | 't2' | 'stir' | 'flair' | 'ssfp' | 'dwi' | 'adc';
export const ROLE_NAMES: Record<SequenceRole, string> = { t1: 'T1', t1c: 'T1 C+', t2: 'T2', stir: 'STIR', flair: 'FLAIR', ssfp: 'CISS / FIESTA', dwi: 'DWI', adc: 'ADC' };
export interface SequenceChoice { role: SequenceRole | null; bValue: number | null; basis: string; }

const beforeContrastName = /\bpre\b|pre[- ]?(c|gd|cont)|\bnon\b|non[- ]?c|kontrastsiz|\bwo\b|w\/o|without/;
const afterContrastName = /\+\s*c\b|\bc\s*\+|\bpost\b|post[- ]?(c|gd|gad|cont)|gado|\bgd\b|kontrastli|contrast/;
const localizerName = /locali[sz]er|scout|survey|scano|\bloc\b|3[- ]?plane|planlama/;
const sequenceText = (series: Series) => [series.description, series.protocolName, series.sequenceName].filter(Boolean).join(' ').toLowerCase().replaceAll('_', ' ');

/** `from`: what says so. The frames' own contrast usage, the series' name, or an agent recorded on the series, which
 * some scanners copy onto every series of the examination. */
interface ContrastEvidence { state: 'pre' | 'post' | 'uncertain' | null; basis: string; from?: 'usage' | 'name' | 'tag'; }

function contrastEvidence(series: Series, translate = t): ContrastEvidence {
  const phase = series.contrastBolusPhase?.trim().toUpperCase(), administered = series.contrastBolusAdministered?.trim().toUpperCase();
  const detected = series.contrastBolusDetected?.trim().toUpperCase();
  if (phase === 'MIXED' || administered === 'MIXED') return { state: 'uncertain', basis: translate('clinical.basis.mixedContrast'), from: 'usage' };
  // Frame usage describes this acquisition; an agent name can be copied across a whole examination.
  if (phase === 'PRE_CONTRAST' || administered === 'NO') return { state: 'pre', basis: translate('clinical.basis.precontrastUsage'), from: 'usage' };
  if (phase && ['POST_CONTRAST', 'IMMEDIATE', 'DYNAMIC', 'STEADY_STATE', 'DELAYED', 'ARTERIAL', 'CAPILLARY', 'VENOUS', 'PORTAL_VENOUS'].includes(phase)) return { state: 'post', basis: translate('clinical.basis.postcontrastPhase'), from: 'usage' };
  if (administered === 'YES' || detected === 'YES') return { state: 'post', basis: translate('clinical.basis.contrastRecorded'), from: 'usage' };
  const name = sequenceText(series);
  if (beforeContrastName.test(name)) return { state: 'pre', basis: translate('clinical.basis.precontrastName'), from: 'name' };
  if (afterContrastName.test(name)) return { state: 'post', basis: translate('clinical.basis.postcontrastName'), from: 'name' };
  if (series.contrastBolusAgent?.trim() || series.contrastBolusRoute?.trim()) return { state: 'post', basis: translate('clinical.basis.contrastTag'), from: 'tag' };
  return { state: null, basis: '' };
}

interface MrKind { role: SequenceRole | null; basis: string; assumedContrast?: boolean; }

function physicsKind(series: Series, translate = t): MrKind | null {
  const tr = series.repetitionTime ?? 0, te = series.echoTime ?? 0, ti = series.inversionTime ?? 0, flip = series.flipAngle ?? 0;
  const scanning = series.scanningSequence?.toUpperCase() ?? '';
  const name = `${series.sequenceName ?? ''} ${series.protocolName ?? ''}`.toLowerCase();
  const threeD = series.mrAcquisitionType?.toUpperCase() === '3D';
  const gradient = scanning.includes('GR') || /^\*(?:fl|fi|ci|tfi)/.test(name);
  const inverted = scanning.includes('IR') || ti > 50;
  const kind = (role: SequenceRole | null, assumedContrast = false): MrKind => ({ role, assumedContrast, basis: translate('clinical.basis.acquisitionParameters') });
  if (/ci3d|fiesta|b-?ffe|tfi/.test(name) || (gradient && threeD && tr > 0 && tr < 15 && te < 6 && flip >= 30)) return kind('ssfp');
  if (inverted && ti >= 1500 && tr >= 4000) return kind('flair');
  if (inverted && ti >= 80 && ti <= 300) return kind('stir');
  if (inverted && threeD && ti > 300 && ti < 1400) return kind('t1');
  if (/swi/.test(name) || /\bSWI\b/.test(series.imageType ?? '')) return kind(null);
  if (gradient) {
    if (/tof|angio|\bmra/.test(name)) return kind(null);
    if (threeD && tr >= 15 && tr <= 50 && te < 10 && flip >= 15 && flip <= 35) return kind('t1', true);
    if (te >= 15 && (flip === 0 || flip <= 35)) return kind(null);
    if (tr > 0 && tr < 300 && te < 10) return kind('t1');
  }
  if (tr > 0 && tr < 1000 && te > 0 && te < 30) return kind('t1');
  if (tr >= 1500 && te >= 60) return kind('t2');
  if (tr >= 1500 && te > 0 && te < 45) return kind(null);
  return null;
}

function mrKind(series: Series, translate = t): MrKind {
  const name = sequenceText(series), imageType = (series.imageType ?? '').toUpperCase();
  const kind = (role: SequenceRole | null, basis: string): MrKind => ({ role, basis });
  if (series.modality.toUpperCase() !== 'MR' || localizerName.test(name) || /LOCALIZER/.test(imageType)) return kind(null, translate('clinical.basis.notDiagnostic'));
  if (/\beadc\b|exponential adc|exponential diffusion/.test(name) || /(?:^|[\\ ,])(?:EADC|EXP)(?:$|[\\ ,])/.test(imageType)) return kind(null, translate('clinical.basis.exponentialAdc'));
  if (/\badc\b|apparent diffusion/.test(name) || /(?:^|[\\ ,])ADC(?:$|[\\ ,])/.test(imageType)) return kind('adc', translate('clinical.basis.adc'));
  const acquisitionContrast = series.acquisitionContrast?.toUpperCase();
  if (/DIFFUSION|TRACE/.test(imageType) || acquisitionContrast === 'DIFFUSION' || (series.diffusionBValue ?? 0) > 0) return kind('dwi', translate('clinical.basis.diffusionMetadata'));
  if (/\bdwi\b|diffusion|\bdiff\b|\bep2d\b|\btrace\b/.test(name)) return kind('dwi', translate('clinical.basis.nameVerify'));
  if (acquisitionContrast === 'MIXED') return kind(null, translate('clinical.basis.mixedAcquisition'));
  if (/t2\s*\*|t2star|\bswi\b|\btof\b|\bmra\b|angio|\bpd\b|perfusion/.test(name)) return kind(null, translate('clinical.basis.notUsed'));
  const physical = physicsKind(series, translate);
  if (physical && (physical.role === null || ['ssfp', 'flair', 'stir'].includes(physical.role))) return physical;
  if (/flair/.test(name)) return kind('flair', translate('clinical.basis.nameVerify'));
  if (/\bstir\b/.test(name)) return kind('stir', translate('clinical.basis.nameVerify'));
  if (/ciss|fiesta|b-?ffe/.test(name)) return kind('ssfp', translate('clinical.basis.nameVerify'));
  const acquisitionRoles: Record<string, SequenceRole | null> = { T1: 't1', T2: 't2', FLUID_ATTENUATED: 'flair', STIR: 'stir', T2_STAR: null, TOF: null, PROTON_DENSITY: null, FLOW_ENCODED: null, PERFUSION: null, TAGGING: null };
  if (acquisitionContrast && Object.hasOwn(acquisitionRoles, acquisitionContrast)) return {
    role: acquisitionRoles[acquisitionContrast], basis: translate('clinical.basis.acquisitionContrast'),
    assumedContrast: acquisitionContrast === 'T1' && physical?.role === 't1' && physical.assumedContrast,
  };
  if (physical) return physical;
  if (/t1|mprage|mp-rage|bravo/.test(name)) return kind('t1', translate('clinical.basis.nameVerify'));
  if (/t2/.test(name)) return kind('t2', translate('clinical.basis.nameVerify'));
  return kind(null, translate('clinical.basis.unknown'));
}

export function inferSequence(series: Series, translate = t): SequenceChoice {
  const namedB = sequenceText(series).match(/\bb[= -]?(\d+(?:\.\d+)?)/)?.[1];
  const bValue = series.diffusionBValue ?? (namedB ? Number(namedB) : null);
  const kind = mrKind(series, translate);
  if (kind.role !== 't1') return { role: kind.role, bValue, basis: kind.basis };
  const contrast = contrastEvidence(series, translate);
  if (contrast.state === 'uncertain') return { role: null, bValue, basis: contrast.basis };
  if (contrast.state) return { role: contrast.state === 'post' ? 't1c' : 't1', bValue, basis: translate('clinical.basis.combined', { kind: kind.basis, contrast: contrast.basis }) };
  if (kind.assumedContrast) return { role: 't1c', bValue, basis: translate('clinical.basis.assumedGre') };
  return { role: 't1', bValue, basis: translate('clinical.basis.phaseUnknown', { basis: kind.basis }) };
}

/** A DICOM time of day (TM) in seconds, or null when it is not one. */
function timeOfDay(value: string | undefined): number | null {
  const match = value?.trim().match(/^(\d{2})(\d{2})(?:(\d{2})(?:\.(\d{1,6}))?)?$/);
  if (!match) return null;
  const hours = Number(match[1]), minutes = Number(match[2]), seconds = Number(match.at(3) ?? 0);
  if (hours > 23 || minutes > 59 || seconds > 60) return null;
  return hours * 3600 + minutes * 60 + seconds + Number(`0.${match.at(4) ?? 0}`);
}

function acquisitionSeconds(series: Series): number | null {
  const datetime = series.acquisitionDateTime?.trim();
  return timeOfDay(datetime && /^\d{8}\d{4}/.test(datetime) ? datetime.slice(8).replace(/[+-]\d{4}$/, '') : series.acquisitionTime);
}

/** Whether contrast had been given when a series was taken: before it, after it, or not told. */
export type ContrastState = 'pre' | 'post' | null;
// What CT series are called, in Turkish and English, beyond the words above. Read on text folded to plain letters.
const ctBeforeName = /\bnative?\b|unenhanced|\bplain\b|\bnc\b|\bno[ -]?contrast|oncesi|km'?siz|calcium|kalsiyum/;
const ctAfterName = /arter|venoz|venous|portal|delayed|\bgec\b|\blate\b|angio|anjiyo|\bcta\b|sonrasi|km'?li/;
const plainName = (series: Series) => [series.description, series.protocolName].filter(Boolean).join(' ').toLocaleLowerCase('tr')
  .replace(/ı/g, 'i').replace(/ş/g, 's').replace(/ğ/g, 'g').replace(/ü/g, 'u').replace(/ö/g, 'o').replace(/ç/g, 'c').replaceAll('_', ' ');
/** How long after another take a take must begin to be a take of its own, in seconds. */
const LATER_TAKE_SECONDS = 30;

/**
 * Whether a CT series was taken before or after contrast, as far as the record tells, strongest evidence first:
 * 1. what its frames record (Contrast/Bolus Usage);
 * 2. its name: kontrastsız, native, arterial, portal and the like;
 * 3. its time against the start of the injection (Contrast/Bolus Start Time);
 * 4. its place in the study: where the study records contrast and its volumes were taken at more than one time, a
 *    series of a later take is after contrast. A series of the first take stays untold, since an agent recorded on
 *    it may only have been copied from the later ones. Scouts and other images that are not volumes are no takes;
 * 5. an agent or route recorded on a series of a study taken once.
 * Null when nothing tells: the series is then neither like nor unlike another. `session` is every loaded series; the
 * series' own study is found in it.
 */
export function ctContrast(series: Series, session: readonly Series[]): ContrastState {
  const own = contrastEvidence(series);
  if (own.from === 'usage') return own.state === 'uncertain' ? null : own.state;
  const name = plainName(series);
  if (beforeContrastName.test(name) || ctBeforeName.test(name)) return 'pre';
  if (afterContrastName.test(name) || ctAfterName.test(name)) return 'post';
  const taken = acquisitionSeconds(series), injected = timeOfDay(series.contrastBolusStartTime);
  if (taken !== null && injected !== null) return taken < injected ? 'pre' : 'post';
  const study = session.filter(other => other.modality === 'CT' && studyKey(other) === studyKey(series));
  if (taken !== null && study.some(other => contrastEvidence(other).state === 'post')) {
    const takes = study.filter(other => other.canReconstruct).flatMap(other => acquisitionSeconds(other) ?? []);
    if (takes.some(when => taken - when > LATER_TAKE_SECONDS)) return 'post';
    if (takes.some(when => when - taken > LATER_TAKE_SECONDS)) return null;
  }
  return own.from === 'tag' ? 'post' : null;
}

function repeatSignature(series: Series): string | null {
  if (!(series.repetitionTime! > 0) || !(series.echoTime! > 0) || series.orientationKnown === false || series.direction.length !== 9) return null;
  const d = series.direction, normal = cross([d[0], d[3], d[6]], [d[1], d[4], d[7]]);
  if (!normal.every(Number.isFinite) || Math.hypot(...normal) < 1e-6) return null;
  const plane = normal.map(Math.abs).indexOf(Math.max(...normal.map(Math.abs)));
  return JSON.stringify([series.sequenceName ?? '', series.repetitionTime, series.echoTime, series.scanOptions ?? '', plane]);
}

export function inferStudySequences(seriesList: Series[], translate = t): Record<string, SequenceChoice> {
  const choices = Object.fromEntries(seriesList.map(series => [series.id, inferSequence(series, translate)]));
  const studies = new Map<string, Series[]>();
  for (const series of seriesList) if (series.modality.toUpperCase() === 'MR') {
    const key = studyKey(series);
    studies.set(key, [...(studies.get(key) ?? []), series]);
  }
  for (const study of studies.values()) {
    if (study.some(series => ['post', 'uncertain'].includes(contrastEvidence(series, translate).state ?? ''))) continue;
    const dates = new Set(study.map(series => series.acquisitionDateTime?.match(/^\d{8}/)?.[0]).filter(Boolean));
    if (dates.size > 1) continue;
    const takings: { series: Series; when: number; same: string }[] = [], others: number[] = [];
    for (const series of study) {
      const when = acquisitionSeconds(series);
      if (when === null || localizerName.test(sequenceText(series)) || /LOCALIZER/.test(series.imageType ?? '')) continue;
      const same = repeatSignature(series);
      if (mrKind(series, translate).role === 't1' && same) takings.push({ series, when, same });
      else others.push(when);
    }
    takings.sort((a, b) => a.when - b.when);
    const firstSeen = new Map<string, number>();
    let injected: number | null = null;
    for (const taking of takings) {
      const first = firstSeen.get(taking.same);
      if (first !== undefined && taking.when - first > 30 && contrastEvidence(taking.series, translate).state !== 'pre') { injected = taking.when; break; }
      if (first === undefined) firstSeen.set(taking.same, taking.when);
    }
    if (injected === null || others.some(when => when >= injected) || new Set(takings.filter(item => item.when >= injected).map(item => item.same)).size < 2) continue;
    for (const taking of takings) if (taking.when >= injected && contrastEvidence(taking.series, translate).state !== 'pre' && choices[taking.series.id].role === 't1') {
      choices[taking.series.id] = { ...choices[taking.series.id], role: 't1c', basis: translate('clinical.basis.assumedRepeat') };
    }
  }
  return choices;
}
