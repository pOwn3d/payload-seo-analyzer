import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import { createRealPayload, type RealPayload } from './support/realPayload.js'
import { seoAnalyzerPlugin } from '../plugin.js'

let app: RealPayload
let admin: string

beforeAll(async () => {
  app = await createRealPayload({
    admin: { user: 'users' },
    collections: [
      { slug: 'users', auth: true, fields: [] },
      { slug: 'pages', fields: [{ name: 'title', type: 'text' }, { name: 'slug', type: 'text' }] },
      { slug: 'media', upload: true, fields: [{ name: 'alt', type: 'text' }] },
    ],
    plugins: [
      seoAnalyzerPlugin({
        collections: ['pages'],
        siteUrl: 'https://acme.test/',
        features: { warmCache: false },
      }),
    ],
  })
  admin = await app.login('users', { email: 'admin@example.test' })
}, 120_000)

afterAll(async () => {
  await app?.destroy()
})

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const get = async (path: string): Promise<Json> =>
  (await app.request(`/api/seo-plugin/${path}`, { token: admin })).json() as Promise<Json>

/** The dashboard audit builds in the background: poll like the view does. */
async function dashboardScore(id: unknown): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const body = await get('audit')
    const row = body.results?.find((r: Json) => String(r.id) === String(id))
    if (row) return row.score
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('the audit never finished')
}

describe('SEO settings reach the dashboard and the editor', () => {
  it('refuses the analyzer configuration to an anonymous caller', async () => {
    expect((await app.request('/api/seo-plugin/analysis-config')).status).toBe(401)
  })

  it('applies a saved threshold and disabled rule to the next scores', async () => {
    const page = await app.payload.create({
      collection: 'pages',
      data: { title: 'About', slug: 'about-our-company', focusKeyword: 'company' },
    })
    const before = await dashboardScore(page.id)
    expect((await get(`validate?collection=pages&id=${page.id}`)).score).toBe(before)

    const saved = await app.request('/api/seo-plugin/settings', {
      method: 'PATCH',
      token: admin,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        disabledRules: ['meta-description', 'social'],
        thresholds: { slugMaxLength: 5 },
      }),
    })
    expect(saved.status).toBe(200)

    const after = await dashboardScore(page.id)
    expect(after).not.toBe(before)
    expect((await get(`validate?collection=pages&id=${page.id}`)).score).toBe(after)

    const editor = await get('analysis-config')
    expect(editor.config.disabledRules).toEqual(['meta-description', 'social'])
    expect(editor.config.thresholds).toMatchObject({ slugMaxLength: 5 })
    expect(editor.previewUrl).toBe('https://acme.test')
  })
})
