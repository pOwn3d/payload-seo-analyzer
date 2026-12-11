/**
 * PATCH /apply-fields → { collection, id, data } → { ok, savedAsDraft }
 *
 * The dashboard's own edits (inline meta, cornerstone, "mark reviewed", CTR
 * suggestion). Runs with the CALLER's access control, like Payload's REST update,
 * but never turns a pending draft into the live version (see draftSafeUpdate).
 * Only the SEO fields listed below can be written, and only those provided.
 *
 * PATCH rather than POST: a cross-origin PATCH is always preflighted.
 */
import type { PayloadHandler } from 'payload'
import { draftSafeUpdate } from '../helpers/draftSafeUpdate.js'
import { isSeoPanelUser } from '../helpers/isAdmin.js'
import { parseJsonBody } from '../helpers/parseBody.js'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

function pickFields(input: unknown): Record<string, unknown> {
  const data: Record<string, unknown> = {}
  if (!isRecord(input)) return data

  if (isRecord(input.meta)) {
    const meta: Record<string, string> = {}
    for (const key of ['title', 'description']) {
      const value = input.meta[key]
      if (typeof value === 'string') meta[key] = value
    }
    if (Object.keys(meta).length > 0) data.meta = meta
  }
  for (const key of ['focusKeyword', 'contentLastReviewed']) {
    if (typeof input[key] === 'string') data[key] = input[key]
  }
  if (typeof input.isCornerstone === 'boolean') data.isCornerstone = input.isCornerstone
  return data
}

export function createApplyFieldsHandler(targetCollections: string[]): PayloadHandler {
  return async (req) => {
    try {
      if (!(await isSeoPanelUser(req))) return Response.json({ error: 'Unauthorized' }, { status: 401 })

      const body = await parseJsonBody(req)
      const collection = typeof body.collection === 'string' ? body.collection : ''
      const id = typeof body.id === 'string' || typeof body.id === 'number' ? String(body.id) : ''
      const data = pickFields(body.data)

      if (!collection || !id || Object.keys(data).length === 0) {
        return Response.json({ error: 'Missing required fields: collection, id, data' }, { status: 400 })
      }
      if (!targetCollections.includes(collection)) {
        return Response.json({ error: 'Collection not allowed' }, { status: 403 })
      }

      const { savedAsDraft } = await draftSafeUpdate(req, { collection, id, data, overrideAccess: false })
      return Response.json({ ok: true, savedAsDraft }, { headers: { 'Cache-Control': 'no-store' } })
    } catch (error) {
      // Payload's own errors carry the HTTP status (403 forbidden, 400 validation, 404).
      const status = (error as { status?: unknown }).status
      const message = error instanceof Error ? error.message : 'Internal server error'
      if (typeof status !== 'number' || status >= 500) {
        req.payload.logger.error(`[seo] apply-fields error: ${message}`)
        return Response.json({ error: message }, { status: 500 })
      }
      return Response.json({ error: message }, { status })
    }
  }
}
