/**
 * Public origin of the site, without a trailing slash: the plugin's `siteUrl`,
 * else the server URL of the environment, else `''`.
 */
import type { SeoConfig } from '../types.js'

export function resolveSiteUrl(seoConfig?: Pick<SeoConfig, 'siteUrl'>): string {
  const url =
    seoConfig?.siteUrl ||
    process.env.NEXT_PUBLIC_SERVER_URL ||
    process.env.PAYLOAD_PUBLIC_SERVER_URL ||
    ''
  return url.replace(/\/+$/, '')
}
