import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assembleVolumeChunks,
  type VolumeChunkResult,
  type VolumePixelType,
  type VolumePlan,
} from '../src/web/volumeAssembly';

function planFor(frames: number, frameSamples: number, widening: VolumePixelType[], maxBytes = 1024 * 1024 * 1024): VolumePlan {
  return { cached: false, frames, frameSamples, components: 1, widening, chunkable: true, maxBytes };
}

function encodeChunk(values: number[], pixelType: VolumePixelType): Uint8Array {
  if (pixelType === 'uint8') return new Uint8Array(values);
  if (pixelType === 'int16') return new Uint8Array(new Int16Array(values).buffer);
  if (pixelType === 'uint16') return new Uint8Array(new Uint16Array(values).buffer);
  if (pixelType === 'float32') return new Uint8Array(new Float32Array(values).buffer);
  return new Uint8Array(new Float64Array(values).buffer);
}

describe('chunked browser volume assembly', () => {
  it('assembles chunks in order and yields between chunks for preemption', async () => {
    const events: string[] = [];
    const frames = [
      [10, -20],
      [30, -40],
      [50, -60],
      [70, -80],
      [90, -100],
    ];
    const volume = await assembleVolumeChunks(planFor(5, 2, ['int16', 'float32', 'float64']), {
      chunkFrames: 2,
      decodeChunk: (start, count, pixelType) => {
        events.push(`chunk:${start}:${count}:${pixelType}`);
        const slice = frames.slice(start, start + count).flat();
        return { status: 'ok', bytes: encodeChunk(slice, pixelType), pixelType, components: 1 };
      },
      cancelled: () => false,
      yieldTurn: async () => { events.push('yield'); },
    });
    assert.equal(volume.pixelType, 'int16');
    assert.equal(volume.components, 1);
    assert.deepEqual([...new Int16Array(volume.bytes.buffer)], [10, -20, 30, -40, 50, -60, 70, -80, 90, -100]);
    assert.deepEqual(events, [
      'chunk:0:2:int16',
      'yield',
      'chunk:2:2:int16',
      'yield',
      'chunk:4:1:int16',
    ]);
  });

  it('losslessly widens int16 to uint16 when earlier slices are non-negative without re-decoding chunk 0', async () => {
    const calls: string[] = [];
    const frames = [[0, 100], [200, 300], [40000, 50000], [60000, 65535]];
    const volume = await assembleVolumeChunks(planFor(4, 2, ['int16', 'uint16', 'float32', 'float64']), {
      chunkFrames: 2,
      decodeChunk: (start, count, pixelType): VolumeChunkResult => {
        calls.push(`${start}:${pixelType}`);
        const slice = frames.slice(start, start + count).flat();
        if (pixelType === 'int16' && slice.some(v => v > 32767)) return { status: 'typeDoesNotFit' };
        return { status: 'ok', bytes: encodeChunk(slice, pixelType), pixelType, components: 1 };
      },
      cancelled: () => false,
      yieldTurn: async () => {},
    });
    assert.equal(volume.pixelType, 'uint16');
    assert.deepEqual([...new Uint16Array(volume.bytes.buffer)], frames.flat());
    // Chunk 0 was decoded once as int16 and widened in JS; chunk 2 retried as uint16.
    assert.deepEqual(calls, ['0:int16', '2:int16', '2:uint16']);
  });

  it('skips uint16 and widens directly to float32 when earlier int16 slices contain negative values', async () => {
    const calls: string[] = [];
    const frames = [[-1000, 0], [500, 1000], [40000, 41000]];
    const volume = await assembleVolumeChunks(planFor(3, 2, ['int16', 'uint16', 'float32', 'float64']), {
      chunkFrames: 2,
      decodeChunk: (start, count, pixelType): VolumeChunkResult => {
        calls.push(`${start}:${pixelType}`);
        const slice = frames.slice(start, start + count).flat();
        if (pixelType === 'int16' && slice.some(v => v > 32767)) return { status: 'typeDoesNotFit' };
        return { status: 'ok', bytes: encodeChunk(slice, pixelType), pixelType, components: 1 };
      },
      cancelled: () => false,
      yieldTurn: async () => {},
    });
    assert.equal(volume.pixelType, 'float32');
    assert.deepEqual([...new Float32Array(volume.bytes.buffer)], [-1000, 0, 500, 1000, 40000, 41000]);
    assert.deepEqual(calls, ['0:int16', '2:int16', '2:float32']);
  });

  it('restarts from frame 0 when a later chunk requires float64 precision', async () => {
    const calls: string[] = [];
    const restarts: number[] = [];
    const exact = [16_777_217, 16_777_219, 1_000_000_001, 1_000_000_003];
    const volume = await assembleVolumeChunks(planFor(4, 1, ['float32', 'float64']), {
      chunkFrames: 2,
      decodeChunk: (start, count, pixelType): VolumeChunkResult => {
        calls.push(`${start}:${pixelType}`);
        if (pixelType === 'float32' && start >= 2) return { status: 'float64Required' };
        return { status: 'ok', bytes: encodeChunk(exact.slice(start, start + count), pixelType), pixelType, components: 1 };
      },
      cancelled: () => false,
      yieldTurn: async () => {},
      onRestart: total => restarts.push(total),
    });
    assert.equal(volume.pixelType, 'float64');
    assert.deepEqual([...new Float64Array(volume.bytes.buffer)], exact);
    assert.deepEqual(restarts, [4]);
    assert.deepEqual(calls, ['0:float32', '2:float32', '0:float64', '2:float64']);
  });

  it('stops cleanly when cancelled between chunks and enforces the maxBytes limit', async () => {
    let stop = false;
    const decodedRanges: Array<[number, number]> = [];
    await assert.rejects(
      assembleVolumeChunks(planFor(4, 2, ['int16', 'float32']), {
        chunkFrames: 2,
        decodeChunk: (start, count, pixelType) => {
          decodedRanges.push([start, count]);
          return { status: 'ok', bytes: encodeChunk(Array(count * 2).fill(start), pixelType), pixelType, components: 1 };
        },
        cancelled: () => stop,
        yieldTurn: async () => { stop = true; },
      }),
      /job\.cancelled/,
    );
    assert.deepEqual(decodedRanges, [[0, 2]]);

    await assert.rejects(
      assembleVolumeChunks(planFor(10, 10, ['int16', 'float32'], 100), {
        chunkFrames: 5,
        decodeChunk: () => { throw new Error('should not decode past byte limit'); },
        cancelled: () => false,
        yieldTurn: async () => {},
      }),
      /1 GiB decoded output limit/,
    );
  });

  it('copies identity raw chunks directly and overlaps prefetch with processing', async () => {
    const frames = [[10, -20], [30, -40], [50, -60], [70, -80], [90, -100], [110, -120], [130, -140], [150, -160]];
    const events: string[] = [];
    const deferred = new Map<number, { resolve: (bytes: Uint8Array | null) => void }>();
    const stepped: number[] = [];
    const plan: VolumePlan = {
      ...planFor(8, 2, ['int16', 'float32']),
      rawVolume: {
        directPixelType: 'int16',
        frames: frames.map((_, i) => ({ fileId: i + 1, fileSize: 100, offset: 0, byteLen: 4 })),
      },
    };
    const promise = assembleVolumeChunks(plan, {
      chunkFrames: 2,
      prefetchConcurrency: 2,
      readRawChunk: (start) => {
        events.push(`read:${start}`);
        return new Promise<Uint8Array | null>(resolve => { deferred.set(start, { resolve }); });
      },
      decodeRawChunk: () => { throw new Error('direct copy must not invoke decodeRawChunk'); },
      onDirectChunk: count => {
        events.push(`direct:${count}`);
        stepped.push(count);
      },
      cancelled: () => false,
      yieldTurn: async () => {},
    });

    // Initial schedulePrefetch(0) with concurrency 2 starts chunks 0 and 2, not chunk 4.
    assert.deepEqual(events, ['read:0', 'read:2']);
    deferred.get(0)!.resolve(encodeChunk(frames.slice(0, 2).flat(), 'int16'));
    await Promise.resolve();
    await Promise.resolve();
    // Resolving chunk 0 triggers post-await schedulePrefetch(2) -> starts chunk 4 BEFORE chunk 0's direct copy completes.
    assert.deepEqual(events.slice(0, 4), ['read:0', 'read:2', 'read:4', 'direct:2']);
    assert.equal(deferred.has(6), false);

    // Resolve chunks 2, 4, 6 in order; resolving chunk 2 schedules chunk 6 before chunk 2 copies.
    deferred.get(2)!.resolve(encodeChunk(frames.slice(2, 4).flat(), 'int16'));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(deferred.has(6), true);
    const read6Idx = events.indexOf('read:6');
    const secondDirectIdx = events.indexOf('direct:2', 4);
    assert.ok(read6Idx > 0 && read6Idx < secondDirectIdx, `expected read:6 before second direct copy: ${events.join(', ')}`);

    deferred.get(4)!.resolve(encodeChunk(frames.slice(4, 6).flat(), 'int16'));
    deferred.get(6)!.resolve(encodeChunk(frames.slice(6, 8).flat(), 'int16'));
    const volume = await promise;
    assert.equal(volume.pixelType, 'int16');
    assert.deepEqual([...new Int16Array(volume.bytes.buffer)], frames.flat());
    assert.deepEqual(stepped, [2, 2, 2, 2]);
  });

  it('reuses fetched raw bytes across type widening and falls back when a raw read returns null or rejects', async () => {
    const frames = [[0, 100], [200, 300], [40000, 50000], [60000, 65535], [10, 20], [30, 40]];
    const readCalls: number[] = [];
    const fallbackCalls: string[] = [];
    const plan: VolumePlan = {
      ...planFor(6, 2, ['int16', 'uint16', 'float32']),
      rawVolume: {
        directPixelType: null,
        frames: frames.map((_, i) => ({ fileId: i + 1, fileSize: 100, offset: 0, byteLen: 4 })),
      },
    };
    const volume = await assembleVolumeChunks(plan, {
      chunkFrames: 2,
      readRawChunk: async (start, count) => {
        readCalls.push(start);
        if (start === 0) return null; // Exercise null fallback to decodeChunkInto.
        if (start === 4) throw new Error('simulated transient Blob read failure'); // Exercise rejected read fallback.
        return encodeChunk(frames.slice(start, start + count).flat(), 'uint16');
      },
      decodeRawChunk: (_start, count, pixelType, rawBytes, target) => {
        const stored = new Uint16Array(rawBytes.buffer, rawBytes.byteOffset, count * 2);
        if (pixelType === 'int16' && [...stored].some(v => v > 32767)) return 'typeDoesNotFit';
        target.set(encodeChunk([...stored], pixelType));
        return 'ok';
      },
      decodeChunkInto: (start, count, pixelType, target) => {
        fallbackCalls.push(`${start}:${pixelType}`);
        target.set(encodeChunk(frames.slice(start, start + count).flat(), pixelType));
        return 'ok';
      },
      cancelled: () => false,
      yieldTurn: async () => {},
    });
    assert.equal(volume.pixelType, 'uint16');
    assert.deepEqual([...new Uint16Array(volume.bytes.buffer)], frames.flat());
    // Chunk 2 was fetched once even though it triggered int16 -> uint16 widening.
    assert.deepEqual(readCalls, [0, 2, 4]);
    assert.deepEqual(fallbackCalls, ['0:int16', '4:uint16']);
  });

  it('stops cleanly when cancelled while a prefetched raw read is awaited', async () => {
    let isCancelled = false;
    let decoded = 0;
    let resolveRead!: (bytes: Uint8Array | null) => void;
    const plan: VolumePlan = {
      ...planFor(4, 2, ['int16', 'float32']),
      rawVolume: {
        directPixelType: null,
        frames: Array.from({ length: 4 }, (_, i) => ({ fileId: i + 1, fileSize: 100, offset: 0, byteLen: 4 })),
      },
    };
    const promise = assembleVolumeChunks(plan, {
      chunkFrames: 2,
      prefetchConcurrency: 1,
      readRawChunk: () => new Promise<Uint8Array | null>(resolve => { resolveRead = resolve; }),
      decodeRawChunk: () => { decoded++; return 'ok'; },
      cancelled: () => isCancelled,
      yieldTurn: async () => {},
    });
    isCancelled = true;
    resolveRead(new Uint8Array(8));
    await assert.rejects(promise, /job\.cancelled/);
    assert.equal(decoded, 0);
  });

  it('clears in-flight prefetched reads and restarts from frame 0 on float64Required', async () => {
    const frames = [[1, 2], [3, 4], [1e12 + 0.125, -1e12 - 0.25], [5, 6]];
    const readStarts: number[] = [];
    const restarts: number[] = [];
    let pendingLater: ((bytes: Uint8Array | null) => void) | null = null;
    let chunk3Calls = 0;
    const plan: VolumePlan = {
      ...planFor(4, 2, ['float32', 'float64']),
      rawVolume: {
        directPixelType: null,
        frames: frames.map((_, i) => ({ fileId: i + 1, fileSize: 100, offset: 0, byteLen: 16 })),
      },
    };
    const promise = assembleVolumeChunks(plan, {
      chunkFrames: 1,
      prefetchConcurrency: 2,
      readRawChunk: (start) => {
        readStarts.push(start);
        if (start === 3 && chunk3Calls++ === 0) {
          // Hold chunk 3 read in flight while chunk 2 triggers float64Required.
          return new Promise<Uint8Array | null>(resolve => { pendingLater = resolve; });
        }
        return Promise.resolve(encodeChunk(frames[start], 'float64'));
      },
      decodeRawChunk: (start, _count, pixelType, rawBytes, target) => {
        const values = [...new Float64Array(rawBytes.buffer, rawBytes.byteOffset, 2)];
        if (start === 2 && pixelType === 'float32') return 'float64Required';
        target.set(encodeChunk(values, pixelType));
        return 'ok';
      },
      cancelled: () => false,
      yieldTurn: async () => {},
      onRestart: total => restarts.push(total),
    });
    const volume = await promise;
    assert.notEqual(pendingLater, null);
    pendingLater!(encodeChunk(frames[3], 'float64'));
    assert.equal(volume.pixelType, 'float64');
    assert.deepEqual([...new Float64Array(volume.bytes.buffer)], frames.flat());
    assert.deepEqual(restarts, [4]);
    // Chunk 3 was prefetched before restart and re-fetched cleanly after prefetch.clear().
    assert.equal(readStarts.filter(s => s === 3).length, 2);
  });

  it('propagates errors thrown by decodeRawChunk', async () => {
    const plan: VolumePlan = {
      ...planFor(2, 2, ['int16', 'float32']),
      rawVolume: {
        directPixelType: null,
        frames: Array.from({ length: 2 }, (_, i) => ({ fileId: i + 1, fileSize: 100, offset: 0, byteLen: 4 })),
      },
    };
    await assert.rejects(
      assembleVolumeChunks(plan, {
        chunkFrames: 2,
        readRawChunk: async () => new Uint8Array(8),
        decodeRawChunk: () => { throw new Error('corrupt raw payload'); },
        cancelled: () => false,
        yieldTurn: async () => {},
      }),
      /corrupt raw payload/,
    );
  });
});
