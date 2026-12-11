/**
 * AI image alt-text (SEO 2026 + accessibility) — Claude vision.
 *
 *   GET  /alt-text-audit → list media missing alt text (admin)
 *   POST /ai-alt-text    → generate alt for one image (Claude vision), optionally apply (admin)
 *                          - { id, apply:false }                 → generate, return suggestion
 *                          - { id, apply:true, altText:"..." }   → write the provided text (no LLM call)
 *
 * Gated behind `features.aiFeatures`. The API key is read only from ANTHROPIC_API_KEY (server
 * side). Model: see helpers/aiModel (vision-capable), overridable via SEO_AI_MODEL.
 *
 * Security: the image is fetched server-side and must be on the configured site origin (or
 * SEO_MEDIA_ORIGIN) — SSRF-safe, consistent with the Core Web Vitals endpoint.
 */
import type { PayloadHandler } from 'payload'
import type { SeoConfig } from '../types.js'
import { resolveGscSiteUrl } from '../helpers/gscClient.js'
import { parseJsonBody } from '../helpers/parseBody.js'
import { draftSafeUpdate } from '../helpers/draftSafeUpdate.js'
import { AI_FAILURE_MESSAGES, AiFailure, aiFailureReason, aiModel, askClaude } from '../helpers/aiModel.js'

const ALT_MAX = 125
const MAX_IMAGE_BYTES = 5 * 1024 * 1024 // 5 MB
const MAX_CONTEXT_CHARS = 300
const MAX_IMAGE_REDIRECTS = 3

const SUPPORTED_MIME: Record<string, string> = {
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
  'image/png': 'image/png',
  'image/gif': 'image/gif',
  'image/webp': 'image/webp',
}

import { isSeoAdminRequest as isAdmin } from '../helpers/isAdmin.js'

/**
 * Download the image, each redirect hop checked against the same origins and the size limit
 * applied while reading. Returns null when the image is too large.
 */
async function downloadImage(url: string, siteUrl: string | undefined): Promise<Buffer | null> {
  let current = url
  for (let hop = 0; hop <= MAX_IMAGE_REDIRECTS; hop++) {
    const response = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(15_000) })
    const location = response.status >= 300 && response.status < 400 && response.headers.get('location')
    if (location) {
      const next = resolveImageUrl({ url: new URL(location, current).toString() }, siteUrl)
      if (!next) throw new Error('redirected outside the allowed origins')
      current = next
      continue
    }
    if (!response.ok) throw new Error(`fetch ${response.status}`)
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength
      if (size > MAX_IMAGE_BYTES) return null // leaving the loop cancels the stream
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  }
  throw new Error('too many redirects')
}

/** Resolve an absolute, SSRF-checked image URL from a media doc. Returns null if not allowed. */
function resolveImageUrl(media: Record<string, unknown>, siteUrl: string | undefined): string | null {
  const raw = (typeof media.url === 'string' && media.url) || (typeof media.filename === 'string' ? `/media/${media.filename}` : '')
  if (!raw) return null

  let absolute: string
  if (/^https?:\/\//i.test(raw)) {
    absolute = raw
  } else if (siteUrl) {
    absolute = `${siteUrl.replace(/\/$/, '')}${raw.startsWith('/') ? '' : '/'}${raw}`
  } else {
    return null
  }

  // SSRF: only the site origin (or an explicit media origin) may be fetched.
  try {
    const target = new URL(absolute)
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return null
    const allowed = new Set<string>()
    if (siteUrl) allowed.add(new URL(siteUrl).origin)
    if (process.env.SEO_MEDIA_ORIGIN) allowed.add(new URL(process.env.SEO_MEDIA_ORIGIN).origin)
    // If we have an allowlist, enforce it; otherwise (no siteUrl) refuse absolute external URLs.
    if (allowed.size > 0 && !allowed.has(target.origin)) return null
    if (allowed.size === 0) return null
    return target.toString()
  } catch {
    return null
  }
}

async function generateAltText(
  apiKey: string,
  model: string,
  base64: string,
  mediaType: string,
  language: string,
  context: { filename: string; title?: string },
): Promise<string> {
  const systemPrompt = `You write concise, descriptive image ALT text for accessibility and SEO.
Rules:
- Describe what is actually visible in the image.
- Maximum ${ALT_MAX} characters.
- Write in ${language === 'en' ? 'English' : 'French'}.
- Do NOT start with "image of", "photo of", "picture of" or similar.
- No quotes around the result. Return ONLY the alt text, nothing else.`

  const userText = `Filename: ${context.filename}${context.title ? `\nPage/context: ${context.title}` : ''}\nWrite the alt text for this image:`

  const answer = await askClaude({
    apiKey,
    model,
    system: systemPrompt,
    content: [
      { type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } },
      { type: 'text', text: userText },
    ],
  })
  const text = answer.replace(/^["']|["']$/g, '')
  if (!text) throw new AiFailure('invalid')
  return text.length > ALT_MAX ? text.slice(0, ALT_MAX).trim() : text
}

// ---------------------------------------------------------------------------
// GET /alt-text-audit — media missing alt text
// ---------------------------------------------------------------------------
export function createAltTextAuditHandler(uploadsCollection: string): PayloadHandler {
  return async (req) => {
    try {
      if (!(await isAdmin(req))) return Response.json({ error: 'Forbidden' }, { status: 403 })

      const url = new URL(req.url as string)
      const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') || '50', 10)))

      try {
        const missing = await req.payload.find({
          collection: uploadsCollection,
          where: { or: [{ alt: { exists: false } }, { alt: { equals: '' } }] },
          limit,
          depth: 0,
          overrideAccess: true,
        })
        const items = missing.docs.map((d) => ({
          id: d.id,
          filename: (d.filename as string) || '',
          url: (d.url as string) || '',
          mimeType: (d.mimeType as string) || '',
          alt: (d.alt as string) || '',
        }))
        return Response.json(
          { collection: uploadsCollection, missingCount: missing.totalDocs, items },
          { headers: { 'Cache-Control': 'no-store' } },
        )
      } catch {
        // The uploads collection may not have an `alt` field — nothing to audit.
        return Response.json(
          { collection: uploadsCollection, missingCount: 0, items: [], note: 'no_alt_field' },
          { headers: { 'Cache-Control': 'no-store' } },
        )
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Internal server error'
      req.payload.logger.error(`[seo] alt-text-audit error: ${message}`)
      return Response.json({ error: message }, { status: 500 })
    }
  }
}

// ---------------------------------------------------------------------------
// POST /ai-alt-text — generate (Claude vision) and/or apply
// ---------------------------------------------------------------------------
export function createAiAltTextHandler(uploadsCollection: string, seoConfig?: SeoConfig): PayloadHandler {
  return async (req) => {
    try {
      if (!(await isAdmin(req))) return Response.json({ error: 'Forbidden' }, { status: 403 })

      const body = await parseJsonBody(req)
      // The target collection is NOT taken from the body: `findByID` and
      // `update` below run with `overrideAccess: true`, so an arbitrary
      // `collection` turned this endpoint into a read-anything / write-`alt`-
      // anywhere primitive. Only the configured uploads collection is allowed;
      // the admin panel already round-trips exactly that value, so a mismatch
      // means the call did not come from the plugin UI.
      const collection = uploadsCollection
      if (typeof body.collection === 'string' && body.collection !== uploadsCollection) {
        return Response.json(
          { error: `Forbidden: collection must be "${uploadsCollection}"` },
          { status: 403 },
        )
      }
      const id = body.id != null ? String(body.id) : undefined
      const apply = body.apply === true
      const providedAlt = typeof body.altText === 'string' ? body.altText.trim() : undefined

      if (!id) return Response.json({ error: 'Missing required field: id' }, { status: 400 })

      // Fast path — apply a reviewed alt text without calling the model again.
      if (apply && providedAlt) {
        const alt = providedAlt.slice(0, ALT_MAX)
        const { savedAsDraft } = await draftSafeUpdate(req, { collection, id, data: { alt }, overrideAccess: true })
        return Response.json({ alt, applied: true, savedAsDraft, method: 'manual' })
      }

      const apiKey = process.env.ANTHROPIC_API_KEY
      if (!apiKey) {
        return Response.json(
          { error: 'AI not configured. Set ANTHROPIC_API_KEY to generate alt text.', code: 'no_api_key' },
          { status: 400 },
        )
      }

      let media: Record<string, unknown>
      try {
        media = (await req.payload.findByID({ collection, id, depth: 0, overrideAccess: true })) as Record<string, unknown>
      } catch {
        return Response.json({ error: `Media not found: ${collection}/${id}` }, { status: 404 })
      }

      const mime = (media.mimeType as string) || ''
      const mediaType = SUPPORTED_MIME[mime.toLowerCase()]
      if (!mediaType) {
        return Response.json(
          { error: `Unsupported image type for vision: ${mime || 'unknown'} (use JPEG, PNG, GIF or WebP).` },
          { status: 422 },
        )
      }

      const siteUrl = resolveGscSiteUrl(seoConfig)
      const imageUrl = resolveImageUrl(media, siteUrl)
      if (!imageUrl) {
        return Response.json(
          { error: 'Could not resolve a safe image URL (must be on the site origin or SEO_MEDIA_ORIGIN).' },
          { status: 422 },
        )
      }

      // Fetch the image bytes server-side (SSRF-checked above) and base64-encode for the API.
      let base64: string
      try {
        const buf = await downloadImage(imageUrl, siteUrl)
        if (!buf) {
          return Response.json({ error: 'Image too large for vision (max 5 MB).' }, { status: 413 })
        }
        base64 = buf.toString('base64')
      } catch (e) {
        return Response.json({ error: `Could not fetch image: ${e instanceof Error ? e.message : 'error'}` }, { status: 502 })
      }

      const model = aiModel()
      const language = seoConfig?.locale === 'en' ? 'en' : 'fr'

      let alt: string
      try {
        alt = await generateAltText(apiKey, model, base64, mediaType, language, {
          filename: (media.filename as string) || '',
          title: typeof body.context === 'string' ? body.context.slice(0, MAX_CONTEXT_CHARS) : undefined,
        })
      } catch (e) {
        req.payload.logger.error(`[seo] ai-alt-text Claude error: ${e instanceof Error ? e.message : 'unknown'}`)
        const code = aiFailureReason(e)
        return Response.json({ error: `Alt-text generation failed. ${AI_FAILURE_MESSAGES[code]}`, code }, { status: 502 })
      }

      let applied = false
      let savedAsDraft: boolean | undefined
      if (apply) {
        ;({ savedAsDraft } = await draftSafeUpdate(req, { collection, id, data: { alt }, overrideAccess: true }))
        applied = true
      }

      return Response.json({ alt, applied, savedAsDraft, method: 'ai', model })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Internal server error'
      req.payload.logger.error(`[seo] ai-alt-text error: ${message}`)
      return Response.json({ error: message }, { status: 500 })
    }
  }
}
