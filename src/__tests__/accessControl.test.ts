/**
 * Who may use the plugin: the host's `access.admin`, the role scheme a collection
 * DECLARES, and strict read access on single documents. Real Payload + SQLite.
 */
import React from 'react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`)
  },
}))
vi.mock('@payloadcms/next/templates', () => ({ DefaultTemplate: () => null }))
vi.mock('@payloadcms/ui', () => ({ useConfig: () => ({}), useLocale: () => ({}), useTranslation: () => ({}) }))

import { isSeoPanelUser } from '../helpers/isAdmin.js'
import { seoAnalyzerPlugin } from '../plugin.js'
import { createRealPayload, type RealPayload } from './support/realPayload.js'

const SEO_COLLECTIONS = [
  'seo-score-history',
  'seo-performance',
  'seo-settings',
  'seo-redirects',
  'seo-logs',
  'seo-gsc-auth',
  'seo-rank-history',
]

/** Meant to be read without a session (see docs/THREAT-MODEL.md). */
const PUBLIC_ENDPOINTS = new Set([
  'get /seo-plugin/robots.txt',
  'get /seo-plugin/sitemap.xml',
  'get /seo-plugin/sitemap-news.xml',
  'get /seo-plugin/sitemap-images.xml',
  'get /seo-plugin/sitemap-video.xml',
  'get /seo-plugin/llms.txt',
  'get /seo-plugin/indexnow-key.txt',
])

let app: RealPayload
const tokens: Record<'admin' | 'editor' | 'customer' | 'norole', string> = {
  admin: '',
  editor: '',
  customer: '',
  norole: '',
}
let secretId: string

const call = (method: string, path: string, token: string, body?: unknown) =>
  app.request(path, {
    method: method.toUpperCase(),
    token,
    ...(method === 'get' || method === 'delete'
      ? {}
      : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }),
  })

beforeAll(async () => {
  app = await createRealPayload({
    admin: { user: 'users' },
    collections: [
      {
        slug: 'users',
        auth: true,
        access: {
          // Staff and customers share the collection; customers stay out of the panel.
          admin: ({ req }) => (req.user as { kind?: string } | null)?.kind !== 'customer',
        },
        fields: [
          { name: 'kind', type: 'select', options: ['staff', 'customer'] },
          { name: 'role', type: 'select', options: ['admin', 'editor'] },
        ],
      },
      {
        slug: 'pages',
        access: { read: () => ({ title: { not_equals: 'Dossier secret' } }) },
        fields: [
          { name: 'title', type: 'text' },
          { name: 'slug', type: 'text' },
        ],
      },
      { slug: 'media', fields: [{ name: 'alt', type: 'text' }] },
    ],
    plugins: [
      seoAnalyzerPlugin({
        collections: ['pages'],
        features: { warmCache: false, gscApi: true, alerts: true, indexNow: true },
        retentionDays: { 'seo-logs': 90 },
      }),
    ],
  })
  tokens.admin = await app.login('users', { email: 'admin@example.test', kind: 'staff', role: 'admin' })
  tokens.editor = await app.login('users', { email: 'editor@example.test', kind: 'staff', role: 'editor' })
  tokens.customer = await app.login('users', { email: 'customer@example.test', kind: 'customer' })
  tokens.norole = await app.login('users', { email: 'norole@example.test', kind: 'staff' })
  const doc = await app.payload.create({ collection: 'pages', data: { title: 'Dossier secret', slug: 'secret' } })
  secretId = String(doc.id)
}, 120_000)

afterAll(async () => {
  await app?.destroy()
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('an account refused by access.admin', () => {
  it('is refused by every non-public endpoint of the plugin', async () => {
    const endpoints = app.config.endpoints.filter((e) => e.path.startsWith('/seo-plugin/'))
    expect(endpoints.length).toBeGreaterThan(50)

    const letIn: string[] = []
    let token = tokens.customer
    let sent = 0
    for (const endpoint of endpoints) {
      const key = `${endpoint.method} ${endpoint.path}`
      if (PUBLIC_ENDPOINTS.has(key)) continue
      // The rate limiter answers 429 before any access check: a fresh customer
      // every few calls keeps the answer about access.
      sent += 1
      if (sent % 8 === 0) {
        token = await app.login('users', { email: `customer${sent}@example.test`, kind: 'customer' })
      }
      const res = await call(endpoint.method, `/api${endpoint.path}`, token)
      // The OAuth callback is a browser page: its refusal is a 200 with a message.
      const refused =
        res.status === 401 ||
        res.status === 403 ||
        (await res.text()).includes('You must be signed in as an admin')
      if (!refused) letIn.push(`${key} → ${res.status}`)
    }

    expect(letIn).toEqual([])
  }, 60_000)

  it.each(SEO_COLLECTIONS)('can neither read nor write %s', async (slug) => {
    expect((await call('get', `/api/${slug}`, tokens.customer)).status).toBe(403)
    expect((await call('post', `/api/${slug}`, tokens.customer)).status).toBe(403)
  })

  it('while a staff editor still reads them', async () => {
    for (const slug of SEO_COLLECTIONS) {
      expect((await call('get', `/api/${slug}`, tokens.editor)).status, slug).toBe(200)
    }
    expect((await call('get', '/api/seo-plugin/redirects', tokens.editor)).status).toBe(200)
  })

  it.each([
    'SeoView',
    'PerformanceView',
    'LinkGraphView',
    'SitemapAuditView',
    'SchemaBuilderView',
    'CannibalizationView',
    'KeywordResearchView',
    'RedirectManagerView',
    'SeoConfigView',
  ])('is sent away by %s', async (name) => {
    const mod = (await import(`../views/${name}.tsx`)) as Record<string, (props: unknown) => unknown>
    const render = async (kind: string) => {
      const user = { id: 1, collection: 'users', kind }
      const req = { user, payload: app.payload, i18n: {} }
      return mod[name]!({ initPageResult: { req, visibleEntities: {}, permissions: {} } })
    }

    await expect(render('customer')).rejects.toThrow('REDIRECT /admin/unauthorized')
    expect(React.isValidElement(await render('staff'))).toBe(true)
  })
})

describe('an access.admin that throws', () => {
  it('denies, and says so in the log', async () => {
    const error = vi.fn()
    const access = {
      admin: () => {
        throw new Error('lookup failed')
      },
    }
    const req = {
      user: { id: 1, collection: 'users' },
      payload: { config: { admin: { user: 'users' } }, collections: { users: { config: { access } } }, logger: { error } },
    }

    expect(await isSeoPanelUser(req)).toBe(false)
    expect(error).toHaveBeenCalledWith(expect.stringContaining('lookup failed'))
  })
})

describe('a role field left empty', () => {
  it('does not make an SEO administrator', async () => {
    const create = await call('post', '/api/seo-redirects', tokens.norole, { from: '/a', to: '/b', type: '301' })
    expect(create.status).toBe(403)
    const bulk = await call('post', '/api/seo-plugin/ai-optimize-bulk', tokens.norole, { ids: [`pages::${secretId}`] })
    expect(bulk.status).toBe(403)
  })

  it('leaves the explicit admin untouched', async () => {
    const create = await call('post', '/api/seo-redirects', tokens.admin, { from: '/c', to: '/d', type: '301' })
    expect(create.status).toBe(201)
  })

  it('a collection that declares no role field keeps working', async () => {
    const plain = await createRealPayload({
      admin: { user: 'users' },
      collections: [
        { slug: 'users', auth: true, fields: [] },
        { slug: 'pages', fields: [{ name: 'title', type: 'text' }] },
        { slug: 'media', fields: [] },
      ],
      plugins: [seoAnalyzerPlugin({ collections: ['pages'], features: { warmCache: false } })],
    })
    try {
      const token = await plain.login('users', { email: 'solo@example.test' })
      const res = await plain.request('/api/seo-redirects', {
        method: 'POST',
        token,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: '/a', to: '/b', type: '301' }),
      })
      expect(res.status).toBe(201)
    } finally {
      await plain.destroy()
    }
  }, 120_000)
})

describe('SEO_STRICT_READ_ACCESS and an unreadable document', () => {
  const stubModel = () => {
    const prompts: string[] = []
    vi.stubEnv('ANTHROPIC_API_KEY', 'unused')
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      prompts.push(String(init.body))
      return Response.json({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '{"metaTitle":"t","metaDescription":"d","outline":[],"questions":[]}' }],
      })
    })
    return prompts
  }

  const endpoints = {
    'ai-optimize': () =>
      call('post', '/api/seo-plugin/ai-optimize', tokens.editor, { collection: 'pages', id: secretId }),
    'ai-content-brief': () =>
      call('post', '/api/seo-plugin/ai-content-brief', tokens.editor, {
        keyword: 'devis',
        collection: 'pages',
        id: secretId,
      }),
    'content-grade': () =>
      call('get', `/api/seo-plugin/content-grade?collection=pages&id=${secretId}`, tokens.admin),
  }

  it.each(Object.keys(endpoints) as Array<keyof typeof endpoints>)('%s refuses it', async (name) => {
    vi.stubEnv('SEO_STRICT_READ_ACCESS', '1')
    const prompts = stubModel()

    const res = await endpoints[name]()

    expect(res.status).toBe(404)
    expect(await res.text()).not.toContain('secret')
    expect(prompts.join()).not.toContain('Dossier secret')
  })

  it('bulk optimize does not scan it either', async () => {
    vi.stubEnv('SEO_STRICT_READ_ACCESS', '1')
    const res = await call('post', '/api/seo-plugin/ai-optimize-bulk', tokens.admin, { ids: [`pages::${secretId}`] })
    expect(await res.text()).not.toContain('Dossier secret')
  })

  it.each(Object.keys(endpoints) as Array<keyof typeof endpoints>)(
    '%s still reads it without the variable',
    async (name) => {
      stubModel()
      expect((await endpoints[name]()).status).toBe(200)
    },
  )
})
