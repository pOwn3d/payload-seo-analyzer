/**
 * What the sitemap settings mean for one page — shared by sitemap.xml and by the
 * preview of the admin screen, so both announce the same thing.
 */

export interface SitemapSettings {
  excludedSlugs?: Array<{ slug?: string } | string>
  defaultChangefreq?: string | null
  defaultPriority?: number | null
  priorityOverrides?: Array<{ slugPattern?: string; priority?: number | null; changefreq?: string | null }>
}

/** Exact slug, or everything under a trailing wildcard (`blog/*`). */
function matchesPattern(slug: string, pattern: string): boolean {
  if (pattern.endsWith('/*')) {
    const prefix = pattern.slice(0, -2)
    return slug === prefix || slug.startsWith(prefix + '/')
  }
  return slug === pattern
}

export function isExcludedFromSitemap(slug: string, settings: SitemapSettings): boolean {
  return (settings.excludedSlugs || []).some((entry) => {
    const pattern = typeof entry === 'string' ? entry : entry?.slug
    return !!pattern && matchesPattern(slug, pattern)
  })
}

/**
 * Priority and frequency of a page: the first matching override, else the home
 * page values, else the defaults of the settings, else a value per page type.
 */
export function sitemapHints(
  slug: string,
  collection: string,
  settings: SitemapSettings,
): { priority: number; changefreq: string } {
  const isHome = slug === 'home' || slug === ''
  const byType =
    collection === 'posts' ? { priority: 0.7, changefreq: 'weekly' } : { priority: 0.8, changefreq: 'monthly' }
  let priority = isHome ? 1 : (settings.defaultPriority ?? byType.priority)
  let changefreq = isHome ? 'weekly' : settings.defaultChangefreq || byType.changefreq

  const override = (settings.priorityOverrides || []).find(
    (o) => o?.slugPattern && matchesPattern(slug, o.slugPattern),
  )
  if (override) {
    priority = override.priority ?? priority
    changefreq = override.changefreq || changefreq
  }

  return { priority, changefreq }
}
