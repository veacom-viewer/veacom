// The landmark model's graphs for the deformity kit's suggestions (docs/landmark-model.md). The first time the reader
// asks, each is downloaded from VEAcom's site, which hands out the files of the Hugging Face repository and revision
// that landmark-model.json pins (model-files.cjs). Each is checked against its size and SHA-256 and kept in
// userData/landmark-model under its hash, and a kept file is checked again before use. The request for the file is all
// that is sent: the film never leaves the computer.
const path = require('node:path');
const defaultManifest = require('./landmark-model.json');
const { createModelStore } = require('./model-files.cjs');

function createLandmarkModel({ userData, fetchImpl, notify = () => {}, manifest = defaultManifest }) {
  return createModelStore({ folder: path.join(userData, 'landmark-model'), manifest, fetchImpl, notify, label: 'landmark model' });
}

function registerLandmarkModel({ handle, userData, getWindow }) {
  const model = createLandmarkModel({ userData, notify: (part, received) => {
    const window = getWindow();
    if (window && !window.isDestroyed()) window.webContents.send('landmarks:progress', part, received);
  } });
  handle('landmarks:model', part => model.get(part));
  handle('landmarks:cancel', () => model.cancel());
}

module.exports = { createLandmarkModel, registerLandmarkModel };
