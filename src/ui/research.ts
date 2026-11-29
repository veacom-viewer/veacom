// Research features: off unless turned on, on one computer, for one user. Doctors see no switch for them. A feature is
// on while the storage key below lists its name; reload the window after changing it:
//
//   localStorage.setItem('veacom:research', 'cochlea')
//
// The flag gates where a feature starts (a checklist row, a menu entry), never stored data: measurements made with it
// on are kept, recovered and shown with it off.

/** The research features there are. `cochlea`: the cochlear view's A and B in the temporal-bone checklist, the lengths
 * and insertion angles estimated from them, and a 1 mm slab (src/imaging/cochlea.ts). */
type ResearchFeature = 'cochlea';
const FEATURES: readonly ResearchFeature[] = ['cochlea'];
const RESEARCH_STORAGE = 'veacom:research';

/** The features a stored value turns on: known names, separated by commas or spaces; anything else is ignored. */
export function researchFeatures(raw: string | null): ReadonlySet<ResearchFeature> {
  const names = (raw ?? '').split(/[\s,]+/);
  return new Set(FEATURES.filter(feature => names.includes(feature)));
}

let features: ReadonlySet<ResearchFeature> | undefined;

/** Whether a research feature is on here, as stored when the window loaded. Off where storage is unavailable. */
export function researchOn(feature: ResearchFeature): boolean {
  if (!features) {
    try { features = researchFeatures(localStorage.getItem(RESEARCH_STORAGE)); } catch { features = new Set(); }
  }
  return features.has(feature);
}
