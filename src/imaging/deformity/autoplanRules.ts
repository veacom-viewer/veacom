// Sourced rules and editable thresholds for the coronal osteotomy auto-planner (autoplan.ts), kept as data in the
// same convention as normals.ts. Every numerical constant and strategy priority order used by the planner lives here
// with its unit, status ('cited' or 'proposal'), published citation and DOI (when cited), and honest verification
// record. All physiological guardrails are surgeon-editable in the interface and via the headless CLI JSON.

import type { KneeCentreConvention } from './measure';

export const AUTOPLAN_RULES_VERSION = '2026-11-29.v8';

export type RuleStatus = 'cited' | 'proposal';

export interface RuleSpec {
  value: number;
  unit: '°' | 'mm' | '%' | 'ratio' | 'count';
  status: RuleStatus;
  source: string;
  doi?: string;
  verifiedBy: string;
}

export interface WblPresetSpec {
  percent: number;
  status: RuleStatus;
  source: string;
  doi?: string;
  verifiedBy: string;
}

export interface PlateauWidthSpec {
  medialLandmark: 'tibialPlateauMedial';
  lateralLandmark: 'tibialPlateauLateral';
  definition: string;
  extensionRuleKey: 'plateauRimExtensionSpanRatio';
  status: RuleStatus;
  source: string;
  doi?: string;
  surgeonQuestion: string;
  verifiedBy: string;
}

export interface KneeCentreConventionSpec {
  convention: KneeCentreConvention;
  femoralLandmark: 'kneeCentre' | 'tibialPlateauMidpoint';
  tibialLandmark: 'tibialPlateauMidpoint' | 'kneeCentre';
  availableConventions: readonly KneeCentreConvention[];
  definition: string;
  benchmarkNote: string;
  status: RuleStatus;
  source: string;
  doi?: string;
  surgeonQuestion: string;
  verifiedBy: string;
}

const VERIFIED_ABSTRACT = 'Antigravity (2026-11-28, DOI + threshold confirmed in abstract/methods)';
const VERIFIED_PALEY_CH1 = 'Antigravity (2026-11-28, DOI verified; Paley 2002 Ch. 1 normal coronal joint orientation range 85°–90°)';
const PROPOSAL_RECORD = 'Antigravity (2026-11-28, proposal pending surgeon sign-off)';

/**
 * Every numerical threshold and geometric parameter used by `autoPlanOsteotomy`.
 *
 * Verified published references:
 * - Paley D. Principles of Deformity Correction. Springer, 2002 (Ch. 1: Normal Lower Limb Alignment and Joint Orientation). DOI: 10.1007/978-3-642-59373-4
 * - Fujisawa Y et al. Orthop Clin North Am 1979;10(3):585-608. DOI: 10.1016/S0030-5898(20)30753-7
 * - Lobenhoffer P, Agneskirchner JD. Knee Surg Sports Traumatol Arthrosc 2003;11(3):132-138. DOI: 10.1007/s00167-002-0334-7
 * - Bellemans J et al. Clin Orthop Relat Res 2012;470(1):45-53. DOI: 10.1007/s11999-011-1936-5
 * - Feucht MJ et al. Int Orthop 2014;38(11):2273-2280. DOI: 10.1007/s00264-014-2442-7
 * - Nakayama H et al. Knee Surg Sports Traumatol Arthrosc 2018;26(6):1873-1878. DOI: 10.1007/s00167-017-4680-x
 * - Schröter S et al. Arch Orthop Trauma Surg 2019;139(4):519-527. DOI: 10.1007/s00402-018-3068-9
 * - Micicoi G et al. J Exp Orthop 2020;7:40. DOI: 10.1186/s40634-020-00283-1
 * - Lin KM et al. JPOSNA 2020;2(2). DOI: 10.55275/JPOSNA-2020-123
 * - Feucht MJ et al. Knee Surg Sports Traumatol Arthrosc 2021;29(10):3299-3309. DOI: 10.1007/s00167-020-06166-3
 */
export const AUTOPLAN_RULE_SPECS = {
  // Post-op physiological joint orientation and obliquity limits (editable by the surgeon)
  mptaMin: {
    value: 85, unit: '°', status: 'cited',
    source: 'Paley 2002 Ch. 1 (Normal Lower Limb Alignment and Joint Orientation): normal MPTA 85°–90°',
    doi: '10.1007/978-3-642-59373-4',
    verifiedBy: VERIFIED_PALEY_CH1,
  },
  mptaMax: {
    value: 95, unit: '°', status: 'cited',
    source: 'Feucht et al. KSSTA 2021 (29:3299-3309, Methods): overcorrection upper limit MPTA <= 95°; Schröter et al. Arch Orthop Trauma Surg 2019 (139:519-527)',
    doi: '10.1007/s00167-020-06166-3',
    verifiedBy: VERIFIED_ABSTRACT,
  },
  mldfaMin: {
    value: 85, unit: '°', status: 'cited',
    source: 'Feucht et al. KSSTA 2021 (29:3299-3309, Methods): lower limit mLDFA >= 85°; Paley 2002 Ch. 1 (normal mLDFA 85°–90°)',
    doi: '10.1007/s00167-020-06166-3',
    verifiedBy: VERIFIED_ABSTRACT,
  },
  mldfaMax: {
    value: 90, unit: '°', status: 'cited',
    source: 'Paley 2002 Ch. 1 (Normal Lower Limb Alignment and Joint Orientation): normal mLDFA 85°–90°',
    doi: '10.1007/978-3-642-59373-4',
    verifiedBy: VERIFIED_PALEY_CH1,
  },
  jloMax: {
    value: 5, unit: '°', status: 'cited',
    source: 'Nakayama et al. KSSTA 2018 (26:1873-1878, Abstract/Results): standing joint-line obliquity of 5° or more causes steep rise in articular cartilage shear stress',
    doi: '10.1007/s00167-017-4680-x',
    verifiedBy: VERIFIED_ABSTRACT,
  },
  maxSingleAngle: {
    value: 15, unit: '°', status: 'proposal',
    source: 'Proposal for the surgeons (clinical practice often caps single-level opening wedge at 12°–15°; Lobenhoffer & Agneskirchner KSSTA 2003, DOI 10.1007/s00167-002-0334-7)',
    verifiedBy: PROPOSAL_RECORD,
  },

  // Explicit anatomical deformity-origin thresholds (decides femoral vs tibial vs combined origin)
  femoralVarusThreshold: {
    value: 90, unit: '°', status: 'cited',
    source: 'Paley 2002 Ch. 1 (Malalignment Test, normal mLDFA 85°–90°): pre-op mLDFA > 90° indicates femoral varus',
    doi: '10.1007/978-3-642-59373-4',
    verifiedBy: VERIFIED_PALEY_CH1,
  },
  femoralValgusThreshold: {
    value: 85, unit: '°', status: 'cited',
    source: 'Paley 2002 Ch. 1 (Malalignment Test, normal mLDFA 85°–90°): pre-op mLDFA < 85° indicates femoral valgus',
    doi: '10.1007/978-3-642-59373-4',
    verifiedBy: VERIFIED_PALEY_CH1,
  },
  tibialVarusThreshold: {
    value: 85, unit: '°', status: 'cited',
    source: 'Paley 2002 Ch. 1 (Malalignment Test, normal MPTA 85°–90°): pre-op MPTA < 85° indicates tibial varus',
    doi: '10.1007/978-3-642-59373-4',
    verifiedBy: VERIFIED_PALEY_CH1,
  },
  tibialValgusThreshold: {
    value: 90, unit: '°', status: 'cited',
    source: 'Paley 2002 Ch. 1 (Malalignment Test, normal MPTA 85°–90°): pre-op MPTA > 90° indicates tibial valgus',
    doi: '10.1007/978-3-642-59373-4',
    verifiedBy: VERIFIED_PALEY_CH1,
  },
  jlcaNormalMax: {
    value: 2, unit: '°', status: 'cited',
    source: 'Micicoi et al. J Exp Orthop 2020 (7:40, Review): normal physiological JLCA 0°–2°; Paley 2002 Ch. 1',
    doi: '10.1186/s40634-020-00283-1',
    verifiedBy: VERIFIED_ABSTRACT,
  },

  // Alignment status, default target, and ordered decision preconditions
  defaultVarusHkaMin: {
    value: 1.5, unit: '°', status: 'proposal',
    source: 'Proposal for the surgeons: minimum varus HKA above which default target WBL shifts from neutral 50% to Fujisawa 62.5%',
    verifiedBy: PROPOSAL_RECORD,
  },
  defaultVarusTargetWbl: {
    value: 62.5, unit: '%', status: 'cited',
    source: 'Fujisawa et al. Orthop Clin North Am 1979 (10:585-608, Abstract): classic 62%–65% lateral plateau target for medial compartment OA',
    doi: '10.1016/S0030-5898(20)30753-7',
    verifiedBy: VERIFIED_ABSTRACT,
  },
  defaultNeutralTargetWbl: {
    value: 50, unit: '%', status: 'cited',
    source: 'Paley 2002 Ch. 1 (Springer): neutral mechanical axis (50% of tibial plateau, MAD 0)',
    doi: '10.1007/978-3-642-59373-4',
    verifiedBy: VERIFIED_PALEY_CH1,
  },
  plateauRimExtensionSpanRatio: {
    value: 0.46, unit: 'ratio', status: 'proposal',
    source: 'Proposal for the surgeons: total symmetric outward extension of the tibial plateau span for WBL % (0.23 per side) to compensate for inboard detector plateau points. Fitted on the 107 Mendeley development limbs, chosen in five of five held-out folds (tibial correction angle MAE 0.25 deg vs 0.84 deg unextended; within 1 deg on 99% of limbs), and lands about 3 mm inside the plateau corners on 24 Mendeley and 8 BMPLE limbs read by eye. Cut sizing always uses the raw detected span; manual rim landmarks use 0.',
    verifiedBy: PROPOSAL_RECORD,
  },
  deformityNeutralBandDeg: {
    value: 0.5, unit: '°', status: 'proposal',
    source: 'Proposal for the surgeons: HKA within ±0.5° is reported as neutral coronal alignment rather than varus or valgus',
    verifiedBy: PROPOSAL_RECORD,
  },
  alignedHkaMax: {
    value: 2, unit: '°', status: 'proposal',
    source: 'Proposal for the surgeons (within Bellemans et al. CORR 2012 ±3° constitutional alignment range, DOI 10.1007/s11999-011-1936-5)',
    verifiedBy: PROPOSAL_RECORD,
  },
  alignedWblGap: {
    value: 8, unit: '%', status: 'proposal',
    source: 'Proposal for the surgeons: WBL distance within which an aligned leg with normal joint angles needs no osteotomy',
    verifiedBy: PROPOSAL_RECORD,
  },
  minSingleCutAngle: {
    value: 0.5, unit: '°', status: 'proposal',
    source: 'Proposal for the surgeons: minimum solved single-level correction angle to offer as a surgical cut',
    verifiedBy: PROPOSAL_RECORD,
  },
  minDloCutAngle: {
    value: 1.5, unit: '°', status: 'proposal',
    source: 'Proposal for the surgeons: minimum per-bone correction angle to justify adding a second osteotomy level in DLO',
    verifiedBy: PROPOSAL_RECORD,
  },
  maxSolverAngleDeg: {
    value: 45, unit: '°', status: 'proposal',
    source: 'Proposal for the surgeons: upper angular search bound for single-cut WBL and joint-orientation solvers',
    verifiedBy: PROPOSAL_RECORD,
  },
  dloFemoralIdealDeg: {
    value: 87.5, unit: '°', status: 'cited',
    source: 'Paley 2002 Ch. 1 (Springer): midpoint of physiological mLDFA range (85°–90°) targeted first during double-level correction',
    doi: '10.1007/978-3-642-59373-4',
    verifiedBy: VERIFIED_PALEY_CH1,
  },
  dloFemoralGoalStepDeg: {
    value: 1.0, unit: '°', status: 'proposal',
    source: 'Proposal for the surgeons: step size when searching physiological femoral mLDFA goals in double-level planning',
    verifiedBy: PROPOSAL_RECORD,
  },
  dloGoalMinStepDeg: {
    value: 0.25, unit: '°', status: 'proposal',
    source: 'Proposal for the surgeons: minimum step size floor for DLO femoral goal search',
    verifiedBy: PROPOSAL_RECORD,
  },
  dloGuardMarginDeg: {
    value: 0.2, unit: '°', status: 'proposal',
    source: 'Proposal for the surgeons: inset inside [mldfaMin, mldfaMax] so 0.1° cut rounding stays inside the guardrail',
    verifiedBy: PROPOSAL_RECORD,
  },
  dloViolationTieDeg: {
    value: 0.05, unit: '°', status: 'proposal',
    source: 'Proposal for the surgeons: tie tolerance when comparing total guardrail violation excess between candidates',
    verifiedBy: PROPOSAL_RECORD,
  },
  dloJloTieDeg: {
    value: 0.15, unit: '°', status: 'proposal',
    source: 'Proposal for the surgeons: tie tolerance when comparing standing KJLO between feasible DLO femoral goal options',
    verifiedBy: PROPOSAL_RECORD,
  },
  dloSingleMissMinDeg: {
    value: 0.5, unit: '°', status: 'proposal',
    source: 'Proposal for the surgeons: near-miss margin. When the single-level plan misses a guardrail by no more than this and a double-level plan meets all guardrails, the single-level plan is favoured at the limit rather than adding a second cut, and the double-level plan is named as the alternative; above it the double-level plan is favoured. Set 0 to favour only plans within every guardrail',
    verifiedBy: PROPOSAL_RECORD,
  },
  coraTargetWblTolerance: {
    value: 8, unit: '%', status: 'proposal',
    source: 'Proposal for the surgeons: maximum WBL gap allowed for a diaphyseal Paley Rule 1 CORA cut to satisfy the chosen target',
    verifiedBy: PROPOSAL_RECORD,
  },

  // Monte Carlo landmark-uncertainty stability and borderline classification
  borderlineFlipThreshold: {
    value: 0.15, unit: 'ratio', status: 'proposal',
    source: 'Proposal for the surgeons: flag borderline when >= 15% of landmark-sigma perturbation runs change the favoured strategy',
    verifiedBy: PROPOSAL_RECORD,
  },
  borderlineSampleCount: {
    value: 200, unit: 'count', status: 'proposal',
    source: 'Proposal for the surgeons: number of deterministic seeded Monte Carlo draws when sigmaMm is provided',
    verifiedBy: PROPOSAL_RECORD,
  },

  // Intra-articular JLCA caution and optional direct angular reduction
  jlcaWarningMin: {
    value: 3, unit: '°', status: 'proposal',
    source: 'Proposal for the surgeons (normal JLCA is 0°–2° per Micicoi et al. J Exp Orthop 2020, DOI 10.1186/s40634-020-00283-1; > 3° marks notable convergence)',
    verifiedBy: PROPOSAL_RECORD,
  },
  jlcaCompFactor: {
    value: 0.5, unit: 'ratio', status: 'proposal',
    source: 'Proposal for the surgeons (unvalidated in pre-op planning; subtracts 0.5 * (|JLCA| - 2°) directly from the bony cut angle, informed by Micicoi et al. J Exp Orthop 2020, DOI 10.1186/s40634-020-00283-1)',
    verifiedBy: PROPOSAL_RECORD,
  },

  // Mid-shaft diaphyseal CORA inclusion and shaft-midline corroboration thresholds
  coraMinDeg: {
    value: 4, unit: '°', status: 'proposal',
    source: 'Proposal for the surgeons: minimum angular magnitude to offer a mid-shaft diaphyseal CORA cut',
    verifiedBy: PROPOSAL_RECORD,
  },
  coraLevelMin: {
    value: 0.2, unit: 'ratio', status: 'proposal',
    source: 'Proposal for the surgeons: proximal boundary of diaphyseal shaft (fraction of bone length)',
    verifiedBy: PROPOSAL_RECORD,
  },
  coraLevelMax: {
    value: 0.8, unit: 'ratio', status: 'proposal',
    source: 'Proposal for the surgeons: distal boundary of diaphyseal shaft (fraction of bone length)',
    verifiedBy: PROPOSAL_RECORD,
  },
  minShaftBendDeg: {
    value: 4, unit: '°', status: 'proposal',
    source: 'Proposal for the surgeons: minimum proximal-to-distal tibial shaft midline bend required to corroborate a diaphyseal CORA when shaft points are present',
    verifiedBy: PROPOSAL_RECORD,
  },
  minFemoralShaftBendDeg: {
    value: 3, unit: '°', status: 'proposal',
    source: 'Proposal for the surgeons: minimum proximal-to-distal anatomic femoral shaft bend (S1->S2 vs S2->K) required to corroborate a femoral diaphyseal CORA when shaft points are present',
    verifiedBy: PROPOSAL_RECORD,
  },
  minShaftBendMm: {
    value: 3.5, unit: 'mm', status: 'proposal',
    source: 'Proposal for the surgeons: minimum shaft-midline perpendicular bow offset (mm) required to corroborate a diaphyseal bend when shaft points are present',
    verifiedBy: PROPOSAL_RECORD,
  },
  shaftFitImprovementRatio: {
    value: 0.7, unit: 'ratio', status: 'proposal',
    source: 'Proposal for the surgeons: maximum ratio of bent-CORA-path residual to straight-axis residual for tibial shaft points to confirm a mid-shaft bend',
    verifiedBy: PROPOSAL_RECORD,
  },

  // Initial anatomical metaphyseal cut and hinge placement (approximate width until cortices are marked on canvas)
  tibiaMedialDropMm: {
    value: 36, unit: 'mm', status: 'proposal',
    source: 'Proposal for the surgeons (approximate OWHTO medial entry above pes anserinus; Lobenhoffer & Agneskirchner KSSTA 2003, DOI 10.1007/s00167-002-0334-7)',
    verifiedBy: PROPOSAL_RECORD,
  },
  tibiaLateralDropMm: {
    value: 15, unit: 'mm', status: 'proposal',
    source: 'Proposal for the surgeons (approximate lateral hinge near upper fibular head; Lobenhoffer & Agneskirchner KSSTA 2003, DOI 10.1007/s00167-002-0334-7)',
    verifiedBy: PROPOSAL_RECORD,
  },
  femurCortexRiseMm: {
    value: 40, unit: 'mm', status: 'proposal',
    source: 'Proposal for the surgeons: approximate supracondylar DFO cortex entry proximal to distal femoral joint line',
    verifiedBy: PROPOSAL_RECORD,
  },
  femurHingeRiseMm: {
    value: 24, unit: 'mm', status: 'proposal',
    source: 'Proposal for the surgeons: approximate supracondylar DFO hinge level proximal to opposite epicondyle',
    verifiedBy: PROPOSAL_RECORD,
  },
  hingeInsetMm: {
    value: 6, unit: 'mm', status: 'proposal',
    source: 'Proposal for the surgeons: approximate cortical hinge bridge inset to reduce opposite-cortex fracture risk',
    verifiedBy: PROPOSAL_RECORD,
  },
  tibiaOpenSpanRatio: {
    value: 0.48, unit: 'ratio', status: 'proposal',
    source: 'Proposal for the surgeons (fitted on 107 Mendeley development limbs at 0.1445 mm/px ruler scale, no floor): medial tibial cortex offset from detected plateau midpoint at medial cut level as a fraction of detected plateau span (approximate until cortices are marked)',
    verifiedBy: PROPOSAL_RECORD,
  },
  tibiaHingeSpanRatio: {
    value: 0.8, unit: 'ratio', status: 'proposal',
    source: 'Proposal for the surgeons (fitted on 107 Mendeley development limbs at 0.1445 mm/px ruler scale, no floor): lateral tibial cortex offset from detected plateau midpoint at hinge level as a fraction of detected plateau span, before hinge inset (approximate until cortices are marked)',
    verifiedBy: PROPOSAL_RECORD,
  },
  femurLateralWedgeSpanRatio: {
    value: 0.7, unit: 'ratio', status: 'proposal',
    source: 'Proposal for the surgeons (fitted on 107 Mendeley development limbs at 0.1445 mm/px ruler scale, no floor): lateral femoral cortex offset from detected condyle midpoint at wedge level as a fraction of detected condyle span (approximate until cortices are marked)',
    verifiedBy: PROPOSAL_RECORD,
  },
  femurMedialWedgeSpanRatio: {
    value: 0.84, unit: 'ratio', status: 'proposal',
    source: 'Proposal for the surgeons (fitted on 107 Mendeley development limbs at 0.1445 mm/px ruler scale, no floor): medial femoral cortex offset from detected condyle midpoint at wedge level as a fraction of detected condyle span (approximate until cortices are marked)',
    verifiedBy: PROPOSAL_RECORD,
  },
  femurLateralHingeSpanRatio: {
    value: 0.81, unit: 'ratio', status: 'proposal',
    source: 'Proposal for the surgeons (fitted on 107 Mendeley development limbs at 0.1445 mm/px ruler scale, no floor): lateral femoral cortex offset from detected condyle midpoint at hinge level as a fraction of detected condyle span, before hinge inset (approximate until cortices are marked)',
    verifiedBy: PROPOSAL_RECORD,
  },
  femurMedialHingeSpanRatio: {
    value: 0.86, unit: 'ratio', status: 'proposal',
    source: 'Proposal for the surgeons (fitted on 107 Mendeley development limbs at 0.1445 mm/px ruler scale, no floor): medial femoral cortex offset from detected condyle midpoint at hinge level as a fraction of detected condyle span, before hinge inset (approximate until cortices are marked)',
    verifiedBy: PROPOSAL_RECORD,
  },
  hingeInsetMaxRatio: {
    value: 0.25, unit: 'ratio', status: 'proposal',
    source: 'Proposal for the surgeons: maximum hinge inset as a fraction of hinge-side assumed cortex span so degenerate narrow lines cannot cross the midline',
    verifiedBy: PROPOSAL_RECORD,
  },
  cortexDropMaxBoneRatio: {
    value: 0.12, unit: 'ratio', status: 'proposal',
    source: 'Proposal for the surgeons: maximum metaphyseal cortex offset as a fraction of bone length',
    verifiedBy: PROPOSAL_RECORD,
  },
  tibiaHingeDropMaxBoneRatio: {
    value: 0.06, unit: 'ratio', status: 'proposal',
    source: 'Proposal for the surgeons: maximum tibial hinge distal offset as a fraction of tibial length',
    verifiedBy: PROPOSAL_RECORD,
  },
  femurHingeRiseMaxBoneRatio: {
    value: 0.08, unit: 'ratio', status: 'proposal',
    source: 'Proposal for the surgeons: maximum femoral hinge proximal offset as a fraction of femoral length',
    verifiedBy: PROPOSAL_RECORD,
  },
  uncalibratedFemurMm: {
    value: 430, unit: 'mm', status: 'proposal',
    source: 'Proposal for the surgeons: nominal adult femur length used to scale default cut offsets on uncalibrated pixel-only films',
    verifiedBy: PROPOSAL_RECORD,
  },
  uncalibratedTibiaMm: {
    value: 380, unit: 'mm', status: 'proposal',
    source: 'Proposal for the surgeons: nominal adult tibia length used to scale default cut offsets on uncalibrated pixel-only films',
    verifiedBy: PROPOSAL_RECORD,
  },
} as const satisfies Record<string, RuleSpec>;

export type AutoPlanRuleKey = keyof typeof AUTOPLAN_RULE_SPECS;

/** Plain numeric rule set passed to the planner engine; every key maps 1-to-1 to `AUTOPLAN_RULE_SPECS`. */
export type AutoPlanRules = Record<AutoPlanRuleKey, number>;

export const DEFAULT_AUTOPLAN_RULES: AutoPlanRules = Object.fromEntries(
  (Object.keys(AUTOPLAN_RULE_SPECS) as AutoPlanRuleKey[]).map(key => [key, AUTOPLAN_RULE_SPECS[key].value]),
) as AutoPlanRules;

/** Physiological guardrails subset exposed for surgeon editing. */
export interface AutoPlanLimits {
  mptaMin: number;
  mptaMax: number;
  mldfaMin: number;
  mldfaMax: number;
  jloMax: number;
  maxSingleAngle: number;
}

export const DEFAULT_AUTOPLAN_LIMITS: AutoPlanLimits = {
  mptaMin: AUTOPLAN_RULE_SPECS.mptaMin.value,
  mptaMax: AUTOPLAN_RULE_SPECS.mptaMax.value,
  mldfaMin: AUTOPLAN_RULE_SPECS.mldfaMin.value,
  mldfaMax: AUTOPLAN_RULE_SPECS.mldfaMax.value,
  jloMax: AUTOPLAN_RULE_SPECS.jloMax.value,
  maxSingleAngle: AUTOPLAN_RULE_SPECS.maxSingleAngle.value,
};

/**
 * Display tie-break ordering of candidate strategies per deformity origin (Proposal for the surgeons).
 * Kept as data alongside the numeric thresholds so no hidden ordering table lives inside autoplan.ts.
 */
export const ORIGIN_STRATEGY_ORDER = {
  femur: ['dfo', 'dlo', 'hto', 'cora_femur', 'cora_tibia'],
  tibia: ['hto', 'dlo', 'dfo', 'cora_tibia', 'cora_femur'],
  combined: ['dlo', 'hto', 'dfo', 'cora_femur', 'cora_tibia'],
  diaphyseal: ['cora_tibia', 'cora_femur', 'hto', 'dfo', 'dlo'],
  intra_articular: ['hto', 'dlo', 'dfo', 'cora_tibia', 'cora_femur'],
  none: ['hto', 'dlo', 'dfo', 'cora_tibia', 'cora_femur'],
} as const;

/** Standard target WBL presets (% from medial plateau edge) with verified sources. */
export const WBL_PRESET_SPECS: readonly WblPresetSpec[] = [
  {
    percent: 50, status: 'cited',
    source: 'Paley 2002 Ch. 1 (Springer): neutral mechanical axis (MAD 0)',
    doi: '10.1007/978-3-642-59373-4',
    verifiedBy: VERIFIED_PALEY_CH1,
  },
  {
    percent: 55, status: 'cited',
    source: 'Feucht et al. Int Orthop 2014 (38:2273-2280, Abstract/Methods): individualised 50%–55% / 55%–60% target for mild medial OA',
    doi: '10.1007/s00264-014-2442-7',
    verifiedBy: VERIFIED_ABSTRACT,
  },
  {
    percent: 62.5, status: 'cited',
    source: 'Fujisawa et al. Orthop Clin North Am 1979 (10:585-608, Abstract): classic 62%–65% lateral plateau target for medial OA',
    doi: '10.1016/S0030-5898(20)30753-7',
    verifiedBy: VERIFIED_ABSTRACT,
  },
  {
    percent: 67.5, status: 'proposal',
    source: 'Proposal for the surgeons: lateral tibial spine preference for advanced medial OA',
    verifiedBy: PROPOSAL_RECORD,
  },
] as const;

export const WBL_PRESETS = WBL_PRESET_SPECS.map(spec => spec.percent);

/**
 * Explicit geometric definition of which two landmarks bound tibial plateau width for target and reported WBL %.
 * Defaults to `plateauRimExtensionSpanRatio = 0.46` for inboard detector plateau landmarks (and 0 for manual rim landmarks).
 */
export const PLATEAU_WIDTH_DEFINITION: PlateauWidthSpec = {
  medialLandmark: 'tibialPlateauMedial',
  lateralLandmark: 'tibialPlateauLateral',
  definition: 'Target and reported WBL % are measured linearly along the tibial plateau joint line from tibialPlateauMedial (0%) to tibialPlateauLateral (100%), widened symmetrically outward by plateauRimExtensionSpanRatio / 2 per side (default 0.46 for inboard model plateau points; 0 when plateau rims are placed or moved manually).',
  extensionRuleKey: 'plateauRimExtensionSpanRatio',
  status: 'proposal',
  source: 'Proposal for the surgeons: WBL % is measured across the tibial plateau (Fujisawa et al. Orthop Clin North Am 1979, DOI 10.1016/S0030-5898(20)30753-7; Paley 2002 Ch. 1, DOI 10.1007/978-3-642-59373-4). Detector plateau points sit inboard of the rims; 0.46 was fitted on the 107 Mendeley development limbs, chosen in five of five held-out folds, and lands about 3 mm inside the plateau corners on 24 Mendeley and 8 BMPLE limbs read by eye.',
  doi: '10.1016/S0030-5898(20)30753-7',
  surgeonQuestion: 'When you plan to 62.5%, between which two points do you measure plateau width?',
  verifiedBy: PROPOSAL_RECORD,
};

export const KNEE_CENTRE_CONVENTIONS: readonly KneeCentreConvention[] = [
  'two_point',
  'plateau_midpoint',
  'intercondylar_notch_top',
] as const;

const KNEE_CENTRE_BENCHMARK_NOTE =
  'On the 107-limb Mendeley development benchmark, two-point HKA differs from the specialists single plateau-midpoint HKA by -0.35° bias (SD 0.51°, MAE 0.49°, within 1° on 92%), versus -0.84° bias (SD 0.84°, MAE 0.97°, 63%) with notch top for both, and -0.03° bias (SD 0.25°, MAE 0.20°, 100%) with plateau midpoint for both.';

/**
 * Explicit knee-centre convention metadata for the selected mechanical-axis definition.
 */
export function kneeCentreConventionSpec(convention: KneeCentreConvention = 'two_point'): KneeCentreConventionSpec {
  if (convention === 'plateau_midpoint') {
    return {
      convention,
      femoralLandmark: 'tibialPlateauMidpoint',
      tibialLandmark: 'tibialPlateauMidpoint',
      availableConventions: KNEE_CENTRE_CONVENTIONS,
      definition: 'Single plateau-midpoint knee centre: both femoral and tibial mechanical axes meet at the midpoint of the tibial plateau (matching the Mendeley specialists convention).',
      benchmarkNote: KNEE_CENTRE_BENCHMARK_NOTE,
      status: 'proposal',
      source: 'Selectable single plateau-midpoint convention matching the Mendeley HTO specialists (0.03° bias, MAE 0.20°, 100% within 1° on 107 development limbs).',
      surgeonQuestion: 'Which knee centre do you use for HKA: two-point (notch top and tibial spines/plateau midpoint), or a single plateau midpoint for both axes?',
      verifiedBy: 'Antigravity & Fable (2026-11-29, verified on 107 Mendeley limbs)',
    };
  }
  if (convention === 'intercondylar_notch_top') {
    return {
      convention,
      femoralLandmark: 'kneeCentre',
      tibialLandmark: 'kneeCentre',
      availableConventions: KNEE_CENTRE_CONVENTIONS,
      definition: 'Legacy single notch-top knee centre: both femoral and tibial mechanical axes meet at the top of the intercondylar notch (kneeCentre).',
      benchmarkNote: KNEE_CENTRE_BENCHMARK_NOTE,
      status: 'proposal',
      source: 'Legacy single-point notch-top convention kept selectable for backwards comparison.',
      doi: '10.1007/978-3-642-59373-4',
      surgeonQuestion: 'Which knee centre do you use for HKA: two-point (notch top and tibial spines/plateau midpoint), or a single plateau midpoint for both axes?',
      verifiedBy: PROPOSAL_RECORD,
    };
  }
  return {
    convention: 'two_point',
    femoralLandmark: 'kneeCentre',
    tibialLandmark: 'tibialPlateauMidpoint',
    availableConventions: KNEE_CENTRE_CONVENTIONS,
    definition: 'Published two-point knee centre: femoral mechanical axis and mLDFA run from hip centre to the top of the intercondylar notch (kneeCentre); tibial mechanical axis, MPTA, LDTA, tibia length and MAD start from the midpoint of the tibial plateau, and HKA is the angle between the two axes (varus positive). WBL is where the hip-ankle line crosses the tibial plateau.',
    benchmarkNote: KNEE_CENTRE_BENCHMARK_NOTE,
    status: 'cited',
    source: 'Published two-point HKA definition (Paley 2002 Ch. 1, DOI 10.1007/978-3-642-59373-4; Radiopaedia HKA; PMC8246117): femoral mechanical axis to intercondylar notch top, tibial mechanical axis from tibial spines / plateau midpoint.',
    doi: '10.1007/978-3-642-59373-4',
    surgeonQuestion: 'Which knee centre do you use for HKA: two-point (notch top and tibial spines/plateau midpoint), or a single plateau midpoint for both axes?',
    verifiedBy: 'Antigravity & Fable (2026-11-29, verified on 107 Mendeley limbs via hka_gate.py)',
  };
}

/**
 * Default knee-centre convention used to construct the femoral and tibial mechanical axes and HKA.
 */
export const KNEE_CENTRE_CONVENTION: KneeCentreConventionSpec = kneeCentreConventionSpec('two_point');
