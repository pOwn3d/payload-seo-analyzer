/**
 * Calls the Local API from a hook with the request of the current save.
 *
 * Two behaviours of Payload would otherwise reach that save:
 * - some versions in the supported range (3.79.1 on a version restore) give hooks an object
 *   derived from the request with `Object.create`. The accessors inherited from `Request` throw
 *   on it, the Local API reads them, and the whole save fails. Their values are copied onto it;
 * - a Local API call given `req` replaces `req.context` by a copy. On such a derived object the
 *   later hooks never see the copy, so what `beforeChange` noted for `afterChange` was lost.
 */
import type { PayloadRequest } from 'payload'

function repairAccessors(req: PayloadRequest): void {
  for (const key of ['headers', 'url'] as const) {
    try {
      void req[key]
    } catch {
      const original = Object.getPrototypeOf(req) as PayloadRequest
      Object.defineProperty(req, key, { value: original[key], enumerable: true, writable: true, configurable: true })
    }
  }
}

export async function withHookReq<T>(req: PayloadRequest, call: (req: PayloadRequest) => Promise<T>): Promise<T> {
  repairAccessors(req)
  const { context } = req
  try {
    return await call(req)
  } finally {
    req.context = context
  }
}
