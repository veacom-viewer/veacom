// The research inner-ear model's two graphs in the browser build (docs/cochlear-view.md), from this site's models/
// (siteModel.ts), checked against electron/cochlea-model.json and kept in Cache Storage apart from other models.
import manifest from '../../electron/cochlea-model.json';
import { createSiteModel, type SiteModelOptions } from './siteModel';

const model = createSiteModel(manifest, 'veacom-cochlea-model');

export const cochleaModel = (part: 'loc' | 'fine', options?: SiteModelOptions) => model.get(part, undefined, options);
