/**
 * The files search engines read: sitemaps, robots.txt, llms.txt and the IndexNow key.
 */
import { describe, it, expect, vi, afterAll, afterEach, beforeAll, beforeEach } from 'vitest'
import { createRealPayload, type RealPayload } from './support/realPayload.js'
import { seoAnalyzerPlugin } from '../plugin.js'
import { seoCache } from '../cache.js'
import type { SeoPluginConfig } from '../plugin.js'

const SITE = 'https://acme.test'
const SITEMAPS = ['sitemap.xml', 'sitemap-news.xml', 'sitemap-images.xml', 'sitemap-video.xml']

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

async function boot(options: SeoPluginConfig = {}): Promise<RealPayload> {
  return createRealPayload({
    admin: { user: 'users' },
    collections: [
      { slug: 'users', auth: true, fields: [] },
      {
        slug: 'pages',
        fields: [
          { name: 'title', type: 'text' },
          { name: 'slug', type: 'text' },
          { name: 'videoUrl', type: 'text' },
        ],
      },
      { slug: 'posts', fields: [{ name: 'title', type: 'text' }, { name: 'slug', type: 'text' }] },
      { slug: 'media', upload: true, fields: [] },
    ],
    plugins: [
      seoAnalyzerPlugin({
        siteUrl: `${SITE}/`,
        features: { warmCache: false, indexNow: true, ...options.features },
        ...(options.indexNowKeyLocation && { indexNowKeyLocation: options.indexNowKeyLocation }),
      }),
    ],
  })
}

async function seed(app: RealPayload): Promise<void> {
  await app.payload.create({ collection: 'pages', data: { title: 'Contact', slug: 'contact', videoUrl: `${SITE}/v.mp4` } })
  await app.payload.create({ collection: 'posts', data: { title: 'News', slug: 'news' } })
}

const file = (app: RealPayload, name: string) => app.request(`/api/seo-plugin/${name}`)
const locs = (xml: string): string[] => [...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => m[1])
const entry = (xml: string, loc: string): string => xml.split('<url>').find((u) => u.includes(`<loc>${loc}</loc>`)) ?? ''

let app: RealPayload
let admin: string

beforeAll(async () => {
  app = await boot()
  admin = await app.login('users', { email: 'admin@example.test' })
  await seed(app)
}, 120_000)

afterAll(async () => {
  await app?.destroy()
})

beforeEach(() => {
  seoCache.invalidate()
  vi.stubEnv('NEXT_PUBLIC_SERVER_URL', '')
  vi.stubEnv('PAYLOAD_PUBLIC_SERVER_URL', '')
  vi.stubEnv('SEO_LLMS_TXT', '1')
  vi.stubEnv('SEO_INDEXNOW_KEY', 'abcdef1234567890')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('URLs come from siteUrl when no server URL is in the environment', () => {
  it('in every sitemap', async () => {
    for (const name of SITEMAPS) {
      const found = locs(await (await file(app, name)).text())
      for (const loc of found) expect(loc, name).toMatch(/^https:\/\/acme\.test(\/|$)/)
    }
    expect(locs(await (await file(app, 'sitemap.xml')).text())).toEqual(
      expect.arrayContaining([`${SITE}/contact`, `${SITE}/posts/news`]),
    )
  })

  it('in robots.txt, llms.txt and the breadcrumb', async () => {
    expect(await (await file(app, 'robots.txt')).text()).toContain(`Sitemap: ${SITE}/sitemap.xml`)
    expect(await (await file(app, 'llms.txt')).text()).toContain(`(${SITE}/contact)`)
    const breadcrumb = (await (
      await app.request('/api/seo-plugin/breadcrumb?slug=contact', { token: admin })
    ).json()) as Json
    for (const item of breadcrumb.items) expect(item.url).toMatch(/^https:\/\/acme\.test/)
  })
})

describe('sitemap frequency and priority', () => {
  const save = (sitemap: Json) =>
    app.request('/api/seo-plugin/settings', {
      method: 'PATCH',
      token: admin,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sitemap }),
    })

  it('follow the page type until the settings say otherwise, then the settings', async () => {
    let xml = await (await file(app, 'sitemap.xml')).text()
    expect(entry(xml, `${SITE}/contact`)).toMatch(/monthly[\s\S]*0\.8/)
    expect(entry(xml, `${SITE}/posts/news`)).toMatch(/weekly[\s\S]*0\.7/)

    expect((await save({ defaultChangefreq: 'yearly', defaultPriority: 0.3 })).status).toBe(200)
    seoCache.invalidate()
    xml = await (await file(app, 'sitemap.xml')).text()
    for (const loc of [`${SITE}/contact`, `${SITE}/posts/news`]) {
      expect(entry(xml, loc)).toMatch(/yearly[\s\S]*0\.3/)
    }

    // The admin preview announces what the XML publishes.
    const { preview } = (await (
      await app.request('/api/seo-plugin/sitemap-config', { token: admin })
    ).json()) as Json
    for (const row of preview) expect(row).toMatchObject({ changefreq: 'yearly', priority: 0.3 })

    await app.payload.delete({ collection: 'seo-settings', where: { id: { exists: true } } })
  })
})

describe('a database error is not published as an empty site', () => {
  it.each([...SITEMAPS, 'robots.txt', 'llms.txt'])('%s answers 503, uncached, then recovers', async (name) => {
    const real = app.payload.find.bind(app.payload)
    const broken = vi.spyOn(app.payload, 'find').mockImplementation((async (args: Json) => {
      if (args.collection === (name === 'robots.txt' ? 'seo-settings' : 'pages')) {
        throw new Error('database is locked')
      }
      return real(args as Parameters<typeof real>[0])
    }) as typeof app.payload.find)

    const failed = await file(app, name)
    expect(failed.status).toBe(503)
    expect(failed.headers.get('Cache-Control')).toBe('no-store')

    broken.mockRestore()
    const recovered = await file(app, name)
    expect(recovered.status).toBe(200)
    if (name === 'sitemap.xml') expect(await recovered.text()).toContain(`${SITE}/contact`)
  })
})

async function submit(target: RealPayload, token: string): Promise<Json> {
  const sent = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 200 }))
  vi.stubGlobal('fetch', sent)
  const res = await target.request('/api/seo-plugin/indexnow-submit', { method: 'POST', token })
  expect(res.status).toBe(200)
  return JSON.parse(sent.mock.calls[0][1].body as string)
}

describe('IndexNow', () => {
  it('announces the key at the root of the site, where it covers every page', async () => {
    const body = await submit(app, admin)
    expect(body.keyLocation).toBe(`${SITE}/indexnow-key.txt`)
    expect(body.urlList).toContain(`${SITE}/contact`)
  })
})

describe('with the settings feature off', () => {
  let other: RealPayload
  let token: string

  beforeAll(async () => {
    other = await boot({ features: { settings: false }, indexNowKeyLocation: '/keys/indexnow.txt' })
    token = await other.login('users', { email: 'other@example.test' })
    await seed(other)
  }, 120_000)

  afterAll(async () => {
    await other?.destroy()
  })

  it('sitemap.xml and robots.txt use the defaults', async () => {
    const sitemap = await file(other, 'sitemap.xml')
    expect(sitemap.status).toBe(200)
    expect(await sitemap.text()).toContain('/contact</loc>')
    const robots = await file(other, 'robots.txt')
    expect(robots.status).toBe(200)
    expect(await robots.text()).toContain('Disallow: /admin/*')
  })

  it('IndexNow takes the location of the key from the plugin options', async () => {
    expect((await submit(other, token)).keyLocation).toBe(`${SITE}/keys/indexnow.txt`)
  })
})
