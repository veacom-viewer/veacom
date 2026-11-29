// Research features: off unless the reader turns them on in the display panel's Research section, which says each one is
// not for clinical use. The choice is a workspace setting (readSettings in ui/workspaceHelpers.ts), kept for this user on
// this computer like the others. It gates where a feature starts (a checklist row, a menu entry), never stored data:
// measurements made with it on are kept, recovered and shown with it off.

/** `cochlea`: the cochlear view's A and B in the temporal-bone checklist, the lengths and insertion angles estimated from
 * them, and a 1 mm slab (docs/cochlear-view.md). */
export const RESEARCH_FEATURES = ['cochlea'] as const;
export type ResearchFeature = typeof RESEARCH_FEATURES[number];

/** The research features a stored setting turns on: known names only, each once. Anything else turns on nothing. */
export function researchFeatures(stored: unknown): ResearchFeature[] {
  return Array.isArray(stored) ? RESEARCH_FEATURES.filter(feature => stored.includes(feature)) : [];
}

/** The features with `feature` turned on or off. */
export function withResearch(features: readonly ResearchFeature[], feature: ResearchFeature, on: boolean): ResearchFeature[] {
  const next = new Set(features);
  if (on) next.add(feature); else next.delete(feature);
  return RESEARCH_FEATURES.filter(known => next.has(known));
}
