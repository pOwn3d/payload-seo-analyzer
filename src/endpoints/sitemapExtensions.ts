/**
 * Specialized XML sitemaps (SEO 2026): News, Image and Video.
 * Public endpoints, no auth — like /sitemap.xml.
 *
 *   GET /sitemap-news.xml   → Google News sitemap (articles published in the last 48h)
 *   GET /sitemap-images.xml → image sitemap (images per page)
 *   GET /sitemap-video.xml  → video sitemap (video objects per page)
 *
 * Image/Video sitemaps need populated media (depth: 1), so docs are loaded in BOUNDED BATCHES
 * with an event-loop yield between each — same memory-safe pattern as the dashboard audit, so
 * a large site never spikes memory generating a sitemap.
 *
 * Like /sitemap.xml, the rendered XML is served from the shared cache. These three routes are
 * anonymous and un-rate-limited by design (Googlebot must never be throttled), and they are the
 * MOST expensive requests in the plugin — the image and video ones read at depth 1, so every hit
 * populated every relation of every document and walked the whole tree. Without a cache, N
 * concurrent curls meant N full corpus scans. The cached document is identical for every
 * anonymous caller, so the shared entry is neither an oracle nor a cross-user leak.
 */
import { isNoindex } from '../helpers/buildMetadata.js'
import type { Payload, PayloadHandler } from 'payload'
import { buildDocPath } from '../helpers/docUrl.js'
import { seoCache } from '../cache.js'
import type { SeoConfig } from '../types.js'
import { resolveSiteUrl } from '../helpers/siteUrl.js'
import { hasCollection, unavailable } from '../helpers/publicReads.js'

/**
 * Cache key bases for the three rendered documents, scoped by the collections the
 * handler was built with — never by anything the caller sends. Cleared by the same
 * afterChange invalidation as the other caches (see CACHE_BASES in helpers/contentCaches.ts).
 */
export const SITEMAP_NEWS_CACHE_BASE = 'sitemap-news'
export const SITEMAP_IMAGES_CACHE_BASE = 'sitemap-images'
export const SITEMAP_VIDEO_CACHE_BASE = 'sitemap-video'

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * Site-relative path of a document. Delegates to the shared builder so these
 * sitemaps carry the same collection route prefix as sitemap.xml, the canonical
 * and the JSON-LD (posts → /posts/<slug> by default).
 */
function docPath(slug: string, collection?: string, seoConfig?: SeoConfig): string {
  return buildDocPath(slug, collection, seoConfig?.collectionRoutes)
}

function xmlResponse(xml: string): Response {
  return new Response(xml, {
    headers: { 'Content-Type': 'application/xml', 'Cache-Control': 'public, max-age=3600, s-maxage=3600' },
  })
}

/** Absolute URL from a populated media object (url or filename). */
function mediaUrl(media: Record<string, unknown>, siteUrl: string): string | undefined {
  if (typeof media.url === 'string' && media.url) {
    return media.url.startsWith('http') ? media.url : `${siteUrl}${media.url}`
  }
  if (typeof media.filename === 'string' && media.filename) {
    return `${siteUrl}/media/${media.filename}`
  }
  return undefined
}

/** Recursively collect populated upload URLs of a given mime prefix ('image/' | 'video/'). */
function collectMediaUrls(node: unknown, mimePrefix: string, siteUrl: string, out: Set<string>, depth = 0): void {
  if (!node || typeof node !== 'object' || depth > 8) return
  if (Array.isArray(node)) {
    for (const item of node) collectMediaUrls(item, mimePrefix, siteUrl, out, depth + 1)
    return
  }
  const obj = node as Record<string, unknown>
  const mime = typeof obj.mimeType === 'string' ? obj.mimeType : ''
  if (mime.startsWith(mimePrefix)) {
    const url = mediaUrl(obj, siteUrl)
    if (url) out.add(url)
  }
  for (const key of Object.keys(obj)) {
    // Skip a few large/irrelevant keys to bound the walk.
    if (key === 'sizes' || key === '_status') continue
    collectMediaUrls(obj[key], mimePrefix, siteUrl, out, depth + 1)
  }
}

async function eachPublishedDoc(
  payload: Payload,
  collections: string[],
  depth: number,
  onDoc: (doc: Record<string, unknown>, collection: string) => void,
  // Read as an anonymous visitor: field and collection access rules then decide what is listed.
  { asVisitor = false }: { asVisitor?: boolean } = {},
): Promise<void> {
  const BATCH = Math.min(100, Math.max(1, parseInt(process.env.SEO_SITEMAP_BATCH_SIZE || '50', 10) || 50))
  const MAX = Math.max(1, parseInt(process.env.SEO_SITEMAP_MAX_DOCS || '5000', 10) || 5000)
  let count = 0
  for (const collection of collections) {
    // A target the app does not define is skipped; a failed read is not.
    if (!hasCollection(payload, collection)) continue
    let page = 1
    let hasMore = true
    while (hasMore) {
      let res
      try {
        res = await payload.find({ collection, limit: BATCH, page, depth, overrideAccess: !asVisitor })
      } catch (error) {
        if (!asVisitor || (error as { status?: number }).status !== 403) throw error
        payload.logger.warn(`[seo] media sitemap: "${collection}" is not publicly readable, so none of its media is listed.`)
        break
      }
      for (const doc of res.docs as Record<string, unknown>[]) {
        // EVERY document read counts against the cap, filtered ones included — the cap
        // bounds the WORK this anonymous endpoint does, not the size of its output.
        // Counting only emitted documents (the previous order, with the two `continue`
        // ahead of this test) meant a corpus of drafts or noindex pages was paginated in
        // full, at depth 1, whatever SEO_SITEMAP_MAX_DOCS said. `fetchAllDocs` counts the
        // same way.
        if (count >= MAX) return
        count++
        if (doc._status === 'draft') continue
        // Same noindex filter as sitemap.xml / llms.txt: news, image and video
        // sitemaps are public too.
        if (isNoindex(doc)) continue
        onDoc(doc, collection)
      }
      hasMore = res.hasNextPage
      page++
      await new Promise((resolve) => setImmediate(resolve))
    }
  }
}

// ---------------------------------------------------------------------------
// GET /sitemap-news.xml — articles from the last 48h (depth 0, lightweight)
// ---------------------------------------------------------------------------
export function createNewsSitemapHandler(targetCollections: string[], seoConfig?: SeoConfig): PayloadHandler {
  const cacheKey = `${SITEMAP_NEWS_CACHE_BASE}:${targetCollections.join(',')}`
  return async (req) => {
    try {
      // Served from the cache while warm, built once — see the file header.
      const rendered = await seoCache.getOrBuild(cacheKey, async () => {
        const siteUrl = resolveSiteUrl(seoConfig)
        const language = seoConfig?.locale === 'en' ? 'en' : 'fr'
        // Publication name: configured siteName, else the host.
        let publication = seoConfig?.siteName || ''
        if (!publication && siteUrl) {
          try {
            publication = new URL(siteUrl).hostname
          } catch {
            /* ignore */
          }
        }

        const cutoff = Date.now() - 48 * 3_600_000
        const entries: string[] = []

        await eachPublishedDoc(req.payload, targetCollections, 0, (doc, collection) => {
          const dateStr =
            (typeof doc.publishedAt === 'string' && doc.publishedAt) ||
            (typeof doc.date === 'string' && doc.date) ||
            (typeof doc.createdAt === 'string' && doc.createdAt) ||
            ''
          if (!dateStr) return
          const t = new Date(dateStr).getTime()
          if (isNaN(t) || t < cutoff) return
          const title = (doc.title as string) || (doc.meta as Record<string, unknown>)?.title as string || ''
          if (!title) return
          const loc = `${siteUrl}${docPath((doc.slug as string) || '', collection, seoConfig)}`
          entries.push(
            `  <url>\n    <loc>${escapeXml(loc)}</loc>\n    <news:news>\n      <news:publication>\n        <news:name>${escapeXml(publication)}</news:name>\n        <news:language>${language}</news:language>\n      </news:publication>\n      <news:publication_date>${new Date(dateStr).toISOString()}</news:publication_date>\n      <news:title>${escapeXml(title)}</news:title>\n    </news:news>\n  </url>`,
          )
        })

        const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">\n${entries.join('\n')}\n</urlset>`
        return xml
      })
      return xmlResponse(rendered)
    } catch (error) {
      req.payload.logger.error(`[seo] sitemap-news error: ${error instanceof Error ? error.message : 'unknown'}`)
      return unavailable('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>', 'application/xml')
    }
  }
}

// ---------------------------------------------------------------------------
// GET /sitemap-images.xml — images per page (batched depth 1)
// ---------------------------------------------------------------------------
export function createImageSitemapHandler(targetCollections: string[], seoConfig?: SeoConfig): PayloadHandler {
  const cacheKey = `${SITEMAP_IMAGES_CACHE_BASE}:${targetCollections.join(',')}`
  return async (req) => {
    try {
      // Served from the cache while warm, built once — see the file header.
      const rendered = await seoCache.getOrBuild(cacheKey, async () => {
        const siteUrl = resolveSiteUrl(seoConfig)
        const entries: string[] = []

        await eachPublishedDoc(req.payload, targetCollections, 1, (doc, collection) => {
          const urls = new Set<string>()
          collectMediaUrls(doc, 'image/', siteUrl, urls)
          if (urls.size === 0) return
          const loc = `${siteUrl}${docPath((doc.slug as string) || '', collection, seoConfig)}`
          const imgs = Array.from(urls)
            .slice(0, 1000) // sitemap image cap per URL
            .map((u) => `    <image:image><image:loc>${escapeXml(u)}</image:loc></image:image>`)
            .join('\n')
          entries.push(`  <url>\n    <loc>${escapeXml(loc)}</loc>\n${imgs}\n  </url>`)
        }, { asVisitor: true })

        const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n${entries.join('\n')}\n</urlset>`
        return xml
      })
      return xmlResponse(rendered)
    } catch (error) {
      req.payload.logger.error(`[seo] sitemap-images error: ${error instanceof Error ? error.message : 'unknown'}`)
      return unavailable('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>', 'application/xml')
    }
  }
}

// ---------------------------------------------------------------------------
// GET /sitemap-video.xml — video objects per page (batched depth 1)
// ---------------------------------------------------------------------------
export function createVideoSitemapHandler(targetCollections: string[], seoConfig?: SeoConfig): PayloadHandler {
  const cacheKey = `${SITEMAP_VIDEO_CACHE_BASE}:${targetCollections.join(',')}`
  return async (req) => {
    try {
      // Served from the cache while warm, built once — see the file header.
      const rendered = await seoCache.getOrBuild(cacheKey, async () => {
        const siteUrl = resolveSiteUrl(seoConfig)
        const entries: string[] = []

        await eachPublishedDoc(req.payload, targetCollections, 1, (doc, collection) => {
          const meta = (doc.meta || {}) as Record<string, unknown>
          const videoUrls = new Set<string>()
          collectMediaUrls(doc, 'video/', siteUrl, videoUrls)
          // Also accept explicit string video fields.
          for (const k of ['videoUrl', 'contentUrl', 'playerUrl']) {
            if (typeof doc[k] === 'string' && doc[k]) videoUrls.add(doc[k] as string)
          }
          if (videoUrls.size === 0) return

          const title = (doc.title as string) || (meta.title as string) || ''
          const description = (meta.description as string) || title
          // Thumbnail: first image we can find.
          const thumbs = new Set<string>()
          collectMediaUrls(meta.image, 'image/', siteUrl, thumbs)
          if (thumbs.size === 0) collectMediaUrls(doc, 'image/', siteUrl, thumbs)
          const thumbnail = Array.from(thumbs)[0] || ''
          const loc = `${siteUrl}${docPath((doc.slug as string) || '', collection, seoConfig)}`

          const videos = Array.from(videoUrls)
            .slice(0, 100)
            .map(
              (u) =>
                `    <video:video>\n${thumbnail ? `      <video:thumbnail_loc>${escapeXml(thumbnail)}</video:thumbnail_loc>\n` : ''}      <video:title>${escapeXml(title || 'Video')}</video:title>\n      <video:description>${escapeXml(description || title || 'Video')}</video:description>\n      <video:content_loc>${escapeXml(u)}</video:content_loc>\n    </video:video>`,
            )
            .join('\n')
          entries.push(`  <url>\n    <loc>${escapeXml(loc)}</loc>\n${videos}\n  </url>`)
        }, { asVisitor: true })

        const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:video="http://www.google.com/schemas/sitemap-video/1.1">\n${entries.join('\n')}\n</urlset>`
        return xml
      })
      return xmlResponse(rendered)
    } catch (error) {
      req.payload.logger.error(`[seo] sitemap-video error: ${error instanceof Error ? error.message : 'unknown'}`)
      return unavailable('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>', 'application/xml')
    }
  }
}
