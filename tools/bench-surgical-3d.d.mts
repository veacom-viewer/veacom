import type { Volume } from '../src/model';
import type { LowerLimbPhantom, PhantomLeg, PresetName } from './fixtures/make-lowerlimb-ct.mjs';

export interface SurfaceTopologyAudit {
  vertexCount: number;
  triangleCount: number;
  nanVertices: number;
  degenerateTriangles: number;
  openEdges: number;
  nonManifoldEdges: number;
  signedVolumeMm3: number;
  watertight: boolean;
}

export interface ShellDistanceStats {
  count: number;
  p99Mm: number;
  forwardP99Mm: number;
  reverseP99Mm: number;
  maxMm: number;
  meanMm: number;
}

export interface FemurCanalAudit {
  periosteum: ShellDistanceStats;
  endosteum: ShellDistanceStats;
}

export interface BenchmarkEntry {
  suite: string;
  name: string;
  status: 'PASS' | 'FAIL' | 'PENDING';
  measured: number | null;
  budget: number;
  unit: string;
  detail: string;
}

export interface BenchmarkReport {
  schema: string;
  generatedAt: string;
  preset: PresetName;
  passed: boolean;
  summary: { pass: number; fail: number; pending: number };
  results: BenchmarkEntry[];
}

export function auditSurfaceTopology(positions: ArrayLike<number>, indices: ArrayLike<number>): SurfaceTopologyAudit;
export function auditFemurCanalSurface(
  positions: ArrayLike<number>,
  leg: PhantomLeg,
  zMin?: number,
  zMax?: number,
  indices?: ArrayLike<number> | null,
  options?: { isolatedRoi?: boolean },
): FemurCanalAudit;
export function phantomToVolume(phantom: LowerLimbPhantom): Volume;
export function buildDiaphysisField(
  phantom: LowerLimbPhantom,
  zMin?: number,
  zMax?: number,
  padMm?: number,
): { field: Float32Array; shape: [number, number, number]; affine: number[][] };
export const RPM_ORACLE: string;
export const RPM_ORIGINAL: string;
export const RPM_SURFACE: string;
export const RPM_LATENCY: string;
export const RPM_WORKLOAD: string;
export const RPM_PARITY: string;
export function runSurgical3dBenchmarks(options?: { preset?: PresetName; jsBaselineMultiplier?: number }): Promise<BenchmarkReport>;
