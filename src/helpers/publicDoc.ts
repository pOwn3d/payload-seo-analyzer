/**
 * The document the public site serves: the main one, which draft saves and
 * autosaves never touch.
 */
import type { PayloadRequest, SanitizedCollectionConfig } from 'payload'

/** `undefined` when the document is not online. */
export async function readPublicDoc(
  req: PayloadRequest,
  collection: SanitizedCollectionConfig,
  id: number | string,
): Promise<Record<string, unknown> | undefined> {
  const doc = (await req.payload.findByID({
    collection: collection.slug,
    id,
    depth: 0,
    draft: false,
    overrideAccess: true,
    disableErrors: true,
    req,
  })) as Record<string, unknown> | null
  if (!doc || (collection.versions?.drafts && doc._status !== 'published')) return undefined
  return doc
}
