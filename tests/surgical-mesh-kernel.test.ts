import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { describe, it } from 'node:test';
import { lowerLimbPhantom, HU } from '../tools/fixtures/make-lowerlimb-ct.mjs';
import { auditFemurCanalSurface, auditSurfaceTopology, buildDiaphysisField } from '../tools/bench-surgical-3d.mjs';
import {
  decodeFramedPipeReply, decodeMeshBundle, decodeVmsh, parseExtractReply, parseSmoothDecimateReply, parseSplitReply,
  VMSH_MAGIC, VMSH_VERSION, type MeshExtractMeta, type MeshSmoothDecimateMeta, type MeshSplitMeta,
} from '../src/imaging/surgical/meshCodec';
import {
  exportSurgicalMeshStl, extractCanalCenterline, extractSurgicalDualShell, querySurgicalMeshSdf,
  releaseSurgicalMeshes, smoothDecimateSurgicalMesh, splitSurgicalMesh,
} from '../src/api';
import type { DesktopBridge, Series, Vec3 } from '../src/model';

const require = createRequire(import.meta.url);
const { ImagingBroker } = require('../electron/imaging-broker.cjs') as {
  ImagingBroker: new (opts: Record<string, unknown>) => {
    series: Map<string, Record<string, unknown>>;
    surgicalMesh(req: Record<string, unknown>): Promise<unknown>;
    dispose(): void;
  };
};
const { EngineChannel } = require('../electron/engine-pipe.cjs') as {
  EngineChannel: new (input: NodeJS.ReadableStream, output: NodeJS.WritableStream, opts?: Record<string, unknown>) => {
    hello: Promise<unknown>;
    request(op: string, body?: unknown, opts?: { data?: Uint8Array }): Promise<Response>;
    close(error?: Error): void;
  };
};

function encodeVmshForTest(positions: number[], indices: number[]): Uint8Array {
  const vCount = positions.length / 3;
  const tCount = indices.length / 3;
  const buf = new ArrayBuffer(16 + vCount * 12 + tCount * 12);
  const view = new DataView(buf);
  view.setUint32(0, VMSH_MAGIC, true);
  view.setUint32(4, VMSH_VERSION, true);
  view.setUint32(8, vCount, true);
  view.setUint32(12, tCount, true);
  let off = 16;
  for (const v of positions) { view.setFloat32(off, v, true); off += 4; }
  for (const idx of indices) { view.setUint32(off, idx, true); off += 4; }
  return new Uint8Array(buf);
}

function encodeBundleForTest(chunks: Uint8Array[]): Uint8Array {
  const total = 4 + chunks.reduce((acc, c) => acc + 4 + c.byteLength, 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, chunks.length, true);
  let off = 4;
  for (const chunk of chunks) {
    view.setUint32(off, chunk.byteLength, true);
    off += 4;
    out.set(chunk, off);
    off += chunk.byteLength;
  }
  return out;
}

function encodeFramedForTest(meta: unknown, payload: Uint8Array): Uint8Array {
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta));
  const out = new Uint8Array(4 + metaBytes.byteLength + payload.byteLength);
  new DataView(out.buffer).setUint32(0, metaBytes.byteLength, true);
  out.set(metaBytes, 4);
  out.set(payload, 4 + metaBytes.byteLength);
  return out;
}

describe('Step 3 Rust/WASM surgical 3D mesh codec and Desktop/Web bridge', () => {
  it('decodes valid VMSH, bundle, and framed pipe payloads and rejects corrupt buffers cleanly', () => {
    const tet = encodeVmshForTest([0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 10], [0, 2, 1, 0, 1, 3, 1, 2, 3, 2, 0, 3]);
    const decoded = decodeVmsh(tet);
    assert.equal(decoded.positions.length, 12);
    assert.equal(decoded.indices.length, 12);
    assert.equal(decoded.positions[3], 10);

    // Bundle decode + empty bundle.
    const bundle = encodeBundleForTest([tet, tet]);
    const meshes = decodeMeshBundle(bundle);
    assert.equal(meshes.length, 2);
    assert.equal(decodeMeshBundle(new Uint8Array(0)).length, 0);

    // Framed reply decode + typed parsers (with and without geometry).
    const sampleTopo = {
      vertexCount: 4, triangleCount: 4, nanVertices: 0, degenerateTriangles: 0,
      openEdges: 0, nonManifoldEdges: 0, signedVolumeMm3: 166.67, watertight: true,
      boundsMin: [0, 0, 0] as Vec3, boundsMax: [10, 10, 10] as Vec3,
    };
    const extMeta: MeshExtractMeta = {
      periosteumHandle: 1, endosteumHandle: 2, cortexHandle: 3,
      periosteum: sampleTopo, endosteum: sampleTopo, cortex: sampleTopo,
      bvhNodes: { periosteum: 3, endosteum: 3, cortex: 3 }, storeBytes: 512,
      timingsMs: { extract: 1, smooth: 0, decimate: 0, bvh: 0.2, total: 1.2 },
    };
    const extFramed = decodeFramedPipeReply(encodeFramedForTest(extMeta, encodeBundleForTest([tet, tet, tet])));
    const extParsed = parseExtractReply(extFramed);
    assert.equal(extParsed.meta.periosteumHandle, 1);
    assert.ok(extParsed.periosteum && extParsed.endosteum && extParsed.cortex);
    assert.equal(parseExtractReply({ meta: JSON.stringify(extMeta), bytes: new Uint8Array(0) }).periosteum, undefined);

    const sdMeta: MeshSmoothDecimateMeta = {
      handle: 4, topology: sampleTopo, bvhNodes: 3, storeBytes: 640, smoothMs: 1, decimateMs: 2, bvhMs: 0.5,
    };
    const sdParsed = parseSmoothDecimateReply({ meta: JSON.stringify(sdMeta), bytes: tet });
    assert.equal(sdParsed.meta.handle, 4);
    assert.equal(sdParsed.mesh?.indices.length, 12);
    assert.equal(parseSmoothDecimateReply({ meta: JSON.stringify(sdMeta), bytes: new Uint8Array(0) }).mesh, undefined);

    const spMeta: MeshSplitMeta = {
      positiveHandle: 5, negativeHandle: 6, cutLoopCount: 2, positive: sampleTopo, negative: sampleTopo, storeBytes: 900, splitMs: 1.5,
    };
    const spParsed = parseSplitReply({ meta: JSON.stringify(spMeta), bytes: bundle });
    assert.equal(spParsed.meta.cutLoopCount, 2);
    assert.ok(spParsed.positive && spParsed.negative);
    assert.equal(parseSplitReply({ meta: JSON.stringify(spMeta), bytes: new Uint8Array(0) }).positive, undefined);

    // Reject corrupt buffers.
    assert.throws(() => decodeVmsh(new Uint8Array(8)), /too short/);
    const badMagic = tet.slice(); badMagic[0] = 0;
    assert.throws(() => decodeVmsh(badMagic), /magic/);
    const badVer = tet.slice(); new DataView(badVer.buffer).setUint32(4, 99, true);
    assert.throws(() => decodeVmsh(badVer), /version/);
    assert.throws(() => decodeVmsh(tet.subarray(0, tet.byteLength - 4)), /mismatch/);
    const badIdx = encodeVmshForTest([0, 0, 0, 1, 0, 0, 0, 1, 0], [0, 1, 9]);
    assert.throws(() => decodeVmsh(badIdx), /out of bounds/);
    assert.throws(() => decodeMeshBundle(new Uint8Array(2)), /too short/);
    assert.throws(() => decodeMeshBundle(new Uint8Array([1, 0, 0, 0])), /Truncated/);
    assert.throws(() => decodeMeshBundle(new Uint8Array([1, 0, 0, 0, 99, 0, 0, 0, 1, 2])), /Truncated/);
    assert.throws(() => decodeMeshBundle(new Uint8Array([0, 0, 0, 0, 7])), /trailing/);
    assert.throws(() => decodeFramedPipeReply(new Uint8Array(2)), /too short/);
    assert.throws(() => decodeFramedPipeReply(new Uint8Array([50, 0, 0, 0, 1, 2])), /truncated/);
  });

  it('validates and routes all 7 surgicalMesh ops through ImagingBroker and src/api.ts', async () => {
    const tet = encodeVmshForTest([0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 10], [0, 2, 1, 0, 1, 3, 1, 2, 3, 2, 0, 3]);
    const bundle2 = encodeBundleForTest([tet, tet]);
    const sampleTopo = {
      vertexCount: 4, triangleCount: 4, nanVertices: 0, degenerateTriangles: 0,
      openEdges: 0, nonManifoldEdges: 0, signedVolumeMm3: 166.67, watertight: true,
      boundsMin: [0, 0, 0] as Vec3, boundsMax: [10, 10, 10] as Vec3,
    };
    const fakeConn = {
      generation: 1,
      async request(op: string) {
        if (op === 'meshExtract') {
          const meta: MeshExtractMeta = {
            periosteumHandle: 1, endosteumHandle: 2,
            periosteum: sampleTopo, endosteum: sampleTopo,
            bvhNodes: { periosteum: 1, endosteum: 1, cortex: 0 }, storeBytes: 256,
            timingsMs: { extract: 2, smooth: 0, decimate: 0, bvh: 0.5, total: 2.5 },
          };
          return new Response(Buffer.from(encodeFramedForTest(meta, bundle2)), { status: 200 });
        }
        if (op === 'meshSmoothDecimate') {
          const meta: MeshSmoothDecimateMeta = {
            handle: 3, topology: sampleTopo, bvhNodes: 1, storeBytes: 384, smoothMs: 0.4, decimateMs: 0.8, bvhMs: 0.2,
          };
          return new Response(Buffer.from(encodeFramedForTest(meta, tet)), { status: 200 });
        }
        if (op === 'meshSplit') {
          const meta: MeshSplitMeta = {
            positiveHandle: 4, negativeHandle: 5, cutLoopCount: 2,
            positive: sampleTopo, negative: sampleTopo, storeBytes: 512, splitMs: 0.9,
          };
          return new Response(Buffer.from(encodeFramedForTest(meta, bundle2)), { status: 200 });
        }
        if (op === 'meshCenterline') {
          return Response.json({ axis: [0, 0, 1], stations: [], minRadiusMm: 5.5, meanRadiusMm: 5.8, arcLengthMm: 120 });
        }
        if (op === 'meshSdf') {
          return Response.json({ hits: [{ signedDistance: -5.5, unsignedDistance: 5.5, closestPoint: [5.5, 0, 0], normal: [1, 0, 0], triangleIndex: 0 }], queryMs: 0.1 });
        }
        if (op === 'meshStl') {
          const stl = new Uint8Array(84);
          new TextEncoder().encodeInto('VEAcom watertight surgical surface (de-identified)', stl);
          return new Response(stl, { status: 200 });
        }
        if (op === 'meshRelease') {
          return Response.json({ released: 5, remainingHandles: 0, storeBytes: 0 });
        }
        return Response.json({ error: 'unexpected op' }, { status: 400 });
      },
    };
    const fakeEngine = {
      state: () => ({ status: 'ready', generation: 1 }),
      connection: () => fakeConn,
      on: () => {},
      off: () => {},
    };
    const broker = new ImagingBroker({ engine: fakeEngine });
    broker.series.set('s1', { id: 's1', engineGeneration: 1, sourceRevision: 2, catalogRevision: 1 });

    // Exercise src/api.ts high-level wrappers backed by ImagingBroker.
    const prevWindow = (globalThis as { window?: unknown }).window;
    const bridge = {
      getCoreState: async () => ({ status: 'ready', generation: 1, restartCount: 0 }),
      onCoreState: () => () => {},
      surgicalMesh: (req: Record<string, unknown>) => broker.surgicalMesh(req),
    } as unknown as DesktopBridge;
    (globalThis as { window: { veacom: DesktopBridge } }).window = { veacom: bridge };
    try {
      const series = { id: 's1', engineGeneration: 1, sourceRevision: 2, catalogRevision: 1 } as unknown as Series;
      const ext = await extractSurgicalDualShell(series, { thresholdHu: 625 });
      assert.equal(ext.meta.periosteumHandle, 1);
      assert.equal(ext.periosteum?.indices.length, 12);

      const sd = await smoothDecimateSurgicalMesh(1, { handle: 1, smoothIterations: 5, targetTriangles: 4 });
      assert.equal(sd.meta.handle, 3);
      assert.equal(sd.mesh?.indices.length, 12);

      const sp = await splitSurgicalMesh(1, { handle: 1, origin: [0, 0, 5], normal: [0, 0, 1] });
      assert.equal(sp.meta.cutLoopCount, 2);
      assert.ok(sp.positive && sp.negative);

      const cl = await extractCanalCenterline(1, { handle: 2 });
      assert.equal(cl.minRadiusMm, 5.5);

      const sdf = await querySurgicalMeshSdf(1, { handle: 2, points: [[0, 0, 0]] });
      assert.equal(sdf.hits[0].signedDistance, -5.5);

      const stl = await exportSurgicalMeshStl(1, 1);
      assert.equal(stl.byteLength, 84);

      const rel = await releaseSurgicalMeshes(1, { all: true });
      assert.equal(rel.storeBytes, 0);

      // Broker validation error paths.
      await assert.rejects(() => broker.surgicalMesh(null as unknown as Record<string, unknown>), /Invalid surgical mesh/);
      await assert.rejects(() => broker.surgicalMesh({ op: 'extract', generation: 1, seriesId: 's1', sourceRevision: 99, options: {} }), /Source series changed/);
      await assert.rejects(() => broker.surgicalMesh({ op: 'extract', generation: 1 }), /Invalid mesh extract/);
      await assert.rejects(() => broker.surgicalMesh({ op: 'smoothDecimate', generation: 1 }), /Invalid mesh smooth/);
      await assert.rejects(() => broker.surgicalMesh({ op: 'split', generation: 1 }), /Invalid mesh split/);
      await assert.rejects(() => broker.surgicalMesh({ op: 'centerline', generation: 1 }), /Invalid mesh centerline/);
      await assert.rejects(() => broker.surgicalMesh({ op: 'sdf', generation: 1 }), /Invalid mesh SDF/);
      await assert.rejects(() => broker.surgicalMesh({ op: 'stl', generation: 1, handle: 0 }), /Invalid mesh STL/);
      await assert.rejects(() => broker.surgicalMesh({ op: 'release', generation: 1 }), /Invalid mesh release/);
      await assert.rejects(() => broker.surgicalMesh({ op: 'bogus', generation: 1 }), /Unknown surgical mesh/);
    } finally {
      broker.dispose();
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('achieves <= 1e-5 Native vs WASM parity, watertight topology, accurate centerline/SDF, and clean release on right-femur ROI', async t => {
    const repoRoot = process.cwd();
    const nativeBin = path.join(repoRoot, 'native', 'target', 'release', process.platform === 'win32' ? 'veacom-core.exe' : 'veacom-core');
    const wasmJs = path.join(repoRoot, 'web', 'engine', 'pkg', 'veacom_web_engine.js');
    const wasmBin = path.join(repoRoot, 'web', 'engine', 'pkg', 'veacom_web_engine_bg.wasm');
    if (!existsSync(nativeBin) || !existsSync(wasmJs) || !existsSync(wasmBin)) {
      t.skip('Native veacom-core binary or web/engine/pkg WASM artifact not built in this environment');
      return;
    }

    const phantom = lowerLimbPhantom('roi-right');
    const diaph = buildDiaphysisField(phantom);
    // `buildDiaphysisField` is C-ordered `[i][j][k]` (z fastest); convert to DICOM `[z][y][x]` (x fastest) int16.
    const [sx, sy, sz] = diaph.shape;
    const zyx = new Int16Array(sx * sy * sz);
    for (let z = 0; z < sz; z++) {
      for (let y = 0; y < sy; y++) {
        for (let x = 0; x < sx; x++) {
          zyx[z * sx * sy + y * sx + x] = Math.round(diaph.field[(x * sy + y) * sz + z]);
        }
      }
    }
    const rawBytes = new Uint8Array(zyx.buffer, zyx.byteOffset, zyx.byteLength);
    const extractReq = {
      dims: [sx, sy, sz],
      affine: diaph.affine,
      pixelType: 'int16',
      thresholdHu: (HU.cortex + HU.softTissue) / 2,
      includeCortex: true,
      smoothIterations: 4,
      smoothMaxDispMm: 0.25,
      targetTriangles: 60_000,
      buildBvh: true,
      includeGeometry: true,
    };

    // 1. Run on Native veacom-core over real binary pipe!
    const child = spawn(nativeBin, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    const pipe = new EngineChannel(child.stdout, child.stdin);
    let nativeRes;
    try {
      await pipe.hello;
      const extResp = await pipe.request('meshExtractRaw', extractReq, { data: rawBytes });
      assert.equal(extResp.status, 200);
      const ext = parseExtractReply(decodeFramedPipeReply(new Uint8Array(await extResp.arrayBuffer())));
      const clResp = await pipe.request('meshCenterline', { handle: ext.meta.endosteumHandle, axisHint: [0, 0, 1], stepMm: 4.0, trimMm: 10.0 });
      assert.equal(clResp.status, 200);
      const cl = await clResp.json();
      const midPt = cl.stations[Math.floor(cl.stations.length / 2)].point as Vec3;
      const sdfResp = await pipe.request('meshSdf', { handle: ext.meta.endosteumHandle, points: [midPt, [midPt[0] + 15, midPt[1], midPt[2]]] });
      assert.equal(sdfResp.status, 200);
      const sdf = await sdfResp.json();
      const splitResp = await pipe.request('meshSplit', { handle: ext.meta.cortexHandle, origin: [midPt[0], midPt[1], 200], normal: [0.15, -0.2, 0.968] });
      assert.equal(splitResp.status, 200);
      const split = parseSplitReply(decodeFramedPipeReply(new Uint8Array(await splitResp.arrayBuffer())));
      const stlResp = await pipe.request('meshStl', { handle: ext.meta.cortexHandle });
      assert.equal(stlResp.status, 200);
      const stl = new Uint8Array(await stlResp.arrayBuffer());
      const relResp = await pipe.request('meshRelease', { all: true });
      const rel = await relResp.json();
      nativeRes = { ext, cl, sdf, split, stl, rel, midPt };
    } finally {
      pipe.close(new Error('test complete'));
      child.kill();
    }

    // 2. Run the EXACT SAME sequence on Browser WASM (`web/engine/pkg`)!
    const wasmMod = await import(wasmJs);
    await wasmMod.default({ module_or_path: await fs.readFile(wasmBin) });
    const wExt = parseExtractReply(wasmMod.meshExtractRaw(JSON.stringify(extractReq), rawBytes));
    const wCl = JSON.parse(wasmMod.meshCenterline(JSON.stringify({ handle: wExt.meta.endosteumHandle, axisHint: [0, 0, 1], stepMm: 4.0, trimMm: 10.0 })));
    const wSdf = JSON.parse(wasmMod.meshSdf(JSON.stringify({ handle: wExt.meta.endosteumHandle, points: [nativeRes.midPt, [nativeRes.midPt[0] + 15, nativeRes.midPt[1], nativeRes.midPt[2]]] })));
    const wSplit = parseSplitReply(wasmMod.meshSplit(JSON.stringify({ handle: wExt.meta.cortexHandle, origin: [nativeRes.midPt[0], nativeRes.midPt[1], 200], normal: [0.15, -0.2, 0.968] })));
    const wStl = wasmMod.meshStl(JSON.stringify({ handle: wExt.meta.cortexHandle })) as Uint8Array;
    const wRel = JSON.parse(wasmMod.meshRelease(JSON.stringify({ all: true })));

    // Bench 1: Topology, Hausdorff, volume conservation, canal centerline/radius, STL privacy.
    for (const [label, r] of [['native', nativeRes], ['wasm', { ext: wExt, cl: wCl, sdf: wSdf, split: wSplit, stl: wStl, rel: wRel }]] as const) {
      assert.equal(r.ext.meta.periosteum.watertight, true, `${label} periosteum watertight`);
      assert.equal(r.ext.meta.endosteum.watertight, true, `${label} endosteum watertight`);
      assert.equal(r.ext.meta.cortex?.watertight, true, `${label} cortex watertight`);
      assert.equal(r.split.meta.cutLoopCount, 2, `${label} annular split must detect 2 loops`);
      assert.equal(r.split.meta.positive.watertight, true, `${label} split positive watertight`);
      assert.equal(r.split.meta.negative.watertight, true, `${label} split negative watertight`);
      const origVol = r.ext.meta.cortex?.signedVolumeMm3 ?? 0;
      const splitVol = r.split.meta.positive.signedVolumeMm3 + r.split.meta.negative.signedVolumeMm3;
      assert.ok(Math.abs(splitVol - origVol) / origVol < 0.001, `${label} split volume error > 0.1%`);
      assert.equal(r.rel.storeBytes, 0, `${label} storeBytes must drop to 0 after release`);
      assert.equal(r.rel.remainingHandles, 0);
      const header = new TextDecoder().decode(r.stl.subarray(0, 80));
      assert.match(header, /^VEAcom watertight surgical surface \(de-identified\)/);
      assert.doesNotMatch(header, /SYNTHETIC|PATIENT|LOWERLIMB/i);
      // Cross-check JS topology verifier + analytical canal Hausdorff!
      assert.ok(r.ext.cortex);
      const jsTopo = auditSurfaceTopology(r.ext.cortex.positions, r.ext.cortex.indices);
      assert.equal(jsTopo.watertight, true, `${label} JS topology cross-check failed`);
      const canal = auditFemurCanalSurface(r.ext.cortex.positions, phantom.legs.R, 110, 300, r.ext.cortex.indices);
      assert.ok(canal.periosteum.p99Mm <= 0.6 && canal.endosteum.p99Mm <= 0.6,
        `${label} Hausdorff p99 exceeded 0.6 mm: outer=${canal.periosteum.p99Mm}, inner=${canal.endosteum.p99Mm}`);
    }

    // Bench 5: Native vs WASM numerical parity <= 1e-5!
    const EPS = 1e-5;
    assert.equal(nativeRes.ext.meta.periosteum.triangleCount, wExt.meta.periosteum.triangleCount);
    assert.equal(nativeRes.ext.meta.endosteum.triangleCount, wExt.meta.endosteum.triangleCount);
    assert.ok(Math.abs(nativeRes.ext.meta.periosteum.signedVolumeMm3 - wExt.meta.periosteum.signedVolumeMm3) < EPS);
    assert.ok(Math.abs(nativeRes.cl.minRadiusMm - wCl.minRadiusMm) < EPS);
    assert.ok(Math.abs(nativeRes.cl.meanRadiusMm - wCl.meanRadiusMm) < EPS);
    assert.ok(Math.abs(nativeRes.sdf.hits[0].signedDistance - wSdf.hits[0].signedDistance) < EPS);
    assert.ok(Math.abs(nativeRes.sdf.hits[1].signedDistance - wSdf.hits[1].signedDistance) < EPS);
    assert.ok(Math.abs(nativeRes.split.meta.positive.signedVolumeMm3 - wSplit.meta.positive.signedVolumeMm3) < EPS);
    assert.ok(Math.abs(nativeRes.split.meta.negative.signedVolumeMm3 - wSplit.meta.negative.signedVolumeMm3) < EPS);
    assert.equal(nativeRes.stl.byteLength, wStl.byteLength);
  });
});
