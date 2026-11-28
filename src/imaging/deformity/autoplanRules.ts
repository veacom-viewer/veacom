// Sourced rules and editable thresholds for the coronal osteotomy auto-planner (autoplan.ts), kept as data in the
// same convention as normals.ts. Every parameter records its unit, published source or explicit "proposal for the
// surgeons" status, and can be overridden by the surgeon in the interface or via the headless CLI JSON.

export type RuleStatus = 'cited' | 'proposal';

export interface RuleSpec {
  value: number;
  unit: '°' | 'mm' | '%' | 'ratio';
  status: RuleStatus;
  source: string;
}

export interface WblPresetSpec {
  percent: number;
  status: RuleStatus;
  source: string;
}

/**
 * Every numerical threshold used by `autoPlanOsteotomy`, with its citation or explicit proposal marker.
 *
 * Published references used below:
 * - Paley D. Principles of Deformity Correction. Springer, 2002.
 * - Fujisawa Y et al. Orthop Clin North Am 1979;10(3):585-608.
 * - Lobenhoffer P, Agneskirchner JD. Knee Surg Sports Traumatol Arthrosc 2003;11:132-138.
 * - Bellemans J et al. Clin Orthop Relat Res 2012;470:45-53.
 * - Feucht MJ et al. Knee Surg Sports Traumatol Arthrosc 2014;22:2934-2942.
 * - Nakayama H et al. Knee Surg Sports Traumatol Arthrosc 2018;26:1873-1878.
 * - Schröter S et al. Knee Surg Sports Traumatol Arthrosc 2019;27:2441-2451.
 * - Micicoi G et al. Knee Surg Sports Traumatol Arthrosc 2020;28:3908-3915.
 * - Feucht MJ et al. Knee Surg Sports Traumatol Arthrosc 2021;29:3299-3307.
 * - POSNA 2020 (Pediatric Orthopaedic Society of North America normal alignment reference table, Fig. 4).
 */
export const AUTOPLAN_RULE_SPECS = {
  // Post-op physiological joint orientation limits (editable by the surgeon)
  mptaMin: {
    value: 85, unit: '°', status: 'cited',
    source: 'Paley 2002; POSNA 2020 Fig. 4: normal MPTA 85°–90°',
  },
  mptaMax: {
    value: 95, unit: '°', status: 'cited',
    source: 'Nakayama 2018 (KSSTA); Schröter 2019 (KSSTA); Feucht 2021 (KSSTA): avoid post-op MPTA > 95°',
  },
  mldfaMin: {
    value: 85, unit: '°', status: 'cited',
    source: 'Paley 2002; POSNA 2020 Fig. 4; Schröter 2019 (KSSTA): normal mLDFA 85°–90°',
  },
  mldfaMax: {
    value: 90, unit: '°', status: 'cited',
    source: 'Paley 2002; POSNA 2020 Fig. 4; Schröter 2019 (KSSTA): normal mLDFA 85°–90°',
  },
  jloMax: {
    value: 4, unit: '°', status: 'cited',
    source: 'Nakayama 2018 (KSSTA): standing knee joint-line obliquity > 4° elevates tibial cartilage shear stress',
  },
  maxSingleAngle: {
    value: 15, unit: '°', status: 'proposal',
    source: 'Proposal for the surgeons (clinical practice often caps single-level opening wedge at 12°–15°; Lobenhoffer 2003)',
  },

  // Alignment and borderline classification tolerances
  alignedHkaMax: {
    value: 2, unit: '°', status: 'proposal',
    source: 'Proposal for the surgeons (within Bellemans 2012 ±3° constitutional alignment range)',
  },
  alignedWblGap: {
    value: 8, unit: '%', status: 'proposal',
    source: 'Proposal for the surgeons (roughly ±1.5°–2° HKA around the chosen target WBL)',
  },
  borderlineMarginDeg: {
    value: 1.0, unit: '°', status: 'proposal',
    source: 'Proposal for the surgeons (reflects ~1° MPTA/JLCA MAE in Round 7 BMPLE test, docs/round7-status.md; widened by propagated sigmaMm when provided)',
  },

  // Intra-articular JLCA caution and optional soft-tissue convergence compensation
  jlcaWarningMin: {
    value: 3, unit: '°', status: 'proposal',
    source: 'Proposal for the surgeons (normal JLCA is 0 ± 2° per POSNA 2020; > 3° marks notable intra-articular convergence)',
  },
  jlcaCompFactor: {
    value: 0.5, unit: 'ratio', status: 'proposal',
    source: 'Proposal for the surgeons (informed by Micicoi 2020, KSSTA: optional bony reduction per degree of |JLCA| > 2°)',
  },
  wblPercentPerDegHka: {
    value: 4.0, unit: '%', status: 'proposal',
    source: 'Proposal for the surgeons (approximate WBL % shift per degree of HKA on a ~75 mm plateau and ~400 mm tibia)',
  },

  // Mid-shaft diaphyseal CORA inclusion thresholds
  coraMinDeg: {
    value: 4, unit: '°', status: 'proposal',
    source: 'Proposal for the surgeons: minimum angular magnitude to offer a mid-shaft CORA cut',
  },
  coraLevelMin: {
    value: 0.2, unit: 'ratio', status: 'proposal',
    source: 'Proposal for the surgeons: proximal boundary of diaphyseal shaft (fraction of bone length)',
  },
  coraLevelMax: {
    value: 0.8, unit: 'ratio', status: 'proposal',
    source: 'Proposal for the surgeons: distal boundary of diaphyseal shaft (fraction of bone length)',
  },

  // Initial anatomical metaphyseal cut and hinge placement (editable on canvas once applied)
  tibiaMedialDropMm: {
    value: 36, unit: 'mm', status: 'proposal',
    source: 'Proposal for the surgeons (approximate OWHTO medial entry above pes anserinus; Lobenhoffer 2003)',
  },
  tibiaLateralDropMm: {
    value: 15, unit: 'mm', status: 'proposal',
    source: 'Proposal for the surgeons (approximate safe lateral hinge zone near upper fibular head; Lobenhoffer 2003)',
  },
  femurCortexRiseMm: {
    value: 40, unit: 'mm', status: 'proposal',
    source: 'Proposal for the surgeons (approximate supracondylar DFO cortex level proximal to condyle line)',
  },
  femurHingeRiseMm: {
    value: 24, unit: 'mm', status: 'proposal',
    source: 'Proposal for the surgeons (approximate supracondylar DFO hinge proximal to opposite epicondyle)',
  },
  hingeInsetMm: {
    value: 6, unit: 'mm', status: 'proposal',
    source: 'Proposal for the surgeons (cortical hinge bridge width to reduce opposite-cortex fracture risk)',
  },
  tibiaHalfSpanRatio: {
    value: 0.36, unit: 'ratio', status: 'proposal',
    source: 'Proposal for the surgeons (metaphyseal half-width as a fraction of tibial plateau width)',
  },
  femurHalfSpanRatio: {
    value: 0.34, unit: 'ratio', status: 'proposal',
    source: 'Proposal for the surgeons (supracondylar half-width as a fraction of femoral condylar width)',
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

/** Standard target WBL presets (% from medial plateau edge) with sources. */
export const WBL_PRESET_SPECS: readonly WblPresetSpec[] = [
  { percent: 50, status: 'cited', source: 'Paley 2002: neutral mechanical axis (MAD 0)' },
  { percent: 55, status: 'cited', source: 'Feucht 2014 (KSSTA): mild valgus offloading for medial OA' },
  { percent: 62.5, status: 'cited', source: 'Fujisawa 1979 (Orthop Clin North Am): classic medial OA target' },
  { percent: 67.5, status: 'proposal', source: 'Proposal for the surgeons: lateral tibial spine preference for advanced medial OA' },
] as const;

export const WBL_PRESETS = WBL_PRESET_SPECS.map(spec => spec.percent);
