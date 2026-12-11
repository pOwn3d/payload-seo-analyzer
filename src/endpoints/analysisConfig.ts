/**
 * The analyzer configuration the server scores with (plugin config merged with
 * the SEO settings), for the editor to score the same way.
 */
import type { PayloadHandler } from 'payload'
import type { SeoConfig } from '../types.js'
import { isSeoPanelUser } from '../helpers/isAdmin.js'
import { loadMergedConfig } from '../helpers/loadMergedConfig.js'
import { resolveSiteUrl } from '../helpers/siteUrl.js'

/** The part of `SeoConfig` that survives JSON. The locale is resolved by the editor itself. */
const CLIENT_KEYS = [
  'disabledRules',
  'overrideWeights',
  'thresholds',
  'siteName',
  'siteUrl',
  'localSeoSlugs',
  'stopWordCompounds',
  'maxRecursionDepth',
  'collectionRoutes',
] as const satisfies ReadonlyArray<keyof SeoConfig>

export type ClientAnalysisConfig = Pick<SeoConfig, (typeof CLIENT_KEYS)[number]>

export interface AnalysisConfigResponse {
  config: ClientAnalysisConfig
  /** Origin shown by the search and social previews; `''` when none is configured. */
  previewUrl: string
}

export function createAnalysisConfigHandler(seoConfig?: SeoConfig): PayloadHandler {
  return async (req) => {
    if (!(await isSeoPanelUser(req))) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 })
    }
    const { config } = await loadMergedConfig(req.payload, seoConfig)
    const body: AnalysisConfigResponse = {
      config: Object.fromEntries(CLIENT_KEYS.map((key) => [key, config[key]])),
      previewUrl: resolveSiteUrl(config),
    }
    return Response.json(body)
  }
}
