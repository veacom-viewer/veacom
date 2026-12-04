// Whether the lesion knowledge base is bundled (src/domain/clinical.ts). Kept separate so App.tsx can keep
// the assessment button disabled without pulling clinical.ts into the initial browser bundle.
export const ASSESSMENT_AVAILABLE: boolean = false;
