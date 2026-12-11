/** Writing endpoints, through the real REST router on a throwaway database. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seoAnalyzerPlugin } from '../plugin.js'
import { createRealPayload, type RealPayload } from './support/realPayload.js'

let app: RealPayload
let admin: string
let editor: string

beforeAll(async () => {
  app = await createRealPayload({
    admin: { user: 'users' },
    collections: [
      { slug: 'users', auth: true, fields: [{ name: 'role', type: 'select', options: ['admin', 'editor'] }] },
      { slug: 'pages', fields: [{ name: 'title', type: 'text' }, { name: 'slug', type: 'text' }] },
      { slug: 'media', fields: [{ name: 'alt', type: 'text' }] },
    ],
    plugins: [
      seoAnalyzerPlugin({ collections: ['pages'], siteUrl: 'https://example.test', features: { warmCache: false, gscApi: true } }),
    ],
  })
  admin = await app.login('users', { email: 'admin@example.test', role: 'admin' })
  editor = await app.login('users', { email: 'editor@example.test', role: 'editor' })
}, 120_000)

afterAll(async () => {
  await app?.destroy()
})

const post = async (path: string, body: unknown, token?: string) => {
  const res = await app.request(`/api/seo-plugin/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    token,
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

const redirects = async () =>
  (await app.payload.find({ collection: 'seo-redirects', limit: 100, sort: 'from' })).docs.map(
    (d) => `${d.from} -> ${d.to}`,
  )

describe('create-redirect', () => {
  it('is for SEO administrators only', async () => {
    const rule = { from: '/a', to: '/b' }

    expect((await post('create-redirect', rule)).status).toBe(401)
    expect((await post('create-redirect', rule, editor)).status).toBe(403)
    expect(await redirects()).toEqual([])
  })

  it('refuses a destination off the site', async () => {
    const { status } = await post('create-redirect', { from: '/a', to: 'https://elsewhere.test/' }, admin)

    expect(status).toBe(400)
    expect(await redirects()).toEqual([])
  })

  it('creates a rule, then skips it in a batch and reports the refused rows', async () => {
    expect((await post('create-redirect', { from: '/old', to: '/new' }, admin)).status).toBe(200)

    const { body } = await post(
      'create-redirect',
      { redirects: [{ from: '/old', to: '/other' }, { from: '/x', to: 'https://elsewhere.test/' }, { from: '/y', to: '/z' }] },
      admin,
    )

    expect(body).toMatchObject({ created: 1, skipped: 1, errors: 1 })
    expect(await redirects()).toEqual(['/old -> /new', '/y -> /z'])
  })
})

describe('gsc/disconnect', () => {
  const stored = async () =>
    (await app.payload.find({ collection: 'seo-gsc-auth', limit: 1, showHiddenFields: true })).docs[0]

  it('forgets the Google token, for an SEO administrator only', async () => {
    await app.payload.create({
      collection: 'seo-gsc-auth',
      data: { refreshTokenEnc: 'encrypted', connectedEmail: 'owner@example.test' },
    })

    expect((await post('gsc/disconnect', {}, editor)).status).toBe(403)
    expect((await stored()).refreshTokenEnc).toBe('encrypted')

    expect((await post('gsc/disconnect', {}, admin)).body).toEqual({ disconnected: true, revoked: false })
    expect((await stored()).refreshTokenEnc).toBeFalsy()
    expect((await stored()).connectedEmail).toBeFalsy()
  })
})

describe('ai-generate', () => {
  it('proposes meta values from the text it is given, for a panel user only', async () => {
    const input = { title: 'Plombier à Brive', content: 'Dépannage de fuites et de canalisations.' }

    expect((await post('ai-generate', input)).status).toBe(401)
    const { status, body } = await post('ai-generate', input, editor)

    expect(status).toBe(200)
    expect(body.metaTitle).toContain('Plombier à Brive')
    expect(String(body.metaDescription).length).toBeGreaterThan(0)
  })
})

describe('performance import', () => {
  const row = { url: '/plombier', query: 'plombier', clicks: 3, impressions: 40, ctr: 0.075, position: 4, date: '2026-12-01' }
  const stored = async () => (await app.payload.find({ collection: 'seo-performance', limit: 10 })).docs

  it('is for SEO administrators only, and updates a row imported twice', async () => {
    expect((await post('performance', { entries: [row] }, editor)).status).toBe(403)
    expect(await stored()).toEqual([])

    await post('performance', { entries: [row] }, admin)
    await post('performance', { csv: 'url,query,clicks,impressions,ctr,position,date\n/plombier,plombier,9,40,0.2,3,2026-12-01' }, admin)

    expect((await stored()).map((d) => [d.url, d.clicks])).toEqual([['/plombier', 9]])
  })
})

describe('report endpoints', () => {
  const get = (path: string, token?: string) => app.request(`/api/seo-plugin/${path}`, { token })

  it.each([
    'cannibalization',
    'check-keyword?keyword=plombier',
    'indexation-audit',
    'keyword-research',
    'link-graph',
    'performance',
    'redirect-chains',
    'schema-generator?collection=pages&id=1&type=Article',
    'sitemap-audit',
  ])('%s refuses an anonymous caller and answers a panel user', async (path) => {
    if (!(await app.payload.count({ collection: 'pages' })).totalDocs) {
      await app.payload.create({ collection: 'pages', data: { title: 'Plombier', slug: 'plombier' } })
    }

    expect([401, 403]).toContain((await get(path)).status)
    expect((await get(path, admin)).status).toBe(200)
  })

  it('check-keyword names the other page using a keyword', async () => {
    const page = await app.payload.create({ collection: 'pages', data: { title: 'Fuites', slug: 'fuites', focusKeyword: 'fuite' } })
    const usage = async (query: string) => (await (await get(`check-keyword?keyword=fuite${query}`, editor)).json()) as { pages: unknown[] }

    expect((await usage('')).pages).toEqual([{ title: 'Fuites', slug: 'fuites', collection: 'pages' }])
    expect((await usage(`&excludeId=${page.id}`)).pages).toEqual([])
  })

  it('core-web-vitals only measures the site itself', async () => {
    const res = await get(`core-web-vitals?url=${encodeURIComponent('https://elsewhere.test/')}`, admin)

    expect(res.status).toBe(403)
  })
})
