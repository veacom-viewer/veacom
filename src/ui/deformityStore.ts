// The deformity plans of the films open in the viewer, kept in memory while it is open: nothing is written to disk
// unless the reader saves a plan (docs/deformity-planning.md, "Saving"). The planning panel and the panes read the
// same store. Each change the reader makes is one step of the viewer's own Undo: the store asks App to remember the
// state before it, and App's Undo puts a remembered state back (App.tsx, `remember` and `undo`).
import { useSyncExternalStore } from 'react';
import { usage } from '../usage/tracker';
import type { TibialCortexSnap } from '../imaging/deformity/cortexSnap';
import type { LandmarkName } from '../imaging/deformity/landmarks';
import type { KneeCentreConvention, Landmarks, Side } from '../imaging/deformity/measure';
import type { Osteotomy } from '../imaging/deformity/osteotomy';
import type { Point } from '../imaging/deformity/plane';
import type { KneePoseV3 } from '../imaging/deformity/poseV3';
import type { Series } from '../model';
import { filmKey } from '../imaging/radiograph';

/** How a point came to be: placed by the reader, a model's suggestion the reader accepted, or either moved after. */
export type Provenance = 'placed' | 'accepted' | 'moved';
/** The landmark model a suggestion came from: its name and the SHA-256 of its two graphs (docs/landmark-model.md). */
export interface ModelRef { model: string; sha256: { stageA: string; stageB: string } }

/** Where a landmark's points came from, beyond each point's provenance (LegPlan.origin). */
interface LandmarkOrigin { shown?: true; model?: ModelRef; unchecked?: true; construction?: 'hipCentreRing' }

/** One plan of one leg: its landmarks with how each point came to be, and planned osteotomies (single or multi-level). */
export interface LegPlan {
  id: string; name: string; side: Side;
  points: Landmarks;
  provenance: Partial<Record<LandmarkName, Provenance[]>>;
  /** Planned osteotomies on this leg (single-level, double-level DFO + HTO, or bifocal). */
  osteotomies: Osteotomy[];
  /** Index of the selected osteotomy in `osteotomies` when editing controls. */
  activeCut?: number;
  /** The model's suggestions the reader has not accepted or moved yet: drawn apart from the landmarks and never measured.
   * `unchecked`: the suggested landmarks whose model channels have no check on real films (suggest.ts UNCHECKED). */
  suggested?: { model: ModelRef; points: Landmarks; unchecked?: LandmarkName[]; sigmaMm?: Partial<Record<LandmarkName, readonly [number, number]>> };
  /** Accepted model per-landmark 1-sigma uncertainty (σ_x, σ_y) in mm (Stage B v3 RLE); cleared when manually placed/moved. */
  sigmaMm?: Partial<Record<LandmarkName, readonly [number, number]>>;
  /** Knee axial-rotation estimate from Pose v3 (ray frame + cabin frame) for this leg, when suggested. */
  pose?: KneePoseV3;
  /** Film-snapped tibial cut cortices from the suggestion worker; cleared if plateau or ankle landmarks are edited manually. */
  tibialCortices?: TibialCortexSnap;
  /** Selected knee-centre convention for this plan (defaults to `'two_point'`). */
  kneeCentreConvention?: KneeCentreConvention;
  /** Per landmark: a suggestion of it has been on screen (`shown`), the model its points came from while the reader
   * keeps the points a suggestion gave (`model`), whether that model's channel was unchecked on real films
   * (`unchecked`), and how the model made them (`construction`: the femoral head's ring around the model's hip centre).
   * The plan file's suggestionShown, confidence and construction. */
  origin?: Partial<Record<LandmarkName, LandmarkOrigin>>;
  /** Whether Auto-plan has been shown on screen for this leg (or loaded as shown from a plan file); survives Undo. */
  autoPlanShown?: true;
}

/** A ball or ruler on the film, as the reader marked it: the ball's edge points, or the ruler's two marks. Whether it
 * calibrates the film is the film's own state (App's film calibrations, radiograph.ts withFilmCalibrations), not the
 * plan's: Undo of a plan step never changes a calibration. */
export interface Marker { method: 'ball' | 'ruler'; points: Point[]; knownMm: number; depthConfirmed: boolean }

export interface FilmPlans {
  /** The pane's film: the series and its frame (the index when the plans were made), with the frame's SOP Instance UID
   * and frame number, which the plans are kept by (filmKey) and a saved plan is matched by (as a hash). */
  seriesId: string; frame: number; sopInstanceUid: string; frameNumber: number;
  plans: LegPlan[]; active: string;
  /** The reader's answer when the film has no Patient Orientation: which side of the image the patient's right is on. */
  patientRight?: 'left' | 'right';
  marker: Marker | null;
}

/** What a click or drag on the film places next, on which film (`filmKey`). A cut takes two clicks: the cortex that
 * opens or closes, then the hinge's. A lasso traces a bone-hugging fragment polygon for one cut. */
export type Placing = { film: string } & (
  | { kind: 'landmark'; name: LandmarkName }
  | { kind: 'ball' }
  | { kind: 'ruler' }
  | { kind: 'cut'; bone: 'femur' | 'tibia'; first?: Point }
  | { kind: 'lasso'; cutIndex: number }
);

export interface DeformityState {
  open: boolean;
  films: Readonly<Record<string, FilmPlans | undefined>>;
  placing: Placing | null;
  /** The simulated fragments are shown moved (otherwise the plan shows the film as it is). */
  simulate: boolean;
  /** Whether the active cut's polygon vertices and edges are shown for live editing even while simulating. */
  editCutout: boolean;
  /** Whether calibrated planning guides (wedge mm scale & shaft axes) are drawn over the radiograph. */
  showGuides: boolean;
  /** A placed landmark is being dragged: the auto-plan leaves out its slow stability sampling until it is let go. */
  movingLandmark: boolean;
  /** Chosen auto-plan target WBL percentage per plan id (shared between panel controls and on-film marker). */
  targetWblByPlan: Readonly<Record<string, number>>;
}

export { filmKey };
export interface FilmSelection { seriesId: string; key: string }

let state: DeformityState = {
  open: false, films: {}, placing: null, simulate: true, editCutout: false, showGuides: false, movingLandmark: false, targetWblByPlan: {},
};
const listeners = new Set<() => void>();
let rememberHook: ((calibration?: FilmSelection) => void) | null = null;
let counter = 0;

function set(next: DeformityState) { state = next; for (const listener of [...listeners]) listener(); }

export const deformity = {
  get: () => state,
  subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  /** App's Undo: called before each change the reader makes. */
  connectUndo(remember: typeof rememberHook) { rememberHook = remember; },
  setOpen(open: boolean) {
    if (state.open !== open) set({ ...state, open, placing: open ? state.placing : null, editCutout: open ? state.editCutout : false });
  },
  setPlacing(placing: Placing | null) { set({ ...state, placing }); },
  setSimulate(simulate: boolean) { set({ ...state, simulate }); },
  setEditCutout(editCutout: boolean) { set({ ...state, editCutout }); },
  setShowGuides(showGuides: boolean) { set({ ...state, showGuides }); },
  setMovingLandmark(movingLandmark: boolean) { if (state.movingLandmark !== movingLandmark) set({ ...state, movingLandmark }); },
  setTargetWbl(planId: string, percent: number) {
    if (state.targetWblByPlan[planId] === percent) return;
    set({ ...state, targetWblByPlan: { ...state.targetWblByPlan, [planId]: percent } });
  },
  /** The film's plans, made with one plan per side the film shows when it has none yet (not an undo step). */
  ensure(series: Pick<Series, 'id' | 'uid' | 'frameMetadata'>, frame: number, sides: Side[]): FilmPlans {
    const key = filmKey(series, frame), existing = state.films[key];
    if (existing) return existing;
    const plans = sides.map(side => newPlan(side)), metadata = series.frameMetadata?.[frame];
    const film: FilmPlans = { seriesId: series.id, frame, sopInstanceUid: metadata?.sopInstanceUid ?? '', frameNumber: metadata?.sourceFrameNumber ?? 1,
      plans, active: plans[0].id, marker: null };
    set({ ...state, films: { ...state.films, [key]: film } });
    return film;
  },
  /** A change by the reader: remembered for Undo first unless `remember` is false (the moves of one drag). */
  change(key: string, update: (film: FilmPlans) => FilmPlans, remember: boolean | 'calibration' = true) {
    const film = state.films[key];
    if (!film) return;
    const next = update(film);
    if (next === film) return;
    if (remember) rememberHook?.(remember === 'calibration' ? { seriesId: film.seriesId, key } : undefined);
    set({ ...state, films: { ...state.films, [key]: next } });
    // The usage timings count that the plan changed, never what changed (telemetry/TELEMETRY.md).
    usage.touch('marks');
  },
  /** Records that Auto-plan was shown on screen for `planId` (not an undo step; survives Undo via keepShown). */
  markAutoPlanShown(key: string, planId: string) {
    const film = state.films[key];
    if (!film) return;
    const plan = film.plans.find(item => item.id === planId);
    if (!plan || plan.autoPlanShown) return;
    set({ ...state, films: { ...state.films, [key]: withPlan(film, { ...plan, autoPlanShown: true }) } });
  },
  /** What Undo keeps: the plans only (the panel and what a click places are not undone). */
  snapshot: () => state.films,
  restore(films: DeformityState['films'] | undefined) { if (films && films !== state.films) set({ ...state, films: keepShown(films, state.films), placing: null, editCutout: false }); },
};

/** The films Undo or Redo puts back, still marked where a suggestion or Auto-plan has been on screen: what the reader
 * saw cannot be undone, so a point or cut placed afterwards still records that it was shown. */
function keepShown(films: DeformityState['films'], now: DeformityState['films']): DeformityState['films'] {
  const entries = Object.entries(films).map(([key, film]) => {
    const current = now[key];
    if (!film || !current) return [key, film] as const;
    const plans = film.plans.map(plan => {
      const nowPlan = current.plans.find(item => item.id === plan.id);
      const seen = Object.entries(nowPlan?.origin ?? {}).filter(([name, origin]) => origin.shown && !plan.origin?.[name as LandmarkName]?.shown);
      const autoPlanShown = !plan.autoPlanShown && nowPlan?.autoPlanShown;
      if (!seen.length && !autoPlanShown) return plan;
      return {
        ...plan,
        ...(seen.length ? { origin: { ...plan.origin, ...Object.fromEntries(seen.map(([name]) => [name, { ...plan.origin?.[name as LandmarkName], shown: true as const }])) } } : {}),
        ...(autoPlanShown ? { autoPlanShown: true as const } : {}),
      };
    });
    return [key, plans.some((plan, index) => plan !== film.plans[index]) ? { ...film, plans } : film] as const;
  });
  return entries.some(([key, film]) => film !== films[key]) ? Object.fromEntries(entries) : films;
}

/** A unique id for a newly added osteotomy cut. */
export function newCutId(): string {
  counter++;
  return `cut-${Date.now().toString(36)}-${counter}`;
}

/** An empty plan. Its name is empty until the reader adds a second plan of the same side (the panel numbers them). */
export function newPlan(side: Side, name = ''): LegPlan {
  counter++;
  return { id: `plan-${Date.now().toString(36)}-${counter}`, name, side, points: {}, provenance: {}, osteotomies: [] };
}

/** The active plan of a film. */
export const activePlan = (film: FilmPlans) => film.plans.find(plan => plan.id === film.active) ?? film.plans[0];

/** Index of the active cut in `plan.osteotomies`, or -1 when there are no cuts. */
export function activeCutIndex(plan: LegPlan): number {
  if (!plan.osteotomies.length) return -1;
  const chosen = plan.activeCut ?? 0;
  return chosen >= 0 && chosen < plan.osteotomies.length ? chosen : 0;
}

/** The plan with one plan replaced. */
export const withPlan = (film: FilmPlans, plan: LegPlan): FilmPlans => ({ ...film, plans: film.plans.map(item => item.id === plan.id ? plan : item) });

export function useDeformity(): DeformityState {
  return useSyncExternalStore(deformity.subscribe, deformity.get, deformity.get);
}
