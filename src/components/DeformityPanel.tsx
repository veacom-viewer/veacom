// The lower-limb deformity plan of a standing long-leg film (docs/deformity-planning.md), opened by the assessment
// button on a DX or CR long-leg film as the pre-op checklist is on a CT. It guides the landmarks of each leg, lists
// every value against its normal range with what its millimetres stand for, runs Paley's malalignment test, finds the
// CORA, and simulates single- or multi-level osteotomies that the pane measures again live as fragments move. Plans
// live in memory (deformityStore.ts); the reader saves one as a file, or a report as a picture.
import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, KeyboardEvent } from 'react';
import type { ViewState, Volume } from '../model';
import { sourceFrameSeries } from '../imaging/geometry';
import { calibrationState, calibrationTag, calibrationText, isProjectionFilm, manualCalibration, projectionOf, sideText, type FilmCalibration } from '../imaging/radiograph';
import { CONTOUR_MAXIMUM, CONTOUR_MINIMUM, isContour, LANDMARK_TEXT, LANDMARKS, type LandmarkName } from '../imaging/deformity/landmarks';
import type { Missing, Side, Value } from '../imaging/deformity/measure';
import { NORMALS, type ValueKey } from '../imaging/deformity/normals';
import { fitCircle, distance } from '../imaging/deformity/plane';
import { coraPlaceable, MAX_OSTEOTOMIES, solveAngleMany, type Osteotomy, type Target } from '../imaging/deformity/osteotomy';
import {
  AUTOPLAN_RULE_SPECS, DEFAULT_AUTOPLAN_LIMITS, defaultTargetWbl, KNEE_CENTRE_CONVENTIONS,
  PLATEAU_WIDTH_DEFINITION, WBL_PRESET_SPECS, type AutoPlanLimits, type DecisionOutcome, type DecisionStability,
  type GuardCode, type StrategyCandidate,
} from '../imaging/deformity/autoplan';
import { coraNeeds } from '../imaging/deformity/analysis';
import { resolveKneePoseV3, type KneePoseV3 } from '../imaging/deformity/poseV3';
import { UNCHECKED } from '../imaging/deformity/suggest';
import { activeCutIndex, activePlan, deformity, filmKey, newPlan, useDeformity, type FilmPlans, type Marker } from '../ui/deformityStore';
import {
  acceptSuggestions, addCoraCut, applyAutoPlan, autoPlanFor, clearSuggestions, fromUnchecked, hasModelPlateauPoints, imageSideOnScreen, nextLandmark, planView,
  removeOsteotomy, resetCutFragment, resetCutShifts, selectOsteotomy, setKneeCentreConvention, uncheckedAsSuggested,
  updateOsteotomy, withSuggestions, type PlanView,
} from '../ui/deformityPlan';
import { cancelModelDownload, framePixels, loadModel, MODEL, MODEL_BYTES, runModel, suggestionsFrom, suggestionTarget } from '../ui/landmarkSuggestions';
import { MAX_PLANS, parsePlanFile, planFile } from '../ui/deformityFile';
import { filmSides, labelQueue, sidesFor } from '../ui/labelQueue';
import { drawReport, pictureSize, pngBytes, reportHeader, type ReportSection } from '../ui/deformityReport';
import { captureViewportCanvas } from '../export-video';
import { Download, FolderOpen, Images, Plus, Redo2, Undo2, X } from './icons';
import { WarningBox } from './WarningBox';
import { useTranslation } from '../i18n/react';
import type { MessageKey, Translator } from '../i18n';
import './DeformityPanel.css';

const VALUE_ORDER: Array<Value['key']> = ['mLPFA', 'mLDFA', 'aLDFA', 'MPTA', 'LDTA', 'JLCA', 'AMA', 'HKA', 'MAD', 'WBL', 'femurLength', 'tibiaLength', 'limbLength'];
const NAMED: Partial<Record<Value['key'], MessageKey>> = { WBL: 'deformity.value.WBL', femurLength: 'deformity.value.femurLength', tibiaLength: 'deformity.value.tibiaLength', limbLength: 'deformity.value.limbLength' };
const BALLS = [25, 25.4, 30];
const LIMIT_FIELDS: ReadonlyArray<{ key: keyof AutoPlanLimits; min: number; max: number; step: number }> = [
  { key: 'mptaMin', min: 75, max: 92, step: 0.5 },
  { key: 'mptaMax', min: 88, max: 105, step: 0.5 },
  { key: 'mldfaMin', min: 75, max: 90, step: 0.5 },
  { key: 'mldfaMax', min: 85, max: 100, step: 0.5 },
  { key: 'jloMax', min: 1, max: 12, step: 0.5 },
  { key: 'maxSingleAngle', min: 5, max: 35, step: 0.5 },
];
const CORA_KEY = { femur: 'coraFemur', tibia: 'coraTibia' } as const;
/** The value each step of the malalignment test reads (analysis.ts malalignmentTest). */
const STEP_KEY = { mad: 'MAD', femur: 'mLDFA', tibia: 'MPTA', joint: 'JLCA', subluxation: 'subluxation' } as const;

/** A plan's name: the reader's, else its leg, numbered when the film has more than one plan of that leg. */
export function planName(film: FilmPlans, id: string, t: Translator): string {
  const plan = film.plans.find(item => item.id === id)!;
  if (plan.name) return plan.name;
  const same = film.plans.filter(item => item.side === plan.side);
  const leg = t(plan.side === 'R' ? 'deformity.rightLeg' : 'deformity.leftLeg');
  return same.length > 1 ? `${leg} ${same.indexOf(plan) + 1}` : leg;
}

/** A value as the panel and the report write it: its number, unit and direction, and what its millimetres stand for. */
export function valueText(value: Value, tag: string, t: Translator): string {
  if (value.value === null) return '–';
  const n = value.value;
  // A direction is named only where the value shows one: 0.0 is neither varus nor valgus.
  const straight = Math.abs(n) < 0.05;
  if (straight && (value.key === 'HKA' || value.key === 'JLCA')) return '0.0°';
  if (straight && value.key === 'MAD') return `0.0 ${value.unit}${value.unit === 'mm' && tag ? ` · ${tag}` : ''}`;
  if (value.key === 'HKA') return `${Math.abs(n).toFixed(1)}° ${t(n >= 0 ? 'deformity.varus' : 'deformity.valgus')}`;
  if (value.key === 'JLCA') return `${Math.abs(n).toFixed(1)}° ${t(n >= 0 ? 'deformity.medial' : 'deformity.lateral')}`;
  if (value.key === 'MAD') return `${Math.abs(n).toFixed(1)} ${value.unit} ${t(n >= 0 ? 'deformity.medial' : 'deformity.lateral')}${value.unit === 'mm' && tag ? ` · ${tag}` : ''}`;
  if (value.key === 'WBL') return t('deformity.wblShare', { value: n.toFixed(1) });
  if (value.unit === '°') return `${n.toFixed(1)}°`;
  return `${n.toFixed(1)} ${value.unit}${value.unit === 'mm' && tag ? ` · ${tag}` : ''}`;
}

export function normalText(key: Value['key']): string {
  if (!(key in NORMALS)) return '';
  const normal = NORMALS[key as ValueKey], unit = key === 'MAD' ? ' mm' : '°';
  if (key === 'HKA') return `±${normal.high}°`;
  if (key === 'JLCA') return `±${normal.high}°`;
  return `${normal.low}–${normal.high}${unit}`;
}

export function missingText(missing: Missing | undefined, t: Translator): string {
  if (!missing) return '';
  if ('landmarks' in missing) return t('deformity.needs', { names: missing.landmarks.map(name => t(LANDMARK_TEXT[name].name)).join(', ') });
  if ('together' in missing) return t('deformity.together', { names: missing.together.map(name => t(LANDMARK_TEXT[name].name)).join(', ') });
  const labels = { side: 'deformity.needsSide', axis: 'deformity.needsLimbAxis', calibration: 'deformity.needsCalibration', parallel: 'deformity.parallel' } as const;
  return t(labels[missing.reason]);
}

async function save(name: string, data: ArrayBuffer | string): Promise<string | null> {
  if (window.veacom) return window.veacom.saveFile(name, data);
  const url = URL.createObjectURL(new Blob([data])), anchor = document.createElement('a');
  anchor.href = url; anchor.download = name; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  return name;
}

const frames = (count: number) => new Promise<void>(resolve => { const step = (left: number) => left ? requestAnimationFrame(() => step(left - 1)) : resolve(); step(count); });

export function DeformityPanel({ volume, slice, view: paneView, onClose, headingRef, onCalibrate, onUndo, history, hidePatientData, viewport, labelling }: {
  /** The active pane's film, as decorated with its calibration (App's measurement scale). */
  volume: Volume; slice: number;
  /** The pane's view, as shown: its turn and flips tell which side of the image the pane's left and right are. */
  view: Pick<ViewState, 'rotation' | 'flipX'>;
  onClose: () => void;
  headingRef?: (heading: HTMLHeadingElement | null) => void;
  /** Sets the film's ball or ruler calibration (its scale in mm per coordinate unit), or removes it. */
  onCalibrate: (seriesId: string, key: string, calibration: FilmCalibration | null) => void;
  /** The viewer's Undo and Redo, which take back plan steps as they take back measurements. */
  onUndo: (redo: boolean) => void; history: [number, number];
  hidePatientData: boolean;
  /** The pane that shows the film, for the report's pictures. */
  viewport: () => HTMLElement | null;
  /** A folder being labelled (ui/labelQueue.ts): the legs a new film's plan gets, whether suggestions (and Auto-plan /
   * Place at CORA) are allowed, and whether the queue has finished checking this film's plan file. */
  labelling?: { sides: Side[]; suggestions: boolean; ready?: boolean };
}) {
  const { t, locale } = useTranslation();
  const state = useDeformity();
  const series = volume.series, frameIndex = Math.round(slice), frame = sourceFrameSeries(series, frameIndex);
  const key = filmKey(series, frameIndex), film = state.films[key];
  const projection = projectionOf(frame);
  const [bone, setBone] = useState<Osteotomy['bone']>('tibia');
  const [compensateJlca, setCompensateJlca] = useState(false);
  const [customLimits, setCustomLimits] = useState<Partial<AutoPlanLimits>>({});
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const operationGeneration = useRef(0);
  // A suggestion run: the model's download (bytes received) and then its run (null), with how long the last run took.
  const [suggesting, setSuggesting] = useState<{ received: number | null } | null>(null);
  // The last run's timings and threads, and stage A's least peak for the leg it ran on.
  const [suggestRunInfo, setSuggestRunInfo] = useState<Record<string, number> | null>(null);
  const suggestRun = useRef<AbortController | null>(null);
  useEffect(() => () => suggestRun.current?.abort(), []);
  // The film the pane shows now, for a run that ends after the reader paged or calibrated.
  const shownFilm = useRef({ key: '', frame: null as ReturnType<typeof sourceFrameSeries> | null });
  useEffect(() => {
    return () => { operationGeneration.current++; };
  }, [frame, film, hidePatientData, locale]);
  useEffect(() => { deformity.setOpen(true); return () => deformity.setOpen(false); }, []);
  useEffect(() => {
    deformity.ensure(series, frameIndex, labelling ? sidesFor(labelling.sides, projection?.laterality) : filmSides(projection?.laterality));
    // Undo past the film's first step removes it from the store: it is made again, empty.
  }, [series.id, series.uid, series.frameMetadata, frameIndex, projection?.laterality, Boolean(film)]);
  // Esc stops placing points or lassoing wherever focus is (the pane included); the next Esc in the panel closes it.
  const placing = state.placing?.film === key ? state.placing : null;
  const hasPlacing = Boolean(placing);
  useEffect(() => {
    if (!hasPlacing) return;
    const stop = (event: globalThis.KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); deformity.setPlacing(null); } };
    window.addEventListener('keydown', stop, true);
    return () => window.removeEventListener('keydown', stop, true);
  }, [hasPlacing]);
  useEffect(() => { shownFilm.current = { key, frame }; }, [key, frame]);
  const suggestionsOff = labelling?.suggestions === false;
  const view = film ? planView(film, frame) : null;
  const activePlanEntry = view?.plan ?? null;
  const activePlanId = activePlanEntry?.id;
  const activePlanWidened = Boolean(activePlanEntry && hasModelPlateauPoints(activePlanEntry));
  const prevPlateauWidened = useRef<{ planId: string | undefined; widened: boolean }>({ planId: undefined, widened: false });
  useEffect(() => {
    const prev = prevPlateauWidened.current;
    prevPlateauWidened.current = { planId: activePlanId, widened: activePlanWidened };
    if (prev.planId !== undefined && prev.planId === activePlanId && prev.widened && !activePlanWidened) {
      setStatus(t('deformity.plateauDirectStatus'));
    }
  }, [activePlanId, activePlanWidened, t]);
  const targetWbl = view ? (state.targetWblByPlan[view.plan.id] ?? defaultTargetWbl(view.leg)) : 50;
  const activeLimits: AutoPlanLimits = { ...DEFAULT_AUTOPLAN_LIMITS, ...customLimits };
  const hasCustomLimits = Object.keys(customLimits).length > 0;
  const uncheckedLandmarks = view ? LANDMARKS.filter(name => uncheckedAsSuggested(view.plan, name)) : [];
  const stabilityPending = Boolean(state.movingLandmark && view?.plan.sigmaMm);
  const autoplan = view && !suggestionsOff ? autoPlanFor(view, {
    targetWblPercent: targetWbl,
    compensateJlca,
    sigmaMm: stabilityPending ? undefined : view.plan.sigmaMm,
    uncheckedLandmarks,
    limits: customLimits,
    rules: { plateauRimExtensionSpanRatio: view.plateauRimExtensionSpanRatio },
    kneeCentreConvention: view.plan.kneeCentreConvention,
    // Worker snaps in the default plateau-midpoint tibial frame; omit under the legacy notch-top convention.
    tibialCortices: view.plan.kneeCentreConvention === 'intercondylar_notch_top' ? undefined : view.plan.tibialCortices,
  }) : null;
  const autoPlanVisible = Boolean(autoplan && autoplan.status !== 'unavailable');
  const activePlanAutoPlanShown = Boolean(activePlanEntry?.autoPlanShown);
  const canMarkAutoPlan = !labelling || labelling.ready !== false;
  useEffect(() => {
    if (autoPlanVisible && canMarkAutoPlan && activePlanId && !activePlanAutoPlanShown) {
      deformity.markAutoPlanShown(key, activePlanId);
    }
  }, [autoPlanVisible, canMarkAutoPlan, activePlanId, activePlanAutoPlanShown, key]);
  if (!film || !view) return <section className="deformity-panel" data-testid="deformity-panel" aria-label={t('deformity.title')} />;
  const plan = view.plan, leg = view.leg, tag = calibrationTag(frame, 'auto');
  const cuts = plan.osteotomies;
  const selectedCut = activeCutIndex(plan);
  const osteotomy = selectedCut >= 0 ? cuts[selectedCut] : null;
  const simOrder = view.simulation?.cuts ?? [];
  const selectedSim = simOrder.find(item => item.index === selectedCut) ?? null;
  const selectedRule = selectedCut >= 0 ? view.rules[selectedCut] ?? null : null;
  const change = (update: (current: FilmPlans) => FilmPlans) => deformity.change(key, update);
  const changeOsteotomy = (patch: Partial<Osteotomy>) => {
    if (selectedCut < 0) return;
    change(current => updateOsteotomy(current, selectedCut, patch));
  };
  const solveFor = (target: Target) => {
    if (selectedCut < 0) return;
    const solved = solveAngleMany(view.input, leg, cuts, selectedCut, target);
    if (solved) changeOsteotomy(solved); else setStatus(t('deformity.solveFailed'));
  };
  const canPlaceCut = (targetBone: Osteotomy['bone']) => cuts.length < MAX_OSTEOTOMIES && Boolean(leg.ankle && leg.knee && (targetBone === 'tibia' || leg.hip));
  const canPlaceAtCora = (targetBone: Osteotomy['bone']) => {
    const cora = view.cora[targetBone];
    return Boolean(cora && cora.magnitude >= 1.5 && coraPlaceable(cora, [frame.dimensions[0], frame.dimensions[1]]) && canPlaceCut(targetBone));
  };
  const placeAtCora = (targetBone: Osteotomy['bone']) => {
    if (suggestionsOff) return;
    deformity.setPlacing(null);
    deformity.setEditCutout(false);
    change(current => addCoraCut(current, targetBone, frame));
  };
  const applyStrategy = (candidate: StrategyCandidate) => {
    if (suggestionsOff) return;
    deformity.setPlacing(null);
    deformity.setEditCutout(false);
    deformity.setSimulate(true);
    change(current => applyAutoPlan(current, candidate.cuts));
    setStatus(t('deformity.autoplan.applied', { strategy: t(`deformity.autoplan.strategy.${candidate.id}` as MessageKey) }));
  };
  const startPlacing = (name?: LandmarkName) => {
    const next = name ?? nextLandmark(plan);
    deformity.setPlacing(next ? { film: key, kind: 'landmark', name: next } : null);
  };
  const keyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || (event.target as HTMLElement).matches('input, select')) return;
    event.stopPropagation();
    if (placing) deformity.setPlacing(null); else onClose();
  };

  // Calibration from the ball or ruler the reader marked: the film's scale, so every measurement on it follows. The
  // series' other films keep theirs: the object stands at this film's magnification only.
  const marker = film.marker;
  const markerFit = (current: Marker | null) => {
    if (!current) return null;
    const [sx, sy] = [frame.spacing[0], frame.spacing[1]];
    if (current.method === 'ball') {
      if (current.points.length < 3) return null;
      const circle = fitCircle(current.points.map(p => [p[0] * sx, p[1] * sy] as const)), pixels = fitCircle(current.points);
      return circle && pixels ? { world: circle.radius * 2, pixels: pixels.radius * 2, residual: pixels.residual } : null;
    }
    if (current.points.length < 2) return null;
    const [a, b] = current.points;
    if (a[0] === b[0] && a[1] === b[1]) return null;
    return { world: Math.hypot((b[0] - a[0]) * sx, (b[1] - a[1]) * sy), pixels: distance(a, b), residual: 0 };
  };
  const fit = markerFit(marker);
  /** Ball or Ruler: new points for a new marker of that kind; pressed again while placing, it stops. */
  const startMarker = (method: Marker['method']) => {
    if (placing?.kind === method) { deformity.setPlacing(null); return; }
    change(current => ({ ...current, marker: { method, points: [], knownMm: current.marker?.method === method ? current.marker.knownMm : method === 'ball' ? 25 : 100, depthConfirmed: false } }));
    deformity.setPlacing({ film: key, kind: method });
  };
  const known = manualCalibration(frame);
  const applyMarker = (current: Marker) => {
    const measured = markerFit(current);
    if (!measured || !(measured.world > 0)) return;
    const scale = current.knownMm / measured.world;
    if (Number.isFinite(scale) && scale > 0) onCalibrate(series.id, key, { method: current.method, knownMm: current.knownMm, scale, depthConfirmed: current.depthConfirmed });
  };
  const removeCalibration = () => onCalibrate(series.id, key, null);
  // The marker calibrates the film while the film's scale is the one it gives.
  const applied = Boolean(known && fit && marker && known.method === marker.method && Math.abs(known.scale - marker.knownMm / fit.world) <= 1e-9 * known.scale);
  const imager = projection?.imagerPixelSpacing;
  const mmPerPixel = fit && marker ? marker.knownMm / fit.pixels : null;

  // Suggestions from the landmark model (ui/landmarkSuggestions.ts), only when the reader asks: never measured until
  // the reader accepts or moves them.
  const target = suggestionTarget(view, frame);
  const suggest = async () => {
    if (!('leg' in target) || !view.mm) return;
    const controller = new AbortController(), planId = plan.id, targetLeg = target.leg, mm = view.mm;
    suggestRun.current = controller;
    // "Downloading" shows only while bytes arrive: a kept model loads without it.
    setStatus(null); setSuggesting({ received: null });
    try {
      const graphs = await loadModel(received => { if (suggestRun.current === controller && received > 0) setSuggesting({ received }); });
      if (controller.signal.aborted) throw controller.signal.reason;
      setSuggesting({ received: null });
      const reply = await runModel({ pixels: framePixels(volume, frameIndex), columns: frame.dimensions[0], rows: frame.dimensions[1], mm: [mm[0], mm[1]],
        invert: frame.photometricInterpretation.toUpperCase() === 'MONOCHROME1' }, targetLeg, graphs, controller.signal);
      const total = reply.total, anchor = reply.anchors[targetLeg];
      const resolvedPose = reply.pose
        ? resolveKneePoseV3(reply.pose, {
          kneeXpx: reply.pose.kneeXpx,
          imageColumns: frame.dimensions[0],
          pixelMmX: mm[0],
          detectorPixelMmX: projection?.imagerPixelSpacing?.[0],
          leg: targetLeg,
          manufacturer: frame.manufacturer,
          sourceDetectorMm: projection?.sourceDetector,
          sourcePatientMm: projection?.sourcePatient,
          viewPosition: projection?.viewPosition,
        })
        : undefined;
      setSuggestRunInfo({
        total, ...reply.timings, threads: reply.threads, peak: anchor.peak,
        ...(anchor.presence !== undefined ? { presence: anchor.presence } : {}),
        ...(resolvedPose ? { poseYawCabinDeg: Number(resolvedPose.yawCabinDeg.toFixed(2)), poseYawRayDeg: Number(resolvedPose.yawRayDeg.toFixed(2)) } : {}),
      });
      // The suggestions belong to the film, plan, leg and scale the model ran with: paged, switched or calibrated since,
      // they are not put on.
      const now = shownFilm.current, live = deformity.get().films[key], liveView = live && now.frame ? planView(live, now.frame) : null;
      const again = liveView && now.frame ? suggestionTarget(liveView, now.frame) : null;
      if (now.key !== key || !live || !liveView || activePlan(live).id !== planId || !again || !('leg' in again) || again.leg !== targetLeg
        || liveView.mm?.[0] !== mm[0] || liveView.mm[1] !== mm[1]) { setStatus(t('deformity.suggestChanged')); return; }
      const found = suggestionsFrom(reply.anchors, targetLeg, reply.channels, mm, [frame.dimensions[0], frame.dimensions[1]]);
      if (found === 'unsure') { setStatus(t('deformity.suggestUnsure')); return; }
      if (!found || !Object.keys(found).length) { setStatus(t('deformity.suggestNone')); return; }
      // Suggestions are not drawn while the simulation shows: none is put on (or marked as shown) unseen.
      if (deformity.get().simulate && liveView.simulation) { setStatus(t('deformity.suggestSimulated')); return; }
      // Suggestions turned off for a folder's run while the model ran: none is put on its film.
      const run = labelQueue.get();
      if (run.folder && !run.suggestions && run.seriesIds.includes(series.id)) { setStatus(t('label.suggestionsOff')); return; }
      const sigmaMap = Object.fromEntries(Object.entries(found).flatMap(([name, item]) => item.sigmaMm ? [[name, item.sigmaMm]] : []));
      deformity.change(key, current => withSuggestions(
        current,
        Object.fromEntries(Object.entries(found).map(([name, item]) => [name, item.points])),
        MODEL,
        UNCHECKED,
        sigmaMap,
        resolvedPose,
        reply.tibialCortices,
      ));
      const count = Object.keys(activePlan(deformity.get().films[key]!).suggested?.points ?? {}).length;
      setStatus(t('deformity.suggestDone', { count, seconds: (total / 1000).toFixed(1) }));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const knownErrors = { checksum: 'deformity.suggestChecksum', unavailable: 'deformity.suggestUnavailable', download: 'deformity.suggestDownload',
        frame: 'deformity.suggestFrame', run: 'deformity.suggestRun' } as const;
      setStatus(controller.signal.aborted ? t('deformity.suggestCancelled')
        : t('deformity.suggestFailed', { reason: Object.hasOwn(knownErrors, reason) ? t(knownErrors[reason as keyof typeof knownErrors]) : reason }));
    } finally {
      if (suggestRun.current === controller) { suggestRun.current = null; setSuggesting(null); }
    }
  };
  const cancelSuggest = () => { cancelModelDownload(); suggestRun.current?.abort(); };
  // The model's plateau points sit inboard of the rim (its training labels' convention): while both stay as suggested,
  // WBL and the target marker widen the plateau by plateauRimExtensionSpanRatio (+46%); moving them to the rims measures directly.
  const plateauInboard = (['tibialPlateauMedial', 'tibialPlateauLateral'] as const).some(name => plan.origin?.[name]?.model && plan.provenance[name]?.includes('accepted'));
  const wblWidenedPct = Math.round(view.plateauRimExtensionSpanRatio * 100);
  const wblPlateauNote = wblWidenedPct > 0
    ? t('deformity.wblWidenedShort', { pct: wblWidenedPct })
    : plateauInboard ? t('deformity.plateauInboardShort') : '';
  // Values measured from a landmark the model suggested with no real-film check, accepted as it was: marked beside them.
  const unchecked = fromUnchecked(plan, view.mm);
  // The line on what is checked shows with the suggestions, and while an unchecked one is kept as it was suggested.
  const uncheckedShown = LANDMARKS.some(name => uncheckedAsSuggested(plan, name));
  // While the simulation shows, the film's fragments are drawn moved and suggestions are not drawn: none can be accepted.
  const simulated = state.simulate && Boolean(view.simulation);
  const fromModel = Boolean(plan.suggested) || LANDMARKS.some(name => plan.origin?.[name]?.model);

  // Saving, opening and the report: only when the reader asks.
  const saveFile = async () => {
    setBusy(true);
    try {
      const file = await planFile(film, frame);
      const where = await save('veacom-deformity-plan.json', JSON.stringify(file, null, 2));
      setStatus(where ? t('deformity.saved', { file: where.split(/[\\/]/).pop() ?? where }) : null);
    } catch (error) { setStatus(t('deformity.failed', { reason: error instanceof Error ? error.message : String(error) })); }
    finally { setBusy(false); }
  };
  const openFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const chosen = event.target.files?.[0];
    event.target.value = '';
    if (!chosen) return;
    if (chosen.size > 2_000_000) { setStatus(t('deformity.badFile', { reason: t('deformity.reason.size') })); return; }
    const generation = operationGeneration.current;
    setBusy(true);
    try {
      const result = await parsePlanFile(await chosen.text(), film, frame);
      if (operationGeneration.current !== generation || deformity.get().films[key] !== film) { setStatus(t('deformity.openChanged')); return; }
      if ('error' in result) { setStatus(result.error === 'film' ? t('deformity.wrongFilm') : t('deformity.badFile', { reason: t(`deformity.reason.${result.error}` as MessageKey) })); return; }
      deformity.setPlacing(null);
      deformity.setEditCutout(false);
      deformity.change(key, current => ({ ...current, plans: result.plans, active: result.plans[result.active].id, marker: result.marker, patientRight: result.patientRight }), 'calibration');
      onCalibrate(series.id, key, result.calibration);
      const count = result.plans.reduce((sum, item) => sum + Object.values(item.points).reduce((n, list) => n + list.length, 0), 0);
      setStatus(t('deformity.opened', { count }));
    } catch (error) { setStatus(t('deformity.openFailed', { reason: error instanceof Error ? error.message : String(error) })); }
    finally { setBusy(false); }
  };
  const report = async () => {
    const element = viewport();
    if (!element) return;
    setBusy(true);
    const wasSimulated = state.simulate;
    const wasEditCutout = state.editCutout;
    const initialTargetWbl = state.targetWblByPlan[plan.id];
    const generation = operationGeneration.current;
    const check = (simulation: boolean) => {
      const live = deformity.get();
      if (operationGeneration.current !== generation || live.films[key] !== film || !live.open || live.simulate !== simulation
        || live.targetWblByPlan[plan.id] !== initialTargetWbl || viewport() !== element
        || element.querySelector('[data-testid="deformity-drawing"]')?.getAttribute('data-film') !== key) throw REPORT_CHANGED;
    };
    try {
      deformity.setEditCutout(false);
      deformity.setSimulate(false); await frames(3);
      // Captured at the report's own resolution (pictureSize), so the drawing is sharp whatever the screen.
      const header = reportHeader(series, frame, hidePatientData, t), bounds = element.getBoundingClientRect();
      const outputSize = pictureSize(bounds, view.simulation ? 2 : 1, header.length);
      // The pictures must show the film and plan the tables are made from: a pane paged or given another series while
      // they are drawn (captureViewportCanvas checks the slice and series), or a plan changed, stops the report.
      const capture = async (simulation: boolean) => {
        check(simulation);
        const canvas = await captureViewportCanvas(element, { hidePatientData, outputSize }, { slice: frameIndex, seriesId: series.id }).catch((error: unknown) => {
          const code = (error as { messageKey?: string } | null)?.messageKey;
          throw code === 'video.sliceMissing' || code === 'video.paneChanged' ? REPORT_CHANGED : error;
        });
        check(simulation);
        return canvas;
      };
      const pictures = [{ caption: t('deformity.report.now'), canvas: await capture(false) }];
      if (view.simulation) {
        deformity.setSimulate(true); await frames(3);
        pictures.push({ caption: t('deformity.report.planned'), canvas: await capture(true) });
      }
      // The report carries the panel's cautions under the values they affect: the widened plateau or inboard points,
      // and a value measured from an unchecked point accepted as it was.
      const cautions = (plateauKind: 'none' | 'wbl' | 'subluxation', isUnchecked: boolean) => [
        plateauKind === 'wbl' ? wblPlateauNote : plateauKind === 'subluxation' && plateauInboard ? t('deformity.plateauInboardShort') : '',
        isUnchecked ? t('deformity.uncheckedShort') : '',
      ].filter(Boolean).join(' · ') || undefined;
      const sections: ReportSection[] = [{ title: t('deformity.values'), rows: VALUE_ORDER.map(name => leg.values[name].value === null
        ? [NAMED[name] ? t(NAMED[name]) : name, missingText(leg.values[name].missing, t), normalText(name) || undefined]
        : [NAMED[name] ? t(NAMED[name]) : name, valueText(leg.values[name], tag, t), normalText(name) || undefined, cautions(name === 'WBL' ? 'wbl' : 'none', unchecked.has(name))]) },
        { title: t('deformity.mat'), rows: view.steps.map(step => [t(`deformity.mat.${step.step}` as MessageKey), t(`deformity.result.${step.result}` as MessageKey), undefined,
          step.result === 'unassessable' ? undefined : cautions(step.step === 'subluxation' ? 'subluxation' : 'none', unchecked.has(STEP_KEY[step.step]))]) },
        { title: t('deformity.cora'), rows: (['femur', 'tibia'] as const).map(boneName => [t(`deformity.bone.${boneName}` as MessageKey), coraText(view, boneName, t), undefined,
          cautions('none', Boolean(view.cora[boneName]) && unchecked.has(CORA_KEY[boneName]))]) }];
      if (view.simulation && cuts.length) {
        const after = view.simulation.leg.values;
        const multi = view.simulation.cuts.length > 1;
        const cutRows: ReportSection['rows'] = [];
        if (autoplan && autoplan.status !== 'unavailable') {
          const favouredAtLimit = autoplan.candidates.some(cand => cand.recommended && !cand.feasible);
          const favouredText = autoplan.recommendedId
            ? `${t(`deformity.autoplan.strategy.${autoplan.recommendedId}` as MessageKey)}${favouredAtLimit ? ` · ${t('deformity.autoplan.atLimit')}` : ''}`
            : autoplan.status === 'aligned'
              ? t('deformity.autoplan.outcome.aligned')
              : autoplan.status === 'at_target'
                ? t('deformity.autoplan.outcome.atTarget')
                : t('deformity.autoplan.outcome.noLimits');
          cutRows.push([
            t('deformity.autoplan.title'),
            `${favouredText} · WBL ${autoplan.targetWblPercent.toFixed(1)}%`,
            autoplan.rulesVersion,
            autoplan.stability ? stabilitySummary(autoplan.stability, t) : undefined,
          ]);
        }
        view.simulation.cuts.forEach((cutSim, orderIdx) => {
          const o = cutSim.osteotomy, cutRule = view.rules[cutSim.index];
          const cutLabel = multi ? t('deformity.report.cutNumber', { number: orderIdx + 1 }) : t('deformity.report.cut');
          const wedgeLabel = multi ? t('deformity.report.wedgeNumber', { number: orderIdx + 1 }) : t('deformity.report.wedge');
          const rulePart = cutRule ? ` · ${t('deformity.rule', { rule: cutRule.rule })}` : '';
          cutRows.push([
            cutLabel,
            `${t(`deformity.bone.${o.bone}` as MessageKey)} · ${t((cutSim.wedge ?? o.wedge) === 'opening' ? 'deformity.wedge.opening' : 'deformity.wedge.closing')} · ${o.degrees.toFixed(1)}° ${t(o.direction === 'valgus' ? 'deformity.valgus' : 'deformity.varus')}${rulePart}`,
            undefined,
            cutRule && unchecked.has(CORA_KEY[o.bone]) ? t('deformity.uncheckedShort') : undefined,
          ]);
          cutRows.push([
            wedgeLabel,
            `${o.wedgeApproximate ? '≈' : ''}${cutSim.wedgeHeight.toFixed(1)} ${leg.unit}${leg.unit === 'mm' && tag ? ` · ${tag}` : ''}`,
            undefined,
            o.wedgeApproximate ? t('deformity.wedgeApproxShort') : undefined,
          ]);
          if (o.shiftLateral !== 0 || o.shiftDistal !== 0 || o.lengthen !== 0) {
            const shiftLabel = multi ? t('deformity.report.shiftNumber', { number: orderIdx + 1 }) : t('deformity.report.shift');
            const shiftParts = [
              o.shiftLateral !== 0 ? `${t('deformity.shiftLateral')} ${o.shiftLateral > 0 ? '+' : ''}${o.shiftLateral.toFixed(1)}` : '',
              o.shiftDistal !== 0 ? `${t('deformity.shiftDistal')} ${o.shiftDistal > 0 ? '+' : ''}${o.shiftDistal.toFixed(1)}` : '',
              o.lengthen !== 0 ? `${t('deformity.lengthen')} ${o.lengthen > 0 ? '+' : ''}${o.lengthen.toFixed(1)}` : '',
            ].filter(Boolean).join(' · ');
            cutRows.push([shiftLabel, `${shiftParts} ${leg.unit}${leg.unit === 'mm' && tag ? ` · ${tag}` : ''}`]);
          }
        });
        if (multi && view.simulation.lengthChange !== null) {
          const delta = view.simulation.lengthChange;
          cutRows.push([t('deformity.report.lengthChange'), `${delta >= 0 ? '+' : ''}${delta.toFixed(1)} ${leg.unit}${leg.unit === 'mm' && tag ? ` · ${tag}` : ''}`]);
        }
        sections.push({ title: t('deformity.osteotomy'), rows: [
          ...cutRows,
          ...(['mLDFA', 'MPTA', 'LDTA', 'JLCA', 'HKA', 'MAD', 'WBL', 'limbLength'] as const).map(name => {
            const given = leg.values[name].value !== null || after[name].value !== null;
            return [NAMED[name] ? t(NAMED[name]) : name, `${valueText(leg.values[name], '', t)} → ${valueText(after[name], '', t)}`, undefined, given ? cautions(name === 'WBL' ? 'wbl' : 'none', unchecked.has(name)) : undefined] as ReportSection['rows'][number];
          }),
          ...(view.jloBefore !== null || view.jloAfter !== null
            ? [[t('deformity.jlo'), `${jloText(view.jloBefore, t)} → ${jloText(view.jloAfter, t)}`, `±${activeLimits.jloMax}°`] as ReportSection['rows'][number]]
            : []),
        ] });
      }
      const canvas = drawReport({ title: `${t('deformity.title')} · ${planName(film, plan.id, t)}`,
        lines: header,
        pictures, sections,
        footer: [view.simulation ? t('deformity.report.simulated') : '', t('deformity.autoplan.research'), t('deformity.report.footer', { version: window.veacom?.getVersion() ?? '', date: new Date().toLocaleString(locale) })].filter(Boolean) });
      const where = await save('veacom-deformity-report.png', await pngBytes(canvas));
      setStatus(where ? t('deformity.reportSaved', { file: where.split(/[\\/]/).pop() ?? where }) : null);
    } catch (error) { setStatus(error === REPORT_CHANGED ? t('deformity.reportChanged') : t('deformity.failed', { reason: error instanceof Error ? error.message : String(error) })); }
    finally { deformity.setSimulate(wasSimulated); deformity.setEditCutout(wasEditCutout); setBusy(false); }
  };

  const after = view.simulation?.leg.values;
  const placedCount = (name: LandmarkName) => plan.points[name]?.length ?? 0;
  const done = (name: LandmarkName) => placedCount(name) >= (isContour(name) ? CONTOUR_MINIMUM : 1);
  const laterality = projection?.laterality;
  const otherSide = laterality === 'R' || laterality === 'L' ? laterality !== plan.side : false;
  const hasShifts = Boolean(osteotomy && (osteotomy.shiftLateral !== 0 || osteotomy.shiftDistal !== 0 || osteotomy.lengthen !== 0));
  const orderedIndices = simOrder.length === cuts.length ? simOrder.map(item => item.index) : cuts.map((_, i) => i);
  const displayCutNumber = selectedCut >= 0 ? orderedIndices.indexOf(selectedCut) + 1 : 0;

  return <section className="deformity-panel" aria-label={t('deformity.title')} data-testid="deformity-panel" onKeyDown={keyDown}>
    <header><h2 ref={headingRef} tabIndex={-1}>{t('deformity.title')}</h2>
      <button type="button" className="icon-button" aria-label={t('deformity.close')} data-tooltip={t('deformity.close')} data-action="deformity-close" onClick={onClose}><X size={16} /></button></header>
    <div className="deformity-body">
      <p className="deformity-film" data-testid="deformity-calibration" data-state={calibrationState(frame, 'auto') === 'manual' ? 'manual' : projection?.basis ?? 'none'}>{sideText(frame)} · {calibrationText(frame, 'auto')}</p>
      {!isProjectionFilm(frame) && <p className="deformity-caution">{t('deformity.notProjection')}</p>}
      {projection && !/LEG|LIMB|EXTREMITY|LOWEXM/i.test(projection.bodyPart ?? '') && <p className="deformity-caution">{t('deformity.qualify')}</p>}
      {view.askRight && <div className="deformity-ask" role="group" aria-label={t('deformity.askRight')}>
        <span>{t('deformity.askRight')}</span>
        {/* The answer is on screen; the plan keeps the image's side, through the pane's turn and flip. */}
        <div className="deformity-segments">{(['left', 'right'] as const).map(side => {
          const image = imageSideOnScreen(side, paneView);
          return <button key={side} type="button" data-action="deformity-patient-right" data-side={side} data-image={image ?? undefined} aria-pressed={image !== null && film.patientRight === image}
            className="secondary-button compact" disabled={!image} data-tooltip={image ? undefined : t('deformity.askUpright')}
            onClick={() => { if (image) change(current => ({ ...current, patientRight: image })); }}>{t(side === 'left' ? 'deformity.imageLeft' : 'deformity.imageRight')}</button>;
        })}</div>
      </div>}

      <div className="deformity-plans" role="tablist" aria-label={t('deformity.plans')}>
        {film.plans.map(item => <button key={item.id} type="button" role="tab" data-action="deformity-plan-tab" aria-selected={item.id === film.active}
          onClick={() => { deformity.setPlacing(null); deformity.setEditCutout(false); change(current => ({ ...current, active: item.id })); }}>{planName(film, item.id, t)}</button>)}
        {/* Another plan of the same leg, to compare corrections. */}
        <button type="button" className="icon-button" data-action="deformity-plan-add" disabled={film.plans.length >= MAX_PLANS} aria-label={t('deformity.addPlan')} data-tooltip={t('deformity.addPlan')}
          onClick={() => { deformity.setPlacing(null); deformity.setEditCutout(false); const next = newPlan(plan.side); change(current => ({ ...current, plans: [...current.plans, next], active: next.id })); }}><Plus size={15} /></button>
      </div>
      {film.plans.length > 1 && <div className="deformity-actions"><button type="button" className="text-button" data-action="deformity-plan-delete" onClick={() => {
        deformity.setPlacing(null);
        deformity.setEditCutout(false);
        change(current => {
          const plans = current.plans.filter(item => item.id !== plan.id);
          return { ...current, plans, active: plans[0].id };
        });
      }}>{t('deformity.deletePlan')}</button></div>}
      {otherSide && <p className="deformity-caution" role="note">{t('deformity.sideMismatch', { side: sideText(frame) })}</p>}

      <h3>{t('deformity.calibration')}</h3>
      <div className="deformity-calibrate">
        <div className="deformity-segments">
          <button type="button" className="secondary-button compact" data-action="deformity-ball" aria-pressed={placing?.kind === 'ball'} onClick={() => startMarker('ball')}>{t('deformity.ball')}</button>
          <button type="button" className="secondary-button compact" data-action="deformity-ruler" aria-pressed={placing?.kind === 'ruler'} onClick={() => startMarker('ruler')}>{t('deformity.ruler')}</button>
        </div>
        {(placing?.kind === 'ball' || placing?.kind === 'ruler') && <p className="deformity-hint" role="status">{t(placing.kind === 'ball' ? 'deformity.ballHint' : 'deformity.rulerHint')}</p>}
        {marker && <div className="deformity-marker">
          <label>{t(marker.method === 'ball' ? 'deformity.diameter' : 'deformity.distance')}
            {marker.method === 'ball' ? <select data-action="deformity-known-size" value={BALLS.includes(marker.knownMm) ? String(marker.knownMm) : 'other'}
              onChange={event => { const value = event.target.value === 'other' ? marker.knownMm : Number(event.target.value); change(current => ({ ...current, marker: current.marker && { ...current.marker, knownMm: value } })); }}>
              {BALLS.map(size => <option key={size} value={String(size)}>{size.toFixed(1)} mm</option>)}<option value="other">{t('deformity.otherSize')}</option></select> : null}
            <input type="number" min={1} max={2000} step={0.1} data-action="deformity-known-mm" value={marker.knownMm} aria-label={t(marker.method === 'ball' ? 'deformity.diameter' : 'deformity.distance')}
              onChange={event => { const value = Number(event.target.value); if (value > 0 && value <= 2000) change(current => ({ ...current, marker: current.marker && { ...current.marker, knownMm: value } })); }} /></label>
          {fit && <p className="deformity-fit" data-testid="deformity-marker-fit" data-mm-per-pixel={mmPerPixel ?? undefined}>{t(marker.method === 'ball' ? 'deformity.ballFit' : 'deformity.rulerFit', { pixels: fit.pixels.toFixed(1), mm: (mmPerPixel ?? 0).toFixed(4) })}
            {imager && mmPerPixel ? ` · ${t('deformity.againstDetector', { factor: (imager[1] / mmPerPixel).toFixed(3) })}` : ''}
            {marker.method === 'ball' && fit.residual > 0.5 ? ` · ${t('deformity.fitResidual', { residual: fit.residual.toFixed(1) })}` : ''}</p>}
          {marker.method === 'ball' && <label className="deformity-check"><input type="checkbox" data-action="deformity-ball-depth" checked={marker.depthConfirmed}
            onChange={event => { const confirmed = event.target.checked; change(current => ({ ...current, marker: current.marker && { ...current.marker, depthConfirmed: confirmed } }));
              if (known && applied) onCalibrate(series.id, key, { ...known, depthConfirmed: confirmed }); }} />{t('deformity.depth')}</label>}
          <div className="deformity-actions">
            <button type="button" className="secondary-button compact" data-action="deformity-calibrate" disabled={!fit || applied} onClick={() => applyMarker(marker)}>{t('deformity.apply')}</button>
            {known && <button type="button" className="text-button" data-action="deformity-calibration-remove" onClick={removeCalibration}>{t('deformity.removeCalibration')}</button>}
          </div>
        </div>}
      </div>

      <h3>{t('deformity.landmarks')}</h3>
      <div className="deformity-suggest" data-testid="deformity-suggest" data-suggest-run={suggestRunInfo ? JSON.stringify(suggestRunInfo) : undefined}>
        <div className="deformity-actions">
          {suggesting ? <>
            <span className="deformity-hint" role="status" data-testid="deformity-suggest-progress">{suggesting.received === null ? t('deformity.suggestRunning')
              : t('deformity.suggestDownloading', { received: (suggesting.received / 1e6).toFixed(1), total: (MODEL_BYTES / 1e6).toFixed(1) })}</span>
            <button type="button" className="secondary-button compact" data-action="deformity-suggest-cancel" onClick={cancelSuggest}>{t('deformity.suggestCancel')}</button>
          </> : <button type="button" className="secondary-button compact" data-action="deformity-suggest" disabled={'block' in target || simulated || labelling?.suggestions === false}
            data-tooltip={labelling?.suggestions === false ? t('label.suggestionsOff') : 'block' in target ? t(`deformity.suggestBlock.${target.block}` as MessageKey) : simulated ? t('deformity.suggestSimulated') : undefined}
            onClick={() => void suggest()}>{t('deformity.suggest')}</button>}
          {plan.suggested && !suggesting && <>
            <button type="button" className="secondary-button compact" data-action="deformity-suggest-accept-all" disabled={simulated}
              data-tooltip={simulated ? t('deformity.suggestSimulated') : undefined} onClick={() => change(current => acceptSuggestions(current))}>{t('deformity.acceptAll')}</button>
            <button type="button" className="text-button" data-action="deformity-suggest-clear" onClick={() => change(clearSuggestions)}>{t('deformity.clearSuggestions')}</button>
          </>}
        </div>
        {/* A caution while the model's points are on the plan; until then, what the button would do. */}
        <p className={fromModel ? 'deformity-caution' : 'deformity-note'} role="note">{t('deformity.suggestTrained')}</p>
        {(plan.suggested || uncheckedShown) && <p className="deformity-note" role="note" data-unchecked-note>{t('deformity.suggestUnchecked')}</p>}
      </div>
      {placing?.kind === 'landmark' && <p className="deformity-hint" role="status" data-testid="deformity-next" data-landmark={placing.name}>
        {t('deformity.next', { name: t(LANDMARK_TEXT[placing.name].name) })} {t(LANDMARK_TEXT[placing.name].hint)}
        {isContour(placing.name) && ` (${t('deformity.pointsCount', { count: placedCount(placing.name) })})`}</p>}
      <ol className="deformity-landmarks">
        {LANDMARKS.map(name => {
          const suggested = Boolean(plan.suggested?.points[name]);
          // Unchecked while it waits as the model's suggestion, and once accepted until the reader moves or places it.
          const uncheckedRow = suggested ? Boolean(plan.suggested?.unchecked?.includes(name)) : uncheckedAsSuggested(plan, name);
          return <li key={name} className={placing?.kind === 'landmark' && placing.name === name ? 'is-current' : ''} data-landmark={name} data-placed={done(name) || undefined}
            data-suggested={suggested || undefined} data-origin={plan.origin?.[name]?.model ? 'model' : undefined} data-unchecked={uncheckedRow || undefined}>
            <span className="deformity-mark" aria-hidden="true">{done(name) ? '●' : suggested ? '◌' : '○'}</span>
            <span className="deformity-name">{t(LANDMARK_TEXT[name].name)}{isContour(name) && placedCount(name) ? ` · ${t('deformity.pointsCount', { count: placedCount(name) })}` : ''}
              {suggested && <span className="deformity-missing"> · {t('deformity.suggested')}</span>}
              {uncheckedRow && <span className="deformity-caution"> · {t('deformity.unchecked')}</span>}</span>
            <span className="deformity-row-actions">
              {suggested && <button type="button" className="text-button" data-action="deformity-suggest-accept" disabled={simulated}
                aria-label={t('deformity.acceptNamed', { name: t(LANDMARK_TEXT[name].name) })} data-tooltip={simulated ? t('deformity.suggestSimulated') : undefined}
                onClick={() => change(current => acceptSuggestions(current, [name]))}>{t('deformity.accept')}</button>}
              <button type="button" className="text-button" data-action="deformity-place" disabled={isContour(name) && placedCount(name) >= CONTOUR_MAXIMUM}
                onClick={() => startPlacing(name)}>{done(name) ? t(isContour(name) ? 'deformity.addPoint' : 'deformity.again') : t('deformity.place')}</button>
            </span>
          </li>;
        })}
      </ol>
      <div className="deformity-actions">
        {placing ? <button type="button" className="secondary-button compact" data-action="deformity-place-stop" onClick={() => deformity.setPlacing(null)}>{t('deformity.stop')}</button>
          : nextLandmark(plan) && <button type="button" className="secondary-button compact" data-action="deformity-place-start" onClick={() => startPlacing()}>{t('deformity.start')}</button>}
      </div>
      {leg.swapped.length > 0 && <WarningBox title={t('deformity.swappedTitle')} dismissKey={`deformity-swapped:${plan.id}:${leg.swapped.join(',')}`} testId="deformity-swapped">
        <p>{t('deformity.swapped', { names: leg.swapped.map(name => t(LANDMARK_TEXT[name].name)).join(', ') })}</p></WarningBox>}
      {leg.headFitPoor && <p className="deformity-caution">{t('deformity.headFit')}</p>}
      {plateauInboard && <p className="deformity-caution" role="note" data-testid="deformity-plateau-inboard">{t('deformity.plateauInboard')}</p>}

      {plan.pose && <PoseV3Card pose={plan.pose} t={t} />}

      <h3>{t('deformity.values')}</h3>
      <table className="deformity-values">
        <thead><tr><th scope="col">{t('deformity.value')}</th><th scope="col" /><th scope="col">{t('deformity.normal')}</th></tr></thead>
        <tbody>{VALUE_ORDER.map(name => {
          const value = leg.values[name], normal = name in NORMALS ? NORMALS[name as ValueKey] : null;
          const out = value.verdict && value.verdict !== 'normal';
          return <tr key={name} data-value-key={name} data-value={value.value ?? undefined} className={out ? 'is-out' : ''}>
            <th scope="row" title={normal ? [normal.source, ...normal.others].join('\n') : undefined}>{NAMED[name] ? t(NAMED[name]) : name}</th>
            <td>{value.value === null ? <span className="deformity-missing">{missingText(value.missing, t)}</span> : valueText(value, tag, t)}
              {out && <span className="deformity-verdict"> · {t(value.verdict === 'high' ? 'deformity.high' : 'deformity.low')}</span>}
              {wblPlateauNote && name === 'WBL' && value.value !== null && <span className="deformity-caution" data-testid="deformity-wbl-inboard"> · {wblPlateauNote}</span>}
              {unchecked.has(name) && value.value !== null && <span className="deformity-caution" data-unchecked-value> · {t('deformity.uncheckedShort')}</span>}</td>
            <td>{normalText(name)}</td></tr>;
        })}</tbody>
      </table>
      {!view.mm && <p className="deformity-caution">{t('deformity.squarePixels')}</p>}

      <h3>{t('deformity.mat')}</h3>
      <ol className="deformity-steps">{view.steps.map(step => <li key={step.step} data-step={step.step} data-result={step.result}>
        <span>{t(`deformity.mat.${step.step}` as MessageKey)}</span>
        <strong className={step.result === 'normal' || step.result === 'unassessable' ? '' : 'is-out'}>{t(`deformity.result.${step.result}` as MessageKey)}</strong>
        {step.missing && <small>{missingText(step.missing, t)}</small>}
        {plateauInboard && step.step === 'subluxation' && step.result !== 'unassessable' && <small className="deformity-caution">{t('deformity.plateauInboardShort')}</small>}
        {unchecked.has(STEP_KEY[step.step]) && step.result !== 'unassessable' && <small className="deformity-caution" data-unchecked-value>{t('deformity.uncheckedShort')}</small>}</li>)}</ol>

      <h3>{t('deformity.cora')}</h3>
      <dl className="deformity-cora">{(['femur', 'tibia'] as const).map(name => <div key={name} data-cora={name} data-magnitude={view.cora[name]?.magnitude}>
        <dt>{t(`deformity.bone.${name}` as MessageKey)}</dt><dd>{coraText(view, name, t)}
          {view.cora[name] && unchecked.has(CORA_KEY[name]) && <span className="deformity-caution" data-unchecked-value> · {t('deformity.uncheckedShort')}</span>}
          {canPlaceAtCora(name) && <span className="deformity-cora-action"> · <button type="button" className="text-button" data-action="deformity-cut-cora" data-bone={name}
            disabled={suggestionsOff} data-tooltip={suggestionsOff ? t('label.suggestionsOff') : undefined}
            onClick={() => placeAtCora(name)}>{t('deformity.placeAtCora')}</button></span>}</dd></div>)}</dl>

      <h3>{t('deformity.osteotomy')}</h3>
      {suggestionsOff ? <div className="deformity-autoplan is-disabled" data-testid="deformity-autoplan" data-disabled="true" data-tooltip={t('label.suggestionsOff')}>
        <div className="deformity-autoplan-head">
          <strong>{t('deformity.autoplan.title')}</strong>
        </div>
        <p className="deformity-note" role="note">{t('label.suggestionsOff')}</p>
      </div> : autoplan && autoplan.status !== 'unavailable' && <div className="deformity-autoplan" data-testid="deformity-autoplan" data-status={autoplan.status}
        data-recommended={autoplan.recommendedId ?? undefined} data-borderline={autoplan.borderline || undefined} data-alternative={autoplan.alternativeId ?? undefined}>
        <div className="deformity-autoplan-head">
          <strong>{t('deformity.autoplan.title')}</strong>
          {autoplan.origin !== 'none' && <span className="deformity-autoplan-origin">{t(`deformity.autoplan.origin.${autoplan.origin}` as MessageKey, {
            dir: t(autoplan.deformity === 'valgus' ? 'deformity.valgus' : 'deformity.varus').toLocaleLowerCase(locale),
          })}</span>}
        </div>
        <div className="deformity-autoplan-target">
          <span title={`${PLATEAU_WIDTH_DEFINITION.definition} ${PLATEAU_WIDTH_DEFINITION.source}`}>{t('deformity.autoplan.target')}</span>
          <div className="deformity-segments" role="radiogroup" aria-label={t('deformity.autoplan.target')}>
            {WBL_PRESET_SPECS.map(spec => <button key={spec.percent} type="button" role="radio" data-action="deformity-autoplan-wbl" data-wbl={spec.percent}
              title={spec.source} aria-checked={Math.abs(targetWbl - spec.percent) < 0.05} className="secondary-button compact"
              onClick={() => deformity.setTargetWbl(plan.id, spec.percent)}>{spec.percent}%</button>)}
          </div>
          <input type="number" min={30} max={75} step={0.5} data-action="deformity-autoplan-wbl-input" aria-label={t('deformity.autoplan.target')}
            value={Number(targetWbl.toFixed(1))}
            onChange={event => { const v = Number(event.target.value); if (Number.isFinite(v) && v >= 30 && v <= 75) deformity.setTargetWbl(plan.id, v); }} />
        </div>
        <p className="deformity-note deformity-research-note" title={PLATEAU_WIDTH_DEFINITION.source}>
          {wblWidenedPct > 0 ? t('deformity.autoplan.targetPlateauRuleWidened', { pct: wblWidenedPct }) : t('deformity.autoplan.targetPlateauRule')}
        </p>
        {autoplan.originUncheckedLandmarks.length > 0 && <p className="deformity-caution" role="note" data-testid="deformity-autoplan-origin-caution">
          {t('deformity.autoplan.originUnchecked', {
            names: autoplan.originUncheckedLandmarks.map(name => t(LANDMARK_TEXT[name].name)).join(', '),
          })}
        </p>}
        {autoplan.origin === 'diaphyseal' && ((Boolean(view.cora.tibia) && !leg.tibialShaft) || (Boolean(view.cora.femur) && !leg.femoralShaft)) && <p className="deformity-note deformity-research-note" role="note" data-testid="deformity-autoplan-origin-noshaft">
          {t('deformity.autoplan.originNoShaft')}
        </p>}
        {autoplan.jlcaWarningDeg !== null && <p className="deformity-caution" role="note" data-testid="deformity-autoplan-jlca-warn">
          {t('deformity.autoplan.jlcaWarn', { angle: autoplan.jlcaWarningDeg.toFixed(1) })}</p>}
        {leg.values.JLCA.value !== null && Math.abs(leg.values.JLCA.value) > autoplan.rules.jlcaNormalMax && <label className="deformity-check">
          <input type="checkbox" data-action="deformity-autoplan-jlca" checked={compensateJlca} onChange={event => setCompensateJlca(event.target.checked)} />
          {t('deformity.autoplan.jlcaComp', {
            deg: (autoplan.rules.jlcaCompFactor * (Math.abs(leg.values.JLCA.value) - autoplan.rules.jlcaNormalMax)).toFixed(1),
          })}
        </label>}
        {autoplan.status === 'no_strategy_within_limits' && <p className="deformity-caution" role="note" data-testid="deformity-autoplan-no-limits">
          {t('deformity.autoplan.noLimits')}</p>}
        {stabilityPending && <p className="deformity-note" role="note" data-testid="deformity-autoplan-stability" data-pending>{t('deformity.autoplan.stabilityPending')}</p>}
        {autoplan.stability && (autoplan.borderline ? <p className="deformity-autoplan-borderline" role="note" data-testid="deformity-autoplan-borderline">
          <span className="deformity-badge is-warn">{t('deformity.autoplan.borderline')}</span>
          <span>{stabilitySummary(autoplan.stability, t)}</span>
        </p> : <p className="deformity-note" role="note" data-testid="deformity-autoplan-stability">
          {t('deformity.autoplan.stabilityLine', { breakdown: stabilitySummary(autoplan.stability, t) })}
        </p>)}
        {autoplan.status === 'aligned' ? <p className="deformity-note">{t('deformity.autoplan.aligned')}</p>
          : autoplan.status === 'at_target' ? <p className="deformity-note">{t('deformity.autoplan.atTarget', { min: autoplan.rules.minSingleCutAngle.toFixed(1) })}</p>
            : <div className="deformity-autoplan-list">
            {autoplan.candidates.map(cand => {
              const post = cand.simulation.leg.values;
              const cutParts = cand.simulation.cuts.map(cs => `${t(`deformity.bone.${cs.osteotomy.bone}` as MessageKey)} ${cs.osteotomy.degrees.toFixed(1)}° ${t((cs.wedge ?? cs.osteotomy.wedge) === 'opening' ? 'deformity.hud.opening' : 'deformity.hud.closing')}`);
              const widths = cand.simulation.cuts.map(cs => `${cs.boneWidth.toFixed(1)} ${leg.unit}`).join(' / ');
              const wedgePart = cand.postSigma?.wedge !== null && cand.postSigma?.wedge !== undefined
                ? t('deformity.autoplan.wedgeSigma', { wedge: cand.totalWedge.toFixed(1), sigma: cand.postSigma.wedge.toFixed(1), unit: leg.unit })
                : t('deformity.autoplan.wedgeTotal', { wedge: cand.totalWedge.toFixed(1), unit: leg.unit });
              const isAlternative = autoplan.borderline && autoplan.alternativeId === cand.id;
              return <button key={cand.id} type="button" className={`deformity-strategy${cand.recommended ? ' is-recommended' : ''}`}
                data-action="deformity-autoplan-apply" data-strategy={cand.id} data-feasible={cand.feasible}
                title={t('deformity.autoplan.wedgeWidthHint', { widths })}
                onClick={() => applyStrategy(cand)}>
                <span className="deformity-strategy-top">
                  <strong>{t(`deformity.autoplan.strategy.${cand.id}` as MessageKey)}</strong>
                  <span className="deformity-badges">
                    {cand.recommended && <span className="deformity-badge is-ok">{t('deformity.autoplan.recommended')}</span>}
                    {isAlternative && <span className="deformity-badge is-alt">{t('deformity.autoplan.alternative')}</span>}
                    {!cand.feasible && <span className="deformity-badge is-warn" data-at-limit={cand.recommended || undefined}>{t(cand.recommended ? 'deformity.autoplan.atLimit' : 'deformity.autoplan.outsideLimits')}</span>}
                  </span>
                </span>
                <span className="deformity-strategy-cuts">{`${cutParts.join(' + ')} · ${wedgePart}`}</span>
                <span className="deformity-strategy-metrics">{t('deformity.autoplan.metrics', {
                  mldfa: post.mLDFA.value !== null ? post.mLDFA.value.toFixed(1) : '–',
                  mpta: post.MPTA.value !== null ? post.MPTA.value.toFixed(1) : '–',
                  jlo: cand.jloAfter !== null ? cand.jloAfter.toFixed(1) : '–',
                  wbl: post.WBL.value !== null ? post.WBL.value.toFixed(1) : '–',
                })}</span>
                {cand.violations.length > 0 && <span className="deformity-strategy-guards">
                  {cand.violations.map(v => {
                    const value = v.value.toFixed(1) === v.limit.toFixed(1) ? v.value.toFixed(2) : v.value.toFixed(1);
                    const limit = Number.isInteger(v.limit) ? v.limit.toFixed(0) : v.limit.toFixed(1);
                    return t(`deformity.autoplan.guard.${v.code}` as MessageKey, { value, limit });
                  }).join(' · ')}
                </span>}
              </button>;
            })}
          </div>}
        {autoplan.candidates.length >= 2 && <details className="deformity-compare-strategies" data-testid="deformity-autoplan-compare">
          <summary data-action="deformity-autoplan-compare-toggle">{t('deformity.autoplan.compare', { count: autoplan.candidates.length })}</summary>
          <div className="deformity-compare-wrap">
            <table className="deformity-compare-table">
              <thead>
                <tr>
                  <th scope="col">{t('deformity.autoplan.compare.metric')}</th>
                  {autoplan.candidates.map(cand => <th key={cand.id} scope="col" className={cand.recommended ? 'is-recommended' : ''}>
                    <button type="button" className="text-button deformity-compare-apply" data-action="deformity-autoplan-compare-apply" data-strategy={cand.id}
                      title={t('deformity.autoplan.compare.applyHint', { strategy: t(`deformity.autoplan.strategy.${cand.id}` as MessageKey) })}
                      onClick={() => applyStrategy(cand)}>
                      {t(`deformity.autoplan.short.${cand.id}` as MessageKey)}
                    </button>
                  </th>)}
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">{t('deformity.autoplan.compare.status')}</th>
                  {autoplan.candidates.map(cand => <td key={cand.id} className={!cand.feasible ? 'is-out' : cand.recommended ? 'is-ok' : ''}>
                    {cand.recommended ? `${t('deformity.autoplan.recommended')}${cand.feasible ? '' : ` · ${t('deformity.autoplan.atLimit')}`}`
                      : cand.feasible ? t('deformity.autoplan.compare.pass')
                        : t('deformity.autoplan.compare.failCount', { count: cand.violations.length })}
                  </td>)}
                </tr>
                <tr>
                  <th scope="row">{t('deformity.autoplan.compare.cuts')}</th>
                  {autoplan.candidates.map(cand => <td key={cand.id} className={hasViolation(cand, 'angle_large') ? 'is-out' : ''}>
                    {cand.simulation.cuts.map(cs => `${cs.osteotomy.degrees.toFixed(1)}°`).join(' + ')}
                  </td>)}
                </tr>
                <tr>
                  <th scope="row">{t('deformity.autoplan.compare.wedge')}</th>
                  {autoplan.candidates.map(cand => <td key={cand.id}>
                    {cand.postSigma?.wedge !== null && cand.postSigma?.wedge !== undefined
                      ? `≈${cand.totalWedge.toFixed(1)}±${cand.postSigma.wedge.toFixed(1)} ${leg.unit}`
                      : `≈${cand.totalWedge.toFixed(1)} ${leg.unit}`}
                  </td>)}
                </tr>
                <tr>
                  <th scope="row">mLDFA</th>
                  {autoplan.candidates.map(cand => {
                    const val = cand.simulation.leg.values.mLDFA.value;
                    const bad = hasViolation(cand, 'mldfa_low') || hasViolation(cand, 'mldfa_high');
                    return <td key={cand.id} className={bad ? 'is-out' : ''}>{val !== null ? `${val.toFixed(1)}°` : '–'}</td>;
                  })}
                </tr>
                <tr>
                  <th scope="row">MPTA</th>
                  {autoplan.candidates.map(cand => {
                    const val = cand.simulation.leg.values.MPTA.value;
                    const bad = hasViolation(cand, 'mpta_low') || hasViolation(cand, 'mpta_high');
                    return <td key={cand.id} className={bad ? 'is-out' : ''}>{val !== null ? `${val.toFixed(1)}°` : '–'}</td>;
                  })}
                </tr>
                <tr>
                  <th scope="row">{t('deformity.jlo')}</th>
                  {autoplan.candidates.map(cand => <td key={cand.id} className={hasViolation(cand, 'jlo_high') ? 'is-out' : ''}>
                    {cand.jloAfter !== null ? `${cand.jloAfter.toFixed(1)}°` : '–'}
                  </td>)}
                </tr>
                <tr>
                  <th scope="row">WBL</th>
                  {autoplan.candidates.map(cand => {
                    const val = cand.simulation.leg.values.WBL.value;
                    return <td key={cand.id}>{val !== null ? `${val.toFixed(1)}%` : '–'}</td>;
                  })}
                </tr>
                {autoplan.stability && <tr>
                  <th scope="row">{t('deformity.autoplan.compare.stability')}</th>
                  {autoplan.candidates.map(cand => {
                    const share = autoplan.stability?.outcomeShares[cand.id] ?? 0;
                    return <td key={cand.id}>{`${Math.round(share * 100)}%`}</td>;
                  })}
                </tr>}
              </tbody>
            </table>
          </div>
        </details>}
        <details className="deformity-limits" data-testid="deformity-autoplan-limits">
          <summary data-action="deformity-autoplan-limits-toggle">{t('deformity.autoplan.limits')}{hasCustomLimits ? ' *' : ''}</summary>
          <div className="deformity-limits-grid">
            {LIMIT_FIELDS.map(field => <label key={field.key} title={AUTOPLAN_RULE_SPECS[field.key].source}>
              <span>{t(`deformity.autoplan.limit.${field.key}` as MessageKey)}</span>
              <input type="number" min={field.min} max={field.max} step={field.step} data-action="deformity-autoplan-limit" data-limit={field.key}
                value={activeLimits[field.key]}
                onChange={event => {
                  const v = Number(event.target.value);
                  if (Number.isFinite(v) && v >= field.min && v <= field.max) setCustomLimits(prev => ({ ...prev, [field.key]: v }));
                }} />
            </label>)}
          </div>
          <div className="deformity-autoplan-target">
            <span title={autoplan.kneeCentreConvention.definition}>{t('deformity.autoplan.kneeCentre')}</span>
            <div className="deformity-segments" role="radiogroup" aria-label={t('deformity.autoplan.kneeCentre')}>
              {KNEE_CENTRE_CONVENTIONS.map(conv => <button key={conv} type="button" role="radio" data-action="deformity-knee-centre"
                data-convention={conv} aria-checked={(plan.kneeCentreConvention ?? 'two_point') === conv} className="secondary-button compact"
                onClick={() => change(current => setKneeCentreConvention(current, conv))}>{t(`deformity.autoplan.kneeCentre.${conv}` as MessageKey)}</button>)}
            </div>
          </div>
          <p className="deformity-note deformity-research-note">{t('deformity.autoplan.kneeCentreHint')}</p>
          {hasCustomLimits && <div className="deformity-actions">
            <button type="button" className="text-button" data-action="deformity-autoplan-limits-reset" onClick={() => setCustomLimits({})}>
              {t('deformity.autoplan.limitsReset')}
            </button>
          </div>}
        </details>
        {autoplan.why.length > 0 && <details className="deformity-why" data-testid="deformity-autoplan-why">
          <summary data-action="deformity-autoplan-why-toggle">{t('deformity.autoplan.why', { version: autoplan.rulesVersion })}</summary>
          <ol className="deformity-why-list">
            {autoplan.why.map((step, idx) => <li key={`${step.rule}-${idx}`}>
              <code>{step.rule}</code>: {step.summary}
            </li>)}
          </ol>
        </details>}
        <p className="deformity-note deformity-research-note" role="note" data-testid="deformity-autoplan-research">{t('deformity.autoplan.research')}</p>
      </div>}
      {!osteotomy ? <div className="deformity-osteotomy">
        <div className="deformity-segments" role="radiogroup" aria-label={t('deformity.bone')}>{(['femur', 'tibia'] as const).map(name => <button key={name} type="button" role="radio" data-action="deformity-bone"
          aria-checked={bone === name} className="secondary-button compact" onClick={() => setBone(name)}>{t(`deformity.bone.${name}` as MessageKey)}</button>)}</div>
        <div className="deformity-actions">
          <button type="button" className="secondary-button compact" data-action="deformity-cut" disabled={!canPlaceCut(bone)}
            onClick={() => deformity.setPlacing({ film: key, kind: 'cut', bone })}>{t('deformity.placeCut')}</button>
          {canPlaceAtCora(bone) && <button type="button" className="secondary-button compact" data-action="deformity-cut-cora" data-bone={bone}
            disabled={suggestionsOff} data-tooltip={suggestionsOff ? t('label.suggestionsOff') : undefined}
            onClick={() => placeAtCora(bone)}>{t('deformity.placeAtCora')}</button>}
        </div>
        {placing?.kind === 'cut' && <p className="deformity-hint" role="status">{t('deformity.cutHint')}</p>}
        {!canPlaceCut(bone) && cuts.length < MAX_OSTEOTOMIES && <p className="deformity-missing">{t('deformity.needsLandmarks')}</p>}
      </div> : <div className="deformity-osteotomy" data-testid="deformity-osteotomy">
        {cuts.length > 1 && <div className="deformity-cuts" role="tablist" aria-label={t('deformity.cutSummary')}>
          {orderedIndices.map((idx, orderPos) => {
            const cut = cuts[idx];
            return <button key={cut.id ?? idx} type="button" role="tab" data-action="deformity-cut-select" data-cut-index={idx}
              aria-selected={idx === selectedCut} onClick={() => { deformity.setPlacing(null); deformity.change(key, current => selectOsteotomy(current, idx), false); }}>
              {t('deformity.cutTab', { number: orderPos + 1, bone: t(`deformity.bone.${cut.bone}` as MessageKey), angle: cut.degrees.toFixed(1) })}
            </button>;
          })}
        </div>}
        <p>{cuts.length > 1 ? `${t('deformity.cutNumber', { number: displayCutNumber })} · ` : ''}{t('deformity.cutOn', { bone: t(`deformity.bone.${osteotomy.bone}` as MessageKey).toLocaleLowerCase(locale) })}</p>
        <div className="deformity-segments" role="radiogroup" aria-label={t('deformity.wedge')}>{(['opening', 'closing'] as const).map(wedge => <button key={wedge} type="button" role="radio" data-action="deformity-wedge"
          aria-checked={osteotomy.wedge === wedge} className="secondary-button compact" onClick={() => changeOsteotomy({ wedge })}>{t(wedge === 'opening' ? 'deformity.wedge.opening' : 'deformity.wedge.closing')}</button>)}</div>
        <div className="deformity-fields">
          <label>{t('deformity.angle')}<input type="number" min={0} max={45} step={0.1} data-action="deformity-angle" value={Number(osteotomy.degrees.toFixed(2))}
            onChange={event => { const value = Number(event.target.value); if (value >= 0 && value <= 45) changeOsteotomy({ degrees: value }); }} /></label>
          <div className="deformity-segments" role="radiogroup" aria-label={t('deformity.direction')}>{(['valgus', 'varus'] as const).map(direction => <button key={direction} type="button" role="radio" data-action="deformity-direction"
            aria-checked={osteotomy.direction === direction} className="secondary-button compact" onClick={() => changeOsteotomy({ direction })}>{t(direction === 'valgus' ? 'deformity.valgus' : 'deformity.varus')}</button>)}</div>
        </div>
        <div className="deformity-actions"><span>{t('deformity.solve')}</span>
          <button type="button" className="secondary-button compact" data-action="deformity-solve-mad" onClick={() => solveFor({ kind: 'mad', mm: 0 })}>{t('deformity.solveMad')}</button>
          <button type="button" className="secondary-button compact" data-action="deformity-solve-wbl" onClick={() => solveFor({ kind: 'wbl', percent: 62.5 })}>{t('deformity.solveWbl')}</button>
          <button type="button" className="secondary-button compact" data-action="deformity-solve-wbl-675" onClick={() => solveFor({ kind: 'wbl', percent: 67.5 })}>{t('deformity.solveWbl675')}</button>
          {osteotomy.bone === 'femur' && <button type="button" className="secondary-button compact" data-action="deformity-solve-mldfa" disabled={leg.values.mLDFA.value === null}
            onClick={() => solveFor({ kind: 'mLDFA', degrees: 87 })}>{t('deformity.solveMldfa')}</button>}
          {osteotomy.bone === 'tibia' && <button type="button" className="secondary-button compact" data-action="deformity-solve-mpta" disabled={leg.values.MPTA.value === null}
            onClick={() => solveFor({ kind: 'MPTA', degrees: 87 })}>{t('deformity.solveMpta')}</button>}
          {osteotomy.bone === 'tibia' && leg.values.LDTA.value !== null && <button type="button" className="secondary-button compact" data-action="deformity-solve-ldta"
            onClick={() => solveFor({ kind: 'LDTA', degrees: 89 })}>{t('deformity.solveLdta')}</button>}
        </div>
        <div className="deformity-fields">
          <label>{t('deformity.shiftLateral')} ({leg.unit})<input type="number" min={-200} max={200} step={0.5} data-action="deformity-shift-lateral" value={osteotomy.shiftLateral}
            onChange={event => { const value = Number(event.target.value); if (Number.isFinite(value) && Math.abs(value) <= 200) changeOsteotomy({ shiftLateral: value }); }} /></label>
          <label>{t('deformity.shiftDistal')} ({leg.unit})<input type="number" min={-200} max={200} step={0.5} data-action="deformity-shift-distal" value={osteotomy.shiftDistal}
            onChange={event => { const value = Number(event.target.value); if (Number.isFinite(value) && Math.abs(value) <= 200) changeOsteotomy({ shiftDistal: value }); }} /></label>
          <label>{t('deformity.lengthen')} ({leg.unit})<input type="number" min={-200} max={200} step={0.5} data-action="deformity-lengthen" value={osteotomy.lengthen}
            onChange={event => { const value = Number(event.target.value); if (Number.isFinite(value) && Math.abs(value) <= 200) changeOsteotomy({ lengthen: value }); }} /></label>
          {hasShifts && <button type="button" className="text-button" data-action="deformity-reset-shifts"
            onClick={() => change(current => resetCutShifts(current, selectedCut))}>{t('deformity.resetShifts')}</button>}
        </div>
        <div className="deformity-actions">
          <button type="button" className="secondary-button compact" data-action="deformity-cutout-edit" aria-pressed={state.editCutout}
            onClick={() => { if (placing?.kind === 'lasso') deformity.setPlacing(null); deformity.setEditCutout(!state.editCutout); }}>{t('deformity.editCutout')}</button>
          <button type="button" className="secondary-button compact" data-action="deformity-cutout-lasso" aria-pressed={placing?.kind === 'lasso'}
            onClick={() => {
              if (placing?.kind === 'lasso') { deformity.setPlacing(null); return; }
              deformity.setEditCutout(false);
              deformity.setPlacing({ film: key, kind: 'lasso', cutIndex: selectedCut });
            }}>{t('deformity.traceCutout')}</button>
          <button type="button" className="text-button" data-action="deformity-cutout-reset"
            onClick={() => change(current => resetCutFragment(current, selectedCut, frame))}>{t('deformity.resetCutout')}</button>
        </div>
        {placing?.kind === 'lasso' && <p className="deformity-hint" role="status">{t('deformity.lassoHint')}</p>}
        {state.editCutout && placing?.kind !== 'lasso' && <p className="deformity-note">{t('deformity.cutoutHint')}</p>}
        <div className="deformity-toggles">
          <label className="deformity-check"><input type="checkbox" data-action="deformity-simulate" checked={state.simulate} onChange={event => deformity.setSimulate(event.target.checked)} />{t('deformity.show')}</label>
          <label className="deformity-check"><input type="checkbox" data-action="deformity-guides" checked={state.showGuides} onChange={event => deformity.setShowGuides(event.target.checked)} />{t('deformity.guides')}</label>
        </div>
        {simulated && !state.editCutout && !placing && <p className="deformity-note">{t('deformity.canvasHint')}</p>}
        {selectedSim?.wedge && selectedSim.wedge !== osteotomy.wedge && <p className="deformity-caution" role="note" data-testid="deformity-wedge-mismatch">
          {t(selectedSim.wedge === 'opening' ? 'deformity.wedgeIsOpening' : 'deformity.wedgeIsClosing')}</p>}
        {selectedSim && view.simulation && <p className="deformity-fit" data-testid="deformity-wedge"
          data-wedge={selectedSim.wedgeHeight} data-approximate={osteotomy.wedgeApproximate || undefined}>
          {t(osteotomy.wedgeApproximate ? 'deformity.wedgeHeightApprox' : 'deformity.wedgeHeight', { height: selectedSim.wedgeHeight.toFixed(1), unit: leg.unit })}
          {view.simulation.lengthChange !== null ? ` · ${t('deformity.lengthChange', { change: `${view.simulation.lengthChange >= 0 ? '+' : ''}${view.simulation.lengthChange.toFixed(1)}`, unit: leg.unit })}` : ''}
          {leg.unit === 'mm' && tag ? ` · ${tag}` : ''}</p>}
        {selectedSim && osteotomy.wedgeApproximate && <p className="deformity-caution" role="note" data-testid="deformity-wedge-approx">
          {t('deformity.wedgeApproxPrompt')}</p>}
        {selectedRule && <p className="deformity-fit" data-testid="deformity-rule" data-rule={selectedRule.rule} data-translation={selectedRule.translation}>{t('deformity.rule', { rule: selectedRule.rule })}{selectedRule.rule === 3 ? ` · ${t('deformity.ruleTranslation', { offset: selectedRule.offset.toFixed(1), translation: selectedRule.translation.toFixed(1), unit: leg.unit })}` : ''}
          {unchecked.has(CORA_KEY[osteotomy.bone]) && <span className="deformity-caution" data-unchecked-value> · {t('deformity.uncheckedShort')}</span>}</p>}
        {cuts.length > 1 && view.simulation && <table className="deformity-values deformity-cut-summary" data-testid="deformity-cut-summary">
          <thead><tr><th scope="col">{t('deformity.cutSummary')}</th><th scope="col">{t('deformity.angle')}</th><th scope="col">{t('deformity.wedge')}</th></tr></thead>
          <tbody>{view.simulation.cuts.map((cutSim, orderPos) => {
            const o = cutSim.osteotomy, cutRule = view.rules[cutSim.index];
            return <tr key={o.id ?? cutSim.index} data-cut-index={cutSim.index} className={cutSim.index === selectedCut ? 'is-selected' : ''}>
              <th scope="row">{`${orderPos + 1}. ${t(`deformity.bone.${o.bone}` as MessageKey)}`}</th>
              <td>{`${o.degrees.toFixed(1)}° ${t(o.direction === 'valgus' ? 'deformity.valgus' : 'deformity.varus')}`}</td>
              <td>{`${o.wedgeApproximate ? '≈' : ''}${cutSim.wedgeHeight.toFixed(1)} ${leg.unit}${cutRule ? ` · ${t('deformity.ruleShort', { rule: cutRule.rule })}` : ''}`}</td>
            </tr>;
          })}</tbody>
        </table>}
        {view.simulation && after && <table className="deformity-values deformity-compare" data-testid="deformity-planned">
          <thead><tr><th scope="col" /><th scope="col">{t('deformity.before')}</th><th scope="col">{t('deformity.after')}</th></tr></thead>
          <tbody>{(['mLDFA', 'MPTA', 'LDTA', 'JLCA', 'HKA', 'MAD', 'WBL', 'limbLength'] as const).map(name => <tr key={name} data-value-key={name} data-value={after[name].value ?? undefined}
            className={after[name].verdict && after[name].verdict !== 'normal' ? 'is-out' : ''}>
            <th scope="row">{NAMED[name] ? t(NAMED[name]) : name}</th>
            {[leg.values[name], after[name]].map((value, index) => <td key={index}>{valueText(value, '', t)}
              {wblPlateauNote && name === 'WBL' && value.value !== null && <span className="deformity-caution"> · {wblPlateauNote}</span>}
              {unchecked.has(name) && value.value !== null && <span className="deformity-caution" data-unchecked-value> · {t('deformity.uncheckedShort')}</span>}</td>)}</tr>)}
          {(view.jloBefore !== null || view.jloAfter !== null) && <tr data-value-key="KJLO" data-value={view.jloAfter ?? undefined}
            className={view.jloAfter !== null && Math.abs(view.jloAfter) > activeLimits.jloMax ? 'is-out' : ''}>
            <th scope="row">{t('deformity.jlo')}</th>
            <td>{jloText(view.jloBefore, t)}</td>
            <td>{jloText(view.jloAfter, t)}</td>
          </tr>}
          </tbody>
        </table>}
        {cuts.length < MAX_OSTEOTOMIES && <div className="deformity-add-cut">
          <div className="deformity-segments" role="radiogroup" aria-label={t('deformity.bone')}>{(['femur', 'tibia'] as const).map(name => <button key={name} type="button" role="radio" data-action="deformity-cut-bone"
            aria-checked={bone === name} className="secondary-button compact" onClick={() => setBone(name)}>{t(`deformity.bone.${name}` as MessageKey)}</button>)}</div>
          <button type="button" className="secondary-button compact" data-action="deformity-cut-add" disabled={!canPlaceCut(bone)}
            onClick={() => { deformity.setEditCutout(false); deformity.setPlacing({ film: key, kind: 'cut', bone }); }}>{t('deformity.addCut')}</button>
          {canPlaceAtCora(bone) && <button type="button" className="secondary-button compact" data-action="deformity-cut-cora" data-bone={bone}
            disabled={suggestionsOff} data-tooltip={suggestionsOff ? t('label.suggestionsOff') : undefined}
            onClick={() => placeAtCora(bone)}>{t('deformity.placeAtCora')}</button>}
        </div>}
        {placing?.kind === 'cut' && <p className="deformity-hint" role="status">{t('deformity.cutHint')}</p>}
        <div className="deformity-actions"><button type="button" className="text-button" data-action="deformity-cut-remove" onClick={() => {
          if (placing?.kind === 'lasso') deformity.setPlacing(null);
          if (cuts.length <= 1) deformity.setEditCutout(false);
          change(current => removeOsteotomy(current, selectedCut));
        }}>{t('deformity.removeCut')}</button></div>
      </div>}
    </div>
    <p className="deformity-status" role="status" data-testid="deformity-status">{status ?? t(film.sopInstanceUid ? 'deformity.saveHelp' : 'deformity.noFilmIdentity')}</p>
    <footer>
      <button type="button" className="icon-button" data-action="deformity-undo" aria-label={t('deformity.undo')} data-tooltip={t('deformity.undo')} disabled={!history[0]} onClick={() => onUndo(false)}><Undo2 size={16} /></button>
      <button type="button" className="icon-button" data-action="deformity-redo" aria-label={t('deformity.redo')} data-tooltip={t('deformity.redo')} disabled={!history[1]} onClick={() => onUndo(true)}><Redo2 size={16} /></button>
      <span className="deformity-spacer" />
      <button type="button" className="secondary-button compact" data-action="deformity-open" disabled={busy || !film.sopInstanceUid} onClick={() => fileInput.current?.click()}><FolderOpen size={14} />{t('deformity.open')}</button>
      <input ref={fileInput} type="file" accept=".json,application/json" hidden data-action="deformity-open-file" onChange={event => void openFile(event)} />
      <button type="button" className="secondary-button compact" data-action="deformity-save" disabled={busy || !film.sopInstanceUid} onClick={() => void saveFile()}><Download size={14} />{t('deformity.save')}</button>
      <button type="button" className={labelling ? 'secondary-button compact' : 'primary-button compact'} data-action="deformity-report" disabled={busy} onClick={() => void report()}><Images size={14} />{t('deformity.report')}</button>
    </footer>
  </section>;
}

/** Thrown when the pane or the plan changed while the report's pictures were drawn. */
const REPORT_CHANGED = new Error('The film or the plan changed while the report was drawn.');

function hasViolation(candidate: StrategyCandidate, code: GuardCode): boolean {
  return candidate.violations.some(v => v.code === code);
}

/** Formats Monte Carlo outcome shares descending (e.g. "67% Single tibial (HTO) · 21% Double-level (DFO + HTO) (n=200)"). */
function stabilitySummary(stability: DecisionStability, t: Translator): string {
  const outcomeLabel = (outcome: DecisionOutcome) => (
    outcome === 'aligned' ? t('deformity.autoplan.outcome.aligned')
    : outcome === 'at_target' ? t('deformity.autoplan.outcome.atTarget')
      : outcome === 'no_strategy_within_limits' ? t('deformity.autoplan.outcome.noLimits')
        : t(`deformity.autoplan.strategy.${outcome}` as MessageKey)
  );
  const parts = (Object.entries(stability.outcomeShares) as Array<[DecisionOutcome, number]>)
    .filter(([, share]) => share >= 0.005)
    .sort((a, b) => b[1] - a[1])
    .map(([outcome, share]) => t('deformity.autoplan.stabilityShare', { pct: Math.round(share * 100), label: outcomeLabel(outcome) }));
  return `${parts.join(' · ')} (n=${stability.samples})`;
}

/** Standing knee joint-line obliquity formatted with slope direction (positive = lateral slope). */
function jloText(value: number | null, t: Translator): string {
  if (value === null) return '–';
  if (Math.abs(value) < 0.05) return '0.0°';
  return t(value >= 0 ? 'deformity.jloSlopeLat' : 'deformity.jloSlopeMed', { angle: Math.abs(value).toFixed(1) });
}

function coraText(view: PlanView, bone: 'femur' | 'tibia', t: Translator): string {
  const cora = view.cora[bone], leg = view.leg;
  // No CORA: say what the plan lacks, and that the axes are parallel only when nothing is missing.
  if (!cora) return missingText(coraNeeds(leg, view.lateral, bone), t) || t('deformity.cora.none');
  // Under 1.5° the axes' angle is within the joints' normal variation (normals.ts).
  if (cora.magnitude < 1.5) return t('deformity.cora.small', { angle: cora.magnitude.toFixed(1) });
  const length = bone === 'femur' ? leg.values.femurLength.value : leg.values.tibiaLength.value;
  if (length === null) return t('deformity.needsLandmarks');
  if (!(cora.level >= 0 && cora.level <= 1)) return t('deformity.cora.outside', { angle: cora.magnitude.toFixed(1) });
  return t(bone === 'femur' ? 'deformity.cora.belowHip' : 'deformity.cora.belowKnee', { angle: cora.magnitude.toFixed(1), distance: (cora.level * length).toFixed(0), unit: leg.unit });
}

function poseAngleText(degrees: number, t: Translator): string {
  if (Math.abs(degrees) < 0.05) return t('deformity.pose.neutral');
  return t(degrees >= 0 ? 'deformity.pose.external' : 'deformity.pose.internal', { angle: Math.abs(degrees).toFixed(1) });
}

function poseGaugePct(degrees: number): number {
  const clamped = Math.max(-25, Math.min(25, degrees));
  return ((clamped + 25) / 50) * 100;
}

function PoseV3Card({ pose, t }: { pose: KneePoseV3; t: Translator }) {
  const pinPct = poseGaugePct(pose.yawCabinDeg);
  const lowPct = poseGaugePct(pose.yawCabinDeg - pose.bandDeg);
  const highPct = poseGaugePct(pose.yawCabinDeg + pose.bandDeg);
  const geometryLabel = pose.geometryKind === 'eos'
    ? t('deformity.pose.geometryEos', { distance: Math.round(pose.sourceDistanceMm) })
    : pose.assumedSid
      ? t('deformity.pose.geometryAssumed', { distance: Math.round(pose.sourceDistanceMm), spread: pose.halfSpreadDeg.toFixed(1) })
      : t('deformity.pose.geometrySid', { distance: Math.round(pose.sourceDistanceMm) });
  return <>
    <h3>{t('deformity.pose.title')}</h3>
    <div className="deformity-pose" data-testid="deformity-pose"
      data-yaw-cabin={pose.yawCabinDeg.toFixed(2)} data-yaw-ray={pose.yawRayDeg.toFixed(2)}>
      <div className="deformity-pose-head">
        <div>
          <div className="deformity-pose-value">
            <span>{poseAngleText(pose.yawCabinDeg, t)}</span>
            <span className="deformity-pose-band">{t('deformity.pose.band', { band: pose.bandDeg.toFixed(1) })}</span>
          </div>
          <span className="deformity-pose-sub">{t('deformity.pose.cabin')}</span>
        </div>
      </div>
      <div className="deformity-pose-gauge" aria-hidden="true">
        <div className="deformity-pose-track">
          <div className="deformity-pose-zero" />
          <div className="deformity-pose-range" style={{ left: `${lowPct}%`, width: `${Math.max(1, highPct - lowPct)}%` }} />
          <div className="deformity-pose-pin" style={{ left: `${pinPct}%` }} />
        </div>
        <div className="deformity-pose-scale">
          <span>{t('deformity.pose.gaugeLeft')}</span>
          <span>{t('deformity.pose.gaugeZero')}</span>
          <span>{t('deformity.pose.gaugeRight')}</span>
        </div>
      </div>
      <dl className="deformity-pose-meta">
        <div>
          <dt>{t('deformity.pose.ray')}</dt>
          <dd>{poseAngleText(pose.yawRayDeg, t)}</dd>
        </div>
        <div title={t('deformity.pose.beamNote')}>
          <dt>{t('deformity.pose.obliquity')}</dt>
          <dd>{`${pose.obliquityDeg >= 0 ? '+' : '−'}${Math.abs(pose.obliquityDeg).toFixed(1)}°`} <span className="deformity-pose-sub">· {geometryLabel}</span></dd>
        </div>
      </dl>
      <p className="deformity-note deformity-research-note" role="note" data-testid="deformity-pose-disclosure">
        {t('deformity.pose.disclosure')}
      </p>
      <p className="deformity-note deformity-research-note">
        {t('deformity.pose.beamNote')}
      </p>
    </div>
  </>;
}

export default DeformityPanel;
