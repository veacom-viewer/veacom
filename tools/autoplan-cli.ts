// Headless CLI for the coronal osteotomy auto-planner (single TypeScript implementation shared with the viewer UI).
// Accepts either a saved `veacom.deformity-plan` v1 JSON (docs/deformity-labels.md) or a compact direct leg JSON on
// stdin or as a file path, and writes deterministic `veacom.autoplan-result` v1 JSON to stdout.
//
// Coordinate note: `lateral` is a direction vector in image pixel space (the same space as `points`). For anisotropic
// pixel spacing `mmPerPixel = [sx, sy]`, a physical unit vector `(lx, ly)` converts to image space as `[lx / sx, ly / sy]`.
//
// Usage:
//   node tools/autoplan-cli.ts input.json [--target-wbl 62.5] [--compensate-jlca] [--plan-index 0] [--rules '{"jloMax":5}']
//   cat input.json | node tools/autoplan-cli.ts -
//   node tools/autoplan-cli.ts --list-rules
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AutoPlanLimits, AutoPlanOptions, AutoPlanRules, LandmarkSigma } from '../src/imaging/deformity/autoplan.ts';
import type { LandmarkName } from '../src/imaging/deformity/landmarks.ts';
import type { Landmarks, LegInput, Side } from '../src/imaging/deformity/measure.ts';
import type { Point } from '../src/imaging/deformity/plane.ts';

// Resolve extensionless TypeScript imports inside src/ so `node tools/autoplan-cli.ts` runs standalone with no extra flags.
const isFile = (url: URL) => fs.statSync(fileURLToPath(url), { throwIfNoEntry: false })?.isFile() ?? false;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL?.startsWith('file:') ? new URL(context.parentURL) : undefined;
    if (!parent || !/\.tsx?$/.test(parent.pathname) || !/^\.\.?\//.test(specifier)) return nextResolve(specifier, context);
    const url = new URL(specifier, parent), file = new URL(url.pathname, url);
    if (!isFile(file)) {
      const found = ['.ts', '/index.ts'].map(suffix => new URL(file.href + suffix)).find(isFile);
      if (found) specifier = found.href + url.search + url.hash;
    }
    return nextResolve(specifier, context);
  },
});

const { coras, malalignmentTest } = await import('../src/imaging/deformity/analysis.ts');
const {
  AUTOPLAN_RULE_SPECS, AUTOPLAN_RULES_VERSION, DEFAULT_AUTOPLAN_RULES, KNEE_CENTRE_CONVENTION, ORIGIN_STRATEGY_ORDER,
  PLATEAU_WIDTH_DEFINITION, WBL_PRESET_SPECS, autoPlanOsteotomy,
} = await import('../src/imaging/deformity/autoplan.ts');
const { LANDMARKS } = await import('../src/imaging/deformity/landmarks.ts');
const { lateralOnImage, measureLeg } = await import('../src/imaging/deformity/measure.ts');

export const AUTOPLAN_CLI_SCHEMA = 'veacom.autoplan-result';
export const AUTOPLAN_CLI_VERSION = 1;

interface DirectLegJson {
  side: Side;
  mmPerPixel?: [number, number] | null;
  /** Direction pointing laterally in image pixel space (same coordinate space as `points`). */
  lateral?: [number, number] | null;
  patientOrientation?: [string, string];
  patientRight?: 'left' | 'right';
  points: Record<string, Array<[number, number]>>;
  sigmaMm?: Record<string, [number, number]>;
  uncheckedLandmarks?: string[];
  plateauRimExtensionSpanRatio?: number;
  options?: AutoPlanOptions;
}

interface PlanFileLike {
  schema?: string;
  version?: number;
  film?: { patientOrientation?: [string, string]; patientRight?: 'left' | 'right' };
  calibration?: { mmPerPixel?: [number, number] | null };
  active?: number;
  plans?: Array<{
    side: Side;
    landmarks: Array<{
      name: string;
      points: Array<[number, number]>;
      sigmaMm?: [number, number];
      provenance?: string[];
      confidence?: { unchecked?: boolean };
    }>;
  }>;
  options?: AutoPlanOptions;
}

const VALID_LANDMARKS = new Set<string>(LANDMARKS);

function parseLandmarksMap(raw: Record<string, Array<[number, number]>>): Landmarks {
  const points: Landmarks = {};
  for (const [name, list] of Object.entries(raw)) {
    if (!VALID_LANDMARKS.has(name) || !Array.isArray(list)) continue;
    const valid = list.filter((p): p is [number, number] => Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]));
    if (valid.length) points[name as LandmarkName] = valid;
  }
  return points;
}

function parseSigmaMap(raw: Record<string, [number, number]> | undefined): LandmarkSigma | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: LandmarkSigma = {};
  for (const [name, pair] of Object.entries(raw)) {
    if (!VALID_LANDMARKS.has(name) || !Array.isArray(pair) || pair.length !== 2) continue;
    if (Number.isFinite(pair[0]) && Number.isFinite(pair[1])) out[name as LandmarkName] = [pair[0], pair[1]];
  }
  return Object.keys(out).length ? out : undefined;
}

function parseUncheckedList(raw: readonly string[] | undefined): LandmarkName[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((name): name is LandmarkName => VALID_LANDMARKS.has(name));
  return out.length ? [...new Set(out)] : undefined;
}

function parseInput(payload: unknown, planIndexOverride?: number): { input: LegInput; options: AutoPlanOptions } {
  if (!payload || typeof payload !== 'object') throw new Error('Input JSON must be an object.');
  const obj = payload as PlanFileLike & DirectLegJson;

  const parsePlateauRatio = (value: unknown): number | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error('Invalid plateauRimExtensionSpanRatio: expected a non-negative finite number.');
    }
    return value;
  };
  const inputPlateauRatio = parsePlateauRatio(obj.plateauRimExtensionSpanRatio);

  // Format 1: saved `veacom.deformity-plan` v1 file
  if (obj.schema === 'veacom.deformity-plan' && Array.isArray(obj.plans)) {
    const idx = planIndexOverride ?? obj.active ?? 0;
    const plan = obj.plans[idx];
    if (!plan) throw new Error(`Plan index ${idx} not found in veacom.deformity-plan (count ${obj.plans.length}).`);
    const points: Landmarks = {};
    const sigmaMm: LandmarkSigma = {};
    const uncheckedFromPlan: LandmarkName[] = [];
    for (const label of plan.landmarks ?? []) {
      if (!VALID_LANDMARKS.has(label.name) || !Array.isArray(label.points)) continue;
      const valid = label.points.filter((p): p is [number, number] => Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]));
      if (valid.length) points[label.name as LandmarkName] = valid;
      if (Array.isArray(label.sigmaMm) && label.sigmaMm.length === 2 && Number.isFinite(label.sigmaMm[0]) && Number.isFinite(label.sigmaMm[1])) {
        sigmaMm[label.name as LandmarkName] = [label.sigmaMm[0], label.sigmaMm[1]];
      }
      if (label.confidence?.unchecked && (!label.provenance || label.provenance.includes('accepted'))) {
        uncheckedFromPlan.push(label.name as LandmarkName);
      }
    }
    const mm = obj.calibration?.mmPerPixel ?? null;
    const lateral = lateralOnImage(plan.side, obj.film?.patientOrientation, obj.film?.patientRight);
    const mergedUnchecked = parseUncheckedList([...uncheckedFromPlan, ...(obj.options?.uncheckedLandmarks ?? [])]);
    const opts: AutoPlanOptions = {
      ...obj.options,
      ...(Object.keys(sigmaMm).length ? { sigmaMm: { ...sigmaMm, ...obj.options?.sigmaMm } } : {}),
      ...(mergedUnchecked ? { uncheckedLandmarks: mergedUnchecked } : {}),
    };
    return {
      input: {
        side: plan.side,
        points,
        mmPerPixel: mm,
        lateral,
        ...(inputPlateauRatio !== undefined ? { plateauRimExtensionSpanRatio: inputPlateauRatio } : {}),
      },
      options: opts,
    };
  }

  // Format 2: direct leg JSON
  if (obj.side !== 'R' && obj.side !== 'L') throw new Error('Input must specify side "R" or "L".');
  if (!obj.points || typeof obj.points !== 'object') throw new Error('Input must specify a points object.');
  const points = parseLandmarksMap(obj.points);
  const mm = obj.mmPerPixel ?? null;
  const lateral: Point | null = obj.lateral !== undefined
    ? obj.lateral
    : lateralOnImage(obj.side, obj.patientOrientation, obj.patientRight);
  const sigmaMm = parseSigmaMap(obj.sigmaMm);
  const mergedUnchecked = parseUncheckedList([...(obj.uncheckedLandmarks ?? []), ...(obj.options?.uncheckedLandmarks ?? [])]);
  const options: AutoPlanOptions = {
    ...obj.options,
    ...(sigmaMm ? { sigmaMm: { ...sigmaMm, ...obj.options?.sigmaMm } } : {}),
    ...(mergedUnchecked ? { uncheckedLandmarks: mergedUnchecked } : {}),
  };
  return {
    input: {
      side: obj.side,
      points,
      mmPerPixel: mm,
      lateral,
      ...(inputPlateauRatio !== undefined ? { plateauRimExtensionSpanRatio: inputPlateauRatio } : {}),
    },
    options,
  };
}

function parseNumericRecord<T extends object>(raw: unknown, label: string): Partial<T> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid ${label} JSON: expected an object of numeric overrides.`);
  }
  const out: Partial<T> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`Invalid ${label} override for "${key}": expected a finite number.`);
    }
    out[key as keyof T] = value as T[keyof T];
  }
  return out;
}

export function runAutoPlanJson(
  payload: unknown,
  cliOverrides: { targetWblPercent?: number; compensateJlca?: boolean; planIndex?: number; rules?: Partial<AutoPlanRules>; limits?: Partial<AutoPlanLimits> } = {},
) {
  const { input, options } = parseInput(payload, cliOverrides.planIndex);
  const mergedRules = {
    ...(options.rules ? parseNumericRecord<AutoPlanRules>(options.rules, 'options.rules') : {}),
    ...(cliOverrides.rules ? parseNumericRecord<AutoPlanRules>(cliOverrides.rules, 'rules') : {}),
  };
  const mergedLimits = {
    ...(options.limits ? parseNumericRecord<AutoPlanLimits>(options.limits, 'options.limits') : {}),
    ...(cliOverrides.limits ? parseNumericRecord<AutoPlanLimits>(cliOverrides.limits, 'limits') : {}),
  };
  const mergedOptions: AutoPlanOptions = {
    ...options,
    ...(cliOverrides.targetWblPercent !== undefined ? { targetWblPercent: cliOverrides.targetWblPercent } : {}),
    ...(cliOverrides.compensateJlca !== undefined ? { compensateJlca: cliOverrides.compensateJlca } : {}),
    ...(Object.keys(mergedRules).length ? { rules: mergedRules } : {}),
    ...(Object.keys(mergedLimits).length ? { limits: mergedLimits } : {}),
  };
  const plateauRatio = mergedRules.plateauRimExtensionSpanRatio !== undefined
    ? mergedRules.plateauRimExtensionSpanRatio
    : input.plateauRimExtensionSpanRatio !== undefined
      ? input.plateauRimExtensionSpanRatio
      : DEFAULT_AUTOPLAN_RULES.plateauRimExtensionSpanRatio;
  const effectiveInput: LegInput = {
    ...input,
    plateauRimExtensionSpanRatio: plateauRatio,
  };
  const leg = measureLeg(effectiveInput);
  const legCora = coras(leg, effectiveInput.mmPerPixel, effectiveInput.lateral);
  const steps = malalignmentTest(leg);
  const plan = autoPlanOsteotomy(effectiveInput, leg, legCora, mergedOptions);

  const valuesOf = (l: ReturnType<typeof measureLeg>) => Object.fromEntries(
    Object.entries(l.values).map(([k, v]) => [k, { value: v.value, unit: v.unit, ...(v.verdict ? { verdict: v.verdict } : {}), ...(v.missing ? { missing: v.missing } : {}) }]),
  );

  return {
    schema: AUTOPLAN_CLI_SCHEMA,
    version: AUTOPLAN_CLI_VERSION,
    rulesVersion: plan.rulesVersion,
    notice: 'Research planning aid only: shows which geometry fits the chosen target if an osteotomy is indicated. Verify all landmarks, angles and cuts clinically.',
    side: input.side,
    mmPerPixel: input.mmPerPixel,
    unit: leg.unit,
    measurements: valuesOf(leg),
    jloBefore: plan.jloBefore,
    malalignmentTest: steps,
    cora: {
      femur: legCora.femur ? { point: legCora.femur.point, magnitude: legCora.femur.magnitude, level: legCora.femur.level, bisector: legCora.femur.bisector } : null,
      tibia: legCora.tibia ? { point: legCora.tibia.point, magnitude: legCora.tibia.magnitude, level: legCora.tibia.level, bisector: legCora.tibia.bisector } : null,
    },
    autoplan: {
      rulesVersion: plan.rulesVersion,
      status: plan.status,
      ...(plan.missing ? { missing: plan.missing } : {}),
      deformity: plan.deformity,
      correctionDirection: plan.correctionDirection,
      origin: plan.origin,
      originUncheckedLandmarks: plan.originUncheckedLandmarks,
      targetWblPercent: plan.targetWblPercent,
      plateauWidthDefinition: plan.plateauWidthDefinition,
      kneeCentreConvention: plan.kneeCentreConvention,
      targetWblPoint: plan.targetWblPoint,
      jlcaReductionDeg: plan.jlcaReductionDeg,
      jlcaWarningDeg: plan.jlcaWarningDeg,
      limits: plan.limits,
      rules: plan.rules,
      metricSigma: plan.metricSigma,
      stability: plan.stability,
      borderline: plan.borderline,
      alternativeId: plan.alternativeId,
      why: plan.why,
      recommendedId: plan.recommendedId,
      candidates: plan.candidates.map(c => ({
        id: c.id,
        recommended: c.recommended,
        feasible: c.feasible,
        maxAngle: c.maxAngle,
        totalWedge: c.totalWedge,
        wedgeApproximate: c.wedgeApproximate,
        jloAfter: c.jloAfter,
        lengthChange: c.simulation.lengthChange,
        violations: c.violations,
        postSigma: c.postSigma,
        cuts: c.simulation.cuts.map(cs => ({
          bone: cs.osteotomy.bone,
          cut: cs.osteotomy.cut,
          hinge: cs.osteotomy.hinge,
          wedge: cs.wedge ?? cs.osteotomy.wedge,
          degrees: cs.osteotomy.degrees,
          direction: cs.osteotomy.direction,
          wedgeHeight: cs.wedgeHeight,
          wedgeHeightApproximate: c.wedgeApproximate,
          assumedBoneWidth: cs.boneWidth,
          boneWidth: cs.boneWidth,
        })),
        postValues: valuesOf(c.simulation.leg),
      })),
    },
  };
}

function main() {
  const args = process.argv.slice(2);
  let inputPath = '-';
  const overrides: { targetWblPercent?: number; compensateJlca?: boolean; planIndex?: number; rules?: Partial<AutoPlanRules>; limits?: Partial<AutoPlanLimits> } = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--target-wbl') overrides.targetWblPercent = Number(args[++i]);
    else if (arg === '--compensate-jlca') overrides.compensateJlca = true;
    else if (arg === '--plan-index') overrides.planIndex = Number(args[++i]);
    else if (arg === '--rules') overrides.rules = { ...overrides.rules, ...parseNumericRecord<AutoPlanRules>(JSON.parse(args[++i]), '--rules') };
    else if (arg === '--limits') overrides.limits = { ...overrides.limits, ...parseNumericRecord<AutoPlanLimits>(JSON.parse(args[++i]), '--limits') };
    else if (arg === '--list-rules') {
      process.stdout.write(`${JSON.stringify({
        rulesVersion: AUTOPLAN_RULES_VERSION,
        rules: AUTOPLAN_RULE_SPECS,
        plateauWidthDefinition: PLATEAU_WIDTH_DEFINITION,
        kneeCentreConvention: KNEE_CENTRE_CONVENTION,
        originStrategyOrder: ORIGIN_STRATEGY_ORDER,
        wblPresets: WBL_PRESET_SPECS,
      }, null, 2)}\n`);
      return;
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write('Usage: node tools/autoplan-cli.ts [input.json|-] [--target-wbl N] [--compensate-jlca] [--plan-index N] [--rules JSON] [--list-rules]\n');
      return;
    } else if (!arg.startsWith('-')) {
      inputPath = arg;
    } else if (arg === '-') {
      inputPath = '-';
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  const raw = inputPath === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(inputPath, 'utf8');
  const result = runAutoPlanJson(JSON.parse(raw), overrides);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
