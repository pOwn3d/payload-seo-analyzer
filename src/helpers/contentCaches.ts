/**
 * The cached results computed from the content or the SEO settings, and the one
 * way to drop them.
 */
import { seoCache } from '../cache.js'

/**
 * Expensive caches that depend on document content. Invalidated synchronously
 * when published content or the settings change (by prefix, so locale-scoped
 * variants like `audit:fr` are cleared).
 */
const CACHE_BASES = [
  'audit',
  'cannibalization',
  'keyword-research',
  'external-links',
  'link-graph',
  'sitemap-audit',
  'duplicate-content',
  // Corpus index behind /suggest-links — see endpoints/suggestLinks.ts.
  'suggest-links-index',
  // Rendered sitemap.xml — see endpoints/sitemap.ts. Public, anonymous and cached,
  // so a publish/unpublish must drop it or the new URL waits for the TTL.
  'sitemap-xml',
  // Same deal for the three extension sitemaps — see endpoints/sitemapExtensions.ts.
  // The news one especially: a freshly published article must appear without waiting.
  'sitemap-news',
  'sitemap-images',
  'sitemap-video',
  // Public too — see endpoints/llmsTxt.ts.
  'llms-txt',
] as const

export function invalidateContentCaches(): void {
  for (const base of CACHE_BASES) seoCache.invalidateByPrefix(base)
}
