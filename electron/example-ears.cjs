// The example ears of the cochlea screen's surrounding-anatomy preview (research, not for clinical use): two ears of the
// OpenEar library (cone-beam CT, Sieber et al. 2019, CC BY 4.0) with their structures outlined by the cochlea research
// repository. They are not in this repository and VEAcom never downloads them: the outlines have an open licence
// question. They are read from this computer only, from userData/example-ears/, or for development from the folder that
// VEACOM_EXAMPLE_EAR_DIR names, under their fixed names, and handed to the interface as bytes, which
// src/ui/exampleEar.ts reads and checks.
const fs = require('node:fs/promises');
const path = require('node:path');

/** The ears by name. */
const EARS = { GAMMA: 'ear_GAMMA.json', ZETA: 'ear_ZETA.json' };
/** The most an ear's file may hold: the two files are 9 and 10 MB. */
const MAX_BYTES = 32 * 1024 * 1024;

function createExampleEars({ userData, folder = process.env.VEACOM_EXAMPLE_EAR_DIR, ears = EARS, maxBytes = MAX_BYTES }) {
  return {
    /** The ear's file, or null when it is not on this computer. */
    async get(name) {
      if (typeof name !== 'string' || !Object.hasOwn(ears, name)) throw new Error('Unknown example ear.');
      const places = [path.join(userData, 'example-ears', ears[name]), ...(folder ? [path.join(folder, ears[name])] : [])];
      for (const place of places) {
        // Only a file that is not there is absent: one that cannot be read fails with its reason.
        const file = await fs.open(place, 'r').catch(error => {
          if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
          throw error;
        });
        if (!file) continue;
        try {
          // Size and contents from the one open file, so a file that changes in between cannot slip past the limit.
          const stat = await file.stat();
          if (!stat.isFile()) continue;
          if (stat.size > maxBytes) throw new Error('The example ear’s file is too large.');
          return await file.readFile();
        } finally { await file.close(); }
      }
      return null;
    },
  };
}

function registerExampleEars({ handle, userData }) {
  const ears = createExampleEars({ userData });
  handle('cochlea:exampleEar', name => ears.get(name));
}

module.exports = { EARS, MAX_BYTES, createExampleEars, registerExampleEars };
