import type { Series } from '../model';

export function patientKey(item: Series): string {
  return item.patientKey || `${item.patientId}\u0000${item.patientName}\u0000${item.patientBirthDate ?? ''}`;
}

/** The patient as earlier builds read the file (`Series.keptPatientKey`). */
const keptPatient = (item: Series) => item.keptPatientKey ?? patientKey(item);

/** One study, told apart as earlier builds did. Two copies of a study that write the patient's name in two character
 * sets are two studies of the patient: each has its own measurements, and its series are paired with one another. */
export function studyKey(item: Series): string {
  return item.studyUid ? `${item.studyUid}\u0000${keptPatient(item)}` : `unassigned:${item.id}`;
}

/** Whether two series are of one study and of the same copy of it. */
export const sameCopy = (a: Series, b: Series) => a.studyUid === b.studyUid && keptPatient(a) === keptPatient(b);

/** `items` without the second copy of a study (`studyKey`): where some of a study name the patient as `anchor` does, only those stay. */
export function ownCopies(items: readonly Series[], anchor: Series): Series[] {
  const own = (item: Series) => keptPatient(item) === keptPatient(anchor), studies = new Set(items.filter(own).map(item => item.studyUid));
  return items.filter(item => own(item) || !studies.has(item.studyUid));
}

// The six letters that ISO_IR 148 and Latin-1 have at the same codes (native/src/charset.rs), in one order.
const TURKISH = 'ĞİŞğış', LATIN1 = 'ÐÝÞðýþ';

/** Turkish text as builds read it that took ISO_IR 148 for Latin-1. */
export const misreadTurkish = (text: string) => text.replace(/[ĞİŞğış]/g, letter => LATIN1[TURKISH.indexOf(letter)]);

/** Text as it is compared with another file's. Both readings of a letter count as the Turkish one, as in the engine's
 * patient key: one of the two files can name a set it is not in. */
export const comparableText = (text = '') => text.trim().replace(/[ÐÝÞðýþ]/g, letter => TURKISH[LATIN1.indexOf(letter)]);
