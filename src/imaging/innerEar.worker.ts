// Runs the research inner-ear model off the interface's thread (research, not for clinical use): onnxruntime-web's
// WebAssembly build, as the landmark model runs (deformity/suggest.worker.ts). The scan block arrives as a copy; the
// outline's mask and its surface go back, so the interface never holds the 192³ field and a Cancel ends the surface too.
// Nothing leaves the computer. innerEar.ts holds the steps around the two networks, innerEarMesh.ts the surface. On a
// whole head the ear finder (earFinder.ts) runs here first, on its own graph, loaded only when a scan needs it.
import * as ort from 'onnxruntime-web/wasm';
import runtimeScript from 'onnxruntime-web/ort-wasm-simd-threaded.mjs?url';
import runtimeBinary from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import { ownScript } from '../web/trusted-types';
import { FINDER, decodePass, joinViews, mirrored, type FoundEars } from './earFinder';
import { LOCATOR, MEASURER, averageDown, cOrder, locatorInput, measurerInput, peak, toWorld, upsample, type Affine, type Grid, type Vec3 } from './innerEar';
import { closedManifold, fieldNormals, marchingTetrahedra, surfaceVolume, taubin } from './innerEarMesh';

/** Smoothing never moves a surface vertex farther than this from the outline's 0.5 level, mm (view3d/lib/mesh.py). */
export const SMOOTH_CLAMP_MM = 0.1;

export type InnerEarRequest = { id: number; models?: { loc: ArrayBuffer; fine: ArrayBuffer } } & (
  | { kind: 'run'; scan: Grid & { data: Float32Array }; centre: Vec3 }
  /** The ear finder on its 128³ input about `centre` (patient RAS mm), and its graph the first time. */
  | { kind: 'ears'; input: Float32Array; centre: Vec3; finder?: ArrayBuffer }
  /** The hand-over's check of the two networks on fixed synthetic inputs (inner-ear-model-vectors.json). */
  | { kind: 'vectors' });
export type InnerEarStep = 'locator' | 'measurer' | 'surface';
export interface InnerEarOutput {
  /** The outline: the 0.5 level of the summed shares on a 0.1 mm grid, one byte a voxel, C-ordered. The engine measures it. */
  mask: Uint8Array; maskVoxels: number; shape: Vec3; affine: Affine;
  /** The outline's surface in patient mm, faces outward, Taubin-smoothed within SMOOTH_CLAMP_MM; `closed` when every
   * edge joins two triangles (2-manifold, no holes). `normals` shade it smooth (fieldNormals); they move no vertex. */
  surface: { positions: Float32Array; normals: Float32Array; indices: Uint32Array; volumeMm3: number; closed: boolean };
  /** The measurer's 96³ grid of 0.2 mm about the cochlea the locator found: what the outline can reach. */
  cropAffine: Affine;
  roundWindow: Vec3; apex: Vec3; centre: Vec3;
  heights: { locator: number; roundWindow: number; apex: number };
}
export interface Timings { sessions: number; locatorInput: number; locator: number; measurerInput: number; measurer: number; outline: number; surface: number }
/** The ear finder's graph loading and its two views, ms. */
export interface FinderTimings { session: number; finder: number }
type VectorNetwork = { network: 'locator' | 'measurer'; sums: number[]; samples: Array<{ index: Vec3; values: number[] }> };
/** `threads` is what onnxruntime settled on; it runs one thread unless the page is cross-origin isolated (`isolated`). */
type Done = { id: number; ok: true; threads: number; isolated: boolean };
export type InnerEarReply = Done & ({ kind: 'run'; output: InnerEarOutput; timings: Timings } | { kind: 'vectors'; networks: VectorNetwork[]; timings: Timings }
  | { kind: 'ears'; ears: FoundEars; timings: FinderTimings })
  | { id: number; ok: false; error: string };
/** What the worker posts: a step under way, then one reply. */
export type InnerEarMessage = InnerEarReply | { id: number; step: InnerEarStep };

// The browser build requires Trusted Types in Workers too: onnxruntime starts its threads from its own script, on this site.
(globalThis as { trustedTypes?: { createPolicy(name: string, rules: object): unknown } }).trustedTypes?.createPolicy('default', { createScriptURL: ownScript });
ort.env.wasm.wasmPaths = { mjs: runtimeScript, wasm: runtimeBinary };

let sessions: Promise<{ loc: ort.InferenceSession; fine: ort.InferenceSession }> | null = null, finder: Promise<ort.InferenceSession> | null = null;
const sigmoid = (values: Float32Array) => { for (let index = 0; index < values.length; index++) values[index] = 1 / (1 + Math.exp(-values[index])); return values; };

/** A network's logits for one C-ordered n³ input, as sigmoids, channel by channel. */
async function infer(session: ort.InferenceSession, input: Float32Array, n: number): Promise<Float32Array[]> {
  const result = await session.run({ x: new ort.Tensor('float32', input, [1, 1, n, n, n]) });
  const logits = result.logits, voxels = n * n * n, data = logits.data as Float32Array;
  return Array.from({ length: logits.dims[1] }, (_, channel) => sigmoid(data.slice(channel * voxels, (channel + 1) * voxels)));
}

async function handle(request: InnerEarRequest, step: (name: InnerEarStep) => void): Promise<InnerEarReply> {
  let start = performance.now();
  const lap = () => { const now = performance.now(), took = now - start; start = now; return took; };
  if (request.kind === 'ears') {
    if (request.finder && !finder) {
      const loading = ort.InferenceSession.create(new Uint8Array(request.finder));
      loading.catch(() => { if (finder === loading) finder = null; });
      finder = loading;
    }
    if (!finder) throw new Error('The research ear finder is not loaded.');
    const session = await finder, sessionTime = lap(), n = FINDER.n;
    // The raw logits: the decoding takes the heat-maps' peaks and the offsets' tanh itself.
    const logits = async (input: Float32Array) => (await session.run({ x: new ort.Tensor('float32', input, [1, 1, n, n, n]) })).logits.data as Float32Array;
    const image = decodePass(await logits(request.input)), mirror = decodePass(await logits(mirrored(request.input)));
    return { id: request.id, ok: true, kind: 'ears', threads: ort.env.wasm.numThreads ?? 1, isolated: globalThis.crossOriginIsolated,
      timings: { session: sessionTime, finder: lap() }, ears: joinViews(image, mirror, request.centre) };
  }
  if (request.models && !sessions) {
    const { loc, fine } = request.models;
    const loading = Promise.all([ort.InferenceSession.create(new Uint8Array(loc)), ort.InferenceSession.create(new Uint8Array(fine))]).then(([a, b]) => ({ loc: a, fine: b }));
    // A load that failed is tried again with the next request's files.
    loading.catch(() => { if (sessions === loading) sessions = null; });
    sessions = loading;
  }
  if (!sessions) throw new Error('The research inner-ear model is not loaded.');
  const { loc, fine } = await sessions;
  const sessionTime = lap(), threads = ort.env.wasm.numThreads ?? 1, isolated = globalThis.crossOriginIsolated;
  const timings: Timings = { sessions: sessionTime, locatorInput: 0, locator: 0, measurerInput: 0, measurer: 0, outline: 0, surface: 0 };
  if (request.kind === 'vectors') {
    // x[i,j,k] = 0.6 cos(0.31 i) sin(0.23 j + 0.5) cos(0.27 k) - 0.2 in C order, evaluated as numpy does on float32
    // arrays (make_handover_vectors.py): every step rounded to float32, from left to right.
    const f = Math.fround;
    const input = (n: number) => {
      const ci: number[] = [], sj: number[] = [], ck: number[] = [];
      for (let v = 0; v < n; v++) { ci.push(f(Math.cos(f(f(0.31) * v)))); sj.push(f(Math.sin(f(f(f(0.23) * v) + f(0.5))))); ck.push(f(Math.cos(f(f(0.27) * v)))); }
      const x = new Float32Array(n ** 3);
      let flat = 0;
      for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) for (let k = 0; k < n; k++) x[flat++] = f(f(f(f(f(0.6) * ci[i]) * sj[j]) * ck[k]) - f(0.2));
      return x;
    };
    const SAMPLES: Record<number, Vec3[]> = { 64: [[32, 32, 32], [5, 17, 33], [61, 2, 21], [11, 57, 29]], 96: [[48, 48, 48], [5, 17, 33], [93, 2, 32], [11, 89, 29]] };
    const networks: VectorNetwork[] = [];
    for (const [network, session, n] of [['locator', loc, LOCATOR.n], ['measurer', fine, MEASURER.n]] as const) {
      const x = input(n);
      lap();
      const channels = await infer(session, x, n);
      timings[network === 'locator' ? 'locator' : 'measurer'] = lap();
      const strides = cOrder([n, n, n]);
      networks.push({ network, sums: channels.map(channel => channel.reduce((sum, value) => sum + value, 0)),
        samples: SAMPLES[n].map(index => ({ index, values: channels.map(channel => channel[index[0] * strides[0] + index[1] * strides[1] + index[2]]) })) });
    }
    return { id: request.id, ok: true, kind: 'vectors', threads, isolated, timings, networks };
  }
  // The cochlea on the locator's canvas, then the 19.2 mm crop about it (t1_infer.locate, crop_outputs).
  step('locator');
  const canvas = locatorInput(request.scan, request.centre);
  timings.locatorInput = lap();
  const [heat] = await infer(loc, canvas.input, LOCATOR.n);
  timings.locator = lap();
  const found = peak(heat, [LOCATOR.n, LOCATOR.n, LOCATOR.n]), centre = toWorld(canvas.affine, found.index);
  step('measurer');
  const crop = measurerInput(request.scan, centre);
  timings.measurerInput = lap();
  const [cochlea, rest, roundWindowHeat, apexHeat] = await infer(fine, crop.input, MEASURER.n);
  timings.measurer = lap();
  // The outline: the summed shares of cochlea and the rest of the labyrinth, upsampled to 0.1 mm, at 0.5 (t1_post).
  step('surface');
  const summed = new Float32Array(cochlea.length);
  for (let index = 0; index < summed.length; index++) summed[index] = Math.min(1, Math.max(0, cochlea[index] + rest[index]));
  const shape: Vec3 = [MEASURER.n, MEASURER.n, MEASURER.n], outline = upsample(summed, shape, crop.affine);
  const mask = new Uint8Array(outline.field.length);
  let maskVoxels = 0;
  for (let index = 0; index < mask.length; index++) if (outline.field[index] >= 0.5) { mask[index] = 1; maskVoxels++; }
  timings.outline = lap();
  // Its surface as view3d/lib/mesh.py makes it: marching tetrahedra at 0.5, closed at the grid's edge, then Taubin.
  let surface: InnerEarOutput['surface'] = { positions: new Float32Array(0), normals: new Float32Array(0), indices: new Uint32Array(0), volumeMm3: 0, closed: false };
  if (maskVoxels) {
    const raw = marchingTetrahedra(outline.field, outline.shape, outline.affine, 0.5, 0);
    const smooth = taubin(raw, 0.5, 0.52, 20, SMOOTH_CLAMP_MM);
    // Shading normals as the research demo makes them: the outline field's gradient on the measurer's own 0.2 mm grid
    // (view3d/make_round1.py display_mesh). The field already lies within 0..1, so the demo's clip changes nothing.
    const coarse = averageDown(outline.field, outline.shape, outline.affine);
    surface = { positions: Float32Array.from(smooth), normals: fieldNormals(coarse.field, coarse.shape, coarse.affine, smooth), indices: raw.indices,
      volumeMm3: surfaceVolume(smooth, raw.indices), closed: closedManifold(raw.indices) };
  }
  timings.surface = lap();
  // The round window is its heat-map's raw peak (no snapping), the apex only seeds the axis fit.
  const roundWindow = peak(roundWindowHeat, shape), apex = peak(apexHeat, shape);
  const output: InnerEarOutput = {
    mask, maskVoxels, shape: outline.shape, affine: outline.affine, surface, cropAffine: crop.affine, centre,
    roundWindow: toWorld(crop.affine, roundWindow.index), apex: toWorld(crop.affine, apex.index),
    heights: { locator: found.height, roundWindow: roundWindow.height, apex: apex.height },
  };
  return { id: request.id, ok: true, kind: 'run', threads, isolated, timings, output };
}

self.onmessage = ({ data }: MessageEvent<InnerEarRequest>) => {
  const step = (name: InnerEarStep) => self.postMessage({ id: data.id, step: name } satisfies InnerEarMessage);
  handle(data, step).then(reply => {
    const transfer = reply.ok && reply.kind === 'run' ? [reply.output.mask.buffer, reply.output.surface.positions.buffer, reply.output.surface.normals.buffer, reply.output.surface.indices.buffer] : [];
    self.postMessage(reply, { transfer });
  }, (error: unknown) => self.postMessage({ id: data.id, ok: false, error: error instanceof Error ? error.message : String(error) } satisfies InnerEarMessage));
};
