// Pure per-side draft state and placement guard for Ortho 3D CT alignment: keeps landmarks, sphere-fit samples,
// active armed target, and undo history strictly isolated between Right and Left limbs (#3), and prevents raw 3D
// bone-surface clicks from placing internal volumetric centres like the femoral head centre (#6).
import type { Vec3 } from '../../model';
import {
  fitSphere3D, landmarksForWorkflow, ORTHO3D_LANDMARK_SPECS,
  type Ortho3dLandmarkKey, type Ortho3dLandmarks, type Ortho3dLandmarkSpec, type Ortho3dSide, type Ortho3dWorkflow,
} from '../../imaging/surgical/ortho3d';

export interface Ortho3dSnapshot {
  readonly landmarks: Ortho3dLandmarks;
  readonly sphereSamples: readonly Vec3[];
}

export interface Ortho3dSideDraft {
  readonly landmarks: Ortho3dLandmarks;
  readonly armed: Ortho3dLandmarkKey | null;
  readonly sphereMode: boolean;
  readonly sphereSamples: readonly Vec3[];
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

export function createEmptySideDraft(workflow: Ortho3dWorkflow = 'all'): Ortho3dSideDraft {
  return {
    landmarks: {},
    armed: nextUnplacedLandmark(workflow, {}),
    sphereMode: false,
    sphereSamples: [],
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
  return [...draft.history.slice(-39), { landmarks: draft.landmarks, sphereSamples: draft.sphereSamples }];
}

export type PlacePointOutcome =
  | { readonly accepted: true; readonly draft: Ortho3dSideDraft }
  | { readonly accepted: false; readonly reason: 'no-target' | 'internal-landmark'; readonly landmark?: Ortho3dLandmarkKey };

/** Places a point on one limb's draft, enforcing surface vs internal landmark rules. */
export function applyOrtho3dPoint(
  draft: Ortho3dSideDraft,
  workflow: Ortho3dWorkflow,
  point: Vec3,
  source: Ortho3dPlaceSource,
): PlacePointOutcome {
  if (draft.sphereMode) {
    const nextSamples = [...draft.sphereSamples, point];
    const fit = fitSphere3D(nextSamples);
    const nextLandmarks = fit ? { ...draft.landmarks, hipCentre: fit.center } : draft.landmarks;
    return {
      accepted: true,
      draft: {
        ...draft,
        landmarks: nextLandmarks,
        sphereSamples: nextSamples,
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
  return {
    accepted: true,
    draft: {
      ...draft,
      landmarks: nextLandmarks,
      armed: nextUnplacedLandmark(workflow, nextLandmarks, draft.armed),
      history: pushSnapshot(draft),
    },
  };
}

export function applyOrtho3dDragCommit(
  draft: Ortho3dSideDraft,
  key: Ortho3dLandmarkKey,
  position: Vec3,
): Ortho3dSideDraft {
  return {
    ...draft,
    landmarks: { ...draft.landmarks, [key]: position },
    history: pushSnapshot(draft),
  };
}

export function applyOrtho3dClearLandmark(draft: Ortho3dSideDraft, key: Ortho3dLandmarkKey): Ortho3dSideDraft {
  if (!draft.landmarks[key]) return draft;
  const next: Ortho3dLandmarks = { ...draft.landmarks };
  delete next[key];
  return {
    ...draft,
    landmarks: next,
    armed: key,
    history: pushSnapshot(draft),
  };
}

export function applyOrtho3dUndo(draft: Ortho3dSideDraft): Ortho3dSideDraft {
  const prev = draft.history.at(-1);
  if (!prev) return draft;
  return {
    ...draft,
    landmarks: prev.landmarks,
    sphereSamples: [...prev.sphereSamples],
    history: draft.history.slice(0, -1),
  };
}

export function applyOrtho3dReset(draft: Ortho3dSideDraft, workflow: Ortho3dWorkflow): Ortho3dSideDraft {
  if (!Object.keys(draft.landmarks).length && !draft.sphereSamples.length) return draft;
  return {
    landmarks: {},
    armed: nextUnplacedLandmark(workflow, {}),
    sphereMode: false,
    sphereSamples: [],
    history: pushSnapshot(draft),
  };
}
