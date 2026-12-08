import type { Vec3 } from '../../model';
import type { MeshSplitResult, SurgicalTriMesh } from './meshCodec';

export interface OsteotomyFragments {
  readonly handles: readonly number[];
  readonly meshes: readonly SurgicalTriMesh[];
  readonly loopCounts: readonly number[];
}

/** A request may still allocate meshes in the engine after the UI has timed out. */
export function awaitMeshReply<T>(
  request: Promise<T>, timeoutMs: number, timeoutMessage: string, releaseLate?: (result: T) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(timeoutMessage));
    }, timeoutMs);
    request.then(result => {
      clearTimeout(timer);
      if (timedOut) releaseLate?.(result);
      else resolve(result);
    }, error => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** Transfer ownership of fragments only after every requested cut succeeds on the original cortex. */
export async function splitOsteotomyCortex(
  cortexHandle: number, cuts: readonly { origin: Vec3; normal: Vec3 }[],
  split: (handle: number, origin: Vec3, normal: Vec3) => Promise<MeshSplitResult>,
  release: (handles: number[]) => void, current: () => boolean, cutMissed: string,
): Promise<OsteotomyFragments | null> {
  let source = cortexHandle;
  let distal: SurgicalTriMesh | undefined;
  const owned = new Set<number>();
  const handles: number[] = [], meshes: SurgicalTriMesh[] = [], loopCounts: number[] = [];
  try {
    for (const cut of cuts) {
      const { meta, positive, negative } = await split(source, cut.origin, cut.normal);
      owned.add(meta.positiveHandle);
      owned.add(meta.negativeHandle);
      if (!current()) return null;
      if (!positive || !negative || !meta.cutLoopCount || !meta.positive.triangleCount || !meta.negative.triangleCount) {
        throw new Error(cutMissed);
      }
      handles.push(meta.positiveHandle);
      meshes.push(positive);
      loopCounts.push(meta.cutLoopCount);
      source = meta.negativeHandle;
      distal = negative;
    }
    if (!distal) return null;
    handles.push(source);
    meshes.push(distal);
    for (const handle of handles) owned.delete(handle);
    return { handles, meshes, loopCounts };
  } finally {
    if (owned.size) release([...owned]);
  }
}
