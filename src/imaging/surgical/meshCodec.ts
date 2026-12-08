// Shared TypeScript types, binary VMSH / bundle codecs, and unified SurgicalMeshClient for the Rust Native
// (`native/src/mesh`) and Browser WASM (`web/engine`) surgical 3D mesh kernel.
import type { Vec3 } from '../../model';

export const VMSH_MAGIC = 0x48534d56; // "VMSH" little-endian
export const VMSH_VERSION = 1;

export interface MeshCrop {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

export interface MeshTopologyAudit {
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly nanVertices: number;
  readonly degenerateTriangles: number;
  readonly openEdges: number;
  readonly nonManifoldEdges: number;
  readonly signedVolumeMm3: number;
  readonly watertight: boolean;
  readonly boundsMin: Vec3;
  readonly boundsMax: Vec3;
}

export interface SurgicalTriMesh {
  readonly positions: Float32Array;
  readonly indices: Uint32Array;
}

export interface MeshExtractOptions {
  readonly thresholdHu?: number;
  readonly crop?: MeshCrop;
  /** Source voxel inside the connected cortical component to extract. */
  readonly componentSeed?: Vec3;
  readonly includeCortex?: boolean;
  readonly smoothIterations?: number;
  readonly smoothLambda?: number;
  readonly smoothMu?: number;
  readonly smoothMaxDispMm?: number;
  readonly targetTriangles?: number;
  readonly maxErrorMm?: number;
  readonly buildBvh?: boolean;
  readonly includeGeometry?: boolean;
}

export interface MeshExtractMeta {
  readonly periosteumHandle: number;
  readonly endosteumHandle: number;
  readonly cortexHandle?: number;
  readonly periosteum: MeshTopologyAudit;
  readonly endosteum: MeshTopologyAudit;
  readonly cortex?: MeshTopologyAudit;
  readonly bvhNodes: { readonly periosteum: number; readonly endosteum: number; readonly cortex: number };
  readonly storeBytes: number;
  readonly timingsMs: {
    readonly extract: number;
    readonly smooth: number;
    readonly decimate: number;
    readonly bvh: number;
    readonly total: number;
  };
}

export interface MeshExtractResult {
  readonly meta: MeshExtractMeta;
  readonly periosteum?: SurgicalTriMesh;
  readonly endosteum?: SurgicalTriMesh;
  readonly cortex?: SurgicalTriMesh;
}

export interface MeshSmoothDecimateOptions {
  readonly handle: number;
  readonly smoothIterations?: number;
  readonly smoothLambda?: number;
  readonly smoothMu?: number;
  readonly smoothMaxDispMm?: number;
  readonly targetTriangles?: number;
  readonly maxErrorMm?: number;
  readonly buildBvh?: boolean;
  readonly includeGeometry?: boolean;
}

export interface MeshSmoothDecimateMeta {
  readonly handle: number;
  readonly topology: MeshTopologyAudit;
  readonly bvhNodes: number;
  readonly storeBytes: number;
  readonly smoothMs: number;
  readonly decimateMs: number;
  readonly bvhMs: number;
}

export interface MeshSmoothDecimateResult {
  readonly meta: MeshSmoothDecimateMeta;
  readonly mesh?: SurgicalTriMesh;
}

export interface MeshSplitOptions {
  readonly handle: number;
  readonly origin: Vec3;
  readonly normal: Vec3;
  readonly buildBvh?: boolean;
  readonly includeGeometry?: boolean;
}

export interface MeshSplitMeta {
  readonly positiveHandle: number;
  readonly negativeHandle: number;
  readonly cutLoopCount: number;
  readonly positive: MeshTopologyAudit;
  readonly negative: MeshTopologyAudit;
  readonly storeBytes: number;
  readonly splitMs: number;
}

export interface MeshSplitResult {
  readonly meta: MeshSplitMeta;
  readonly positive?: SurgicalTriMesh;
  readonly negative?: SurgicalTriMesh;
}

export interface MeshCenterlineOptions {
  readonly handle: number;
  readonly axisHint?: Vec3;
  readonly stepMm?: number;
  readonly trimMm?: number;
}

export interface CanalStation {
  readonly sMm: number;
  readonly point: Vec3;
  readonly inscribedRadiusMm: number;
  readonly areaMm2: number;
}

export interface CanalSegment {
  readonly startSMm: number;
  readonly endSMm: number;
  readonly stations: readonly CanalStation[];
  readonly minRadiusMm: number;
  readonly meanRadiusMm: number;
  readonly arcLengthMm: number;
}

export interface CanalCenterline {
  readonly axis: Vec3;
  readonly stations: readonly CanalStation[];
  readonly segments: readonly CanalSegment[];
  readonly continuous: boolean;
  readonly missingSliceCount: number;
  readonly minRadiusMm: number | null;
  readonly meanRadiusMm: number;
  readonly arcLengthMm: number;
}

export interface MeshSdfOptions {
  readonly handle: number;
  readonly points: readonly Vec3[];
}

export interface SdfHit {
  readonly signedDistance: number;
  readonly unsignedDistance: number;
  readonly closestPoint: Vec3;
  readonly normal: Vec3;
  readonly triangleIndex: number;
}

export interface MeshSdfResult {
  readonly hits: readonly SdfHit[];
  readonly queryMs: number;
}

export interface MeshReleaseOptions {
  readonly handles?: readonly number[];
  readonly all?: boolean;
}

export interface MeshReleaseResult {
  readonly released: number;
  readonly remainingHandles: number;
  readonly storeBytes: number;
}

export interface FramedMeshTransportReply {
  readonly meta: string;
  readonly bytes: Uint8Array;
}

export type SurgicalMeshBridgeRequest =
  | {
    readonly op: 'extract';
    readonly generation: number;
    readonly seriesId: string;
    readonly sourceRevision?: number;
    readonly catalogRevision?: number;
    readonly options: MeshExtractOptions;
  }
  | { readonly op: 'smoothDecimate'; readonly generation: number; readonly request: MeshSmoothDecimateOptions }
  | { readonly op: 'split'; readonly generation: number; readonly request: MeshSplitOptions }
  | { readonly op: 'centerline'; readonly generation: number; readonly request: MeshCenterlineOptions }
  | { readonly op: 'sdf'; readonly generation: number; readonly request: MeshSdfOptions }
  | { readonly op: 'stl'; readonly generation: number; readonly handle: number }
  | { readonly op: 'release'; readonly generation: number; readonly request: MeshReleaseOptions };

/** Decodes a single little-endian `VMSH` binary buffer into Float32Array positions and Uint32Array indices. */
export function decodeVmsh(bytes: Uint8Array): SurgicalTriMesh {
  if (bytes.byteLength < 16) throw new Error('VMSH buffer too short.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== VMSH_MAGIC) throw new Error('Invalid VMSH magic header.');
  const version = view.getUint32(4, true);
  if (version !== VMSH_VERSION) throw new Error(`Unsupported VMSH version ${version}.`);
  const vertexCount = view.getUint32(8, true);
  const triangleCount = view.getUint32(12, true);
  const expectedBytes = 16 + vertexCount * 12 + triangleCount * 12;
  if (bytes.byteLength !== expectedBytes) {
    throw new Error(`VMSH byte length mismatch: expected ${expectedBytes}, got ${bytes.byteLength}.`);
  }
  const positions = new Float32Array(vertexCount * 3);
  let cursor = 16;
  for (let i = 0; i < positions.length; i++) {
    positions[i] = view.getFloat32(cursor, true);
    cursor += 4;
  }
  const indices = new Uint32Array(triangleCount * 3);
  for (let i = 0; i < indices.length; i++) {
    const vi = view.getUint32(cursor, true);
    if (vi >= vertexCount) throw new Error(`VMSH index ${vi} out of bounds (${vertexCount}).`);
    indices[i] = vi;
    cursor += 4;
  }
  return { positions, indices };
}

/** Decodes a multi-mesh bundle (`u32 count`, then `[u32 byteLen, VMSH bytes...]*`) into `SurgicalTriMesh[]`. */
export function decodeMeshBundle(bytes: Uint8Array): SurgicalTriMesh[] {
  if (bytes.byteLength === 0) return [];
  if (bytes.byteLength < 4) throw new Error('Mesh bundle buffer too short.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(0, true);
  const meshes: SurgicalTriMesh[] = [];
  let cursor = 4;
  for (let i = 0; i < count; i++) {
    if (cursor + 4 > bytes.byteLength) throw new Error('Truncated mesh bundle entry header.');
    const len = view.getUint32(cursor, true);
    cursor += 4;
    if (cursor + len > bytes.byteLength) throw new Error('Truncated mesh bundle payload.');
    meshes.push(decodeVmsh(bytes.subarray(cursor, cursor + len)));
    cursor += len;
  }
  if (cursor !== bytes.byteLength) throw new Error('Unexpected trailing bytes in mesh bundle.');
  return meshes;
}

/** Decodes a desktop pipe framed reply `[u32 meta_len_le][utf8_meta_json][binary_payload]`. */
export function decodeFramedPipeReply(bytes: Uint8Array): FramedMeshTransportReply {
  if (bytes.byteLength < 4) throw new Error('Framed mesh reply too short.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const metaLen = view.getUint32(0, true);
  if (4 + metaLen > bytes.byteLength) throw new Error('Framed mesh reply metadata truncated.');
  const meta = new TextDecoder().decode(bytes.subarray(4, 4 + metaLen));
  const payload = bytes.subarray(4 + metaLen);
  return { meta, bytes: payload };
}

/** Parses a `extract` transport frame `{ meta, bytes }` into typed metadata plus decoded dual-shell meshes. */
export function parseExtractReply(frame: FramedMeshTransportReply): MeshExtractResult {
  const meta = JSON.parse(frame.meta) as MeshExtractMeta;
  if (frame.bytes.byteLength === 0) return { meta };
  const meshes = decodeMeshBundle(frame.bytes);
  return {
    meta,
    periosteum: meshes[0],
    endosteum: meshes[1],
    ...(meshes[2] ? { cortex: meshes[2] } : {}),
  };
}

/** Parses a `smoothDecimate` transport frame `{ meta, bytes }` into typed metadata plus decoded mesh. */
export function parseSmoothDecimateReply(frame: FramedMeshTransportReply): MeshSmoothDecimateResult {
  const meta = JSON.parse(frame.meta) as MeshSmoothDecimateMeta;
  if (frame.bytes.byteLength === 0) return { meta };
  return { meta, mesh: decodeVmsh(frame.bytes) };
}

/** Parses a `split` transport frame `{ meta, bytes }` into typed metadata plus positive & negative halves. */
export function parseSplitReply(frame: FramedMeshTransportReply): MeshSplitResult {
  const meta = JSON.parse(frame.meta) as MeshSplitMeta;
  if (frame.bytes.byteLength === 0) return { meta };
  const meshes = decodeMeshBundle(frame.bytes);
  return { meta, positive: meshes[0], negative: meshes[1] };
}

export interface BoundMeshHandle {
  readonly workerHandle: number;
  readonly epoch: number;
  readonly seriesId: string;
  readonly catalogRevision?: number;
}

/**
 * Monotonic bridge-side surgical mesh handle registry. Binds every caller-visible handle to the current worker
 * epoch and open series identity/revision so recycling the browser WASM worker (after closing all studies) can
 * never cause a stale handle from Patient A to resolve to Patient B's mesh.
 */
export class SurgicalMeshHandleRegistry {
  private epoch = 0;
  private nextPublicHandle = 1;
  private readonly handles = new Map<number, BoundMeshHandle>();

  currentEpoch(): number {
    return this.epoch;
  }

  /** Invalidates every outstanding handle and advances the worker epoch (call on every worker spawn/recycle). */
  resetForNewWorker(): number {
    this.handles.clear();
    this.epoch += 1;
    return this.epoch;
  }

  /** Drops all handles bound to any removed series IDs. */
  releaseSeries(seriesIds: readonly string[]): void {
    if (!seriesIds.length) return;
    const drop = new Set(seriesIds);
    for (const [id, rec] of this.handles) {
      if (drop.has(rec.seriesId)) this.handles.delete(id);
    }
  }

  /** Registers a worker handle under a never-reused public handle ID bound to `epoch` and `seriesId`. */
  bind(workerHandle: number, epoch: number, seriesId: string, catalogRevision?: number): number {
    if (epoch !== this.epoch) {
      throw new Error('Surgical mesh engine recycled before handle could be bound.');
    }
    const id = this.nextPublicHandle++;
    this.handles.set(id, { workerHandle, epoch, seriesId, catalogRevision });
    return id;
  }

  /** Rejects stale handles on access. Keep the binding until release so callers can free an old revision. */
  resolve(
    publicHandle: number,
    isSeriesCurrent: (seriesId: string, catalogRevision?: number) => boolean,
  ): BoundMeshHandle {
    const rec = this.handles.get(publicHandle);
    if (!rec || rec.epoch !== this.epoch || !isSeriesCurrent(rec.seriesId, rec.catalogRevision)) {
      throw new Error(`Surgical mesh handle ${publicHandle} not found or expired.`);
    }
    return rec;
  }

  /** Unbinds specific public handles (or all) and returns the active worker handles to free. */
  unbind(handles: readonly number[] | undefined, all: boolean | undefined): number[] {
    if (all) {
      this.handles.clear();
      return [];
    }
    const workerHandles: number[] = [];
    for (const id of handles ?? []) {
      const rec = this.handles.get(id);
      this.handles.delete(id);
      if (rec && rec.epoch === this.epoch) workerHandles.push(rec.workerHandle);
    }
    return workerHandles;
  }
}
