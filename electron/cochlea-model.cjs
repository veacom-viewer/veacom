// The research inner-ear model's two graphs for the cochlea's 3D view (research, not for clinical use): f0s0's locator
// and measurer, trained on the Stebani set (CC BY 4.0) in the cochlea research repository and exported to ONNX there
// (view3d/onnx_check.py). They are not published: VEAcom never downloads them. They are read from this computer only,
// from userData/cochlea-model/<sha256>.onnx, or for development from the folder VEACOM_COCHLEA_MODEL_DIR names
// (f0s0_loc.onnx, f0s0_fine.onnx), and each is checked against its recorded size and SHA-256 before use. Publishing
// them is the owner's decision (docs/cochlear-view.md).
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

/** The two graphs as exported on 30 Nov 2026 (cochlea-autoresearch view3d/out/onnx_check.json). */
const FILES = {
  loc: { file: 'f0s0_loc.onnx', bytes: 3_298_721, sha256: '77c753eb13d27c8be589a3a83d999e3da4b21a2776ed771faf7bc0ac93ad914d' },
  fine: { file: 'f0s0_fine.onnx', bytes: 13_149_039, sha256: 'f4694215585875ca0d584a27b2f0f46795dfbb4b4afdd8d8b0e536539cac04aa' },
};

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function createCochleaModel({ userData, folder = process.env.VEACOM_COCHLEA_MODEL_DIR, files = FILES }) {
  /** The file's bytes when it is there and matches its entry; null otherwise. */
  async function checked(file, entry) {
    const bytes = await fs.readFile(file).catch(() => null);
    return bytes && bytes.length === entry.bytes && sha256(bytes) === entry.sha256 ? bytes : null;
  }
  return {
    /** The graph `part` ('loc' or 'fine'), or an error saying the model is not on this computer. */
    async get(part) {
      if (typeof part !== 'string' || !Object.hasOwn(files, part)) throw new Error('Unknown model file.');
      const entry = files[part];
      const places = [path.join(userData, 'cochlea-model', `${entry.sha256}.onnx`), ...(folder ? [path.join(folder, entry.file)] : [])];
      for (const place of places) {
        const bytes = await checked(place, entry);
        if (bytes) return bytes;
      }
      throw new Error('The research inner-ear model is not on this computer.');
    },
  };
}

function registerCochleaModel({ handle, userData }) {
  const model = createCochleaModel({ userData });
  handle('cochlea:model', part => model.get(part));
}

module.exports = { FILES, createCochleaModel, registerCochleaModel };
