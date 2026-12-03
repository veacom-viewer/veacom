'use strict';
// The models' files for the desktop app: the landmark model (docs/landmark-model.md) and any other a manifest names.
// They live on Hugging Face, at the revision each manifest pins. The app downloads them from VEAcom's own site, whose
// Worker hands out exactly those files (web/site/worker.js), so a hospital network has one address to allow and Hugging
// Face never sees who asked.
//
// - A file is downloaded the first time it is needed: from https://viewer.veacom.app/models/<file> only, with no
//   credentials and no redirect followed, stopped at its recorded size and checked against its SHA-256.
// - It is kept in the app's own folder under its hash, written beside its place and renamed in, so a half-written
//   file is never kept. A kept file is checked again before each use.
// - The request for the file is all that leaves the computer.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

/** Where the site hands out the models' files. */
const MODEL_SITE = 'https://viewer.veacom.app/models/';

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

/** The address of a manifest entry's file on the site: its plain file name, nothing that could reach another path. */
function modelUrl(entry) {
  if (typeof entry?.file !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.onnx$/.test(entry.file)) throw new Error('Invalid model file name.');
  return MODEL_SITE + entry.file;
}

/**
 * A model's files: kept in `folder` under their hashes, read from `places(part, entry)` (a development folder) when
 * there, and otherwise downloaded from the site. `notify(part, received)` follows a download.
 * @param fetchImpl looked up when a download starts, so a check can stand in for the network after the app started
 */
function createModelStore({ folder, manifest, fetchImpl = (...args) => globalThis.fetch(...args), notify = () => {}, places = () => [], label = 'model' }) {
  let controller = new AbortController();
  const pending = new Map();

  /** The file's bytes when it is there and matches its entry; null otherwise. */
  async function checked(file, entry) {
    const bytes = await fs.readFile(file).catch(() => null);
    return bytes && bytes.length === entry.bytes && sha256(bytes) === entry.sha256 ? bytes : null;
  }

  async function local(part, entry) {
    for (const file of [path.join(folder, `${entry.sha256}.onnx`), ...places(part, entry)]) {
      const bytes = await checked(file, entry);
      if (bytes) return bytes;
    }
    return null;
  }

  async function download(part, entry, signal) {
    const response = await fetchImpl(modelUrl(entry), { redirect: 'manual', signal, credentials: 'omit',
      headers: { Accept: 'application/octet-stream', 'User-Agent': 'VEAcom-Electron' } });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new Error('The model download was sent elsewhere.');
    }
    if (!response.ok || !response.body) throw new Error(`The model file was not served (HTTP ${response.status}).`);
    const chunks = [];
    let received = 0;
    for await (const chunk of response.body) {
      received += chunk.length;
      if (received > entry.bytes) throw new Error('The model file is larger than expected.');
      chunks.push(Buffer.from(chunk));
      notify(part, received);
    }
    const bytes = Buffer.concat(chunks);
    if (bytes.length !== entry.bytes || sha256(bytes) !== entry.sha256) throw new Error('checksum');
    // A folder that cannot be written (full, read-only) costs a download next time; the checked bytes are used now.
    const target = path.join(folder, `${entry.sha256}.onnx`), partial = `${target}.${process.pid}.part`;
    try {
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(partial, bytes, { mode: 0o600 });
      await fs.rename(partial, target);
    } catch (error) {
      await fs.rm(partial, { force: true }).catch(() => {});
      process.stderr.write(`The ${label} was not kept: ${error.message}\n`);
    }
    return bytes;
  }

  return {
    /** The file `part` names in the manifest, kept, found or downloaded. */
    get(part) {
      if (typeof part !== 'string' || !Object.hasOwn(manifest.files, part)) return Promise.reject(new Error('Unknown model file.'));
      if (pending.has(part)) return pending.get(part);
      const entry = manifest.files[part], signal = controller.signal;
      const result = local(part, entry).then(bytes => bytes ?? download(part, entry, signal))
        .finally(() => { if (pending.get(part) === result) pending.delete(part); });
      pending.set(part, result);
      return result;
    },
    /** Stops the downloads under way; the next request starts again rather than joining a stopped one. */
    cancel() { controller.abort(); controller = new AbortController(); pending.clear(); },
  };
}

module.exports = { MODEL_SITE, createModelStore, modelUrl };
