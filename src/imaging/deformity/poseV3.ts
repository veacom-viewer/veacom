// Pose v3 knee axial-rotation estimator (locked ConvNeXt-Femto m3b_tib12_st, 5-crop shift-averaged 256 x 256 knee crops)
// and ray-to-cabin film geometry conversion ported from veacom-train's film_geometry.py.
// Pure float math with no DOM or runtime dependency so unit tests check every step.
import { percentile, roundHalfEven, type ImageLeg } from './suggest';
import type { Point } from './plane';

export const POSE_V3 = {
  size: 256,
  fovMm: 240,
  distalOffsetMm: 15,
  eosSourceToIsocentreMm: 987,
  ordinarySidLowMm: 1800,
  ordinarySidDefaultMm: 2400,
  ordinarySidHighMm: 3000,
  /** Empirical 90% absolute error band on the reopened Yareta EOS development cohort (106 limbs, 27 models, 5 reads). */
  eosDevBandDeg: 5.0,
  modelId: 'pose-v3-femto',
} as const;

/** Five knee-centre shifts (dx, dy) in film millimetres applied before mirroring (EOS read 5 repeatability average). */
export const POSE_V3_SHIFTS_MM: readonly (readonly [number, number])[] = [
  [0, 0],
  [3, 0],
  [-3, 0],
  [0, 3],
  [0, -3],
];

export type SourceSide = 'anterior' | 'posterior';
export type GeometryKind = 'eos' | 'ordinary';

export interface RawPoseV3 {
  yawRayDeg: number;
  flexDeg: number;
  sigmaYawDeg: number;
  kneeXpx: number;
}

export interface KneePoseV3 {
  /** Axial rotation relative to the X-ray ray passing through the knee (deg; + external, - internal). */
  yawRayDeg: number;
  /** Axial rotation in the detector / cabin frame via cabin_from_ray_deg (deg; + external, - internal). */
  yawCabinDeg: number;
  /** Sagittal knee flexion estimate from the same knee crop (deg). */
  flexDeg: number;
  /** Ray obliquity phi at the knee (deg; positive lateral of source sagittal plane). */
  obliquityDeg: number;
  /** Half-spread of phi when ordinary-film SID is absent and assumed 2,400 mm (1,800 to 3,000 mm). */
  halfSpreadDeg: number;
  /** Stated EOS development-set band plus any assumed-SID half-spread (deg). */
  bandDeg: number;
  /** Predictive sigma emitted by the model head (deg). */
  sigmaYawDeg: number;
  /** True when DistanceSourceToDetector was absent and 2,400 mm was assumed. */
  assumedSid: boolean;
  /** Source-to-plane distance used to compute obliquityDeg (mm). */
  sourceDistanceMm: number;
  geometryKind: GeometryKind;
  sourceSide: SourceSide;
  model: string;
}

export interface PoseGeometryContext {
  kneeXpx: number;
  imageColumns: number;
  pixelMmX: number;
  /** Detector-plane pixel spacing along x when known (ImagerPixelSpacing[0]); paired with sourceDetectorMm. */
  detectorPixelMmX?: number;
  leg: ImageLeg;
  manufacturer?: string;
  sourceDetectorMm?: number;
  sourcePatientMm?: number;
  viewPosition?: string;
}

function sourceSign(source: SourceSide): number {
  return source === 'anterior' ? 1 : -1;
}

/** Obliquity of the ray through a knee in degrees (positive for a knee lateral of the source sagittal plane). */
export function rayObliquityDeg(lateralOffsetMm: number, sourceToPlaneMm: number): number {
  if (!(sourceToPlaneMm > 0)) throw new Error('sourceToPlaneMm must be positive');
  return Math.atan2(lateralOffsetMm, sourceToPlaneMm) * (180 / Math.PI);
}

/**
 * Obliquity at the knee on an ordinary long-leg film, and its half-spread when SID is missing.
 * Mirrors veacom_train.radworld.film_geometry.ordinary_film_obliquity_deg.
 */
export function ordinaryFilmObliquityDeg(
  offsetOnDetectorMm: number,
  sourceToImageMm?: number | null,
): { phiDeg: number; halfSpreadDeg: number; assumedSid: boolean; sourceDistanceMm: number } {
  if (sourceToImageMm !== undefined && sourceToImageMm !== null && Number.isFinite(sourceToImageMm) && sourceToImageMm > 0) {
    return {
      phiDeg: rayObliquityDeg(offsetOnDetectorMm, sourceToImageMm),
      halfSpreadDeg: 0,
      assumedSid: false,
      sourceDistanceMm: sourceToImageMm,
    };
  }
  const phiDeg = rayObliquityDeg(offsetOnDetectorMm, POSE_V3.ordinarySidDefaultMm);
  const phiLo = rayObliquityDeg(offsetOnDetectorMm, POSE_V3.ordinarySidLowMm);
  const phiHi = rayObliquityDeg(offsetOnDetectorMm, POSE_V3.ordinarySidHighMm);
  return {
    phiDeg,
    halfSpreadDeg: 0.5 * Math.abs(phiLo - phiHi),
    assumedSid: true,
    sourceDistanceMm: POSE_V3.ordinarySidDefaultMm,
  };
}

/**
 * Signed lateral offset of a knee from the film's central column, in mm on the pixel plane.
 * On a standard AP display, image 'left' is the patient's right leg (lateral towards -x) and
 * image 'right' is the patient's left leg (lateral towards +x).
 */
export function lateralOffsetFromImageMm(kneeXpx: number, centralXpx: number, pixelMmX: number, leg: ImageLeg): number {
  const deltaPx = leg === 'left' ? centralXpx - kneeXpx : kneeXpx - centralXpx;
  return deltaPx * pixelMmX;
}

/** Cabin-frame axial rotation from the model's ray-frame prediction and ray obliquity phi. */
export function cabinFromRayDeg(yawRayDeg: number, phiDeg: number, source: SourceSide = 'anterior'): number {
  return yawRayDeg - sourceSign(source) * phiDeg;
}

/** Converts raw Pose v3 ray-frame output into a complete cabin- and ray-frame positioning readout. */
export function resolveKneePoseV3(raw: RawPoseV3, context: PoseGeometryContext): KneePoseV3 {
  const centralXpx = context.imageColumns / 2;
  const isEos = /\bEOS\b/i.test(context.manufacturer ?? '');
  const sourceSide: SourceSide = /^PA\b/i.test((context.viewPosition ?? '').trim()) ? 'posterior' : 'anterior';

  let phiDeg: number;
  let halfSpreadDeg: number;
  let assumedSid: boolean;
  let sourceDistanceMm: number;
  let geometryKind: GeometryKind;

  if (isEos) {
    geometryKind = 'eos';
    sourceDistanceMm = POSE_V3.eosSourceToIsocentreMm;
    const offsetMm = lateralOffsetFromImageMm(context.kneeXpx, centralXpx, context.pixelMmX, context.leg);
    phiDeg = rayObliquityDeg(offsetMm, sourceDistanceMm);
    halfSpreadDeg = 0;
    assumedSid = false;
  } else {
    geometryKind = 'ordinary';
    const hasDetectorSpacing = context.detectorPixelMmX !== undefined && Number.isFinite(context.detectorPixelMmX) && context.detectorPixelMmX > 0;
    const hasSourcePatient = context.sourcePatientMm !== undefined && Number.isFinite(context.sourcePatientMm) && context.sourcePatientMm > 0;
    const hasSourceDetector = context.sourceDetectorMm !== undefined && Number.isFinite(context.sourceDetectorMm) && context.sourceDetectorMm > 0;
    if (hasDetectorSpacing) {
      const detectorOffsetMm = lateralOffsetFromImageMm(context.kneeXpx, centralXpx, context.detectorPixelMmX!, context.leg);
      const ordinary = ordinaryFilmObliquityDeg(detectorOffsetMm, context.sourceDetectorMm);
      phiDeg = ordinary.phiDeg;
      halfSpreadDeg = ordinary.halfSpreadDeg;
      assumedSid = ordinary.assumedSid;
      sourceDistanceMm = ordinary.sourceDistanceMm;
    } else if (hasSourcePatient && !hasSourceDetector) {
      const patientOffsetMm = lateralOffsetFromImageMm(context.kneeXpx, centralXpx, context.pixelMmX, context.leg);
      phiDeg = rayObliquityDeg(patientOffsetMm, context.sourcePatientMm!);
      halfSpreadDeg = 0;
      assumedSid = false;
      sourceDistanceMm = context.sourcePatientMm!;
    } else {
      const offsetMm = lateralOffsetFromImageMm(context.kneeXpx, centralXpx, context.pixelMmX, context.leg);
      const ordinary = ordinaryFilmObliquityDeg(offsetMm, context.sourceDetectorMm);
      phiDeg = ordinary.phiDeg;
      halfSpreadDeg = ordinary.halfSpreadDeg;
      assumedSid = ordinary.assumedSid;
      sourceDistanceMm = ordinary.sourceDistanceMm;
    }
  }

  const yawCabinDeg = cabinFromRayDeg(raw.yawRayDeg, phiDeg, sourceSide);
  const bandDeg = POSE_V3.eosDevBandDeg + halfSpreadDeg;

  return {
    yawRayDeg: raw.yawRayDeg,
    yawCabinDeg,
    flexDeg: raw.flexDeg,
    obliquityDeg: phiDeg,
    halfSpreadDeg,
    bandDeg,
    sigmaYawDeg: raw.sigmaYawDeg,
    assumedSid,
    sourceDistanceMm,
    geometryKind,
    sourceSide,
    model: POSE_V3.modelId,
  };
}

/** Separable tent-filter resize matching Pillow's Image.Resampling.BILINEAR (anti-aliased when downsampling). */
function resampleTent1D(
  src: Float32Array,
  srcW: number,
  srcH: number,
  dstSize: number,
  horizontal: boolean,
): Float32Array {
  const inLen = horizontal ? srcW : srcH;
  const lines = horizontal ? srcH : srcW;
  const outW = horizontal ? dstSize : srcW;
  const outH = horizontal ? srcH : dstSize;
  const out = new Float32Array(outW * outH);
  const ratio = inLen / dstSize;
  const filterScale = ratio > 1 ? ratio : 1;
  const support = filterScale;

  for (let i = 0; i < dstSize; i++) {
    const centre = (i + 0.5) * ratio;
    const left = Math.max(0, Math.floor(centre - support));
    const right = Math.min(inLen, Math.ceil(centre + support));
    const count = right - left;
    const weights = new Float64Array(count);
    let sum = 0;
    for (let k = 0; k < count; k++) {
      const dist = Math.abs((left + k + 0.5 - centre) / filterScale);
      const w = dist < 1 ? 1 - dist : 0;
      weights[k] = w;
      sum += w;
    }
    const invSum = sum > 0 ? 1 / sum : 0;
    for (let l = 0; l < lines; l++) {
      let acc = 0;
      for (let k = 0; k < count; k++) {
        const idx = horizontal ? l * srcW + (left + k) : (left + k) * srcW + l;
        acc += src[idx] * weights[k];
      }
      const outIdx = horizontal ? l * outW + i : i * outW + l;
      out[outIdx] = acc * invSum;
    }
  }
  return out;
}

/**
 * Extracts the Pose v3 256 x 256 knee crop from the [0, 1] windowed film:
 * 240 mm FOV centred 15 mm distal to the knee centre, zero-padded outside the film,
 * resized with Pillow-equivalent bilinear filtering, mirrored horizontally for the image's right leg
 * (patient's left leg on standard AP display), and re-windowed to [0.5, 99.5] percentiles.
 */
export function samplePoseKneeCrop(
  film: Float32Array,
  columns: number,
  rows: number,
  kneeCentre: Point,
  mm: readonly [number, number],
  mirror: boolean,
): Float32Array {
  const halfX = (POSE_V3.fovMm * 0.5) / mm[0];
  const halfY = (POSE_V3.fovMm * 0.5) / mm[1];
  const sideW = Math.max(16, roundHalfEven(2 * halfX));
  const sideH = Math.max(16, roundHalfEven(2 * halfY));
  const cx = kneeCentre[0];
  const cy = kneeCentre[1] + POSE_V3.distalOffsetMm / mm[1];
  const x0 = roundHalfEven(cx - halfX);
  const y0 = roundHalfEven(cy - halfY);

  const patch = new Float32Array(sideW * sideH);
  const sx0 = Math.max(0, x0), sx1 = Math.min(columns, x0 + sideW);
  const sy0 = Math.max(0, y0), sy1 = Math.min(rows, y0 + sideH);
  for (let y = sy0; y < sy1; y++) {
    const dstRow = (y - y0) * sideW;
    const srcRow = y * columns;
    for (let x = sx0; x < sx1; x++) {
      patch[dstRow + (x - x0)] = Math.min(255, Math.max(0, roundHalfEven(film[srcRow + x] * 255)));
    }
  }

  const size = POSE_V3.size;
  const horiz = resampleTent1D(patch, sideW, sideH, size, true);
  const resized = resampleTent1D(horiz, size, sideH, size, false);

  // Quantize to 8-bit like PIL resize output before [0.5, 99.5] re-windowing.
  const n = size * size;
  const quant = new Float32Array(n);
  for (let r = 0; r < size; r++) {
    const rowOff = r * size;
    for (let c = 0; c < size; c++) {
      const srcCol = mirror ? size - 1 - c : c;
      quant[rowOff + c] = Math.min(255, Math.max(0, roundHalfEven(resized[rowOff + srcCol])));
    }
  }

  const sorted = Float64Array.from(quant).sort();
  const lo = percentile(sorted, 0.5);
  const hi = percentile(sorted, 99.5);
  const span = Math.max(hi - lo, 1e-4);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = Math.min(1, Math.max(0, (quant[i] - lo) / span));
  }
  return out;
}

/**
 * Extracts the five Pose v3 256 x 256 knee crops concatenated into one `[5, 1, 256, 256]` float32 buffer:
 * the centred crop plus four +/- 3 mm shifts along film +x, -x, +y, -y in millimetres before mirroring.
 */
export function samplePoseKneeCrops5(
  film: Float32Array,
  columns: number,
  rows: number,
  kneeCentre: Point,
  mm: readonly [number, number],
  mirror: boolean,
): Float32Array {
  const area = POSE_V3.size * POSE_V3.size;
  const batch = new Float32Array(POSE_V3_SHIFTS_MM.length * area);
  for (let i = 0; i < POSE_V3_SHIFTS_MM.length; i++) {
    const [dxMm, dyMm] = POSE_V3_SHIFTS_MM[i];
    const shifted: Point = [kneeCentre[0] + dxMm / mm[0], kneeCentre[1] + dyMm / mm[1]];
    batch.set(samplePoseKneeCrop(film, columns, rows, shifted, mm, mirror), i * area);
  }
  return batch;
}

/** Averages Pose v3 `[count, 2]` `pose_deg` and optional `pose_sigma` outputs across shifted crops. */
export function averagePoseV3Outputs(
  poseDeg: Float32Array,
  poseSigma: Float32Array | undefined,
  count: number,
  kneeXpx: number,
): RawPoseV3 | undefined {
  if (count < 1 || poseDeg.length < count * 2) return undefined;
  let yawSum = 0;
  let flexSum = 0;
  let sigmaSum = 0;
  let sigmaCount = 0;
  for (let i = 0; i < count; i++) {
    const yaw = poseDeg[i * 2];
    const flex = poseDeg[i * 2 + 1];
    if (!Number.isFinite(yaw) || !Number.isFinite(flex)) return undefined;
    yawSum += yaw;
    flexSum += flex;
    if (poseSigma && i * 2 < poseSigma.length && Number.isFinite(poseSigma[i * 2])) {
      sigmaSum += poseSigma[i * 2];
      sigmaCount += 1;
    }
  }
  return {
    yawRayDeg: yawSum / count,
    flexDeg: flexSum / count,
    sigmaYawDeg: sigmaCount === count ? sigmaSum / count : POSE_V3.eosDevBandDeg / 1.645,
    kneeXpx,
  };
}
