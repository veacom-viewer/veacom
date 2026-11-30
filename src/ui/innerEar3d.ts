// The inner ear in the 3D view (research, not for clinical use): the research model's outline of the labyrinth from the
// CT, its surface, and the cochlea measured on that outline by the engine (native/src/cochlea), drawn as a scene. The
// model runs in a Worker (imaging/innerEar.worker.ts); its two graphs are read from this computer only
// (electron/cochlea-model.cjs). Desktop only: the measurement runs in the engine, as the registration does.
import { measureCochlea } from '../api';
import { translate, getLocale, type MessageKey } from '../i18n';
import { cochleaScene, type CochleaScene } from '../imaging/cochleaScene';
import { marchingTetrahedra, surfaceVolume, taubin } from '../imaging/innerEarMesh';
import { modelBlock, type Vec3 } from '../imaging/innerEar';
import type { InnerEarReply, InnerEarRequest, Timings } from '../imaging/innerEar.worker';
import type { Volume } from '../model';

/** Smoothing never moves a surface vertex farther than this from the outline's 0.5 level, mm. */
const SMOOTH_CLAMP_MM = 0.1;

export interface InnerEarResult {
  /** The inner ear, patient mm, closed, faces outward. */
  surface: { positions: Float32Array; indices: Uint32Array; volumeMm3: number };
  scene: CochleaScene;
  roundWindow: Vec3; apex: Vec3;
  heights: { locator: number; roundWindow: number; apex: number };
  timings: Timings & { measurement: number; surface: number; total: number; cold: boolean };
  threads: number;
}
export type InnerEarStage = 'model' | 'networks' | 'measurement' | 'surface';

/** Why the inner ear could not be found, in words for the reader. */
export class InnerEarError extends Error {
  readonly key: MessageKey;
  constructor(key: MessageKey, detail?: string) {
    super(translate(getLocale(), key, { detail: detail ?? '' }));
    this.key = key;
  }
}

let worker: Worker | null = null, loaded = false, nextId = 0;
/** The Worker with the two graphs loaded once; ended by `stopInnerEar`, so the next run starts afresh. */
function innerEarWorker(): Worker {
  worker ??= new Worker(new URL('../imaging/innerEar.worker.ts', import.meta.url), { type: 'module' });
  return worker;
}
/** Ends a model run under way. */
export function stopInnerEar(): void { worker?.terminate(); worker = null; loaded = false; }

async function models(): Promise<{ loc: ArrayBuffer; fine: ArrayBuffer }> {
  const bridge = window.veacom;
  if (!bridge?.cochleaModel || !bridge.cochlea) throw new InnerEarError('innerEar.desktopOnly');
  try {
    const [loc, fine] = await Promise.all([bridge.cochleaModel('loc'), bridge.cochleaModel('fine')]);
    return { loc, fine };
  } catch { throw new InnerEarError('innerEar.noModel'); }
}

function ask(request: InnerEarRequest, signal: AbortSignal): Promise<Extract<InnerEarReply, { ok: true }>> {
  const target = innerEarWorker();
  return new Promise((resolve, reject) => {
    const stop = () => { stopInnerEar(); reject(new DOMException('Cancelled', 'AbortError')); };
    if (signal.aborted) { stop(); return; }
    signal.addEventListener('abort', stop, { once: true });
    target.onmessage = ({ data }: MessageEvent<InnerEarReply>) => {
      if (data.id !== request.id) return;
      signal.removeEventListener('abort', stop);
      if (data.ok) resolve(data); else reject(new InnerEarError('innerEar.modelFailed', data.error));
    };
    target.onerror = event => { signal.removeEventListener('abort', stop); stopInnerEar(); reject(new InnerEarError('innerEar.modelFailed', event.message)); };
    target.postMessage(request, request.kind === 'run' ? [request.scan.data.buffer] : []);
  });
}

/** The research model on `volume`, then the measurement on its outline, then the surface. */
export async function runInnerEar(volume: Volume, options: { signal: AbortSignal; onStage?: (stage: InnerEarStage) => void }): Promise<InnerEarResult> {
  const started = performance.now();
  if (volume.series.modality !== 'CT' || volume.series.valueUnit !== 'HU') throw new InnerEarError('innerEar.needsCt');
  options.onStage?.('model');
  const cold = !loaded, graphs = loaded ? undefined : await models();
  options.onStage?.('networks');
  const { scan, centre } = modelBlock(volume);
  const reply = await ask({ id: ++nextId, kind: 'run', ...(graphs ? { models: graphs } : {}), scan: { ...scan, data: scan.data as Float32Array }, centre }, options.signal);
  loaded = true;
  if (reply.kind !== 'run') throw new InnerEarError('innerEar.modelFailed', 'unexpected reply');
  const output = reply.output;
  options.onStage?.('measurement');
  const mask = new Uint8Array(output.outline.length);
  let inside = 0;
  for (let index = 0; index < mask.length; index++) if (output.outline[index] >= 0.5) { mask[index] = 1; inside++; }
  if (!inside) throw new InnerEarError('innerEar.noOutline');
  let measured = performance.now();
  let inputs;
  try {
    inputs = await measureCochlea(volume.series.engineGeneration, { shape: output.shape, affine: output.affine, mask, roundWindow: output.roundWindow, apex: output.apex });
  } catch (error) { throw new InnerEarError('innerEar.noCochlea', error instanceof Error ? error.message : String(error)); }
  if (options.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
  const scene = cochleaScene(inputs);
  measured = performance.now() - measured;
  options.onStage?.('surface');
  const meshStart = performance.now();
  const raw = marchingTetrahedra(output.outline, output.shape, output.affine, 0.5, 0);
  const smooth = taubin(raw, 0.5, 0.52, 20, SMOOTH_CLAMP_MM);
  const surface = { positions: Float32Array.from(smooth), indices: raw.indices, volumeMm3: surfaceVolume(smooth, raw.indices) };
  const surfaceTime = performance.now() - meshStart;
  return { surface, scene, roundWindow: output.roundWindow, apex: output.apex, heights: output.heights, threads: reply.threads,
    timings: { ...reply.timings, measurement: measured, surface: surfaceTime, total: performance.now() - started, cold } };
}

/** The hand-over's check of the two networks in this browser (inner-ear-model-vectors.json): fixed synthetic inputs in,
 * sigmoid channel sums and samples out, with the time each network took. */
export async function innerEarVectors(): Promise<Extract<InnerEarReply, { kind: 'vectors' }>> {
  const graphs = loaded ? undefined : await models();
  const reply = await ask({ id: ++nextId, kind: 'vectors', ...(graphs ? { models: graphs } : {}) }, new AbortController().signal);
  loaded = true;
  if (reply.kind !== 'vectors') throw new InnerEarError('innerEar.modelFailed', 'unexpected reply');
  return reply;
}
