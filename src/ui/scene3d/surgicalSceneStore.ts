// Reactive store synchronizing 3D surgical primitives (cutting planes, axes, landmarks, IM nails/cylinders,
// bone meshes) from VolumeView / 3D surgical panels into linked 2D MPR viewports, keyed by study/series identity.
import { useSyncExternalStore } from 'react';
import type { Series } from '../../model';
import { frameOf } from '../../imaging/registration';
import type { SurgicalPrimitive3D } from '../../imaging/surgical/mprSlice';

const EMPTY: readonly SurgicalPrimitive3D[] = [];

/** Stable scope key matching linked MPR panes of the same patient and frame of reference (never across patients). */
export function surgicalSceneKey(series: Series): string {
  const frame = frameOf(series);
  return frame ? `frame:${frame}` : `series:${series.id}`;
}

const byScope = new Map<string, Map<string, readonly SurgicalPrimitive3D[]>>();
const flatCache = new Map<string, readonly SurgicalPrimitive3D[]>();
const listeners = new Set<() => void>();

function rebuild(scopeKey: string) {
  const layers = byScope.get(scopeKey);
  if (!layers || !layers.size) {
    byScope.delete(scopeKey);
    flatCache.delete(scopeKey);
  } else {
    const merged: SurgicalPrimitive3D[] = [];
    for (const list of layers.values()) merged.push(...list);
    flatCache.set(scopeKey, merged);
  }
  for (const listener of listeners) listener();
}

export const surgicalScene = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  getPrimitives(scopeKey: string): readonly SurgicalPrimitive3D[] {
    return flatCache.get(scopeKey) ?? EMPTY;
  },
  hasAny(): boolean {
    return flatCache.size > 0;
  },
  setLayerPrimitives(scopeKey: string, layerId: string, primitives: readonly SurgicalPrimitive3D[]): void {
    if (!primitives.length) {
      this.clearLayerPrimitives(scopeKey, layerId);
      return;
    }
    let layers = byScope.get(scopeKey);
    if (!layers) { layers = new Map(); byScope.set(scopeKey, layers); }
    layers.set(layerId, primitives);
    rebuild(scopeKey);
  },
  clearLayerPrimitives(scopeKey: string, layerId: string): void {
    const layers = byScope.get(scopeKey);
    if (!layers?.delete(layerId)) return;
    rebuild(scopeKey);
  },
  clearScope(scopeKey: string): void {
    if (!byScope.delete(scopeKey)) return;
    flatCache.delete(scopeKey);
    for (const listener of listeners) listener();
  },
  clearAll(): void {
    if (!byScope.size) return;
    byScope.clear();
    flatCache.clear();
    for (const listener of listeners) listener();
  },
};

export function useSurgicalPrimitives(scopeKey: string): readonly SurgicalPrimitive3D[] {
  return useSyncExternalStore(
    listener => surgicalScene.subscribe(listener),
    () => surgicalScene.getPrimitives(scopeKey),
  );
}

/** Boolean presence selector so Viewport avoids re-rendering on 60 fps surgical primitive updates. */
export function useHasSurgicalPrimitives(scopeKey: string): boolean {
  return useSyncExternalStore(
    listener => surgicalScene.subscribe(listener),
    () => surgicalScene.getPrimitives(scopeKey).length > 0,
  );
}
