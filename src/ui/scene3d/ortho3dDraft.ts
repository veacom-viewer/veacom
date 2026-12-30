// Pure per-side draft state and placement guard for Ortho 3D CT alignment: keeps landmarks, sphere-fit samples,
// active armed target, and undo history strictly isolated between Right and Left limbs, blocks raw 3D surface picks
// from placing internal centres, rejects poorly constrained sphere fits, and reconciles targets across workflows.
import type { Vec3 } from '../../model';
import {
  fitSphere3D, landmarksForWorkflow, ORTHO3D_LANDMARK_SPECS,
  type Ortho3dLandmarkKey, type Ortho3dLandmarks, type Ortho3dLandmarkSpec, type Ortho3dSide, type Ortho3dWorkflow,
  type SphereFitResult,
} from '../../imaging/surgical/ortho3d';
export { isSurfacePickedPoint, markSurfacePickedPoint } from './crosshairOrigin';

export interface Ortho3dSnapshot {
  readonly landmarks: Ortho3dLandmarks;
  readonly armed: Ortho3dLandmarkKey | null;
  readonly sphereMode: boolean;
  readonly sphereSamples: readonly Vec3[];
  readonly hipFromSphere: boolean;
  readonly suggested: readonly Ortho3dLandmarkKey[];
}

export interface Ortho3dSideDraft {
  readonly landmarks: Ortho3dLandmarks;
  readonly armed: Ortho3dLandmarkKey | null;
  readonly sphereMode: boolean;
  readonly sphereSamples: readonly Vec3[];
  /** True when `landmarks.hipCentre` came from the current sphere fit rather than manual placement. */
  readonly hipFromSphere: boolean;
  /** Landmarks placed automatically that the user has not moved or placed again. */
  readonly suggested: readonly Ortho3dLandmarkKey[];
  readonly history: readonly Ortho3dSnapshot[];
}

export type Ortho3dDrafts = Record<Ortho3dSide, Ortho3dSideDraft>;
export type Ortho3dPlaceSource = 'surface-3d' | 'crosshair-2d';

const SPEC_BY_ID = new Map<Ortho3dLandmarkKey, Ortho3dLandmarkSpec>(
  ORTHO3D_LANDMARK_SPECS.map(spec => [spec.id, spec]),
);

export function landmarkSpecOf(key: Ortho3dLandmarkKey): Ortho3dLandmarkSpec {
  const spec = SPEC_BY_ID.get(key);
  if (!spec) throw new Error(`Unknown Ortho 3D landmark: ${key}`);
  return spec;
}

/** Whether the active workflow exposes the femoral head sphere-fit tool. */
export function workflowSupportsSphere(workflow: Ortho3dWorkflow): boolean {
  return workflow === 'all' || workflow === 'rotation' || workflow === 'coronal';
}

/** True when a 3D bone-surface pick is clinically valid for the active draft state. */
export function allowsSurface3dPlacement(draft: Ortho3dSideDraft): boolean {
  if (draft.sphereMode) return true;
  if (!draft.armed) return false;
  return landmarkSpecOf(draft.armed).surfaceSnap;
}

export function nextUnplacedLandmark(
  workflow: Ortho3dWorkflow,
  lm: Ortho3dLandmarks,
  after?: Ortho3dLandmarkKey,
): Ortho3dLandmarkKey | null {
  const list = landmarksForWorkflow(workflow);
  const start = after ? Math.max(0, list.findIndex(item => item.id === after) + 1) : 0;
  for (let i = start; i < list.length; i++) {
    if (!lm[list[i].id]) return list[i].id;
  }
  for (let i = 0; i < start; i++) {
    if (!lm[list[i].id]) return list[i].id;
  }
  return null;
}

/** Ensures armed landmark and sphereMode stay visible and valid inside the currently active workflow tab. */
export function reconcileDraftForWorkflow(draft: Ortho3dSideDraft, workflow: Ortho3dWorkflow): Ortho3dSideDraft {
  const visibleIds = new Set(landmarksForWorkflow(workflow).map(item => item.id));
  const nextSphereMode = workflowSupportsSphere(workflow) ? draft.sphereMode : false;
  const nextArmed = draft.armed && visibleIds.has(draft.armed)
    ? draft.armed
    : nextUnplacedLandmark(workflow, draft.landmarks);
  if (nextSphereMode === draft.sphereMode && nextArmed === draft.armed) return draft;
  return { ...draft, sphereMode: nextSphereMode, armed: nextArmed };
}

export function createEmptySideDraft(workflow: Ortho3dWorkflow = 'all'): Ortho3dSideDraft {
  return {
    landmarks: {},
    armed: nextUnplacedLandmark(workflow, {}),
    sphereMode: false,
    sphereSamples: [],
    hipFromSphere: false,
    suggested: [],
    history: [],
  };
}

export function createInitialOrtho3dDrafts(workflow: Ortho3dWorkflow = 'all'): Ortho3dDrafts {
  return {
    R: createEmptySideDraft(workflow),
    L: createEmptySideDraft(workflow),
  };
}

function pushSnapshot(draft: Ortho3dSideDraft): readonly Ortho3dSnapshot[] {
  return [
    ...draft.history.slice(-39),
    {
      landmarks: draft.landmarks,
      armed: draft.armed,
      sphereMode: draft.sphereMode,
      sphereSamples: draft.sphereSamples,
      hipFromSphere: draft.hipFromSphere,
      suggested: draft.suggested,
    },
  ];
}

const without = (keys: readonly Ortho3dLandmarkKey[], key: Ortho3dLandmarkKey) => keys.filter(k => k !== key);

/** Fills the landmarks that are still empty. A point the user has placed is never replaced. */
export function applyOrtho3dSuggestions(draft: Ortho3dSideDraft, workflow: Ortho3dWorkflow, points: Ortho3dLandmarks): Ortho3dSideDraft {
  const added = ORTHO3D_LANDMARK_SPECS.map(spec => spec.id).filter(id => points[id] && !draft.landmarks[id]);
  if (!added.length) return draft;
  const landmarks: Ortho3dLandmarks = { ...draft.landmarks };
  for (const id of added) landmarks[id] = points[id];
  return {
    ...draft,
    landmarks,
    armed: draft.armed && !landmarks[draft.armed] ? draft.armed : nextUnplacedLandmark(workflow, landmarks),
    suggested: [...draft.suggested, ...added],
    history: pushSnapshot(draft),
  };
}

export type SphereFitAssessment =
  | { readonly status: 'none' | 'need-more' | 'underconstrained'; readonly fit: null }
  | { readonly status: 'fitted'; readonly fit: SphereFitResult };

/** Classifies sphere samples so UI distinguishes < 4 points from nearly coplanar / ill-conditioned sets. */
export function assessOrtho3dSphere(samples: readonly Vec3[]): SphereFitAssessment {
  if (samples.length === 0) return { status: 'none', fit: null };
  if (samples.length < 4) return { status: 'need-more', fit: null };
  const fit = fitSphere3D(samples);
  if (!fit) return { status: 'underconstrained', fit: null };
  return { status: 'fitted', fit };
}

export type PlacePointOutcome =
  | { readonly accepted: true; readonly draft: Ortho3dSideDraft; readonly sphereUnderconstrained?: boolean }
  | { readonly accepted: false; readonly reason: 'no-target' | 'internal-landmark'; readonly landmark?: Ortho3dLandmarkKey };

/** Places a point on one limb's draft, enforcing surface vs internal landmark rules and sphere conditioning. */
export function applyOrtho3dPoint(
  draft: Ortho3dSideDraft,
  workflow: Ortho3dWorkflow,
  point: Vec3,
  source: Ortho3dPlaceSource,
): PlacePointOutcome {
  if (draft.sphereMode) {
    const nextSamples = [...draft.sphereSamples, point];
    const assessed = assessOrtho3dSphere(nextSamples);
    let nextLandmarks = draft.landmarks;
    let nextHipFromSphere = draft.hipFromSphere;
    if (assessed.status === 'fitted') {
      nextLandmarks = { ...draft.landmarks, hipCentre: assessed.fit.center };
      nextHipFromSphere = true;
    } else if (draft.hipFromSphere) {
      // Invalidate a sphere-derived hipCentre when refitting fails, while preserving any separately placed manual centre.
      const copy: Ortho3dLandmarks = { ...draft.landmarks };
      delete copy.hipCentre;
      nextLandmarks = copy;
      nextHipFromSphere = false;
    }
    return {
      accepted: true,
      sphereUnderconstrained: assessed.status === 'underconstrained',
      draft: {
        ...draft,
        landmarks: nextLandmarks,
        sphereSamples: nextSamples,
        hipFromSphere: nextHipFromSphere,
        suggested: nextLandmarks === draft.landmarks ? draft.suggested : without(draft.suggested, 'hipCentre'),
        history: pushSnapshot(draft),
      },
    };
  }
  if (!draft.armed) return { accepted: false, reason: 'no-target' };
  const spec = landmarkSpecOf(draft.armed);
  if (source === 'surface-3d' && !spec.surfaceSnap) {
    return { accepted: false, reason: 'internal-landmark', landmark: draft.armed };
  }
  const nextLandmarks: Ortho3dLandmarks = { ...draft.landmarks, [draft.armed]: point };
  // Manual placement of hipCentre supersedes any previous sphere fit.
  const clearSphere = draft.armed === 'hipCentre';
  return {
    accepted: true,
    draft: {
      ...draft,
      landmarks: nextLandmarks,
      armed: nextUnplacedLandmark(workflow, nextLandmarks, draft.armed),
      sphereMode: clearSphere ? false : draft.sphereMode,
      sphereSamples: clearSphere ? [] : draft.sphereSamples,
      hipFromSphere: clearSphere ? false : draft.hipFromSphere,
      suggested: without(draft.suggested, draft.armed),
      history: pushSnapshot(draft),
    },
  };
}

export function applyOrtho3dDragCommit(
  draft: Ortho3dSideDraft,
  key: Ortho3dLandmarkKey,
  position: Vec3,
): Ortho3dSideDraft {
  // Manually dragging hipCentre supersedes the previous sphere fit so the wireframe never contradicts the centre.
  const clearSphere = key === 'hipCentre';
  return {
    ...draft,
    landmarks: { ...draft.landmarks, [key]: position },
    sphereMode: clearSphere ? false : draft.sphereMode,
    sphereSamples: clearSphere ? [] : draft.sphereSamples,
    hipFromSphere: clearSphere ? false : draft.hipFromSphere,
    suggested: without(draft.suggested, key),
    history: pushSnapshot(draft),
  };
}

export function applyOrtho3dClearLandmark(draft: Ortho3dSideDraft, key: Ortho3dLandmarkKey): Ortho3dSideDraft {
  if (!draft.landmarks[key]) return draft;
  const next: Ortho3dLandmarks = { ...draft.landmarks };
  delete next[key];
  const clearSphere = key === 'hipCentre';
  return {
    ...draft,
    landmarks: next,
    armed: key,
    sphereMode: clearSphere ? false : draft.sphereMode,
    sphereSamples: clearSphere ? [] : draft.sphereSamples,
    hipFromSphere: clearSphere ? false : draft.hipFromSphere,
    suggested: without(draft.suggested, key),
    history: pushSnapshot(draft),
  };
}

/** Clears sphere-fit samples; removes a sphere-derived hipCentre while preserving any separately placed manual centre. */
export function applyOrtho3dClearSphere(draft: Ortho3dSideDraft): Ortho3dSideDraft {
  if (!draft.sphereSamples.length) return draft;
  let nextLandmarks = draft.landmarks;
  if (draft.hipFromSphere && draft.landmarks.hipCentre) {
    const copy: Ortho3dLandmarks = { ...draft.landmarks };
    delete copy.hipCentre;
    nextLandmarks = copy;
  }
  return {
    ...draft,
    landmarks: nextLandmarks,
    sphereSamples: [],
    hipFromSphere: false,
    history: pushSnapshot(draft),
  };
}

export function applyOrtho3dUndo(draft: Ortho3dSideDraft, workflow: Ortho3dWorkflow = 'all'): Ortho3dSideDraft {
  const prev = draft.history.at(-1);
  if (!prev) return draft;
  return reconcileDraftForWorkflow({
    landmarks: prev.landmarks,
    armed: prev.armed,
    sphereMode: prev.sphereMode,
    sphereSamples: [...prev.sphereSamples],
    hipFromSphere: prev.hipFromSphere,
    suggested: prev.suggested,
    history: draft.history.slice(0, -1),
  }, workflow);
}

export function applyOrtho3dReset(draft: Ortho3dSideDraft, workflow: Ortho3dWorkflow): Ortho3dSideDraft {
  if (!Object.keys(draft.landmarks).length && !draft.sphereSamples.length) return draft;
  return {
    landmarks: {},
    armed: nextUnplacedLandmark(workflow, {}),
    sphereMode: false,
    sphereSamples: [],
    hipFromSphere: false,
    suggested: [],
    history: pushSnapshot(draft),
  };
}
