/**
 * SEO Score tracking hook.
 * Records the score of what gets published: one snapshot per document and per
 * hour, holding the latest state. Draft saves and autosaves are ignored.
 *
 * Usage (in plugin.ts):
 *   collection.hooks.afterChange = [
 *     ...(collection.hooks?.afterChange || []),
 *     createTrackSeoScoreHook(seoConfig),
 *   ]
 */

import type { CollectionAfterChangeHook, GlobalAfterChangeHook, PayloadRequest } from 'payload'
import type { SeoConfig, SeoInput } from '../types.js'
import { analyzeSeo } from '../index.js'
import { buildSeoInputFromDoc } from '../endpoints/validate.js'
import { countWords } from '../helpers.js'
import { extractDocContent } from '../helpers/extractDocContent.js'
import { loadMergedConfig } from '../helpers/loadMergedConfig.js'

/** Saves within this window of a snapshot update it instead of adding one (1 hour). */
const SNAPSHOT_WINDOW_MS = 60 * 60 * 1000

/** Add or refresh the snapshot of one document. Never throws. */
async function recordSnapshot(
  req: PayloadRequest,
  seoConfig: SeoConfig | undefined,
  target: { documentId: string; collection: string },
  doc: Record<string, unknown>,
  seoInput: SeoInput,
): Promise<void> {
  try {
    const recent = await req.payload.find({
      collection: 'seo-score-history',
      where: {
        and: [
          { documentId: { equals: target.documentId } },
          { collection: { equals: target.collection } },
        ],
      },
      sort: '-snapshotDate',
      limit: 1,
      depth: 0,
      overrideAccess: true,
    })
    const last = recent.docs[0] as { id: number | string; snapshotDate?: string } | undefined
    const lastDate = last?.snapshotDate ? new Date(last.snapshotDate).getTime() : 0

    // The dashboard's config: SeoSettings merged in and the locale of the saved
    // document resolved, or the history drifts from the scores shown elsewhere.
    const { config: mergedConfig } = await loadMergedConfig(req.payload, seoConfig, {
      reqLocale: req.locale as string | undefined,
    })
    const analysis = analyzeSeo(seoInput, mergedConfig)
    const data = {
      ...target,
      score: analysis.score,
      level: analysis.level,
      focusKeyword: seoInput.focusKeyword || '',
      wordCount: countWords(extractDocContent(doc).text),
      checksSummary: {
        pass: analysis.checks.filter((c) => c.status === 'pass').length,
        warning: analysis.checks.filter((c) => c.status === 'warning').length,
        fail: analysis.checks.filter((c) => c.status === 'fail').length,
      },
    }

    if (last && Date.now() - lastDate < SNAPSHOT_WINDOW_MS) {
      // The date stays: the window must not slide for as long as someone edits.
      await req.payload.update({ collection: 'seo-score-history', id: last.id, data, overrideAccess: true })
    } else {
      await req.payload.create({
        collection: 'seo-score-history',
        data: { ...data, snapshotDate: new Date().toISOString() },
        overrideAccess: true,
      })
    }
  } catch (error) {
    // Fire-and-forget: log but never block the save
    req.payload.logger.error(`[seo] trackSeoScore error: ${error instanceof Error ? error.message : 'unknown'}`)
  }
}

export function createTrackSeoScoreHook(seoConfig?: SeoConfig): CollectionAfterChangeHook {
  return async ({ doc, collection, req }) => {
    const collectionSlug = typeof collection === 'string' ? collection : collection?.slug
    if (collectionSlug && doc?.id && doc._status !== 'draft') {
      // Fire-and-forget — don't block the save
      void recordSnapshot(
        req,
        seoConfig,
        { documentId: String(doc.id), collection: collectionSlug },
        doc,
        buildSeoInputFromDoc(doc, collectionSlug),
      )
    }
    return doc
  }
}

/**
 * SEO Score tracking hook for Globals.
 * Stores `collection: 'global:<slug>'` as discriminator, and the slug as document id.
 */
export function createTrackSeoScoreGlobalHook(seoConfig?: SeoConfig): GlobalAfterChangeHook {
  return async ({ doc, global, req }) => {
    const globalSlug = global?.slug
    if (globalSlug && doc?._status !== 'draft') {
      const discriminator = `global:${globalSlug}`
      void recordSnapshot(
        req,
        seoConfig,
        { documentId: globalSlug, collection: discriminator },
        doc,
        { ...buildSeoInputFromDoc(doc, discriminator), isGlobal: true },
      )
    }
    return doc
  }
}
