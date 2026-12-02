// A folder of long-leg films to label one after another (docs/deformity-planning.md, "Labelling a folder"). The reader
// chooses the folder in the system's dialog; main lists the DICOM files directly inside it and keeps their paths, so the
// page names a film only by the folder's token and its place in the list. A plan is written only when the reader presses
// Save and next, beside its film as `<film's file name>.veacom-plan.json`, and only over the plan file the page was given
// for that film (or none), and only if that file is a deformity plan: a file changed or added since, or any other file,
// is left alone.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { filmKeyInput, parseStudyCode, sharedPlan } = require('./study-share.mjs');

const PLAN_SUFFIX = '.veacom-plan.json';
/** A plan file's limit, as the page's own (src/ui/deformityFile.ts). */
const MAX_PLAN_BYTES = 2_000_000;
const MAX_FILMS = 5000;

const sha256 = text => createHash('sha256').update(text).digest('hex');

/** Where plans shared with a study go (telemetry/study-intake). Empty until that service is deployed: a packaged
 * viewer then offers no Share button, only Save study file. */
const STUDY_ENDPOINT = '';
function studyEndpoint(packaged, env) {
  if (STUDY_ENDPOINT && (packaged || env.VEACOM_STUDY_ENDPOINT === STUDY_ENDPOINT)) return STUDY_ENDPOINT;
  if (packaged) return null;
  try {
    const url = new URL(env.VEACOM_STUDY_ENDPOINT);
    if (url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname) &&
        url.pathname === '/v1/study/plans' && !url.username && !url.password && !url.search && !url.hash) return url.href;
  } catch { /* Source builds send only when a test supplies an endpoint. */ }
  return null;
}

/** A DICOM file by its Part 10 preamble ("DICM" at byte 128, PS3.10 7.1), or by a .dcm name for files without one. */
async function isDicom(file) {
  if (/\.dcm$/i.test(file)) return true;
  // A file that cannot be opened (permissions, gone meanwhile) is not a film the queue could import.
  const handle = await fs.open(file, 'r').catch(() => null);
  if (!handle) return false;
  try {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(132), 0, 132, 0);
    return bytesRead === 132 && buffer.toString('latin1', 128, 132) === 'DICM';
  } finally { await handle.close(); }
}

/** The films of a folder, in the order a person would number them, with the plan file beside each: its text, or that it
 * is too large to be a plan. */
async function listFilms(root) {
  const entries = await fs.readdir(root, { withFileTypes: true });
  const names = entries.filter(entry => entry.isFile() && !entry.name.startsWith('.') && !entry.name.endsWith(PLAN_SUFFIX)).map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }) || (a < b ? -1 : a > b ? 1 : 0));
  const films = [];
  for (const name of names) {
    if (films.length >= MAX_FILMS) break;
    const file = path.join(root, name);
    if (await isDicom(file)) films.push({ name, path: file, plan: await readPlan(`${file}${PLAN_SUFFIX}`) });
  }
  return films;
}

/** The plan file at `file`: null when there is none; `unreadable` when it is not a file, too large or cannot be read;
 * otherwise its text. */
async function readPlan(file) {
  let stat;
  try { stat = await fs.lstat(file); } catch (error) {
    if (error.code === 'ENOENT') return null;
    return { unreadable: true };
  }
  if (!stat.isFile() || stat.size > MAX_PLAN_BYTES) return { unreadable: true };
  // One plan that cannot be read (permissions) is that film's state, not a failure of the whole folder.
  const text = await fs.readFile(file, 'utf8').catch(() => null);
  return text === null ? { unreadable: true } : { text };
}

/** Whether text is a deformity plan file (src/ui/deformityFile.ts): its schema and a version. */
function isPlan(text) {
  let value;
  try { value = JSON.parse(text); } catch { return false; }
  return Boolean(value) && value.schema === 'veacom.deformity-plan' && Number.isInteger(value.version);
}

/** The state of a plan file as the page was told it: `none`, or the hash of the text it was given. */
const known = plan => plan === null ? 'none' : plan.text === undefined ? 'unreadable' : sha256(plan.text);

function createLabelFolder({ dialog, getWindow, authorize, t, endpoint = null, fetchImpl = fetch }) {
  const folders = new Map();
  let sharing = false;

  function filmOf(token, index) {
    const folder = typeof token === 'string' ? folders.get(token) : undefined;
    if (!folder || !Number.isInteger(index) || index < 0 || index >= folder.films.length) throw new Error(t('label.expired'));
    return folder.films[index];
  }

  return {
    async open() {
      const selected = await dialog.showOpenDialog(getWindow(), { title: t('dialog.labelFolder'), properties: ['openDirectory'] });
      if (selected.canceled || !selected.filePaths.length) return null;
      const root = selected.filePaths[0], films = await listFilms(root), token = `label:${randomUUID()}`;
      folders.set(token, { root, films: films.map(film => ({ name: film.name, path: film.path, known: known(film.plan) })) });
      return { token, folder: path.basename(root), writes: 'beside', ...(endpoint ? { shares: true } : {}),
        films: films.map(film => ({ name: film.name, plan: film.plan?.text ?? null, ...(film.plan?.unreadable ? { unreadable: true } : {}) })) };
    },
    /** An import capability for one film of the folder. */
    film(token, index) { return authorize([filmOf(token, index).path]); },
    /** Writes a film's plan beside it, and returns the file's name. */
    async write(token, index, text) {
      const film = filmOf(token, index);
      if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_PLAN_BYTES || !isPlan(text)) throw new Error(t('label.invalidPlan'));
      const target = `${film.path}${PLAN_SUFFIX}`, now = await readPlan(target);
      // The file there must still be the one the page was given (or none), and a plan: anything else is someone's and stays.
      if (now !== null && (now.text === undefined || !isPlan(now.text))) throw new Error(t('label.notAPlan'));
      if (known(now) !== film.known) throw new Error(t('label.planChanged'));
      // Written beside its place under a name of its own and renamed into it, so a half-written plan never replaces a
      // whole one.
      const partial = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.part`);
      let written = false;
      try {
        await fs.writeFile(partial, text, { encoding: 'utf8', flag: 'wx' });
        written = true;
        await fs.rename(partial, target);
      } catch (error) {
        if (written) await fs.rm(partial, { force: true });
        throw error;
      }
      film.known = sha256(text);
      return path.basename(target);
    },
    /**
     * Sends the folder's saved plans to the study the code names, one request each, and counts what happened. The
     * page gives only the folder's token and the code: main reads the plan files beside the films as they are on disk
     * now, rebuilds each from the fields study-share.mjs names, and sends that. Nothing is sent again by itself: a
     * plan that did not go is counted, and the reader presses again or saves the study file.
     */
    async share(token, codeText) {
      const folder = typeof token === 'string' ? folders.get(token) : undefined;
      if (!folder || !endpoint) throw new Error(t('label.expired'));
      if (sharing) throw new Error(t('label.studySharing'));
      const code = parseStudyCode(codeText), result = { stored: 0, already: 0, refused: 0, failed: 0 };
      if (!code) return { ...result, rejected: true };
      sharing = true;
      try {
        let failedInARow = 0;
        for (const film of folder.films) {
          const plan = await readPlan(`${film.path}${PLAN_SUFFIX}`);
          if (plan === null) continue;
          let file = null;
          try { file = plan.text === undefined ? null : JSON.parse(plan.text); } catch { /* not JSON: counted as refused below */ }
          const own = file?.film?.sopInstanceSha256;
          const shared = typeof own === 'string' ? sharedPlan(file, sha256(filmKeyInput(code.study, code.site, own))) : null;
          if (!shared) { result.refused++; continue; }
          // Three failures in a row: the service or the connection is down. The plans left are counted, not tried.
          if (failedInARow >= 3) { result.failed++; continue; }
          let status = 0;
          try {
            const response = await fetchImpl(endpoint, { method: 'POST', redirect: 'error', credentials: 'omit',
              headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + code.code }, body: JSON.stringify(shared), signal: AbortSignal.timeout(15_000) });
            status = response.status;
            await response.body?.cancel();
          } catch { /* offline or timed out: counted as failed below */ }
          if (status === 401) return { ...result, rejected: true };
          // 400 and 413: the service's own whitelist refused this plan (it may be older than this viewer). Pressing
          // again cannot help, so it is counted with the plans that could not be included.
          if (status === 201) result.stored++; else if (status === 200) result.already++; else if (status === 400 || status === 413) result.refused++; else result.failed++;
          failedInARow = [200, 201, 400, 413].includes(status) ? 0 : failedInARow + 1;
        }
        return result;
      } finally {
        sharing = false;
      }
    },
  };
}

function registerLabelFolder({ handle, dialog, getWindow, authorize, t, endpoint }) {
  const folder = createLabelFolder({ dialog, getWindow, authorize, t, endpoint });
  handle('label:open', () => folder.open());
  handle('label:film', (token, index) => folder.film(token, index));
  handle('label:write', (token, index, text) => folder.write(token, index, text));
  handle('label:share', (token, code) => folder.share(token, code));
  return folder;
}

module.exports = { createLabelFolder, registerLabelFolder, listFilms, studyEndpoint, PLAN_SUFFIX };
