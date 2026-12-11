/**
 * Single write path for the metadata the plugin sets on a host document.
 *
 * Payload builds an update on top of the LATEST version of a document. A plain
 * update of a published page with a pending draft therefore writes that draft to
 * the main document, status included: the page goes offline and the unreviewed
 * text replaces the live one. When the latest version is a draft, the write has
 * to be a draft save: the published document stays as it is, and the new values
 * go online with the next publish.
 */
import type { Payload, PayloadRequest } from 'payload'

/** Locale of the content to read or write, `undefined` on a site without localization. */
export function contentLocale(req: PayloadRequest): string | undefined {
  const localization = req.payload.config?.localization
  if (!localization) return undefined
  const requested = typeof req.locale === 'string' ? req.locale : ''
  return localization.localeCodes.includes(requested) ? requested : localization.defaultLocale
}

async function latestVersionIsDraft(payload: Payload, collection: string, id: string): Promise<boolean> {
  const versions = payload.collections?.[collection]?.config?.versions
  if (!versions?.drafts) return false

  const { docs } = await payload.findVersions({
    collection,
    where: { and: [{ parent: { equals: id } }, { latest: { equals: true } }] },
    limit: 1,
    depth: 0,
    // 'all' so a per-locale `_status` (localizeStatus) is seen for every locale.
    locale: 'all',
    overrideAccess: true,
  })
  const status = (docs[0]?.version as { _status?: unknown } | undefined)?._status
  if (status && typeof status === 'object') return Object.values(status).includes('draft')
  return status === 'draft'
}

/**
 * Update only the fields of `data`, in the request's content locale.
 * `savedAsDraft` tells the caller the values are not online yet.
 */
export async function draftSafeUpdate(
  req: PayloadRequest,
  opts: { collection: string; id: string; data: Record<string, unknown>; overrideAccess: boolean },
): Promise<{ savedAsDraft: boolean }> {
  const { collection, id, data, overrideAccess } = opts
  const draft = await latestVersionIsDraft(req.payload, collection, id)
  const locale = contentLocale(req)

  await req.payload.update({
    collection,
    id,
    data,
    draft,
    ...(locale ? { locale } : {}),
    depth: 0,
    overrideAccess,
    req,
  })

  return { savedAsDraft: draft }
}
