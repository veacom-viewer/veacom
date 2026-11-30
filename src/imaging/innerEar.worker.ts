// Runs the research inner-ear model off the interface's thread (research, not for clinical use): onnxruntime-web's
// WebAssembly build, as the landmark model runs (deformity/suggest.worker.ts). The scan block arrives as a copy and the
// outline goes back; nothing leaves the computer. innerEar.ts holds the steps around the two networks.
import * as ort from 'onnxruntime-web/wasm';
import runtimeScript from 'onnxruntime-web/ort-wasm-simd-threaded.mjs?url';
import runtimeBinary from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import { ownScript } from '../web/trusted-types';
import { LOCATOR, MEASURER, cOrder, locatorInput, measurerInput, peak, toWorld, upsample, type Affine, type Grid, type Vec3 } from './innerEar';

export type InnerEarRequest = { id: number; models?: { loc: ArrayBuffer; fine: ArrayBuffer } } & (
  | { kind: 'run'; scan: Grid & { data: Float32Array }; centre: Vec3 }
  /** The hand-over's check of the two networks on fixed synthetic inputs (inner-ear-model-vectors.json). */
  | { kind: 'vectors' });
export interface InnerEarOutput {
  /** The outline's soft field, 0 to 1, C-ordered on a 0.1 mm grid: its 0.5 level is the inner ear. */
  outline: Float32Array; shape: Vec3; affine: Affine;
  roundWindow: Vec3; apex: Vec3; centre: Vec3;
  heights: { locator: number; roundWindow: number; apex: number };
}
export interface Timings { locatorInput: number; locator: number; measurerInput: number; measurer: number; outline: number; sessions: number }
export type InnerEarReply = { id: number; ok: true; threads: number; timings: Timings } & ({ kind: 'run'; output: InnerEarOutput }
  | { kind: 'vectors'; networks: Array<{ network: 'locator' | 'measurer'; sums: number[]; samples: Array<{ index: Vec3; values: number[] }> }> })
  | { id: number; ok: false; error: string };

// The browser build requires Trusted Types in Workers too: onnxruntime starts its threads from its own script, on this site.
(globalThis as { trustedTypes?: { createPolicy(name: string, rules: object): unknown } }).trustedTypes?.createPolicy('default', { createScriptURL: ownScript });
ort.env.wasm.wasmPaths = { mjs: runtimeScript, wasm: runtimeBinary };

let sessions: Promise<{ loc: ort.InferenceSession; fine: ort.InferenceSession }> | null = null;
const sigmoid = (values: Float32Array) => { for (let index = 0; index < values.length; index++) values[index] = 1 / (1 + Math.exp(-values[index])); return values; };

/** A network's logits for one C-ordered n³ input, as sigmoids, channel by channel. */
async function infer(session: ort.InferenceSession, input: Float32Array, n: number): Promise<Float32Array[]> {
  const result = await session.run({ x: new ort.Tensor('float32', input, [1, 1, n, n, n]) });
  const logits = result.logits, voxels = n * n * n, data = logits.data as Float32Array;
  return Array.from({ length: logits.dims[1] }, (_, channel) => sigmoid(data.slice(channel * voxels, (channel + 1) * voxels)));
}

async function handle(request: InnerEarRequest): Promise<InnerEarReply> {
  let start = performance.now();
  const lap = () => { const now = performance.now(), took = now - start; start = now; return took; };
  if (request.models && !sessions) {
    const { loc, fine } = request.models;
    sessions = Promise.all([ort.InferenceSession.create(new Uint8Array(loc)), ort.InferenceSession.create(new Uint8Array(fine))]).then(([a, b]) => ({ loc: a, fine: b }));
  }
  if (!sessions) throw new Error('The research inner-ear model is not loaded.');
  const { loc, fine } = await sessions;
  const sessionTime = lap(), threads = ort.env.wasm.numThreads ?? 1;
  if (request.kind === 'vectors') {
    // x[i,j,k] = 0.6 cos(0.31 i) sin(0.23 j + 0.5) cos(0.27 k) - 0.2, float32, C order.
    const input = (n: number) => { const x = new Float32Array(n ** 3); let flat = 0; for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) for (let k = 0; k < n; k++) x[flat++] = 0.6 * Math.cos(0.31 * i) * Math.sin(0.23 * j + 0.5) * Math.cos(0.27 * k) - 0.2; return x; };
    const SAMPLES: Record<number, Vec3[]> = { 64: [[32, 32, 32], [5, 17, 33], [61, 2, 21], [11, 57, 29]], 96: [[48, 48, 48], [5, 17, 33], [93, 2, 32], [11, 89, 29]] };
    const networks: Array<Extract<InnerEarReply, { kind: 'vectors' }>['networks'][number]> = [];
    const timings: Timings = { locatorInput: 0, locator: 0, measurerInput: 0, measurer: 0, outline: 0, sessions: sessionTime };
    for (const [network, session, n] of [['locator', loc, LOCATOR.n], ['measurer', fine, MEASURER.n]] as const) {
      lap();
      const channels = await infer(session, input(n), n);
      timings[network === 'locator' ? 'locator' : 'measurer'] = lap();
      const strides = cOrder([n, n, n]);
      networks.push({ network, sums: channels.map(channel => channel.reduce((sum, value) => sum + value, 0)),
        samples: SAMPLES[n].map(index => ({ index, values: channels.map(channel => channel[index[0] * strides[0] + index[1] * strides[1] + index[2]]) })) });
    }
    return { id: request.id, ok: true, kind: 'vectors', threads, timings, networks };
  }
  // The cochlea on the locator's canvas, then the 19.2 mm crop about it (t1_infer.locate, crop_outputs).
  const canvas = locatorInput(request.scan, request.centre);
  const locatorInputTime = lap();
  const [heat] = await infer(loc, canvas.input, LOCATOR.n);
  const locatorTime = lap();
  const found = peak(heat, [LOCATOR.n, LOCATOR.n, LOCATOR.n]), centre = toWorld(canvas.affine, found.index);
  const crop = measurerInput(request.scan, centre);
  const measurerInputTime = lap();
  const [cochlea, rest, roundWindowHeat, apexHeat] = await infer(fine, crop.input, MEASURER.n);
  const measurerTime = lap();
  // The outline: the summed shares of cochlea and the rest of the labyrinth, upsampled to 0.1 mm (t1_post).
  const summed = new Float32Array(cochlea.length);
  for (let index = 0; index < summed.length; index++) summed[index] = Math.min(1, Math.max(0, cochlea[index] + rest[index]));
  const shape: Vec3 = [MEASURER.n, MEASURER.n, MEASURER.n], fineOutline = upsample(summed, shape, crop.affine);
  // The round window is its heat-map's raw peak (no snapping), the apex only seeds the axis fit.
  const roundWindow = peak(roundWindowHeat, shape), apex = peak(apexHeat, shape);
  const output: InnerEarOutput = {
    outline: fineOutline.field, shape: fineOutline.shape, affine: fineOutline.affine, centre,
    roundWindow: toWorld(crop.affine, roundWindow.index), apex: toWorld(crop.affine, apex.index),
    heights: { locator: found.height, roundWindow: roundWindow.height, apex: apex.height },
  };
  return { id: request.id, ok: true, kind: 'run', threads, output,
    timings: { sessions: sessionTime, locatorInput: locatorInputTime, locator: locatorTime, measurerInput: measurerInputTime, measurer: measurerTime, outline: lap() } };
}

self.onmessage = ({ data }: MessageEvent<InnerEarRequest>) => {
  handle(data).then(reply => {
    const transfer = reply.ok && reply.kind === 'run' ? [reply.output.outline.buffer] : [];
    self.postMessage(reply, { transfer });
  }, (error: unknown) => self.postMessage({ id: data.id, ok: false, error: error instanceof Error ? error.message : String(error) } satisfies InnerEarReply));
};
