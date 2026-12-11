/** Limits applied to requests, outgoing calls and what the public files expose. */
import { promises as dns } from 'node:dns'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { seoAnalyzerPlugin } from '../plugin.js'
import { createRealPayload, type RealPayload } from './support/realPayload.js'
import { createSchemaGeneratorHandler } from '../endpoints/schemaGenerator.js'
import { createExternalLinksHandler } from '../endpoints/externalLinks.js'
import { createAiAltTextHandler } from '../endpoints/aiAltText.js'
import { createSeoLogsHandler } from '../endpoints/seoLogs.js'
import { createIndexationAuditHandler } from '../endpoints/indexationAudit.js'
import {
  createGscAuthStartHandler,
  createGscCallbackHandler,
  createGscDisconnectHandler,
} from '../endpoints/gscOAuth.js'
import { deliverAlertDigest } from '../endpoints/alerts.js'
import { createSeoRankHistoryCollection } from '../collections/SeoRankHistory.js'
import { isPrivateIP } from '../helpers/ssrfGuard.js'
import { encryptToken } from '../helpers/tokenCrypto.js'
import { askClaude } from '../helpers/aiModel.js'

/* eslint-disable @typescript-eslint/no-explicit-any */

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

const logger = () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() })
const adminUser = { id: 1, role: 'admin', collection: 'users' }

/** A request as the handlers see it, with an in-memory payload. */
function fakeReq(options: {
  url?: string
  method?: string
  headers?: Record<string, string>
  body?: unknown
  user?: any
  payload?: Record<string, unknown>
}): any {
  return {
    url: options.url ?? 'http://localhost/api/x',
    method: options.method ?? 'GET',
    headers: new Headers(options.headers),
    user: options.user === undefined ? adminUser : options.user,
    json: async () => options.body ?? {},
    context: {},
    payload: { logger: logger(), config: { admin: { user: 'users' } }, secret: 'test-secret', ...options.payload },
  }
}

describe('schema-generator', () => {
  it('returns a script tag a document title cannot close', async () => {
    const req = fakeReq({
      url: 'http://localhost/api/x?collection=pages&id=1',
      payload: { findByID: async () => ({ title: 'A </script><script>alert(1)</script>', slug: 'a' }) },
    })
    const body = (await (await createSchemaGeneratorHandler(['pages'])(req)).json()) as { html: string }

    expect(body.html.match(/<\/script>/g)).toHaveLength(1)
  })
})

describe('server-side URL checks', () => {
  it.each(['64:ff9b:1::a9fe:a9fe', 'fec0::1', '2001:db8::1', '100::1'])('treats %s as not public', (ip) => {
    expect(isPrivateIP(ip)).toBe(true)
  })

  it.each(['2606:4700:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808', '8.8.8.8'])('keeps %s public', (ip) => {
    expect(isPrivateIP(ip)).toBe(false)
  })

  it('checks the address it connects to, not only an earlier lookup', async () => {
    // Public on the first lookup, loopback on the one made to connect.
    const lookup = vi.spyOn(dns, 'lookup')
    lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }] as any)
    lookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as any)
    const req = fakeReq({
      url: 'http://localhost/api/x?nocache=1',
      payload: {
        find: async () => ({
          docs: [{ id: 1, title: 'P', slug: 'p', content: { root: { type: 'root', children: [{ type: 'link', fields: { url: 'http://rebinding.example.test/' }, children: [] }] } } }],
          hasNextPage: false,
        }),
      },
    })

    const body = (await (await createExternalLinksHandler(['pages'])(req)).json()) as any

    expect(JSON.stringify(body)).toContain('blocked-private-ip')
  })
})

describe('ai-alt-text image download', () => {
  const media = { url: '/media/a.png', filename: 'a.png', mimeType: 'image/png' }
  const run = async (image: (url: string, init?: RequestInit) => Response) => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key')
    const calls: string[] = []
    const sent: any[] = []
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      calls.push(String(url))
      if (String(url).includes('anthropic')) {
        sent.push(JSON.parse(String(init?.body)))
        return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'A cat' }] })
      }
      return image(String(url), init)
    })
    const req = fakeReq({
      method: 'POST',
      body: { id: 1, context: 'x'.repeat(5000) },
      payload: { findByID: async () => media },
    })
    const res = await createAiAltTextHandler('media', { siteUrl: 'https://example.test' })(req)
    return { status: res.status, calls, sent }
  }

  it('does not follow a redirect off the allowed origins', async () => {
    const followed: string[] = []
    const { status, calls } = await run((url, init) => {
      // What fetch does on its own when the caller does not handle redirects.
      if (init?.redirect !== 'manual') {
        followed.push('http://10.0.0.1/a.png')
        return new Response('x')
      }
      return new Response(null, { status: 302, headers: { location: 'http://10.0.0.1/a.png' } })
    })

    expect(followed).toEqual([])
    expect(calls).toEqual(['https://example.test/media/a.png'])
    expect(status).toBe(502)
  })

  it('stops reading an image larger than the limit', async () => {
    let pulled = 0
    const { status } = await run(
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              if (++pulled > 64) return controller.close()
              controller.enqueue(new Uint8Array(1024 * 1024))
            },
          }),
        ),
    )

    expect(status).toBe(413)
    expect(pulled).toBeLessThan(10)
  })

  it('bounds the context sent to the model', async () => {
    const { sent } = await run(() => new Response('x'))

    expect(JSON.stringify(sent[0]).length).toBeLessThan(2000)
  })
})

describe('daily AI quota', () => {
  it('stops calling the model once SEO_AI_DAILY_LIMIT is reached', async () => {
    vi.stubEnv('SEO_AI_DAILY_LIMIT', '2')
    const fetched = vi.fn(async () => Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] }))
    vi.stubGlobal('fetch', fetched)
    vi.useFakeTimers({ now: new Date('2030-01-01T10:00:00Z'), toFake: ['Date'] })
    const ask = () => askClaude({ apiKey: 'k', model: 'm', system: 's', content: 'c' })

    await ask()
    await ask()
    await expect(ask()).rejects.toMatchObject({ reason: 'quota' })
    expect(fetched).toHaveBeenCalledTimes(2)

    vi.setSystemTime(new Date('2030-01-02T10:00:00Z'))
    await expect(ask()).resolves.toBe('ok')
    vi.useRealTimers()
  })
})

describe('indexation-audit', () => {
  it('reads no more than SEO_FETCH_MAX_DOCS documents and says so', async () => {
    vi.stubEnv('SEO_FETCH_MAX_DOCS', '150')
    let read = 0
    const req = fakeReq({
      payload: {
        find: async ({ collection, page, limit }: any) => {
          if (collection !== 'pages') return { docs: [], hasNextPage: false }
          read += limit
          return { docs: Array.from({ length: limit }, (_, i) => ({ id: `${page}-${i}`, slug: `s${page}-${i}` })), hasNextPage: page < 10 }
        },
      },
    })

    const body = (await (await createIndexationAuditHandler(['pages'])(req)).json()) as any

    expect(read).toBeLessThanOrEqual(200)
    expect(body.summary.totalDocs).toBe(150)
    expect(body.summary.truncated).toBe(true)
  })
})

describe('seo-logs POST', () => {
  const store = () => {
    const created: any[] = []
    return {
      created,
      payload: {
        find: async () => ({ docs: [] }),
        count: async () => ({ totalDocs: 0 }),
        create: async ({ data }: any) => created.push(data),
      },
    }
  }
  const hit = (secret: string, payload: Record<string, unknown>, body: unknown = { url: '/missing' }) =>
    fakeReq({ method: 'POST', user: null, headers: { 'x-seo-secret': secret }, body, payload })

  it('is not blocked by requests carrying a wrong secret', async () => {
    const handler = createSeoLogsHandler('right')
    const { payload } = store()
    for (let i = 0; i < 40; i++) await handler(hit('wrong', payload))

    expect((await handler(hit('right', payload))).status).toBe(200)
  })

  it('still slows down repeated wrong secrets', async () => {
    const handler = createSeoLogsHandler('right')
    const { payload } = store()
    let last = 0
    for (let i = 0; i < 40; i++) last = (await handler(hit('wrong', payload))).status

    expect(last).toBe(429)
  })

  it('keeps no query string or fragment from the referrer', async () => {
    const { payload, created } = store()
    await createSeoLogsHandler('right')(
      hit('right', payload, { url: '/missing', referrer: 'https://a.test/reset?token=abc#frag' }),
    )

    expect(created[0].referrer).toBe('https://a.test/reset')
  })
})

describe('alert webhook', () => {
  const digest = { totalIssues: 1, since: new Date().toISOString(), regressions: [], new404s: [], rankDrops: [] } as any
  const cfg = { webhookUrl: 'https://hooks.example.test/x', emails: [] } as any

  it('does not count an error answer as sent, and gives the call a deadline', async () => {
    const fetched = vi.fn(async (_url: string, _init?: RequestInit) => new Response('no', { status: 500 }))
    vi.stubGlobal('fetch', fetched)

    const result = await deliverAlertDigest({ logger: logger() } as any, digest, cfg)

    expect(result.channels.webhook).toBe(false)
    expect(result.sent).toBe(false)
    expect(result.reason).toBe('delivery_failed')
    expect(fetched.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal)
  })
})

describe('Google Search Console connection', () => {
  const seo = { siteUrl: 'https://example.test' }
  const authStore = (initial: Record<string, unknown> = {}) => {
    const doc: Record<string, unknown> = { id: 1, ...initial }
    return {
      doc,
      payload: {
        find: async () => ({ docs: [doc] }),
        create: async () => doc,
        update: async ({ data }: any) => Object.assign(doc, data),
      },
    }
  }
  const configure = () => {
    vi.stubEnv('GSC_OAUTH_CLIENT_ID', 'id')
    vi.stubEnv('GSC_OAUTH_CLIENT_SECRET', 'secret')
  }

  it('refuses a connection attempt finished too late', async () => {
    configure()
    const { payload } = authStore()
    const exchange = vi.fn()
    vi.stubGlobal('fetch', exchange)
    vi.useFakeTimers({ now: new Date('2030-01-01T10:00:00Z'), toFake: ['Date'] })
    const started = (await (await createGscAuthStartHandler('/seo-plugin', seo)(fakeReq({ payload }))).json()) as any
    const state = new URL(started.authUrl).searchParams.get('state')
    vi.setSystemTime(new Date('2030-01-01T11:00:00Z'))

    const page = await (
      await createGscCallbackHandler('/seo-plugin', seo)(
        fakeReq({ url: `http://localhost/api/x?code=c&state=${state}`, payload }),
      )
    ).text()
    vi.useRealTimers()

    expect(page).toContain('expired')
    expect(exchange).not.toHaveBeenCalled()
  })

  it('revokes the token at Google on disconnect', async () => {
    const { payload, doc } = authStore({ refreshTokenEnc: encryptToken('refresh-1', 'test-secret') })
    const fetched = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}'))
    vi.stubGlobal('fetch', fetched)

    const body = await (await createGscDisconnectHandler()(fakeReq({ method: 'POST', payload }))).json()

    expect(body).toEqual({ disconnected: true, revoked: true })
    expect(String(fetched.mock.calls[0][0])).toBe('https://oauth2.googleapis.com/revoke')
    expect(String(fetched.mock.calls[0][1]?.body)).toBe('token=refresh-1')
    expect(doc.refreshTokenEnc).toBeNull()
  })

  it('reloads itself from the site when the session is hidden on the way back from Google', async () => {
    configure()
    const page = await (
      await createGscCallbackHandler('/seo-plugin', seo)(
        fakeReq({
          url: 'http://localhost/api/seo-plugin/gsc/callback?code=c&state=s',
          headers: { 'sec-fetch-site': 'cross-site' },
          user: null,
        }),
      )
    ).text()

    expect(page).toContain('http-equiv="refresh"')
    expect(page).toContain('/api/seo-plugin/gsc/callback?code=c&amp;state=s')
  })
})

describe('rank history rights', () => {
  it('follows the same SEO administrator rule as the other SEO collections', async () => {
    const access = createSeoRankHistoryCollection().access!
    const req = fakeReq({ user: { id: 1, roles: ['admin'], collection: 'users' } })

    expect(await access.create!({ req })).toBe(true)
  })
})

describe('on a running application', () => {
  let app: RealPayload
  let token: string

  beforeAll(async () => {
    app = await createRealPayload({
      admin: { user: 'users' },
      collections: [
        { slug: 'users', auth: true, fields: [{ name: 'role', type: 'select', options: ['admin', 'editor'] }] },
        { slug: 'media', access: { read: () => true }, fields: [{ name: 'url', type: 'text' }, { name: 'mimeType', type: 'text' }] },
        { slug: 'internal-files', fields: [{ name: 'url', type: 'text' }, { name: 'mimeType', type: 'text' }] },
        {
          slug: 'pages',
          access: { read: () => true },
          fields: [
            { name: 'title', type: 'text' },
            { name: 'slug', type: 'text' },
            { name: 'noindex', type: 'checkbox' },
            {
              name: 'meta',
              type: 'group',
              fields: [
                { name: 'title', type: 'text' },
                { name: 'description', type: 'text' },
                { name: 'robots', type: 'text' },
              ],
            },
            { name: 'cover', type: 'relationship', relationTo: 'media' },
            { name: 'contract', type: 'relationship', relationTo: 'internal-files' },
            {
              name: 'draftVisual',
              type: 'relationship',
              relationTo: 'media',
              access: { read: ({ req }) => Boolean(req.user) },
            },
          ],
        },
      ],
      plugins: [seoAnalyzerPlugin({ collections: ['pages'], siteUrl: 'https://example.test', features: { warmCache: false } })],
    })
    token = await app.login('users', { email: 'admin@example.test', role: 'admin' })
    const file = (collection: string, url: string) =>
      app.payload.create({ collection, data: { url, mimeType: 'image/png' } })
    const cover = await file('media', '/cover.png')
    const contract = await file('internal-files', '/contract.png')
    const draftVisual = await file('media', '/not-yet.png')
    await app.payload.create({
      collection: 'pages',
      data: { title: 'Home', slug: 'home', focusKeyword: 'secret plan', cover: cover.id, contract: contract.id, draftVisual: draftVisual.id },
    })
    await app.payload.create({ collection: 'pages', data: { title: 'Hidden', slug: 'hidden', meta: { robots: 'noindex, nofollow' } } })
  }, 120_000)

  afterAll(async () => {
    await app?.destroy()
  })

  const text = async (path: string) => (await app.request(path)).text()

  it.each(['sitemap.xml', 'llms.txt'])('leaves a robots "noindex" page out of %s', async (file) => {
    vi.stubEnv('SEO_LLMS_TXT', '1')
    const body = await text(`/api/seo-plugin/${file}`)

    expect(body).toContain('https://example.test')
    expect(body).not.toContain('hidden')
  })

  it('lists only the images a visitor can read', async () => {
    const body = await text('/api/seo-plugin/sitemap-images.xml')

    expect(body).toContain('/cover.png')
    expect(body).not.toContain('/contract.png')
    expect(body).not.toContain('/not-yet.png')
  })

  it('keeps the keywords of a page from anonymous visitors', async () => {
    const anonymous = await text('/api/pages?where[slug][equals]=home')
    const signedIn = await (await app.request('/api/pages?where[slug][equals]=home', { token })).text()

    expect(anonymous).not.toContain('secret plan')
    expect(signedIn).toContain('secret plan')
  })

  const write = async (headers: Record<string, string>) => {
    return (
      await app.request('/api/seo-plugin/create-redirect', {
        method: 'POST',
        headers: { Cookie: `payload-token=${token}`, ...headers },
        body: JSON.stringify({ from: `/from-${Math.random()}`, to: '/to' }),
      })
    ).status
  }

  it.each([
    ['another origin', { Origin: 'https://other.example.test', 'Content-Type': 'text/plain' }],
    ['a sibling site', { 'Sec-Fetch-Site': 'same-site' }],
    ['a sandboxed frame', { Origin: 'null' }],
  ])('refuses a cookie-authenticated write sent from %s', async (_label, headers) => {
    expect(await write(headers)).toBe(403)
  })

  it.each([
    ['the admin panel', { Origin: 'http://localhost', 'Sec-Fetch-Site': 'same-origin' }],
    ['the admin panel without fetch metadata', { Origin: 'http://localhost' }],
    ['a script', {}],
  ])('accepts a cookie-authenticated write sent by %s', async (_label, headers) => {
    expect(await write({ 'Content-Type': 'application/json', ...headers })).toBeLessThan(300)
  })
})

describe('return from Google with a csrf list configured', () => {
  let app: RealPayload
  let token: string

  beforeAll(async () => {
    app = await createRealPayload({
      serverURL: 'http://localhost',
      admin: { user: 'users' },
      collections: [{ slug: 'users', auth: true, fields: [] }],
      plugins: [seoAnalyzerPlugin({ collections: [], features: { warmCache: false, gscApi: true } })],
    })
    token = await app.login('users', { email: 'admin@example.test' })
  }, 120_000)

  afterAll(async () => {
    await app?.destroy()
  })

  it('reaches the callback signed in, as a browser follows it', async () => {
    // Without OAuth credentials the callback answers "not configured" once the session is accepted.
    vi.stubEnv('GSC_OAUTH_CLIENT_ID', '')
    const visit = async (site: string) =>
      (
        await app.request('/api/seo-plugin/gsc/callback?code=c&state=s', {
          headers: {
            Cookie: `payload-token=${token}`,
            'Sec-Fetch-Site': site,
            'Sec-Fetch-Mode': 'navigate',
            'Sec-Fetch-Dest': 'document',
          },
        })
      ).text()

    let page = await visit('cross-site')
    if (page.includes('http-equiv="refresh"')) page = await visit('same-origin')

    expect(page).toContain('not configured')
  })
})
