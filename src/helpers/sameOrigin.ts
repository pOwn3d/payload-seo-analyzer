/**
 * Cookie-authenticated writes must come from the site itself.
 *
 * Payload only checks the origin of a session cookie when `csrf` or `serverURL` is set, and the
 * plugin reads JSON bodies whatever their content type.
 */
import type { PayloadHandler, PayloadRequest } from 'payload'

/** A browser never adds these on its own: such a request is not riding on a session cookie. */
// Payload writes API keys as `<collection slug> API-Key <key>`.
const EXPLICIT_CREDENTIALS = /^(?:JWT |Bearer |\S+ API-Key )/i

export function isForeignWrite(req: PayloadRequest): boolean {
  const { headers } = req
  if (!headers?.get('cookie')) return false
  if (EXPLICIT_CREDENTIALS.test(headers.get('authorization') || '')) return false

  const origin = headers.get('origin')
  const config = req.payload.config as { csrf?: string[]; serverURL?: string }
  if (origin && [...(config.csrf || []), config.serverURL].includes(origin)) return false

  const fetchSite = headers.get('sec-fetch-site')
  if (fetchSite) return fetchSite !== 'same-origin' && fetchSite !== 'none'
  // Browsers always send `Origin` on writes: without either header this is not a browser.
  if (!origin) return false
  try {
    const host = headers.get('x-forwarded-host') || headers.get('host') || new URL(req.url as string).host
    return new URL(origin).host !== host
  } catch {
    return true // `Origin: null` and other opaque origins
  }
}

export const sameOriginWrites =
  (handler: PayloadHandler): PayloadHandler =>
  async (req) =>
    isForeignWrite(req)
      ? Response.json({ error: 'Cross-origin request refused' }, { status: 403 })
      : handler(req)
