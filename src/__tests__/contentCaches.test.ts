/**
 * What empties the cached results, what the score history keeps, and how often the
 * corpus is read.
 */
import { describe, it, expect, vi, afterAll, afterEach, beforeAll, beforeEach } from 'vitest'
import { createRealPayload, type RealPayload } from './support/realPayload.js'
import { seoAnalyzerPlugin, type SeoPluginConfig } from '../plugin.js'
import { seoCache } from '../cache.js'

async function boot(options: SeoPluginConfig = {}): Promise<RealPayload> {
  const fields = [
    { name: 'title', type: 'text' as const },
    { name: 'slug', type: 'text' as const },
  ]
  return createRealPayload({
    admin: { user: 'users' },
    collections: [
      { slug: 'users', auth: true, fields: [] },
      { slug: 'pages', versions: { drafts: { autosave: true } }, fields: [...fields] },
      { slug: 'posts', fields: [...fields] },
      { slug: 'media', upload: true, fields: [] },
    ],
    globals: [{ slug: 'home', versions: { drafts: true }, fields: [{ name: 'title', type: 'text' }] }],
    plugins: [seoAnalyzerPlugin({ siteUrl: 'https://acme.test', globals: ['home'], ...options, features: { warmCache: false } })],
  })
}

let app: RealPayload
let admin: string
let count = 0

beforeAll(async () => {
  app = await boot()
}, 120_000)

afterAll(async () => {
  await app?.destroy()
})

beforeEach(() => {
  seoCache.invalidate()
  vi.stubEnv('SEO_LLMS_TXT', '1')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const publish = async (target: RealPayload = app) => {
  const slug = `page-${++count}`
  const doc = await target.payload.create({
    collection: 'pages',
    data: { title: slug, slug, _status: 'published' },
  })
  return { id: doc.id, slug }
}
const autosave = (id: number | string, title: string) =>
  app.payload.update({ collection: 'pages', id, data: { title }, draft: true, autosave: true })
const sitemap = async (target: RealPayload = app) =>
  (await target.request('/api/seo-plugin/sitemap.xml')).text()

/** Counts the reads of a collection from now on. */
function countReads(collection: string): () => number {
  const spy = vi.spyOn(app.payload, 'find')
  return () => spy.mock.calls.filter(([args]) => args.collection === collection).length
}

describe('what empties the caches', () => {
  it('a deleted page leaves the sitemap at once', async () => {
    const { id, slug } = await publish()
    expect(await sitemap()).toContain(`/${slug}<`)
    await app.payload.delete({ collection: 'pages', id })
    expect(await sitemap()).not.toContain(`/${slug}<`)
  })

  it('an autosave, a draft save and a new draft empty nothing', async () => {
    const { id } = await publish()
    await sitemap()
    const reads = countReads('pages')

    await autosave(id, 'Typing')
    await autosave(id, 'Typing more')
    await app.payload.update({ collection: 'pages', id, data: { title: 'Draft' }, draft: true })
    const draft = await app.payload.create({
      collection: 'pages',
      data: { slug: `draft-${++count}` },
      draft: true,
    })
    await autosave(draft.id, 'Never published')
    await sitemap()

    expect(reads()).toBe(0)
  })

  it('publishing, unpublishing and unpublishing over a pending draft refresh the sitemap', async () => {
    await sitemap()
    const first = await publish()
    expect(await sitemap()).toContain(`/${first.slug}<`)

    await app.payload.update({ collection: 'pages', id: first.id, data: { _status: 'draft' } })
    expect(await sitemap()).not.toContain(`/${first.slug}<`)

    const second = await publish()
    await autosave(second.id, 'Pending')
    expect(await sitemap()).toContain(`/${second.slug}<`)
    await app.payload.update({ collection: 'pages', id: second.id, data: { _status: 'draft' } })
    expect(await sitemap()).not.toContain(`/${second.slug}<`)
  })

  it('a collection without drafts refreshes on every save', async () => {
    const slug = `post-${++count}`
    await sitemap()
    await app.payload.create({ collection: 'posts', data: { title: slug, slug } })
    expect(await sitemap()).toContain(`/posts/${slug}<`)
  })

  it('a global follows the same rule', async () => {
    const save = (data: Record<string, unknown>, draft = false) =>
      app.payload.updateGlobal({ slug: 'home', data, draft })
    // Stands for any cached analysis.
    const kept = async (write: () => Promise<unknown>) => {
      seoCache.set('audit', 'cached')
      await write()
      return seoCache.get('audit') !== null
    }

    expect(await kept(() => save({ title: 'Draft only' }, true))).toBe(true)
    expect(await kept(() => save({ title: 'Online', _status: 'published' }))).toBe(false)
    expect(await kept(() => save({ title: 'Pending' }, true))).toBe(true)
    expect(await kept(() => save({ _status: 'draft' }))).toBe(false)
  })

  it('the score history being off changes nothing', async () => {
    const other = await boot({ trackScoreHistory: false })
    try {
      await sitemap(other)
      const { slug } = await publish(other)
      expect(await sitemap(other)).toContain(`/${slug}<`)
    } finally {
      await other.destroy()
    }
  }, 120_000)
})

describe('score history', () => {
  const rows = async (id: number | string) =>
    (
      await app.payload.find({
        collection: 'seo-score-history',
        where: { and: [{ documentId: { equals: String(id) } }, { collection: { equals: 'pages' } }] },
      })
    ).docs as Array<{ focusKeyword?: string }>

  it('keeps the latest published state of the hour, and no draft', async () => {
    const draft = await app.payload.create({ collection: 'pages', data: { slug: `d-${++count}` }, draft: true })
    await autosave(draft.id, 'Draft only')

    const { id } = await publish()
    await vi.waitFor(async () => expect(await rows(id)).toHaveLength(1))
    for (const title of ['a', 'ab', 'abc']) await autosave(id, title)
    await app.payload.update({
      collection: 'pages',
      id,
      data: { title: 'Plombier', focusKeyword: 'plombier', _status: 'published' },
    })

    await vi.waitFor(async () => expect((await rows(id))[0].focusKeyword).toBe('plombier'))
    expect(await rows(id)).toHaveLength(1)
    expect(await rows(draft.id)).toHaveLength(0)
  })
})

describe('how often the corpus is read', () => {
  // The heavy endpoints share a per-user rate limit: each case has its own user.
  beforeEach(async () => {
    admin = await app.login('users', { email: `reader-${++count}@example.test` })
  })
  const get = (path: string) => app.request(`/api/seo-plugin/${path}`, { token: admin })

  it.each(['llms.txt', 'sitemap.xml', 'sitemap-images.xml', 'link-graph', 'keyword-research', 'sitemap-audit'])(
    '%s: once for simultaneous and following calls',
    async (path) => {
      await publish()
      const reads = countReads('pages')
      const together = await Promise.all([get(path), get(path), get(path)])
      const after = await get(path)
      for (const res of [...together, after]) expect(res.status).toBe(200)
      expect(reads()).toBe(1)
    },
  )

  it('llms.txt reads only what it prints, within SEO_FETCH_MAX_DOCS', async () => {
    await publish()
    await publish()
    vi.stubEnv('SEO_FETCH_MAX_DOCS', '1')
    const spy = vi.spyOn(app.payload, 'find')

    const body = await (await get('llms.txt')).text()

    expect(body.match(/^- /gm)).toHaveLength(1)
    const read = spy.mock.calls.find(([args]) => args.collection === 'pages')?.[0]
    expect(read?.select).toMatchObject({ title: true, slug: true })
  })

  it('a result built while content changed is not kept', async () => {
    let release = () => {}
    const slow = seoCache.getOrBuild('x', () => new Promise<string>((done) => (release = () => done('old'))))
    seoCache.invalidateByPrefix('x')
    const fresh = seoCache.getOrBuild('x', async () => 'new')
    release()

    expect(await slow).toBe('old')
    expect(await fresh).toBe('new')
    expect(seoCache.get('x')).toBe('new')
  })
})
