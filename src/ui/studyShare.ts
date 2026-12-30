// Sharing a folder's saved plans with a study (docs/deformity-labels.md, "Sharing with a study"). Nothing here runs
// until the reader has typed a study code and pressed a button. A shared plan is rebuilt from the fields
// electron/study-share.mjs names: points, cuts, values and times. No pixel, no patient field, no file or folder name
// and no plan name is in it, and the film is known only by a key that links reads of one film within one study and
// centre.
import { filmKeyInput, sharedPlan, studyBundle, type SharedPlan, type StudyCode } from '../../electron/study-share.mjs';
import { sha256 } from './deformityFile';

export { parseStudyCode, type StudyCode } from '../../electron/study-share.mjs';

const STORE = 'veacom.study-code';
/** The study code the reader typed last on this computer, so it is typed once. */
export function storedStudyCode(): string {
  // A browser may refuse storage (private windows): the code is then typed again each time.
  try { return localStorage.getItem(STORE) ?? ''; } catch { return ''; }
}
export function storeStudyCode(text: string): void {
  try { if (text) localStorage.setItem(STORE, text); else localStorage.removeItem(STORE); } catch { /* as above */ }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The folder's saved plans rebuilt for the study, and how many could not be (a file that is not a plan, or one the
 * whitelist cannot rebuild whole): those stay behind and are counted. */
export async function sharedPlans(code: StudyCode, texts: ReadonlyArray<string | null>): Promise<{ plans: SharedPlan[]; refused: number }> {
  const plans: SharedPlan[] = [];
  let refused = 0;
  for (const text of texts) {
    if (text === null) continue;
    let file: unknown;
    try { file = JSON.parse(text); } catch { refused++; continue; }
    const own = isObject(file) && isObject(file.film) && typeof file.film.sopInstanceSha256 === 'string' ? file.film.sopInstanceSha256 : null;
    const plan = own ? sharedPlan(file, await sha256(filmKeyInput(code.study, code.site, own))) : null;
    if (plan) plans.push(plan); else refused++;
  }
  return { plans, refused };
}

/** The study file: one JSON document a reader can open and read before it goes anywhere. Its name carries the code's
 * first three parts and the minute, never the folder's or a film's name. */
export function studyFile(code: StudyCode, plans: SharedPlan[], now = new Date()): { name: string; text: string } {
  const stamp = now.toISOString().slice(0, 16).replace(/[-:T]/g, '');
  return { name: `${code.study}-${code.site}-${code.reader}-${stamp}.veacom-study.json`, text: JSON.stringify(studyBundle(code, plans, now.toISOString()), null, 1) };
}
