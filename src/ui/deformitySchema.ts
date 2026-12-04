// Plan file schema constants kept apart from deformityFile.ts so labelQueue.ts does not pull the deformity
// planning modules into the initial browser bundle.
export const PLAN_SCHEMA = 'veacom.deformity-plan';
export const isPlanVersion = (value: unknown): value is 1 | 2 => value === 1 || value === 2;
