/**
 * robots.txt endpoint handlers.
 * GET — Dynamically generates robots.txt from seo-settings configuration.
 * POST — Saves custom robots.txt rules to seo-settings (admin only).
 */

import type { PayloadHandler } from 'payload'
import { parseJsonBody } from '../helpers/parseBody.js'
import { sanitizeRobotsRules } from '../helpers/robotsSafety.js'
import { resolveSiteUrl } from '../helpers/siteUrl.js'
import { readSeoSettings, unavailable } from '../helpers/publicReads.js'
import type { SeoConfig } from '../types.js'

import { isSeoAdminRequest as isAdmin, isSeoPanelUser } from '../helpers/isAdmin.js'

/**
 * GET handler — generates robots.txt dynamically from seo-settings.
 * Public endpoint, no authentication required.
 */
export function createRobotsHandler(
  targetCollections: string[],
  seoConfig?: SeoConfig,
): PayloadHandler {
  return async (req) => {
    try {
      const config = await readSeoSettings(req.payload)
      const siteUrl = resolveSiteUrl(seoConfig)

      let content = `User-agent: *\n`
      content += `Allow: /\n`
      content += `Disallow: /admin/*\n`
      content += `Disallow: /api/*\n`

      // Add custom rules from settings (sanitized — only valid directive lines).
      const customRules = sanitizeRobotsRules(config?.robotsCustomRules)
      if (customRules) {
        content += customRules + '\n'
      }

      // Add sitemap reference
      content += `\nSitemap: ${siteUrl}/sitemap.xml\n`

      return new Response(content, {
        headers: { 'Content-Type': 'text/plain' },
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Internal server error'
      req.payload.logger.error(`[seo] robots.txt generation error: ${message}`)
      return unavailable('# Error generating robots.txt\n', 'text/plain')
    }
  }
}

/**
 * POST handler — saves custom robots.txt rules to seo-settings.
 * Requires authenticated admin user.
 */
export function createRobotsUpdateHandler(): PayloadHandler {
  return async (req) => {
    try {
      if (!(await isSeoPanelUser(req))) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 })
      }
      if (!(await isAdmin(req))) {
        return Response.json({ error: 'Admin access required' }, { status: 403 })
      }

      const body = await parseJsonBody(req)
      // Sanitize on write too, so the stored value is already clean.
      const robotsCustomRules = sanitizeRobotsRules(body.robotsCustomRules)

      // Find existing or create
      const result = await req.payload.find({
        collection: 'seo-settings',
        limit: 1,
        overrideAccess: true,
      })

      let settings
      if (result.docs.length > 0) {
        settings = await req.payload.update({
          collection: 'seo-settings',
          id: result.docs[0].id,
          data: { robotsCustomRules },
          overrideAccess: true,
        })
      } else {
        settings = await req.payload.create({
          collection: 'seo-settings',
          data: { robotsCustomRules },
          overrideAccess: true,
        })
      }

      return Response.json({ settings, success: true })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Internal server error'
      req.payload.logger.error(`[seo] robots.txt update error: ${message}`)
      return Response.json({ error: message }, { status: 500 })
    }
  }
}
