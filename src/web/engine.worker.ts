// The engine (native/, compiled to WebAssembly in web/engine) runs here, off the page's thread. Requests arrive one at
// a time and are answered in order, as the desktop engine's job queue does. While a request runs the engine sends its
// progress record itself, and stops when the page sets the shared cancel flag (src/web/bridge.ts).
//
// Where the page is cross-origin isolated, the threads build is used: a series is decoded on this Worker's thread and
// on a few helper Workers that share the module's memory (engine.helper.ts, web/engine/src/helpers.rs). To leave the
// computer room, the engine works on at most half its cores and never more than 4; the helpers sleep when there is
// nothing to do. Each helper reads the files it was sent. A separate Worker decodes PNG, JPEG and BMP on the same
// shared memory, including when there are no helpers. Without isolation or if startup fails, the single-thread build
// runs and refuses pictures.

import { readImportFiles, type ImportFiles } from './droppedFiles';
import type { HelperFiles } from './engine.helper';
import {
  assembleVolumeChunks,
  RAW_VOLUME_CHUNK_FRAMES,
  VOLUME_CHUNK_FRAMES,
  type RawVolumePlan,
  type VolumeChunkStatus,
  type VolumePlan,
} from './volumeAssembly';
import * as threadedEngine from '../../web/engine/pkg-threads/veacom_web_engine.js';

type Engine = typeof import('../../web/engine/pkg/veacom_web_engine.js');
type ThreadedEngine = typeof threadedEngine;

const THREADS = Math.max(1, Math.min(4, Math.floor((navigator.hardwareConcurrency || 2) / 2)));
/** Keep small chunked volumes in Wasm cache for repeat requests without growing Wasm linear memory by 150+ MiB for CTs. */
const BROWSER_CACHE_VOLUME_MAX_BYTES = 16 * 1024 * 1024;

// One channel to each helper, for the page's files (`shareFiles`), and the batches it has not answered yet.
let helperPorts: MessagePort[] = [];
let batches = 0;
const waiting = new Map<number, { left: number; done: () => void; shared: Promise<void> }>();
// A helper takes a batch the moment it is woken; one that has not after this long has stopped, and the page replaces
// the engine. Until then a series is decoded from files held in memory, as without the helpers' files.
const SHARE_TIMEOUT_MS = 5000;

let resolveStartModule!: (module: WebAssembly.Module | null) => void;
const startModule = new Promise<WebAssembly.Module | null>(resolve => { resolveStartModule = resolve; });

/** Asks the page to start `count` helper Workers and the picture decoder on the threads build's module and memory, and
 * waits for its answer.
 * The page starts them, not this Worker: the threads build aborts on a panic, and a helper that stops so must reach the
 * page, which then replaces the engine. Sent here, its error would wait for this Worker, which may be the very thread
 * waiting for that helper. The page gives up after 15 s; then the single-thread build is used. Each helper also gets
 * one end of a channel to this Worker, for the page's files. */
function startHelpers(threaded: ThreadedEngine, count: number): Promise<void> {
  const [module, memory] = threaded.helperSetup() as [WebAssembly.Module, WebAssembly.Memory];
  const { port1, port2 } = new MessageChannel();
  const channels = Array.from({ length: count }, () => new MessageChannel());
  return new Promise((resolve, reject) => {
    port1.onmessage = ({ data }) => {
      port1.close();
      if (!data.ok) { reject(new Error(data.error || 'the threads did not start')); return; }
      helperPorts = channels.map(channel => channel.port1);
      for (const port of helperPorts) {
        port.onmessage = ({ data: answer }: MessageEvent<{ took: number }>) => {
          const batch = waiting.get(answer.took);
          if (batch && --batch.left === 0) { waiting.delete(answer.took); batch.done(); }
        };
      }
      resolve();
    };
    const files = channels.map(channel => channel.port2);
    scope.postMessage({ type: 'helpers', module, memory, count, port: port2, files }, [port2, ...files]);
  });
}

const pendingShares: { threaded: ThreadedEngine; ids: number[]; files: File[] }[] = [];
let pendingShareTimer: ReturnType<typeof setTimeout> | undefined;

/** Sends every helper these page files, by the numbers the engine knows them by, and waits until each has taken them;
 * then the engine reads them on every thread (`filesOnHelpers`). */
function shareFiles(threaded: ThreadedEngine, ids: number[], files: File[]): void {
  if (!helperPorts.length || !ids.length) return;
  const batch = ++batches;
  let finish!: () => void;
  const shared = new Promise<void>(resolve => { finish = resolve; });
  const timer = setTimeout(() => { waiting.delete(batch); finish(); }, SHARE_TIMEOUT_MS);
  waiting.set(batch, { left: helperPorts.length, shared, done: () => {
    clearTimeout(timer);
    threaded.filesOnHelpers(Uint32Array.from(ids));
    finish();
  } });
  const message: HelperFiles = { batch, ids, files };
  for (const port of helperPorts) port.postMessage(message);
  threaded.wakeHelpers();
}

function flushPendingShares(): void {
  if (pendingShareTimer !== undefined) {
    clearTimeout(pendingShareTimer);
    pendingShareTimer = undefined;
  }
  while (pendingShares.length) {
    const next = pendingShares.shift()!;
    const ids: number[] = [], files: File[] = [];
    for (let i = 0; i < next.ids.length; i++) {
      const id = next.ids[i];
      if (pageFiles.has(id)) { ids.push(id); files.push(next.files[i]); }
    }
    shareFiles(next.threaded, ids, files);
  }
}

function scheduleShareFiles(threaded: ThreadedEngine, ids: number[], files: File[]): void {
  if (!helperPorts.length || !ids.length) return;
  pendingShares.push({ threaded, ids, files });
  pendingShareTimer ??= setTimeout(flushPendingShares, 400);
}

async function load(): Promise<{ engine: Engine; threaded?: ThreadedEngine; threads: number; memory: WebAssembly.Memory }> {
  if (self.crossOriginIsolated) {
    try {
      const precompiled = await startModule;
      const exports = await (precompiled
        ? threadedEngine.default({ module_or_path: precompiled })
        : threadedEngine.default());
      await startHelpers(threadedEngine, THREADS - 1);
      return { engine: threadedEngine as unknown as Engine, threaded: threadedEngine, threads: THREADS, memory: exports.memory };
    } catch (error) {
      console.warn('The threaded engine could not start; using one thread.', error);
    }
  }
  const single: Engine = await import('../../web/engine/pkg/veacom_web_engine.js');
  const exports = await single.default();
  return { engine: single, threads: 1, memory: exports.memory };
}
let engine: Engine;

// The page's files by the number the engine knows each by (`addFile`), for reading a series' files here before it is
// decoded (`prepareVolume`); and the page's cancel flag, when it has shared memory.
const pageFiles = new Map<number, File>();
let cancelFlag: Int32Array | undefined;
const READS_AT_ONCE = 8;

/** Lets go of the files the engine no longer lists, here and on the helpers: an import and a removal forget those no
 * series reads from. */
function forgetUnlisted(): void {
  const listed = new Set(engine.listedFiles());
  const gone = [...pageFiles.keys()].filter(id => !listed.has(id));
  for (const id of gone) pageFiles.delete(id);
  if (!gone.length) return;
  const message: HelperFiles = { forget: gone };
  for (const port of helperPorts) port.postMessage(message);
}

let preparingVolume: { id: number; stop: () => void } | undefined;

async function prepareVolume(threaded: ThreadedEngine, seriesId: string, request: number): Promise<void> {
  let active = true;
  const cancelled = () => !active || isVolumeCancelled(request);
  const stopped = new Promise<void>(resolve => {
    preparingVolume = { id: request, stop: () => { active = false; resolve(); } };
  });
  const preload = async () => {
    const beforeSharing = threaded.volumeFiles(seriesId);
    if (!beforeSharing) return;
    const pending = waiting.size > 0;
    if (pending) await Promise.all(Array.from(waiting.values(), batch => batch.shared));
    if (cancelled()) return;
    const ids = pending ? threaded.volumeFiles(seriesId) : beforeSharing;
    if (!ids?.length) return;
    let next = 0;
    const read = async () => {
      while (next < ids.length && !cancelled()) {
        const id = ids[next++], file = pageFiles.get(id);
        if (!file) continue;
        let bytes: ArrayBuffer;
        try { bytes = await file.arrayBuffer(); }
        catch { continue; } // The engine retries unreadable files and reports the error.
        if (!cancelled()) threaded.holdFile(id, new Uint8Array(bytes));
      }
    };
    await Promise.all(Array.from({ length: Math.min(READS_AT_ONCE, ids.length) }, read));
  };
  try {
    await Promise.race([preload(), stopped]);
    if (cancelled()) throw new Error(JSON.stringify({ note: { code: 'job.cancelled', text: 'Operation cancelled' } }));
  } catch (error) {
    threaded.releaseHeldFiles();
    throw error;
  } finally {
    // Reads already started can finish after the bridge clears this request's shared flag.
    active = false;
    preparingVolume = undefined;
  }
}

export type EngineRequest =
  // `cancel`: the page's cancel flag, where the page is cross-origin isolated and so has shared memory.
  | { id: number; op: 'init'; cancel?: SharedArrayBuffer }
  | { id: number; op: 'import'; files: ImportFiles; roots: string[] }
  | { id: number; op: 'list' }
  | { id: number; op: 'remove'; ids: string[] }
  // `revision`: the catalog revision the request was made for; the engine refuses it for a series imported again since.
  | { id: number; op: 'volume'; seriesId: string; revision?: number }
  | { id: number; op: 'frame'; seriesId: string; index: number; revision?: number }
  | { id: number; op: 'tags'; seriesId: string; frame?: number; revision?: number }
  | { id: number; op: 'sample'; seriesId: string; revision: number; operation: string; seed?: { bytes: Uint8Array; pixelType: string; catalogRevision?: number } }
  // The research cochlea measurement on the outline the page's model drew (src/model.ts, `cochlea`), as JSON.
  | { id: number; op: 'cochlea'; request: string }
  // Surgical 3D mesh extraction, smoothing/decimation, plane-split, centerline, BVH SDF, STL export, and cache release.
  | { id: number; op: 'surgicalMesh'; meshOp: 'extract'; seriesId: string; options: string; catalogRevision?: number }
  | { id: number; op: 'surgicalMesh'; meshOp: 'smoothDecimate' | 'split' | 'centerline' | 'sdf' | 'stl' | 'release'; request: string }
  // `reviewed`: the catalog revision of each series whose pixels the reader reviewed (a full cleanup needs it).
  | { id: number; op: 'export'; ids: string[]; frame?: number; options: { anonymize: boolean; full?: boolean; dicomdir: boolean; decompress?: boolean }; reviewed: Record<string, number> };

/** How the engine runs: its thread count and, in the threads build, where the shared cancel flag and progress record
 * are (byte addresses in the module's shared memory). */
export interface EngineInfo { threads: number; shared?: { buffer: SharedArrayBuffer; cancel: number; progress: number } }
export interface EngineExport { result: { directory: string; files: number; warnings: string[] }; files: { name: string; bytes: Uint8Array }[] }
export interface EnginePixels { bytes: Uint8Array; pixelType: string; components: number; index?: number; sopInstanceUid?: string; sourceFrameNumber?: number; cached?: boolean; cacheLimit?: number }

const ready = load().then(loaded => {
  engine = loaded.engine;
  (self as unknown as { __veacomMemory?: () => { bytes: number; listed: number; threaded: boolean } }).__veacomMemory = () => ({
    bytes: loaded.memory.buffer.byteLength,
    listed: engine.listedFiles().length,
    threaded: Boolean(loaded.threaded),
  });
  return loaded;
});
const scope = self as unknown as { postMessage(message: unknown, transfer?: Transferable[]): void; onmessage: ((event: MessageEvent<EngineRequest | { cancelVolume: number } | { startModule: WebAssembly.Module | null }>) => void) | null };

// A panic's message is written to console.error just before the engine stops; it goes with the crash report.
let lastError = '';
const consoleError = console.error.bind(console);
console.error = (...args: unknown[]) => { lastError = args.map(String).join(' ').slice(0, 4000); consoleError(...args); };

type QuickRequest = Extract<EngineRequest, { op: 'frame' | 'tags' | 'list' }>;
type VolumeRequest = Extract<EngineRequest, { op: 'volume' }>;
let volumeActive = false;
let volumeWaitingAsync = false;
const volumeCancelledIds = new Set<number>();
const urgentQueue: QuickRequest[] = [];
const volumeQueue: VolumeRequest[] = [];

// Yield to the Worker's macrotask queue between volume chunks without triggering Chromium's 4 ms
// nested setTimeout clamp, so urgent frame/tag/cancel messages still preempt immediately.
const yieldWaiters: (() => void)[] = [];
const yieldChannel = typeof MessageChannel === 'function' ? new MessageChannel() : null;
if (yieldChannel) {
  yieldChannel.port1.onmessage = () => {
    yieldWaiters.shift()?.();
  };
}

function nextTurn(): Promise<void> {
  if (!yieldChannel) return new Promise(resolve => setTimeout(resolve, 0));
  return new Promise(resolve => {
    yieldWaiters.push(resolve);
    yieldChannel.port2.postMessage(undefined);
  });
}

function isVolumeCancelled(requestId: number): boolean {
  return volumeCancelledIds.has(requestId) || (cancelFlag !== undefined && (Atomics.load(cancelFlag, 0) >>> 0) === requestId);
}

/** Serves a quick read-only request (`frame`, `tags`, `list`) between volume chunks without resetting the active volume's request id or progress. */
function runUrgent(data: QuickRequest): void {
  try {
    let value: unknown, transfer: Transferable[] = [];
    switch (data.op) {
      case 'list': value = JSON.parse(engine.listSeries()); break;
      case 'tags': value = JSON.parse(engine.tags(data.seriesId, data.frame, data.revision)); break;
      case 'frame': {
        const pixels = engine.frame(data.seriesId, data.index, data.revision) as EnginePixels;
        value = pixels; transfer = [pixels.bytes.buffer];
        break;
      }
    }
    scope.postMessage({ id: data.id, ok: true, value }, transfer);
  } catch (error) {
    const fatal = !(error instanceof Error && error.constructor === Error);
    scope.postMessage({ id: data.id, ok: false, error: error instanceof Error ? error.message : String(error), fatal, detail: fatal ? lastError : undefined });
  }
}

function drainUrgent(): void {
  while (urgentQueue.length) runUrgent(urgentQueue.shift()!);
}

async function runWhileUrgentEnabled<T>(work: () => Promise<T>): Promise<T> {
  drainUrgent();
  volumeWaitingAsync = true;
  try {
    return await work();
  } finally {
    volumeWaitingAsync = false;
    drainUrgent();
  }
}

async function answer(data: EngineRequest): Promise<void> {
  let loaded: Awaited<typeof ready>;
  try {
    loaded = await ready;
  } catch (error) {
    // The engine did not load (its module could not be fetched or compiled): nothing here can answer any request. The
    // page treats this as a crash, so it replaces this Worker and stops trying after a few attempts. wasm-bindgen
    // reports a failed fetch as a plain Error, which below would read as one of the engine's own answers.
    const message = error instanceof Error ? error.message : String(error);
    scope.postMessage({ id: data.id, ok: false, error: message, fatal: true, detail: 'The engine could not load.' });
    if (data.op === 'volume') {
      volumeActive = false;
      volumeWaitingAsync = false;
      volumeCancelledIds.clear();
      while (urgentQueue.length) {
        const queued = urgentQueue.shift()!;
        scope.postMessage({ id: queued.id, ok: false, error: message, fatal: true, detail: 'The engine could not load.' });
      }
      while (volumeQueue.length) {
        const queued = volumeQueue.shift()!;
        scope.postMessage({ id: queued.id, ok: false, error: message, fatal: true, detail: 'The engine could not load.' });
      }
    }
    return;
  }
  try {
    let value: unknown, transfer: Transferable[] = [];
    engine.beginRequest(data.id);
    switch (data.op) {
      case 'init': {
        // Without shared memory the page cannot reach a flag while the engine works; this one stays 0.
        engine.watch((record: string) => scope.postMessage({ type: 'progress', value: JSON.parse(record) }), new Int32Array(data.cancel ?? new ArrayBuffer(4)));
        cancelFlag = data.cancel ? new Int32Array(data.cancel) : undefined;
        // In the threads build the module's memory is shared: the page reads progress and sets the cancel flag in it.
        // SharedArrayBuffer itself exists only where the page is cross-origin isolated.
        const [cancel, progress] = engine.sharedState();
        const shared = typeof SharedArrayBuffer === 'function' && loaded.memory.buffer instanceof SharedArrayBuffer ? { buffer: loaded.memory.buffer, cancel, progress } : undefined;
        value = { threads: loaded.threads, shared } satisfies EngineInfo;
        break;
      }
      case 'import': {
        const count = Array.isArray(data.files) ? data.files.length : data.files.count;
        const ids: number[] = [];
        try {
          await readImportFiles(data.files, ({ path, file }, head) => {
            const id = engine.addFile(path, file, head);
            ids.push(id);
            pageFiles.set(id, file);
          });
          value = JSON.parse(engine.importPaths(data.roots));
        } finally {
          if (ids.length < count) engine.pruneFiles();
          forgetUnlisted();
        }
        // Defer cloning the kept File handles to helper Workers until after the import reply and opening slice decode.
        if (loaded.threaded) {
          const kept = ids.flatMap(id => { const file = pageFiles.get(id); return file ? [{ id, file }] : []; });
          scheduleShareFiles(loaded.threaded, kept.map(({ id }) => id), kept.map(({ file }) => file));
        }
        break;
      }
      case 'list': value = JSON.parse(engine.listSeries()); break;
      case 'remove': value = JSON.parse(engine.removeSeries(data.ids)); forgetUnlisted(); break;
      case 'tags': value = JSON.parse(engine.tags(data.seriesId, data.frame, data.revision)); break;
      case 'sample': {
        if (data.seed) {
          try {
            engine.cacheVolume(data.seriesId, data.seed.bytes, data.seed.pixelType, data.seed.catalogRevision);
          } catch (error) {
            if (!(error instanceof Error && error.constructor === Error)) throw error;
            // Best-effort cache seed: engine.sample below falls back to decoding from files if anything changed.
          }
        }
        value = JSON.parse(engine.sample(data.seriesId, data.revision, data.operation));
        break;
      }
      case 'cochlea': value = JSON.parse(engine.measureCochlea(data.request)); break;
      case 'surgicalMesh': {
        const transferable = (bytes: Uint8Array): Transferable[] => (
          bytes.byteLength > 0 && bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
            ? [bytes.buffer]
            : []
        );
        if (data.meshOp === 'extract') {
          const reply = engine.meshExtractSeries(data.seriesId, data.options, data.catalogRevision) as { meta: string; bytes: Uint8Array };
          value = reply;
          transfer = transferable(reply.bytes);
        } else if (data.meshOp === 'smoothDecimate') {
          const reply = engine.meshSmoothDecimate(data.request) as { meta: string; bytes: Uint8Array };
          value = reply;
          transfer = transferable(reply.bytes);
        } else if (data.meshOp === 'split') {
          const reply = engine.meshSplit(data.request) as { meta: string; bytes: Uint8Array };
          value = reply;
          transfer = transferable(reply.bytes);
        } else if (data.meshOp === 'centerline') {
          value = JSON.parse(engine.meshCenterline(data.request));
        } else if (data.meshOp === 'sdf') {
          value = JSON.parse(engine.meshSdf(data.request));
        } else if (data.meshOp === 'stl') {
          const stlBytes = engine.meshStl(data.request);
          value = stlBytes;
          transfer = transferable(stlBytes);
        } else {
          value = JSON.parse(engine.meshRelease(data.request));
        }
        break;
      }
      case 'export': {
        const exported = engine.exportDicom(data.ids, data.frame, JSON.stringify(data.options), JSON.stringify(data.reviewed)) as { result: string; files: { name: string; bytes: Uint8Array }[] };
        value = { result: JSON.parse(exported.result), files: exported.files };
        transfer = exported.files.map(file => file.bytes.buffer);
        break;
      }
      case 'volume': {
        try {
          drainUrgent();
          if (isVolumeCancelled(data.id)) {
            throw new Error(JSON.stringify({ code: 'job.cancelled', text: 'Operation cancelled' }));
          }
          flushPendingShares();
          const plan = JSON.parse(engine.volumePlan(data.seriesId, data.revision)) as VolumePlan;
          if (plan.chunkable && !plan.cached && plan.frames > RAW_VOLUME_CHUNK_FRAMES) {
            if (loaded.threaded) await runWhileUrgentEnabled(() => prepareVolume(loaded.threaded!, data.seriesId, data.id));
            // Use the batched async Blob reader when files are not in degraded helper-preload mode
            // (degraded mode keeps files held in Wasm memory and decodes via volumeChunkInto).
            const rawVolume: RawVolumePlan | undefined = plan.rawVolume
              && (!loaded.threaded || !loaded.threaded.volumeFiles(data.seriesId))
              ? plan.rawVolume
              : undefined;
            const readRawChunk = rawVolume ? async (start: number, count: number): Promise<Uint8Array | null> => {
              const parts: Blob[] = [];
              let expectedBytes = 0;
              for (let i = 0; i < count; i++) {
                const frame = rawVolume.frames[start + i];
                const file = pageFiles.get(frame.fileId);
                if (!file || file.size !== frame.fileSize || frame.offset + frame.byteLen > file.size) return null;
                parts.push(file.slice(frame.offset, frame.offset + frame.byteLen));
                expectedBytes += frame.byteLen;
              }
              const buffer = await new Blob(parts).arrayBuffer();
              if (buffer.byteLength !== expectedBytes) return null;
              return new Uint8Array(buffer);
            } : undefined;
            engine.beginVolumeProgress(plan.frames);
            try {
              const assembled = await assembleVolumeChunks(plan, {
                chunkFrames: rawVolume ? RAW_VOLUME_CHUNK_FRAMES : VOLUME_CHUNK_FRAMES,
                readRawChunk,
                awaitPending: pending => runWhileUrgentEnabled(() => pending),
                decodeRawChunk: (start, count, pixelType, rawBytes, target) =>
                  engine.decodeRawChunkInto(data.seriesId, start, count, pixelType, rawBytes, target, data.revision) as VolumeChunkStatus,
                decodeChunkInto: (start, count, pixelType, target) =>
                  engine.volumeChunkInto(data.seriesId, start, count, pixelType, target, data.revision) as VolumeChunkStatus,
                onDirectChunk: count => engine.stepVolumeProgress(count),
                cancelled: () => isVolumeCancelled(data.id),
                yieldTurn: () => runWhileUrgentEnabled(nextTurn),
                onRestart: total => engine.beginVolumeProgress(total),
              });
              const cacheCap = Math.min(plan.cacheLimit ?? 0, BROWSER_CACHE_VOLUME_MAX_BYTES);
              const cached = cacheCap > 0 && assembled.bytes.byteLength <= cacheCap
                ? engine.cacheVolume(data.seriesId, assembled.bytes, assembled.pixelType, data.revision)
                : false;
              value = { ...assembled, cached, cacheLimit: plan.cacheLimit };
              transfer = [assembled.bytes.buffer];
            } finally {
              engine.endVolumeProgress();
            }
          } else {
            if (loaded.threaded) await runWhileUrgentEnabled(() => prepareVolume(loaded.threaded!, data.seriesId, data.id));
            if (isVolumeCancelled(data.id)) {
              throw new Error(JSON.stringify({ code: 'job.cancelled', text: 'Operation cancelled' }));
            }
            const pixels = engine.volume(data.seriesId, data.revision) as EnginePixels;
            const cached = Boolean(plan.cacheLimit && pixels.bytes.byteLength <= plan.cacheLimit);
            value = { ...pixels, cached, cacheLimit: plan.cacheLimit };
            transfer = [pixels.bytes.buffer];
          }
        } finally {
          volumeWaitingAsync = false;
          volumeCancelledIds.delete(data.id);
          drainUrgent();
          const nextVolume = volumeQueue.shift();
          if (nextVolume) {
            void answer(nextVolume);
          } else {
            volumeActive = false;
            volumeCancelledIds.clear();
          }
        }
        break;
      }
      case 'frame': {
        const pixels = engine.frame(data.seriesId, data.index, data.revision) as EnginePixels;
        value = pixels; transfer = [pixels.bytes.buffer];
        break;
      }
    }
    scope.postMessage({ id: data.id, ok: true, value }, transfer);
  } catch (error) {
    // The engine's own messages arrive as plain Errors holding its JSON body. Anything else is the engine crashing
    // (a WebAssembly trap, a stack overflow): its state cannot be trusted any more, and the page replaces this Worker.
    const fatal = !(error instanceof Error && error.constructor === Error);
    scope.postMessage({ id: data.id, ok: false, error: error instanceof Error ? error.message : String(error), fatal, detail: fatal ? lastError : undefined });
  }
}

scope.onmessage = ({ data }) => {
  if ('startModule' in data) {
    resolveStartModule(data.startModule);
    return;
  }
  if ('cancelVolume' in data) {
    volumeCancelledIds.add(data.cancelVolume);
    if (preparingVolume?.id === data.cancelVolume) preparingVolume.stop();
    return;
  }
  if (volumeActive && (data.op === 'frame' || data.op === 'tags' || data.op === 'list')) {
    urgentQueue.push(data);
    if (volumeWaitingAsync) drainUrgent();
    return;
  }
  if (data.op === 'volume') {
    if (volumeActive) {
      volumeQueue.push(data);
      return;
    }
    volumeActive = true;
  }
  void answer(data);
};
