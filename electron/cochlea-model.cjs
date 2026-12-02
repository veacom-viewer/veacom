// The research inner-ear model's two graphs for the cochlea's 3D view (research, not for clinical use): f0s0's locator
// and measurer, trained on simulated scans of the Stebani set (CC BY 4.0) in the cochlea research work. They live on
// Hugging Face, ainergiz/veacom-inner-ear, at the revision cochlea-model.json pins. The first time the reader asks,
// each is downloaded from VEAcom's site, which hands out exactly those files (model-files.cjs, web/site/worker.js),
// checked against its size and SHA-256, and kept in userData/cochlea-model under its hash. For development they can
// also be read from the folder VEACOM_COCHLEA_MODEL_DIR names, under their own names. The CT never leaves the computer.
const path = require('node:path');
const manifest = require('./cochlea-model.json');
const { createModelStore } = require('./model-files.cjs');

const FILES = manifest.files;

function createCochleaModel({ userData, folder = process.env.VEACOM_COCHLEA_MODEL_DIR, files = FILES, fetchImpl }) {
  return createModelStore({ folder: path.join(userData, 'cochlea-model'), manifest: { ...manifest, files }, fetchImpl, label: 'inner-ear model',
    places: (_part, entry) => (folder ? [path.join(folder, entry.file)] : []) });
}

function registerCochleaModel({ handle, userData }) {
  const model = createCochleaModel({ userData });
  handle('cochlea:model', part => model.get(part));
}

module.exports = { FILES, createCochleaModel, registerCochleaModel };
