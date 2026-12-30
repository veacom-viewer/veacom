import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Vec3 } from '../src/model';
import type { MeshSplitResult, MeshTopologyAudit } from '../src/imaging/surgical/meshCodec';
import { awaitMeshReply, splitOsteotomyCortex } from '../src/imaging/surgical/osteotomySplit';

const cut: { origin: Vec3; normal: Vec3 } = { origin: [0, 0, 20], normal: [0, 0, 1] };
const topology: MeshTopologyAudit = {
  vertexCount: 4, triangleCount: 4, nanVertices: 0, degenerateTriangles: 0, openEdges: 0,
  nonManifoldEdges: 0, signedVolumeMm3: 1, watertight: true, boundsMin: [0, 0, 0], boundsMax: [1, 1, 1],
};
const mesh = { positions: new Float32Array(12), indices: new Uint32Array(12) };
function reply(positiveHandle: number, negativeHandle: number, cutLoopCount = 1): MeshSplitResult {
  return {
    meta: { positiveHandle, negativeHandle, cutLoopCount, positive: topology, negative: topology, storeBytes: 100, splitMs: 1 },
    positive: mesh, negative: mesh,
  };
}

test('bifocal split owns only the three final fragments and releases the intermediate half', async () => {
  const released: number[][] = [];
  const handles: number[] = [];
  const result = await splitOsteotomyCortex(1, [cut, cut], async (handle, origin, normal) => {
    handles.push(handle);
    assert.deepEqual(origin, cut.origin);
    assert.deepEqual(normal, cut.normal);
    return handle === 1 ? reply(2, 3) : reply(4, 5);
  }, batch => released.push(batch), () => true, 'missed');
  assert.deepEqual(handles, [1, 3]);
  assert.deepEqual(result?.handles, [2, 4, 5]);
  assert.deepEqual(released, [[3]]);
});

test('a cap failure is reported at the requested plane without substituting another cut or surface', async () => {
  let calls = 0;
  const released: number[][] = [];
  await assert.rejects(splitOsteotomyCortex(1, [cut, cut], async (handle, origin) => {
    calls++;
    assert.deepEqual(origin, cut.origin);
    if (handle === 1) return reply(2, 3);
    throw new Error('Cut cross-section contains no valid ear for watertight capping');
  }, batch => released.push(batch), () => true, 'missed'), /no valid ear/);
  assert.equal(calls, 2);
  assert.deepEqual(released, [[2, 3]]);
});

test('missed planes and superseded replies release every returned handle', async () => {
  const released: number[][] = [];
  const release = (batch: number[]) => { released.push(batch); };
  await assert.rejects(splitOsteotomyCortex(1, [cut, cut],
    async handle => handle === 1 ? reply(2, 3) : reply(4, 5, 0), release, () => true, 'missed'), /missed/);
  const stale = await splitOsteotomyCortex(1, [cut], async () => reply(6, 7), release, () => false, 'missed');
  assert.equal(stale, null);
  assert.deepEqual(released, [[2, 3, 4, 5], [6, 7]]);
});

test('a timeout leaves cleanup responsible for a late mesh response', async () => {
  let finish!: (result: MeshSplitResult) => void;
  const pending = new Promise<MeshSplitResult>(resolve => { finish = resolve; });
  const released: number[] = [];
  await assert.rejects(awaitMeshReply(pending, 1, 'timeout', late => {
    released.push(late.meta.positiveHandle, late.meta.negativeHandle);
  }), /timeout/);
  finish(reply(2, 3));
  await pending;
  assert.deepEqual(released, [2, 3]);
});
