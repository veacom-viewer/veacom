export const PLAN_SCHEMA: 'veacom.deformity-plan';
export const BUNDLE_SCHEMA: 'veacom.study-bundle';
export const MAX_SHARED_PLAN_BYTES: number;
export interface StudyCode { code: string; study: string; site: string; reader: string }
export function parseStudyCode(text: unknown): StudyCode | null;
export function filmKeyInput(study: string, site: string, sopInstanceSha256: string): string;
/** A plan rebuilt for sharing: the plan file's shape, with only the fields electron/study-share.mjs names. */
export type SharedPlan = Record<string, unknown> & { schema: 'veacom.deformity-plan'; version: 1 | 2; film: { sopInstanceSha256: string } };
export function sharedPlan(file: unknown, filmKey: string): SharedPlan | null;
export interface StudyBundle { schema: 'veacom.study-bundle'; version: 1; study: string; site: string; reader: string; createdAt: string; plans: SharedPlan[] }
export function studyBundle(code: StudyCode, plans: SharedPlan[], createdAt: string): StudyBundle;
export const SHARED_LANDMARKS: readonly string[];
export const SHARED_CALIBRATION: readonly string[];
export const SHARED_KNEE_CENTRE: readonly string[];
export const SHARED_UNITS: readonly string[];
