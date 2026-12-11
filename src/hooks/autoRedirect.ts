/**
 * Auto-redirect hooks.
 *
 * A 301 is only right once the PUBLIC URL of a document has changed:
 * - `beforeChange` remembers the slug the site currently serves — not the one of
 *   `originalDoc`, which is the latest version and may be an unpublished draft;
 * - `afterChange` writes the redirect once the publication has succeeded.
 *
 * Without a database transaction a failure is logged and the save stands. Inside
 * one it is rethrown: Payload has already rolled the whole save back by then, so
 * swallowing the error would report a success that never happened.
 */

import type {
  CollectionAfterChangeHook,
  CollectionBeforeChangeHook,
  PayloadRequest,
  SanitizedCollectionConfig,
} from 'payload'
import { buildDocPath, type CollectionRoutes } from '../helpers/docUrl.js'
import { normalizeFromPath } from '../helpers/redirectSafety.js'

/** `context` key holding the public slugs, per document: a bulk update shares one context. */
const CONTEXT_KEY = 'seoPublicSlugs'

type SlugStore = Record<string, string>

async function nonBlocking(req: PayloadRequest, task: () => Promise<void>): Promise<void> {
  // An adapter without transactions leaves a promise resolving to nothing in `transactionID`.
  const inTransaction = Boolean(await req.transactionID)
  try {
    await task()
  } catch (err) {
    req.payload.logger.error(`[seo] Auto-redirect failed: ${err instanceof Error ? err.message : 'unknown'}`)
    if (inTransaction) throw err
  }
}

/** The slug the public site serves for this document, if it is online. */
async function readPublicSlug(
  req: PayloadRequest,
  collection: SanitizedCollectionConfig,
  id: number | string,
): Promise<unknown> {
  // `draft: false` reads the document itself, which draft saves never touch.
  const current = (await req.payload.findByID({
    collection: collection.slug,
    id,
    depth: 0,
    draft: false,
    overrideAccess: true,
    disableErrors: true,
    req,
  })) as Record<string, unknown> | null
  if (collection.versions?.drafts && current?._status !== 'published') return undefined
  return current?.slug
}

/** Point `from` at `to`, keeping every stored rule one hop long and loop-free. */
async function writeRedirect(
  req: PayloadRequest,
  collection: string,
  from: string,
  to: string,
): Promise<void> {
  const check = ({ errors }: { errors?: Array<{ message: string }> }) => {
    if (errors?.length) throw new Error(errors[0].message)
  }
  const common = { collection, overrideAccess: true, req } as const

  // The new URL is live: a rule leaving it would hide the page, or close a loop.
  check(await req.payload.delete({ ...common, where: { from: { equals: to } } }))

  // The home page keeps its URL whatever its slug becomes: nothing to redirect.
  if (!from) return

  // Rules ending on the old URL now go straight to the new one.
  check(await req.payload.update({ ...common, where: { to: { equals: from } }, data: { to } }))

  const existing = await req.payload.find({ ...common, where: { from: { equals: from } }, limit: 1 })
  if (existing.docs.length > 0) {
    check(
      await req.payload.update({ ...common, where: { from: { equals: from } }, data: { to, type: '301' } }),
    )
  } else {
    await req.payload.create({ ...common, data: { from, to, type: '301' } })
  }
  req.payload.logger.info(`[seo] Auto-redirect: ${from} → ${to}`)
}

export function createAutoRedirectHooks(
  redirectsCollection: string,
  routes?: CollectionRoutes,
): { beforeChange: CollectionBeforeChangeHook; afterChange: CollectionAfterChangeHook } {
  const beforeChange: CollectionBeforeChangeHook = async ({
    collection,
    data,
    operation,
    originalDoc,
    req,
  }) => {
    // A draft save or an autosave leaves the public document alone.
    if (operation !== 'update' || originalDoc?.id === undefined || data?._status === 'draft') return data

    await nonBlocking(req, async () => {
      const slug = await readPublicSlug(req, collection, originalDoc.id)
      if (typeof slug !== 'string' || !slug) return
      // `req.context`, not the `context` argument: a Local API call given `req` may replace the object.
      const store = (req.context[CONTEXT_KEY] ??= {}) as SlugStore
      store[`${collection.slug}:${originalDoc.id}`] = slug
    })
    return data
  }

  const afterChange: CollectionAfterChangeHook = async ({ collection, context, doc, req }) => {
    const store = context[CONTEXT_KEY] as SlugStore | undefined
    const key = `${collection.slug}:${doc.id}`
    const oldSlug = store?.[key]
    if (!store || !oldSlug) return doc
    delete store[key]

    const newSlug = doc.slug as unknown
    if (doc._status === 'draft' || typeof newSlug !== 'string' || oldSlug === newSlug) return doc

    // BOTH sides are document slugs: normalizeFromPath() refuses anything shaped
    // like a URL, so a slug typed as `https://…` never becomes an off-site 301.
    if (!normalizeFromPath(oldSlug) || !normalizeFromPath(newSlug)) return doc

    const from = buildDocPath(oldSlug, collection.slug, routes)
    const to = buildDocPath(newSlug, collection.slug, routes) || '/'
    if (from === to) return doc

    await nonBlocking(req, () => writeRedirect(req, redirectsCollection, from, to))
    return doc
  }

  return { beforeChange, afterChange }
}
