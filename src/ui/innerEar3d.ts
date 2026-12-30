// The inner ear in the 3D view (research, not for clinical use): the research model's outline of the labyrinth from the
// CT and its surface (imaging/innerEar.worker.ts), the cochlea measured on that outline by the engine
// (native/src/cochlea), and the scene drawn from that measurement (imaging/cochleaScene.ts). On a CT of the whole head the
// research ear finder first finds both cochleae (imaging/earFinder.ts), and the model is pointed at the one the reader
// picks. The graphs are downloaded once and kept (electron/cochlea-model.cjs, web/cochleaModel.ts).
import { measureCochlea } from '../api';
import { errorMessage, LocalizedError } from '../i18n';
import { cochleaScene, type CochleaScene } from '../imaging/cochleaScene';
import { AGREEMENT_MM, finderInput, frameCentre, strayMm, trusted, type FoundEars } from '../imaging/earFinder';
import { LOCATOR, MEASURER, modelBlock, type Affine, type Region, type Vec3 } from '../imaging/innerEar';
import type { FinderTimings, InnerEarMessage, InnerEarReply, InnerEarRequest, InnerEarStep, Timings } from '../imaging/innerEar.worker';
import type { DesktopBridge, Volume } from '../model';

/** Edge of the cube the locator searches about the scan's middle, and of the cube the outline can fill about the
 * cochlea it found, mm. */
export const SEARCH_MM = LOCATOR.n * LOCATOR.mm, OUTLINE_MM = MEASURER.n * MEASURER.mm;

export interface InnerEarResult {
  /** The inner ear, patient mm, faces outward. */
  surface: { positions: Float32Array; normals: Float32Array; indices: Uint32Array; volumeMm3: number; closed: boolean };
  /** Voxels of 0.1 mm inside the outline the engine measured. */
  maskVoxels: number;
  scene: CochleaScene;
  /** A, B and the first turn's length on the outline, mm. A run without all three fails, so each is a number here. */
  measured: { a: number; b: number; firstTurn: number };
  /** The measurer's grid: its 0.5-voxel border is where the outline is cut. */
  cropAffine: Affine;
  /** The middle of the cube the locator searched, the cochlea it found and each heat-map's peak height (0 to 1). */
  searched: Vec3; found: Vec3;
  heights: { locator: number; roundWindow: number; apex: number };
  timings: Timings & { measurement: number; total: number; cold: boolean };
  threads: number; isolated: boolean;
}
export type InnerEarStage = 'model' | 'ears' | InnerEarStep | 'measurement';
/** Both cochleae the ear finder found, and how long it took, ms: its input (framed and sampled here), its graph's loading
 * and its two views. */
type FoundBoth = FoundEars & { timings: FinderTimings & { input: number } };
/** On a CT of the whole head: both cochleae the ear finder found, and the side the model outlines or outlined. */
export interface Ears { found: FoundBoth; side?: 'right' | 'left' }
type Done = Extract<InnerEarReply, { ok: true }>;

const abortError = () => new DOMException('Cancelled', 'AbortError');
let worker: Worker | null = null, loaded = false, finderLoaded = false, nextId = 0;
const pending = new Map<number, { resolve: (reply: Done) => void; reject: (reason: unknown) => void; onStep?: (step: InnerEarStep) => void }>();

/** Ends the worker and fails every request it holds; the next request starts a new one and loads the graphs again. */
function end(reason: unknown): void {
  worker?.terminate(); worker = null; loaded = false; finderLoaded = false;
  for (const waiting of pending.values()) waiting.reject(reason);
  pending.clear();
}
/** Ends a model run under way. */
function stopInnerEar(): void { end(abortError()); }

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
    if (request.kind === 'ears') transfer.push(request.input.buffer, ...(request.finder ? [request.finder] : []));
    target.postMessage(request, transfer);
  });
}

/** Why a graph could not be had, in the reader's language, from what the desktop's main process
 * (electron/model-files.cjs) or the browser's own download (web/siteModel.ts) said: bytes that are not the pinned file, a
 * site that answered without the file, a request sent to another address, and otherwise the connection.
 * tests/innerEarDownload.test.ts holds this to both sources' own errors. */
export function downloadFailure(error: unknown): LocalizedError {
  const said = error instanceof Error ? error.message : String(error);
  if (said === 'checksum' || /larger than expected|incomplete/.test(said)) return new LocalizedError('innerEar.download.mismatch');
  const status = /\(HTTP (\d{3})\)/.exec(said)?.[1];
  if (status) return new LocalizedError('innerEar.download.notServed', { status });
  if (/sent elsewhere/.test(said)) return new LocalizedError('innerEar.download.redirected');
  return new LocalizedError('innerEar.download.connection');
}

/** Where the graphs come from, and what stops their download: the bridge. */
function modelFiles(): Pick<DesktopBridge, 'cochleaModel' | 'cancelCochleaModel'> {
  if (!window.veacom) throw new LocalizedError('engine.desktopRequired');
  return window.veacom;
}

/** The graphs `get` fetches. When `signal` aborts, a download under way is stopped where it runs (the desktop's main
 * process, the browser's fetch) and this ends as a cancel, not as a download that failed. */
async function download<T>(get: (files: DesktopBridge['cochleaModel']) => Promise<T>, failed: 'innerEar.noModel' | 'innerEar.noFinder', signal?: AbortSignal): Promise<T> {
  const files = modelFiles();
  signal?.throwIfAborted();
  // A cancel that cannot be delivered changes nothing here: the run has ended as a cancel, and the download ends by itself.
  const stop = () => { void files.cancelCochleaModel().catch(() => {}); };
  signal?.addEventListener('abort', stop, { once: true });
  try { return await get(files.cochleaModel); } catch (error) {
    if (signal?.aborted) throw abortError();
    throw new LocalizedError(failed, { detail: errorMessage(downloadFailure(error)) });
  } finally { signal?.removeEventListener('abort', stop); }
}

/** The two graphs, the first time this worker needs them. */
async function models(signal?: AbortSignal): Promise<{ loc: ArrayBuffer; fine: ArrayBuffer } | undefined> {
  if (loaded) return undefined;
  const [loc, fine] = await download(get => Promise.all([get('loc'), get('fine')]), 'innerEar.noModel', signal);
  return { loc, fine };
}

/** The ear finder's graph, the first time this worker needs it: only a scan of the whole head asks for it. */
async function finderGraph(signal: AbortSignal): Promise<ArrayBuffer | undefined> {
  if (finderLoaded) return undefined;
  return download(get => get('head'), 'innerEar.noFinder', signal);
}

/** Both cochleae on a CT of the whole head or of both temporal bones (earFinder.holdsBothEars), or a reason the reader
 * can read. The finder's cube is framed and sampled here, where the volume is; only its 128³ input goes to the worker. A
 * pair the finder is not sure of (earFinder.trusted) is a failure: the model is never pointed at a guess. */
export async function findEars(volume: Volume, options: { signal: AbortSignal; onStage?: (stage: InnerEarStage) => void; crop?: Region }): Promise<FoundBoth> {
  const { signal, onStage } = options;
  if (volume.series.modality !== 'CT' || volume.series.valueUnit !== 'HU') throw new LocalizedError('innerEar.needsCt');
  onStage?.('model');
  const graph = await finderGraph(signal);
  signal.throwIfAborted();
  onStage?.('ears');
  const started = performance.now(), centre = frameCentre(volume, options.crop), input = finderInput(volume, centre, options.crop);
  const prepared = performance.now() - started;
  const reply = await ask({ id: ++nextId, kind: 'ears', input, centre, ...(graph ? { finder: graph } : {}) }, signal);
  finderLoaded = true;
  if (reply.kind !== 'ears') throw new LocalizedError('innerEar.modelFailed', { detail: 'unexpected reply' });
  if (!trusted(reply.ears)) throw new LocalizedError('innerEar.noEars');
  return { ...reply.ears, timings: { ...reply.timings, input: prepared } };
}

/** The research model on `volume` (or on its `crop`, taken as the scan), its outline measured by the engine, and the scene
 * and surface from them. The locator searches about the scan's middle, or about `ear` (patient mm), a cochlea the ear
 * finder found. Fails with a reason the reader can read, as the research code's failure rule does (t1_post.run_reference): no outline, a
 * measurement that raises, or one without A, B or the first turn's length. */
export async function runInnerEar(volume: Volume, options: { signal: AbortSignal; onStage?: (stage: InnerEarStage) => void; crop?: Region; ear?: Vec3 }): Promise<InnerEarResult> {
  const started = performance.now(), { signal, onStage } = options;
  if (volume.series.modality !== 'CT' || volume.series.valueUnit !== 'HU') throw new LocalizedError('innerEar.needsCt');
  const cold = !loaded;
  onStage?.('model');
  const graphs = await models(signal);
  signal.throwIfAborted();
  // A fresh copy of the block the networks can reach: it is handed to the worker, never the volume's own pixels.
  const { scan, centre } = modelBlock(volume, options.crop, options.ear);
  const reply = await ask({ id: ++nextId, kind: 'run', ...(graphs ? { models: graphs } : {}), scan: { ...scan, data: scan.data as Float32Array }, centre }, signal, onStage);
  loaded = true;
  if (reply.kind !== 'run') throw new LocalizedError('innerEar.modelFailed', { detail: 'unexpected reply' });
  const { output } = reply;
  // An outline is no check that the locator found the finder's cochlea: the measurer draws one even on a crop of air.
  const stray = options.ear ? strayMm(options.ear, output.centre) : null;
  if (stray !== null) throw new LocalizedError('innerEar.stray', { distance: stray.toFixed(1), limit: AGREEMENT_MM });
  if (!output.maskVoxels) throw new LocalizedError('innerEar.noOutline');
  onStage?.('measurement');
  const measuring = performance.now();
  let inputs;
  try {
    inputs = await measureCochlea(volume.series.engineGeneration, { shape: output.shape, affine: output.affine, mask: output.mask, roundWindow: output.roundWindow, apex: output.apex });
  } catch (error) { throw new LocalizedError('innerEar.noCochlea', { detail: errorMessage(error) }); }
  signal.throwIfAborted();
  const scene = cochleaScene(inputs), { A_mm: a, B_mm: b, L360_mm: firstTurn } = scene.measures;
  if (a === null || b === null || firstTurn === null) {
    const missing = ([['A', a], ['B', b], ['L360', firstTurn]] as const).filter(([, value]) => value === null).map(([name]) => name);
    throw new LocalizedError('innerEar.noValues', { names: missing.join(', ') });
  }
  const measurement = performance.now() - measuring;
  return { surface: output.surface, maskVoxels: output.maskVoxels, scene, measured: { a, b, firstTurn }, cropAffine: output.cropAffine, searched: centre, found: output.centre,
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
