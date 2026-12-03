// The research inner-ear model's graphs in the browser build (docs/cochlear-view.md), from this site's models/
// (siteModel.ts), checked against electron/cochlea-model.json and electron/ear-finder-model.json and kept in Cache
// Storage apart from other models.
import manifest from '../../electron/cochlea-model.json';
import finder from '../../electron/ear-finder-model.json';
import { createSiteModel, type SiteModelOptions } from './siteModel';

const model = createSiteModel({ files: { ...manifest.files, ...finder.files } }, 'veacom-cochlea-model');

export const cochleaModel = (part: 'loc' | 'fine' | 'head', options?: SiteModelOptions) => model.get(part, undefined, options);

/** Stops the downloads under way; the next request starts again. */
export const cancelCochleaModel = model.cancel;
