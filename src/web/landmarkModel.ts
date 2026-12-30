// The landmark model's graphs in the browser build (docs/landmark-model.md), from this site's models/ (siteModel.ts).
// src/ui/landmarkSuggestions.ts checks them again before use.
import manifest from '../../electron/landmark-model.json';
import { createSiteModel } from './siteModel';

const model = createSiteModel(manifest, 'veacom-landmark-model');

export const landmarkModel = model.get;

/** Stops the downloads under way; the next request starts again. */
export const cancelLandmarkModel = model.cancel;
