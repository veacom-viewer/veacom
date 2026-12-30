// Makes a study code for one reader, and the hash the study intake knows it by.
//   node tools/study-code.mjs ALIGN IST01 R2
// The code goes to that reader and nowhere else. The hash goes into the `study-code-hashes` secret (one per line):
//   gcloud secrets versions access latest --secret=study-code-hashes > hashes.txt   (add the new line)
//   gcloud secrets versions add study-code-hashes --data-file=hashes.txt
// then deploy a new revision (telemetry/gcp/10-study-intake.sh) so the service reads it. Taking a line out ends a code.
import { createHash, randomInt } from 'node:crypto';
import { parseStudyCode } from '../electron/study-share.mjs';

const [study, site, reader] = process.argv.slice(2).map(part => String(part).toUpperCase());
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const secret = Array.from({ length: 20 }, () => alphabet[randomInt(alphabet.length)]).join('');
const code = parseStudyCode(`${study}-${site}-${reader}-${secret}`);
if (!code) {
  console.error('Usage: node tools/study-code.mjs STUDY CENTRE READER   (letters and digits; the study starts with a letter)');
  process.exit(1);
}
console.log(`code (for the reader only): ${code.code}`);
console.log(`hash (for the secret):      ${createHash('sha256').update(code.code).digest('hex')}`);
