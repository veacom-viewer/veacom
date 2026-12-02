// The inner ear in the 3D view (research, not for clinical use): the research model's outline of the labyrinth from the
// CT and its surface (imaging/innerEar.worker.ts), the cochlea measured on that outline by the engine
// (native/src/cochlea), and the scene drawn from that measurement (imaging/cochleaScene.ts). The model's two graphs are
// read from this computer only (electron/cochlea-model.cjs). Desktop only: the measurement runs in the engine.
import { measureCochlea } from '../api';
import { errorMessage, LocalizedError } from '../i18n';
import { cochleaScene, type CochleaScene } from '../imaging/cochleaScene';
import { LOCATOR, MEASURER, modelBlock, type Affine, type Vec3 } from '../imaging/innerEar';
import type { InnerEarMessage, InnerEarReply, InnerEarRequest, InnerEarStep, Timings } from '../imaging/innerEar.worker';
import type { Volume } from '../model';

/** Edge of the cube the locator searches about the scan's middle, and of the cube the outline can fill about the
 * cochlea it found, mm. */
export const SEARCH_MM = LOCATOR.n * LOCATOR.mm, OUTLINE_MM = MEASURER.n * MEASURER.mm;

export interface InnerEarResult {
  /** The inner ear, patient mm, faces outward. */
  surface: { positions: Float32Array; normals: Float32Array; indices: Uint32Array; volumeMm3: number; closed: boolean };
  /** Voxels of 0.1 mm inside the outline the engine measured. */
  maskVoxels: number;
  scene: CochleaScene;
  /** The measurer's grid: its 0.5-voxel border is where the outline is cut. */
  cropAffine: Affine;
  /** The middle of the cube the locator searched, the cochlea it found and each heat-map's peak height (0 to 1). */
  searched: Vec3; found: Vec3;
  heights: { locator: number; roundWindow: number; apex: number };
  timings: Timings & { measurement: number; total: number; cold: boolean };
  threads: number; isolated: boolean;
}
export type InnerEarStage = 'model' | InnerEarStep | 'measurement';
type Done = Extract<InnerEarReply, { ok: true }>;

const abortError = () => new DOMException('Cancelled', 'AbortError');
let worker: Worker | null = null, loaded = false, nextId = 0;
const pending = new Map<number, { resolve: (reply: Done) => void; reject: (reason: unknown) => void; onStep?: (step: InnerEarStep) => void }>();

/** Ends the worker and fails every request it holds; the next request starts a new one and loads the graphs again. */
function end(reason: unknown): void {
  worker?.terminate(); worker = null; loaded = false;
  for (const waiting of pending.values()) waiting.reject(reason);
  pending.clear();
}
/** Ends a model run under way. */
export function stopInnerEar(): void { end(abortError()); }

function innerEarWorker(): Worker {
  if (worker) return worker;
  const created = new Worker(new URL('../imaging/innerEar.worker.ts', import.meta.url), { type: 'module' });
  created.onmessage = ({ data }: MessageEvent<InnerEarMessage>) => {
    const waiting = pending.get(data.id);
    if (!waiting) return;
    if ('step' in data) { waiting.onStep?.(data.step); return; }
    pending.delete(data.id);
    if (data.ok) waiting.resolve(data); else waiting.reject(new LocalizedError('innerEar.modelFailed', { detail: data.error }));
  };
  created.onerror = event => { event.preventDefault(); end(new LocalizedError('innerEar.modelFailed', { detail: event.message })); };
  worker = created;
  return created;
}

function ask(request: InnerEarRequest, signal?: AbortSignal, onStep?: (step: InnerEarStep) => void): Promise<Done> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return; }
    const target = innerEarWorker(), abort = () => stopInnerEar();
    signal?.addEventListener('abort', abort, { once: true });
    const settle = () => signal?.removeEventListener('abort', abort);
    pending.set(request.id, { resolve: reply => { settle(); resolve(reply); }, reject: reason => { settle(); reject(reason); }, onStep });
    const transfer: Transferable[] = request.models ? [request.models.loc, request.models.fine] : [];
    if (request.kind === 'run') transfer.push(request.scan.data.buffer);
    target.postMessage(request, transfer);
  });
}

/** The two graphs, the first time this worker needs them. */
async function models(): Promise<{ loc: ArrayBuffer; fine: ArrayBuffer } | undefined> {
  if (loaded) return undefined;
  const bridge = window.veacom;
  if (!bridge?.cochleaModel || !bridge.cochlea) throw new LocalizedError('innerEar.desktopOnly');
  try {
    const [loc, fine] = await Promise.all([bridge.cochleaModel('loc'), bridge.cochleaModel('fine')]);
    return { loc, fine };
  } catch (error) {
    // The desktop's main process says why (electron/model-files.cjs); Electron puts the channel's name before it.
    const detail = (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']*': (Error: )?/, '');
    throw new LocalizedError('innerEar.noModel', { detail });
  }
}

/** The research model on `volume` (or on its `crop`, taken as the scan), its outline measured by the engine, and the scene
 * and surface from them. Fails with a reason the reader can read, as the research code's failure rule does (t1_post.run_reference): no outline, a
 * measurement that raises, or one without A, B or the first turn's length. */
export async function runInnerEar(volume: Volume, options: { signal: AbortSignal; onStage?: (stage: InnerEarStage) => void; crop?: { min: readonly number[]; max: readonly number[] } }): Promise<InnerEarResult> {
  const started = performance.now(), { signal, onStage } = options;
  if (volume.series.modality !== 'CT' || volume.series.valueUnit !== 'HU') throw new LocalizedError('innerEar.needsCt');
  const cold = !loaded;
  onStage?.('model');
  const graphs = await models();
  signal.throwIfAborted();
  // A fresh copy of the block the networks can reach: it is handed to the worker, never the volume's own pixels.
  const { scan, centre } = modelBlock(volume, options.crop);
  const reply = await ask({ id: ++nextId, kind: 'run', ...(graphs ? { models: graphs } : {}), scan: { ...scan, data: scan.data as Float32Array }, centre }, signal, onStage);
  loaded = true;
  if (reply.kind !== 'run') throw new LocalizedError('innerEar.modelFailed', { detail: 'unexpected reply' });
  const { output } = reply;
  if (!output.maskVoxels) throw new LocalizedError('innerEar.noOutline');
  onStage?.('measurement');
  const measuring = performance.now();
  let inputs;
  try {
    inputs = await measureCochlea(volume.series.engineGeneration, { shape: output.shape, affine: output.affine, mask: output.mask, roundWindow: output.roundWindow, apex: output.apex });
  } catch (error) { throw new LocalizedError('innerEar.noCochlea', { detail: errorMessage(error) }); }
  signal.throwIfAborted();
  const scene = cochleaScene(inputs);
  const missing = (['A', 'B', 'L360'] as const).filter(key => scene.measures[`${key}_mm`] === null);
  if (missing.length) throw new LocalizedError('innerEar.noValues', { names: missing.join(', ') });
  const measurement = performance.now() - measuring;
  return { surface: output.surface, maskVoxels: output.maskVoxels, scene, cropAffine: output.cropAffine, searched: centre, found: output.centre,
    heights: output.heights, threads: reply.threads, isolated: reply.isolated,
    timings: { ...reply.timings, measurement, total: performance.now() - started, cold } };
}

/** The hand-over's check of the two networks in this browser (inner-ear-model-vectors.json): fixed synthetic inputs in,
 * sigmoid channel sums and samples out, with the time each network took. */
export async function innerEarVectors(): Promise<Extract<Done, { kind: 'vectors' }>> {
  const graphs = await models();
  const reply = await ask({ id: ++nextId, kind: 'vectors', ...(graphs ? { models: graphs } : {}) });
  loaded = true;
  if (reply.kind !== 'vectors') throw new LocalizedError('innerEar.modelFailed', { detail: 'unexpected reply' });
  return reply;
}
