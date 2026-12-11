import { describe, expect, it } from 'vitest'
import type { PayloadRequest } from 'payload'
import { withHookReq } from '../helpers/hookReq.js'

/** A request as Payload 3.79.1 hands it to hooks during a version restore. */
const derivedRequest = () => {
  const original = new Request('http://localhost/api/pages/versions/1', { headers: { 'x-tenant': 'a' } })
  return Object.assign(Object.create(original), { locale: 'fr', context: {} }) as PayloadRequest
}

describe('withHookReq', () => {
  it('makes a request derived with Object.create readable again', async () => {
    const derived = derivedRequest()
    expect(() => derived.headers).toThrow()

    const seen = await withHookReq(derived, async (req) => [req === derived, req.headers.get('x-tenant'), req.url])

    expect(seen).toEqual([true, 'a', 'http://localhost/api/pages/versions/1'])
  })

  it('keeps the context object a Local API call would replace, also when the call fails', async () => {
    const derived = derivedRequest()
    const { context } = derived

    await expect(
      withHookReq(derived, async (req) => {
        req.context = {}
        throw new Error('refused')
      }),
    ).rejects.toThrow('refused')

    expect(derived.context).toBe(context)
  })
})
