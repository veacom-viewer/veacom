// Assembles a single-file-per-frame DICOM volume in bounded chunks inside the browser Worker.
// Each chunk decodes a small slice window (32 frames ~= 16 MiB for 512x512 int16) in WebAssembly and copies it into
// one JS ArrayBuffer, yielding between chunks so V8 can reclaim temporary FileReaderSync buffers and interactive
// frame/tag requests can preempt a multi-second volume decode.

export type VolumePixelType = 'uint8' | 'int16' | 'uint16' | 'float32' | 'float64';

export interface RawFramePlan {
  fileId: number;
  fileSize: number;
  offset: number;
  byteLen: number;
}

export interface RawVolumePlan {
  directPixelType: VolumePixelType | null;
  frames: RawFramePlan[];
}

export interface VolumePlan {
  cached: boolean;
  frames: number;
  frameSamples: number;
  components: number;
  widening: VolumePixelType[];
  chunkable: boolean;
  maxBytes: number;
  cacheLimit?: number;
  rawVolume?: RawVolumePlan;
}

export type VolumeChunkStatus = 'ok' | 'typeDoesNotFit' | 'float64Required';

export type VolumeChunkResult =
  | { status: 'ok'; bytes: Uint8Array; pixelType: VolumePixelType; components: number }
  | { status: 'typeDoesNotFit' }
  | { status: 'float64Required' };

interface AssembledVolume {
  bytes: Uint8Array;
  pixelType: VolumePixelType;
  components: number;
}

export const VOLUME_CHUNK_FRAMES = 32;
export const RAW_VOLUME_CHUNK_FRAMES = 16;

function bytesPerSample(pixelType: VolumePixelType): number {
  switch (pixelType) {
    case 'uint8': return 1;
    case 'int16':
    case 'uint16': return 2;
    case 'float32': return 4;
    case 'float64': return 8;
  }
}

function cancelledError(): Error {
  return new Error(JSON.stringify({ note: { code: 'job.cancelled', text: 'Operation cancelled' } }));
}

function allocateVolumeBuffer(totalSamples: number, pixelType: VolumePixelType, maxBytes: number): Uint8Array {
  const totalBytes = totalSamples * bytesPerSample(pixelType);
  if (!Number.isSafeInteger(totalBytes) || totalBytes > maxBytes) {
    throw new Error('Volume exceeds the 1 GiB decoded output limit');
  }
  try {
    return new Uint8Array(totalBytes);
  } catch {
    throw new Error(JSON.stringify({ note: { code: 'decode.noMemory', text: 'Not enough memory for the decoded volume' } }));
  }
}

type NumericView = Uint8Array | Int16Array | Uint16Array | Float32Array | Float64Array;

function typedView(buffer: ArrayBuffer, pixelType: VolumePixelType, length: number): NumericView {
  switch (pixelType) {
    case 'uint8': return new Uint8Array(buffer, 0, length);
    case 'int16': return new Int16Array(buffer, 0, length);
    case 'uint16': return new Uint16Array(buffer, 0, length);
    case 'float32': return new Float32Array(buffer, 0, length);
    case 'float64': return new Float64Array(buffer, 0, length);
  }
}

/**
 * Losslessly widens already-decoded prefix samples from `from` to `to` without re-decoding earlier chunks.
 * Returns null if `int16 -> uint16` encounters a negative sample (caller should advance to float32).
 */
function widenDecodedPrefix(
  current: Uint8Array,
  from: VolumePixelType,
  to: VolumePixelType,
  completedSamples: number,
  totalSamples: number,
  maxBytes: number,
): Uint8Array | null {
  const source = typedView(current.buffer as ArrayBuffer, from, completedSamples);
  if (from === 'int16' && to === 'uint16') {
    for (let i = 0; i < completedSamples; i++) {
      if (source[i] < 0) return null;
    }
  }
  const next = allocateVolumeBuffer(totalSamples, to, maxBytes);
  const target = typedView(next.buffer as ArrayBuffer, to, completedSamples);
  for (let i = 0; i < completedSamples; i++) target[i] = source[i];
  return next;
}

export async function assembleVolumeChunks(
  plan: VolumePlan,
  options: {
    chunkFrames?: number;
    decodeChunk?: (start: number, count: number, pixelType: VolumePixelType) => VolumeChunkResult;
    decodeChunkInto?: (start: number, count: number, pixelType: VolumePixelType, target: Uint8Array) => VolumeChunkStatus;
    readRawChunk?: (start: number, count: number) => Promise<Uint8Array | null>;
    decodeRawChunk?: (start: number, count: number, pixelType: VolumePixelType, rawBytes: Uint8Array, target: Uint8Array) => VolumeChunkStatus;
    onDirectChunk?: (count: number) => void;
    prefetchConcurrency?: number;
    awaitPending?: <T>(pending: Promise<T>) => Promise<T>;
    cancelled: () => boolean;
    yieldTurn: () => Promise<void>;
    onRestart?: (totalFrames: number) => void;
  },
): Promise<AssembledVolume> {
  const chunkFrames = Math.max(1, options.chunkFrames ?? VOLUME_CHUNK_FRAMES);
  const totalSamples = plan.frames * plan.frameSamples;
  const widening: VolumePixelType[] = plan.widening.length ? plan.widening : ['float32', 'float64'];
  let typeIndex = 0;
  let pixelType = widening[typeIndex];
  let output = allocateVolumeBuffer(totalSamples, pixelType, plan.maxBytes);
  let start = 0;

  const prefetch = new Map<number, Promise<Uint8Array | null>>();
  const maxPrefetch = options.readRawChunk ? Math.max(1, options.prefetchConcurrency ?? 4) : 0;
  const schedulePrefetch = (from: number) => {
    if (!options.readRawChunk || options.cancelled()) return;
    for (let i = 0; i < maxPrefetch; i++) {
      const chunkStart = from + i * chunkFrames;
      if (chunkStart >= plan.frames) break;
      if (prefetch.has(chunkStart)) continue;
      const count = Math.min(chunkFrames, plan.frames - chunkStart);
      // Returning null falls through to decodeChunkInto so the engine reports the coded read error.
      prefetch.set(chunkStart, options.readRawChunk(chunkStart, count).catch(() => null));
    }
  };
  let heldRawStart = -1;
  let heldRawBytes: Uint8Array | null = null;

  const fallbackDecode = (chunkStart: number, count: number, target: Uint8Array): VolumeChunkStatus => {
    if (options.decodeChunkInto) {
      return options.decodeChunkInto(chunkStart, count, pixelType, target);
    }
    if (!options.decodeChunk) throw new Error('No volume chunk decoder configured');
    const result = options.decodeChunk(chunkStart, count, pixelType);
    if (result.status !== 'ok') return result.status;
    if (result.bytes.byteLength !== target.byteLength) {
      throw new Error('Decoded chunk size differs from series dimensions');
    }
    target.set(result.bytes);
    return 'ok';
  };

  while (start < plan.frames) {
    if (options.cancelled()) throw cancelledError();
    const count = Math.min(chunkFrames, plan.frames - start);
    const sampleBytes = bytesPerSample(pixelType);
    const expectedBytes = count * plan.frameSamples * sampleBytes;
    const byteOffset = start * plan.frameSamples * sampleBytes;
    const target = output.subarray(byteOffset, byteOffset + expectedBytes);

    let rawBytes: Uint8Array | null = null;
    if (options.readRawChunk) {
      if (heldRawStart === start) {
        rawBytes = heldRawBytes;
      } else {
        schedulePrefetch(start);
        const pending = prefetch.get(start)!;
        prefetch.delete(start);
        rawBytes = await (options.awaitPending ? options.awaitPending(pending) : pending);
        heldRawStart = start;
        heldRawBytes = rawBytes;
        if (options.cancelled()) throw cancelledError();
        // Overlap browser Blob reads for upcoming chunks with synchronous Wasm decoding of this chunk.
        schedulePrefetch(start + count);
      }
    }

    let status: VolumeChunkStatus;
    if (rawBytes !== null && plan.rawVolume?.directPixelType === pixelType && rawBytes.byteLength === expectedBytes) {
      target.set(rawBytes);
      options.onDirectChunk?.(count);
      status = 'ok';
    } else if (rawBytes !== null && options.decodeRawChunk) {
      status = options.decodeRawChunk(start, count, pixelType, rawBytes, target);
    } else {
      status = fallbackDecode(start, count, target);
    }

    if (status === 'ok') {
      heldRawStart = -1;
      heldRawBytes = null;
      start += count;
      if (start < plan.frames) await options.yieldTurn();
      continue;
    }

    if (status === 'typeDoesNotFit') {
      const completedSamples = start * plan.frameSamples;
      let widened: Uint8Array | null = null;
      while (typeIndex + 1 < widening.length) {
        typeIndex += 1;
        const candidate = widening[typeIndex];
        widened = widenDecodedPrefix(output, pixelType, candidate, completedSamples, totalSamples, plan.maxBytes);
        if (widened) {
          pixelType = candidate;
          output = widened;
          break;
        }
      }
      if (!widened) throw new Error('Physical pixel values need floating point storage');
      await options.yieldTurn();
      continue;
    }

    // Float64Required: restart from frame 0 so earlier frames that had 32-bit integer or float64 inputs keep full precision.
    const f64Index = widening.indexOf('float64');
    if (f64Index < 0 || pixelType === 'float64') {
      throw new Error('Physical pixels require float64 precision');
    }
    heldRawStart = -1;
    heldRawBytes = null;
    prefetch.clear();
    typeIndex = f64Index;
    pixelType = 'float64';
    output = allocateVolumeBuffer(totalSamples, pixelType, plan.maxBytes);
    start = 0;
    options.onRestart?.(plan.frames);
    await options.yieldTurn();
  }

  if (options.cancelled()) throw cancelledError();
  return { bytes: output, pixelType, components: plan.components };
}
