/**
 * Reads behind the public files (sitemaps, robots.txt, llms.txt). A failed read
 * must never look like an empty site.
 */
import type { Payload } from 'payload'

export function hasCollection(payload: Payload, slug: string): boolean {
  // `payload.collections` is the registry of the running config.
  return !payload.collections || slug in payload.collections
}

/** The SEO settings document; `undefined` when none is saved or the feature is off. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function readSeoSettings(payload: Payload): Promise<Record<string, any> | undefined> {
  if (!hasCollection(payload, 'seo-settings')) return undefined
  const result = await payload.find({ collection: 'seo-settings', limit: 1, overrideAccess: true })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return result.docs[0] as Record<string, any> | undefined
}

/** Tell crawlers to come back later, and caches to keep nothing. */
export function unavailable(body: string, contentType: string): Response {
  return new Response(body, {
    status: 503,
    headers: { 'Content-Type': contentType, 'Cache-Control': 'no-store', 'Retry-After': '300' },
  })
}
