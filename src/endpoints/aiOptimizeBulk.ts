/**
 * Bulk AI SEO optimization (meta only) — "fix X pages at once".
 *
 *   POST /ai-optimize-bulk → { ids: string[], collection?, apply?: boolean, limit? }
 *
 * `ids` are composite keys `"collection::id"` (matching the dashboard selection) or plain ids
 * combined with `collection`. For each page it runs the same scan→propose→validate pipeline as
 * /ai-optimize and returns a **before → after report**:
 *   - apply: false (default) → DRY-RUN, nothing is written (preview / CSV export)
 *   - apply: true            → writes the optimized meta, in the `?locale=` of the request.
 *     On a document whose latest version is a draft, saved to that draft (`savedAsDraft`).
 *
 * With an API key, a page whose AI answer is cut off, declined or unreadable is left as it is
 * (`aiFailure` on its row, `aiFailedCount` on the report): no heuristic stands in for the model.
 *
 * Meta only by design (title, description, focus keyword when empty/incoherent) — never body
 * content. Sequential + bounded (SQLite single-writer; avoids hammering the LLM). Admin only.
 */
import type { PayloadHandler } from 'payload'
import type { SeoConfig } from '../types.js'
import { parseJsonBody } from '../helpers/parseBody.js'
import { loadMergedConfig } from '../helpers/loadMergedConfig.js'
import { optimizeDocMeta } from './aiOptimize.js'
import { truncateWords } from '../helpers/metaGeneration.js'
import { contentLocale, draftSafeUpdate } from '../helpers/draftSafeUpdate.js'
import { readAccessOpts } from '../helpers/readAccess.js'
import type { AiFailureReason } from '../helpers/aiModel.js'

const TITLE_MAX = 70
const DESC_MAX = 160
const KEYWORD_MAX = 60

import { isSeoAdminRequest as isAdmin } from '../helpers/isAdmin.js'

/** Meta patch holding only the values there are: an absent one keeps the document's. */
function metaPatch(title: string, description: string): Record<string, string> | undefined {
  if (!title && !description) return undefined
  return { ...(title && { title }), ...(description && { description }) }
}

interface BulkRow {
  collection: string
  id: string
  title: string
  before: { metaTitle: string; metaDescription: string; focusKeyword: string }
  after: { metaTitle: string; metaDescription: string; focusKeyword: string }
  changed: boolean
  applied: boolean
  savedAsDraft?: boolean
  method?: 'ai' | 'heuristic'
  /** The AI gave no usable answer: nothing is proposed nor written for this page. */
  aiFailure?: AiFailureReason
  error?: string
}

export function createAiOptimizeBulkHandler(
  targetCollections?: string[],
  seoConfig?: SeoConfig,
  localeMapping?: Record<string, 'fr' | 'en'>,
): PayloadHandler {
  return async (req) => {
    try {
      if (!(await isAdmin(req))) return Response.json({ error: 'Forbidden' }, { status: 403 })

      const body = await parseJsonBody(req)
      const rawIds = Array.isArray(body.ids) ? (body.ids as unknown[]).map(String) : []
      const defaultCollection = typeof body.collection === 'string' ? body.collection : undefined
      const apply = body.apply === true
      const MAX = 100
      const limit = Math.min(MAX, Math.max(1, parseInt(String(body.limit ?? 50), 10) || 50))

      // Direct-write mode — apply REVIEWED corrections from a previous dry-run, without
      // re-calling the model (cheaper + faster). Values are re-clamped to the SEO rules.
      const corrections = Array.isArray(body.corrections)
        ? (body.corrections as Array<Record<string, unknown>>)
        : null
      if (apply && corrections && corrections.length > 0) {
        let applied = 0
        let i = 0
        const rows: Array<{ collection: string; id: string; applied: boolean; savedAsDraft?: boolean; error?: string }> = []
        for (const c of corrections.slice(0, MAX)) {
          i++
          const collection = typeof c.collection === 'string' ? c.collection : defaultCollection
          const id = c.id != null ? String(c.id) : undefined
          if (!collection || !id || collection.startsWith('global:')) continue
          if (targetCollections && !targetCollections.includes(collection)) continue
          const metaTitle = typeof c.metaTitle === 'string' ? truncateWords(c.metaTitle.trim(), TITLE_MAX) : ''
          const metaDescription = typeof c.metaDescription === 'string' ? truncateWords(c.metaDescription.trim(), DESC_MAX) : ''
          const focusKeyword = typeof c.focusKeyword === 'string' ? c.focusKeyword.trim().slice(0, KEYWORD_MAX) : ''
          const patch: Record<string, unknown> = {}
          const meta = metaPatch(metaTitle, metaDescription)
          if (meta) patch.meta = meta
          if (focusKeyword) patch.focusKeyword = focusKeyword
          try {
            if (Object.keys(patch).length > 0) {
              const { savedAsDraft } = await draftSafeUpdate(req, { collection, id, data: patch, overrideAccess: true })
              applied++
              rows.push({ collection, id, applied: true, savedAsDraft })
            }
          } catch (e) {
            rows.push({ collection, id, applied: false, error: e instanceof Error ? e.message : 'error' })
          }
          if (i % 5 === 0) await new Promise((resolve) => setImmediate(resolve))
        }
        return Response.json(
          { processed: rows.length, applied, mode: 'corrections', results: rows },
          { headers: { 'Cache-Control': 'no-store' } },
        )
      }

      if (rawIds.length === 0) {
        return Response.json({ error: 'Provide a non-empty "ids" array' }, { status: 400 })
      }

      // Parse composite "collection::id" keys (skip globals — meta is per-collection doc).
      const targets: Array<{ collection: string; id: string }> = []
      for (const raw of rawIds) {
        let collection: string | undefined
        let id: string | undefined
        if (raw.includes('::')) {
          const [c, i] = raw.split('::')
          collection = c
          id = i
        } else {
          collection = defaultCollection
          id = raw
        }
        if (!collection || !id) continue
        if (collection.startsWith('global:')) continue
        if (targetCollections && !targetCollections.includes(collection)) continue
        targets.push({ collection, id })
      }

      const capped = targets.length > limit
      const slice = targets.slice(0, limit)

      const { config: mergedConfig } = await loadMergedConfig(req.payload, seoConfig, {
        reqLocale: req.locale as string | undefined,
        localeMapping,
      })
      const apiKey = process.env.ANTHROPIC_API_KEY
      const model = process.env.SEO_AI_MODEL

      const results: BulkRow[] = []
      let applied = 0
      let i = 0

      for (const target of slice) {
        i++
        try {
          const r = await optimizeDocMeta(req.payload, {
            collection: target.collection,
            id: target.id,
            mergedConfig,
            apiKey,
            model,
            locale: contentLocale(req),
            // Admin-only endpoint: scan what the write below will be applied to.
            draft: true,
            access: readAccessOpts(req),
          })
          if (!r.ok || !r.current || !r.suggestions) {
            results.push({
              collection: target.collection,
              id: target.id,
              title: '',
              before: { metaTitle: '', metaDescription: '', focusKeyword: '' },
              after: { metaTitle: '', metaDescription: '', focusKeyword: '' },
              changed: false,
              applied: false,
              error: r.error || 'optimize_failed',
            })
            continue
          }

          const before = r.current
          // A heuristic standing in for a failed AI answer is not what was asked for: unreviewed
          // mass writes keep the document's values (also in the preview, which feeds the apply step).
          const after = r.aiFailure
            ? { ...before }
            : {
                metaTitle: r.suggestions.metaTitle,
                metaDescription: r.suggestions.metaDescription,
                focusKeyword: r.suggestions.focusKeyword,
              }
          const changed =
            after.metaTitle !== before.metaTitle ||
            after.metaDescription !== before.metaDescription ||
            after.focusKeyword !== before.focusKeyword

          let didApply = false
          let savedAsDraft: boolean | undefined
          if (apply && changed) {
            const patch: Record<string, unknown> = {}
            const meta = metaPatch(after.metaTitle, after.metaDescription)
            if (meta) patch.meta = meta
            if (after.focusKeyword && after.focusKeyword !== before.focusKeyword) {
              patch.focusKeyword = after.focusKeyword
            }
            if (Object.keys(patch).length > 0) {
              ;({ savedAsDraft } = await draftSafeUpdate(req, {
                collection: target.collection,
                id: target.id,
                data: patch,
                overrideAccess: true,
              }))
              didApply = true
              applied++
            }
          }

          results.push({
            collection: target.collection,
            id: target.id,
            title: r.title || '',
            before,
            after,
            changed,
            applied: didApply,
            savedAsDraft,
            method: r.method,
            aiFailure: r.aiFailure,
          })
        } catch (e) {
          results.push({
            collection: target.collection,
            id: target.id,
            title: '',
            before: { metaTitle: '', metaDescription: '', focusKeyword: '' },
            after: { metaTitle: '', metaDescription: '', focusKeyword: '' },
            changed: false,
            applied: false,
            error: e instanceof Error ? e.message : 'error',
          })
        }
        // Yield to the event loop periodically to keep the server responsive.
        if (i % 3 === 0) await new Promise((resolve) => setImmediate(resolve))
      }

      return Response.json(
        {
          processed: results.length,
          changedCount: results.filter((r) => r.changed).length,
          applied,
          aiFailedCount: results.filter((r) => r.aiFailure).length,
          capped,
          results,
        },
        { headers: { 'Cache-Control': 'no-store' } },
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Internal server error'
      req.payload.logger.error(`[seo] ai-optimize-bulk error: ${message}`)
      return Response.json({ error: message }, { status: 500 })
    }
  }
}
