// Runs the landmark model off the interface's thread (suggest.ts, docs/landmark-model.md): onnxruntime-web's
// WebAssembly build, on as many threads as the page's cross-origin isolation allows (one otherwise). The film's pixels
// arrive as a copy and its points go back; nothing leaves the computer.
import * as ort from 'onnxruntime-web/wasm';
import runtimeScript from 'onnxruntime-web/ort-wasm-simd-threaded.mjs?url';
import runtimeBinary from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import type { PixelArray } from '../../model';
import { ownScript } from '../../web/trusted-types';
import { CROP_KINDS, CROP_TYPE_ID, STAGE_A, STAGE_B, bestWindow, cropCentre, cropFilm, decodeStageA, readStageB, sampleCrop, stageACanvas, stageAWindows, windowed, type Anchors, type ChannelPoint, type Channel, type FilmWindow, type ImageLeg } from './suggest';
import { snapTibialCutCortices, type TibialCortexSnap } from './cortexSnap';
import { POSE_V3, POSE_V3_SHIFTS_MM, averagePoseV3Outputs, samplePoseKneeCrops5, type RawPoseV3 } from './poseV3';

export interface SuggestRequest {
  id: number;
  /** The landmark and optional Pose v3 graphs, sent with the first request to a Worker. */
  models?: { stageA: ArrayBuffer; stageB: ArrayBuffer; poseV3?: ArrayBuffer };
  /** One frame's stored values, row by row, inverted when MONOCHROME1. */
  film: { pixels: PixelArray; columns: number; rows: number; mm: [number, number]; invert: boolean };
  leg: ImageLeg;
}
export type SuggestReply = { id: number; ok: true; anchors: Record<ImageLeg, Anchors>; channels: Partial<Record<Channel, ChannelPoint>>; pose?: RawPoseV3; tibialCortices?: TibialCortexSnap; threads: number;
  timings: { window: number; stageA: number; crops: number; stageB: number; poseV3?: number } } | { id: number; ok: false; error: string };

// The browser build requires Trusted Types in Workers too: onnxruntime starts its threads from its own script, on this site.
(globalThis as { trustedTypes?: { createPolicy(name: string, rules: object): unknown } }).trustedTypes?.createPolicy('default', { createScriptURL: ownScript });
ort.env.wasm.wasmPaths = { mjs: runtimeScript, wasm: runtimeBinary };

let sessions: Promise<{ a: ort.InferenceSession; b: ort.InferenceSession; pose?: ort.InferenceSession }> | null = null;

async function suggest(request: SuggestRequest): Promise<SuggestReply> {
  if (request.models && !sessions) {
    const { stageA, stageB, poseV3 } = request.models;
    sessions = Promise.all([
      ort.InferenceSession.create(new Uint8Array(stageA)),
      ort.InferenceSession.create(new Uint8Array(stageB)),
      poseV3
        ? ort.InferenceSession.create(new Uint8Array(poseV3)).catch((error: unknown) => {
          console.error('Optional Pose v3 session failed to load:', error);
          return undefined;
        })
        : Promise.resolve(undefined),
    ]).then(([a, b, pose]) => ({ a, b, pose }));
  }
  if (!sessions) throw new Error('The landmark model is not loaded.');
  const { a, b, pose: poseSession } = await sessions;
  const { pixels, columns, rows, mm, invert } = request.film, mirror = request.leg === 'right';
  let start = performance.now();
  const lap = () => { const now = performance.now(), took = now - start; start = now; return took; };
  const film = windowed(pixels, columns, rows, invert);
  // A film that fits the canvas is one window, read as before; a larger film is read through several (`stageAWindows`).
  const windows = stageAWindows(columns, rows, mm), read: Array<{ window: FilmWindow; legs: Record<ImageLeg, Anchors> }> = [];
  let window = 0, stageA = 0;
  const part0 = windows[0], buffer = windows.length > 1 ? new Float32Array(part0.columns * part0.rows) : undefined;
  for (const part of windows) {
    const { canvas, scale } = stageACanvas(buffer ? cropFilm(film, columns, part, buffer) : film, part.columns, part.rows, mm);
    window += lap();
    const coarse = await a.run({ canvas: new ort.Tensor('float32', canvas, [1, 1, STAGE_A.rows, STAGE_A.columns]) });
    const logits = coarse.heatmap_logits;
    const presenceLogits = Object.hasOwn(coarse, 'presence_logits') ? (coarse.presence_logits.data as Float32Array) : undefined;
    read.push({ window: part, legs: decodeStageA(logits.data as Float32Array, logits.dims[2], logits.dims[3], scale, presenceLogits) });
    stageA += lap();
  }
  const legs = bestWindow([columns, rows], read).legs, anchors = legs[request.leg];
  const centres = CROP_KINDS.map(kind => cropCentre(kind, request.leg, anchors, mm)), area = STAGE_B.size * STAGE_B.size;
  const crops = new Float32Array(centres.length * area);
  centres.forEach((centre, index) => crops.set(sampleCrop(film, columns, rows, centre, mm, mirror), index * area));
  const cropTime = lap();
  const feeds: Record<string, ort.Tensor> = {
    crops: new ort.Tensor('float32', crops, [centres.length, 1, STAGE_B.size, STAGE_B.size]),
  };
  if (b.inputNames.includes('crop_type')) {
    const cropTypes = BigInt64Array.from(CROP_KINDS, kind => CROP_TYPE_ID[kind]);
    feeds.crop_type = new ort.Tensor('int64', cropTypes, [centres.length]);
  }
  const fine = await b.run(feeds);
  const sigmaPx = Object.hasOwn(fine, 'sigma_px') ? (fine.sigma_px.data as Float32Array) : undefined;
  const channels = readStageB(fine.coords.data as Float32Array, fine.confidence.data as Float32Array, CROP_KINDS, centres, mm, mirror, sigmaPx);
  const stageBTime = lap();
  let pose: RawPoseV3 | undefined;
  let poseTime: number | undefined;
  if (poseSession) {
    const knee = channels.kneeCentre?.point ?? anchors.knee;
    if (knee.every(Number.isFinite)) {
      try {
        const count = POSE_V3_SHIFTS_MM.length;
        const kneeBatch = samplePoseKneeCrops5(film, columns, rows, knee, mm, mirror);
        const poseOut = await poseSession.run({ knee_image: new ort.Tensor('float32', kneeBatch, [count, 1, POSE_V3.size, POSE_V3.size]) });
        const deg = Object.hasOwn(poseOut, 'pose_deg') ? (poseOut.pose_deg.data as Float32Array) : undefined;
        const sigma = Object.hasOwn(poseOut, 'pose_sigma') ? (poseOut.pose_sigma.data as Float32Array) : undefined;
        if (deg) pose = averagePoseV3Outputs(deg, sigma, count, knee[0]);
      } catch (error) {
        console.error('Optional Pose v3 inference failed:', error);
      }
      poseTime = lap();
    }
  }
  let tibialCortices: TibialCortexSnap | undefined;
  const plateauMed = channels.tibialPlateauMedial?.point;
  const plateauLat = channels.tibialPlateauLateral?.point;
  const anklePt = channels.ankleCentre?.point;
  if (plateauMed && plateauLat && anklePt) {
    const snapped = snapTibialCutCortices({
      pixels,
      columns,
      rows,
      mmPerPixel: mm,
      invert,
      plateauMedial: plateauMed,
      plateauLateral: plateauLat,
      ankle: anklePt,
      lateral: mirror ? [1, 0] : [-1, 0],
    });
    if (snapped) tibialCortices = snapped;
  }
  return {
    id: request.id,
    ok: true,
    anchors: legs,
    channels,
    ...(pose ? { pose } : {}),
    ...(tibialCortices ? { tibialCortices } : {}),
    threads: ort.env.wasm.numThreads ?? 1,
    timings: { window, stageA, crops: cropTime, stageB: stageBTime, ...(poseTime !== undefined ? { poseV3: poseTime } : {}) },
  };
}

self.onmessage = ({ data }: MessageEvent<SuggestRequest>) => {
  suggest(data).then(reply => self.postMessage(reply),
    (error: unknown) => self.postMessage({ id: data.id, ok: false, error: error instanceof Error ? error.message : String(error) } satisfies SuggestReply));
};
