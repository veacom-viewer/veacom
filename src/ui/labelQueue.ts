// Labelling a folder of long-leg films one after another (docs/deformity-planning.md, "Labelling a folder"): the folder's
// films and the state of the plan beside each, the film shown, and the run's settings. Kept outside the deformity panel,
// which closes while a film is replaced by the next. The files are the platform's (window.veacom.labelFolder): main
// on the desktop, src/web/labelFolder.ts in the browser. A plan is written only by Save and next.
import { useSyncExternalStore } from 'react';
import type { LabelFilm, LabelFolder } from '../model';
import type { Side } from '../imaging/deformity/measure';
import { isPlanVersion, PLAN_SCHEMA, type PlanTiming } from './deformityFile';

/** Idle intervals longer than 60 s between activity events are not counted towards a film's active seconds. */
export const ACTIVE_GAP_LIMIT_MS = 60_000;

/** A film's plan file: none, saved, saved with a suggestion or Auto-plan shown, saved with no
 * landmark, or one that cannot be read as a plan of this version. */
export type PlanState = 'none' | 'saved' | 'shown' | 'empty' | 'unreadable';

export function planState(film: LabelFilm): PlanState {
  if (film.unreadable) return 'unreadable';
  if (film.plan === null) return 'none';
  let value: unknown;
  try { value = JSON.parse(film.plan); } catch { return 'unreadable'; }
  if (!isObject(value) || value.schema !== PLAN_SCHEMA || !isPlanVersion(value.version) || !Array.isArray(value.plans)) return 'unreadable';
  const plans = (value.plans as unknown[]).filter(isObject);
  const labels = plans.flatMap(plan => Array.isArray(plan.landmarks) ? plan.landmarks as unknown[] : []);
  if (!labels.length) return 'empty';
  const cuts = plans.flatMap(plan => Array.isArray(plan.osteotomies) ? plan.osteotomies as unknown[] : isObject(plan.osteotomy) ? [plan.osteotomy] : []);
  const shown = labels.some(label => isObject(label) && label.suggestionShown === true)
    || cuts.some(cut => isObject(cut) && cut.autoPlanShown === true);
  return shown ? 'shown' : 'saved';
}
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

interface FilmTiming {
  openedAt: string;
  activeMs: number;
  lastActivityMs: number | null;
}

export interface QueueState {
  folder: LabelFolder | null;
  /** The film shown, and its series once imported: a plan is saved only for these. */
  index: number;
  seriesIds: string[];
  /** The film whose plan file has been put on it (or that had none to put); `refused`: the file did not open, and why. */
  loaded: { index: number; refused?: string } | null;
  /** Films whose plan file stays refused for the rest of the run, and why (one planned while its file was read). */
  held: Readonly<Record<number, string>>;
  /** Each series opened in the run, by the film it opened for: a later film that opens into one shares it. */
  seen: Readonly<Record<string, number>>;
  /** Films whose plan file has been put on them (or found none) in this run: on a later visit the film keeps what the
   * reader has made of it since, and its file is only checked. */
  visited: Readonly<Record<number, true>>;
  /** A film is being opened or its plan written: the queue's buttons wait. */
  busy: boolean;
  /** What the queue is waiting on while `busy`, when it is not opening a film. */
  busyLabel: string | null;
  /** Suggestions, Auto-plan and Place at CORA may be used on this run; off, the reader labels unaided. */
  suggestions: boolean;
  /** The legs a film gets a plan for when it has none. */
  sides: Side[];
  status: string | null;
}

const EMPTY: QueueState = { folder: null, index: 0, seriesIds: [], loaded: null, held: {}, seen: {}, visited: {}, busy: false, busyLabel: null, suggestions: true, sides: ['R', 'L'], status: null };
let state = EMPTY;
const listeners = new Set<() => void>();
// Kept outside React state so high-frequency pointer and key events never trigger re-renders.
const timings = new Map<number, FilmTiming>();
function set(patch: Partial<QueueState>) { state = { ...state, ...patch }; for (const listener of [...listeners]) listener(); }
function pauseAllTimings() { for (const entry of timings.values()) entry.lastActivityMs = null; }
function advanceEntry(entry: FilmTiming, nowMs: number) {
  if (entry.lastActivityMs !== null) {
    const delta = nowMs - entry.lastActivityMs;
    if (delta > 0 && delta <= ACTIVE_GAP_LIMIT_MS) entry.activeMs += delta;
    if (delta >= 0) entry.lastActivityMs = nowMs;
  } else {
    entry.lastActivityMs = nowMs;
  }
}

export const labelQueue = {
  get: () => state,
  subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  /** A folder chosen: its films, none shown yet. The settings carry over from the last run. */
  start(folder: LabelFolder) { timings.clear(); set({ folder, index: 0, seriesIds: [], loaded: null, held: {}, seen: {}, visited: {}, busy: false, busyLabel: null, status: null }); },
  stop() { timings.clear(); set({ ...EMPTY, suggestions: state.suggestions, sides: state.sides }); },
  /** Waits (true) while a film opens or a plan is written; refused (false) when the queue already waits. */
  begin(busyLabel: string | null = null): boolean { if (state.busy || !state.folder) return false; pauseAllTimings(); set({ busy: true, busyLabel }); return true; },
  /** Done waiting, with what the reader should read, or keeping what is shown. */
  end(status?: string | null) { set({ busy: false, busyLabel: null, ...(status === undefined ? {} : { status }) }); },
  say(status: string | null) { set({ status }); },
  shown(index: number, seriesIds: string[]) { pauseAllTimings(); set({ index, seriesIds, loaded: null, seen: { ...state.seen, ...Object.fromEntries(seriesIds.map(id => [id, index])) } }); },
  /** Whether any of these series was opened for another film of the run. */
  shares: (index: number, seriesIds: readonly string[]) => seriesIds.some(id => Object.hasOwn(state.seen, id) && state.seen[id] !== index),
  loaded(index: number, refused?: string, priorTiming?: { openedAt?: string; activeSeconds?: number }, nowMs = Date.now()) {
    if (index !== state.index) return;
    if (!refused) {
      pauseAllTimings();
      const existing = timings.get(index);
      if (existing) {
        existing.lastActivityMs = nowMs;
      } else {
        timings.set(index, {
          openedAt: priorTiming?.openedAt ?? new Date(nowMs).toISOString(),
          activeMs: priorTiming?.activeSeconds !== undefined ? Math.round(priorTiming.activeSeconds * 1000) : 0,
          lastActivityMs: nowMs,
        });
      }
    }
    set({ loaded: { index, ...(refused ? { refused } : {}) }, ...(refused ? {} : { visited: { ...state.visited, [index]: true as const } }) });
  },
  /** Records a pointer or key event on the pane or panel for the active film. */
  recordActivity(nowMs = Date.now()) {
    if (!state.folder || state.busy || state.loaded?.index !== state.index || state.loaded.refused) return;
    const entry = timings.get(state.index);
    if (entry) advanceEntry(entry, nowMs);
  },
  /** Pauses active-time counting (for example, while the document is hidden). */
  pauseTiming() { pauseAllTimings(); },
  /** Resumes active-time counting on `index` after staying on the film (e.g. a failed save). */
  resumeTiming(index: number, nowMs = Date.now()) {
    if (!state.folder || state.busy || state.index !== index || state.loaded?.index !== index || state.loaded.refused) return;
    const entry = timings.get(index);
    if (entry && entry.lastActivityMs === null) entry.lastActivityMs = nowMs;
  },
  /** Returns `{ openedAt, activeSeconds }` for `index` to write into its plan file, flushing any final bounded interval. */
  timingFor(index: number, nowMs = Date.now()): PlanTiming | undefined {
    const entry = timings.get(index);
    if (!entry) return undefined;
    if (entry.lastActivityMs !== null) advanceEntry(entry, nowMs);
    return { openedAt: entry.openedAt, activeSeconds: Math.round(entry.activeMs / 100) / 10 };
  },
  /** A film's plan file refused for the rest of the run. */
  hold(index: number, reason: string) { set({ held: { ...state.held, [index]: reason } }); this.loaded(index, reason); },
  /** A plan written for a film: the list shows its new state. */
  saved(index: number, text: string) {
    if (!state.folder) return;
    set({ folder: { ...state.folder, films: state.folder.films.map((film, i) => i === index ? { name: film.name, plan: text } : film) } });
  },
  setSuggestions(suggestions: boolean) { set({ suggestions }); },
  setSides(sides: Side[]) { if (sides.length) set({ sides }); },
};

export function useLabelQueue(): QueueState {
  return useSyncExternalStore(labelQueue.subscribe, labelQueue.get, labelQueue.get);
}

/** The legs a film shows: the one its laterality names, else both. */
export const filmSides = (laterality: string | undefined): Side[] => laterality === 'R' ? ['R'] : laterality === 'L' ? ['L'] : ['R', 'L'];

/** The legs to plan on a film that has no plan yet: the run's, among those the film shows, or the film's when it
 * shows none of the run's. A film is never given a leg it does not show. */
export function sidesFor(run: readonly Side[], laterality: string | undefined): Side[] {
  const shows = filmSides(laterality), both = run.filter(side => shows.includes(side));
  return both.length ? both : shows;
}
