/**
 * Empties the cached analyses and public files when what the site serves changes:
 * a publication, an unpublication or a deletion. Draft saves and autosaves leave
 * the published content alone, hence the caches too.
 */
import type {
  CollectionAfterChangeHook,
  CollectionAfterDeleteHook,
  CollectionBeforeChangeHook,
  GlobalAfterChangeHook,
  GlobalBeforeChangeHook,
  PayloadRequest,
} from 'payload'
import { invalidateContentCaches } from '../helpers/contentCaches.js'
import { readPublicDoc } from '../helpers/publicDoc.js'
import { withHookReq } from '../helpers/hookReq.js'

/** `req.context` key: the documents that were online before the current save. */
const CONTEXT_KEY = 'seoWasOnline'

function onlineBefore(req: PayloadRequest): Set<string> {
  return (req.context[CONTEXT_KEY] ??= new Set<string>()) as Set<string>
}

/** A draft write only matters when it takes an online document offline. */
async function onChange(
  req: PayloadRequest,
  key: string,
  status: unknown,
  stillOnline: () => Promise<boolean>,
): Promise<void> {
  const wasOnline = onlineBefore(req).delete(key)
  if (status !== 'draft' || (wasOnline && !(await stillOnline()))) invalidateContentCaches()
}

export function createCacheInvalidationHooks(): {
  beforeChange: CollectionBeforeChangeHook
  afterChange: CollectionAfterChangeHook
  afterDelete: CollectionAfterDeleteHook
} {
  return {
    beforeChange: async ({ collection, data, operation, originalDoc, req }) => {
      if (operation !== 'update' || !collection.versions?.drafts || originalDoc?.id === undefined) return data
      if (await readPublicDoc(req, collection, originalDoc.id)) {
        onlineBefore(req).add(`${collection.slug}:${originalDoc.id}`)
      }
      return data
    },
    afterChange: async ({ collection, doc, req }) => {
      await onChange(req, `${collection.slug}:${doc.id}`, doc._status, async () =>
        Boolean(await readPublicDoc(req, collection, doc.id)),
      )
      return doc
    },
    afterDelete: ({ doc }) => {
      invalidateContentCaches()
      return doc
    },
  }
}

export function createGlobalCacheInvalidationHooks(): {
  beforeChange: GlobalBeforeChangeHook
  afterChange: GlobalAfterChangeHook
} {
  const isOnline = async (req: PayloadRequest, slug: string) => {
    const doc = (await withHookReq(req, (hookReq) =>
      hookReq.payload.findGlobal({ slug, depth: 0, draft: false, overrideAccess: true, req: hookReq }),
    )) as Record<string, unknown>
    return doc?._status === 'published'
  }

  return {
    beforeChange: async ({ data, global, req }) => {
      if (global.versions?.drafts && (await isOnline(req, global.slug))) {
        onlineBefore(req).add(`global:${global.slug}`)
      }
      return data
    },
    afterChange: async ({ doc, global, req }) => {
      await onChange(req, `global:${global.slug}`, doc._status, () => isOnline(req, global.slug))
      return doc
    },
  }
}
