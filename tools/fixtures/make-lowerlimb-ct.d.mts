export type Vec3 = readonly [number, number, number];
export type PresetName = 'fast' | 'standard' | 'roi-right' | 'full';

export const HU: Readonly<{
  cortex: number;
  trabecular: number;
  marrow: number;
  softTissue: number;
  air: number;
}>;

export interface PresetGrid {
  readonly origin: Vec3;
  readonly spacing: Vec3;
  readonly dimensions: Vec3;
  readonly supersample: boolean;
}

export const PRESETS: Readonly<Record<PresetName, PresetGrid>>;

export interface NailSingleCutOracle {
  cutPoint: Vec3 | null;
  cutNormal?: Vec3 | null;
  globalCora: Vec3 | null;
  globalCoraOffsetMm: number;
  correctionDeg: number;
  nailDiameterMm: number;
  canalInnerDiameterMm: number;
  peakCenterlineOffsetMm?: number;
  optimalNailOffsetMm?: number;
  maxCenterlineOffsetMm?: number;
  minClearanceMm: number;
  maxBreachMm: number;
  feasible: boolean;
}

export interface NailBifocalOracle {
  cuts: Array<{ point: Vec3; normal: Vec3; correctionDeg: number }>;
  nailDiameterMm: number;
  canalInnerDiameterMm: number;
  maxCenterlineOffsetMm: number;
  minClearanceMm: number;
  maxBreachMm: number;
  feasible: boolean;
}

export interface PhantomLeg {
  side: 'R' | 'L';
  bounds: { min: Vec3; max: Vec3 };
  sample(p: Vec3): number | null;
  sampleXYZ(x: number, y: number, z: number): number | null;
  nearInterface(x: number, y: number, z: number, margin: number): boolean;
  canal: {
    femur: {
      vertices: Vec3[];
      outerRadiusMm: number;
      innerRadiusMm: number;
      wallThicknessMm: number;
      arcLengthMm: number;
      approxCorticalVolumeMm3: number;
      apices: Array<{ point: Vec3; angleDeg: number; axis: Vec3 }>;
      bendDir: Vec3 | null;
      proximalTransverseDir: Vec3 | null;
      bendPlaneNormal: Vec3 | null;
      totalObliqueBendDeg: number;
      coronalBendDeg: number;
      sagittalProcurvatumDeg: number;
      nailOracle: { singleCut: NailSingleCutOracle; bifocal: NailBifocalOracle | null };
    };
    tibia: { vertices: [Vec3, Vec3]; outerRadiusMm: number; innerRadiusMm: number };
  };
  landmarks: {
    hipCentre: Vec3;
    femoralHeadRadiusMm: number;
    neckBase: Vec3;
    greaterTrochanter: Vec3;
    kneeCentre: Vec3;
    femoralCondyleMedial: Vec3;
    femoralCondyleLateral: Vec3;
    posteriorCondyleMedial: Vec3;
    posteriorCondyleLateral: Vec3;
    trochlearGroove: Vec3;
    tibialKnee: Vec3;
    tibialPlateauMedial: Vec3;
    tibialPlateauLateral: Vec3;
    plateauAnterior: Vec3;
    plateauPosterior: Vec3;
    proximalTibialPostMedial: Vec3;
    proximalTibialPostLateral: Vec3;
    tibialTubercle: Vec3;
    ankleCentre: Vec3;
    plafondMedial: Vec3;
    plafondLateral: Vec3;
    medialMalleolus: Vec3;
    lateralMalleolus: Vec3;
  };
  expected: {
    femoralAnteversionDeg: number;
    mldfaDeg: number;
    mptaDeg: number;
    ldtaDeg: number;
    posteriorTibialSlopeDeg: number;
    tibialTorsionDeg: number;
    ttTgMm: number;
    hkaDeg: number;
    femurLengthMm: number;
    tibiaLengthMm: number;
    limbLengthMm: number;
    femurProcurvatumDeg: number;
    femurShaftCoronalBendDeg: number;
  };
  analyticalFemurCanalSdf(p: Vec3): {
    outerSignedDistance: number;
    innerSignedDistance: number;
    centerlineDistance: number;
    closestCenterline: Vec3;
  };
}

export interface LowerLimbManifest {
  generator: string;
  synthetic: true;
  preset: PresetName;
  uids: { studyUid: string; seriesUid: string; frameOfReferenceUid: string };
  hu: typeof HU;
  grid: PresetGrid;
  legs: Record<'R' | 'L', {
    side: 'R' | 'L';
    role: string;
    landmarks: PhantomLeg['landmarks'];
    canal: PhantomLeg['canal'];
    expected: PhantomLeg['expected'];
  }>;
  files?: Record<string, string>;
}

export interface LowerLimbPhantom {
  presetName: PresetName;
  uids: { studyUid: string; seriesUid: string; frameOfReferenceUid: string; sopPrefix: string };
  grid: PresetGrid;
  legs: Record<'R' | 'L', PhantomLeg>;
  material(p: Vec3): number;
  sampleVoxel(i: number, j: number, k: number): number;
  buildVolume(): Int16Array;
  manifest: LowerLimbManifest;
}

export function lowerLimbPhantom(presetName?: PresetName): LowerLimbPhantom;
export function writeLowerLimbStudy(destination: string, presetName?: PresetName): Promise<LowerLimbManifest & { files: Record<string, string> }>;
