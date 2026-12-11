/**
 * Meta writes made by the plugin must never unpublish a page, nor push a pending
 * draft online. Real Payload + SQLite, real REST router, and the real dashboard
 * components mounted on top of it.
 */
import { JSDOM } from 'jsdom'
import React from 'react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// A hand-made DOM rather than the jsdom environment: Payload signs its JWTs with
// Node's Uint8Array, which the jsdom environment replaces.
vi.hoisted(() => {
  process.env.SEO_AI_MODEL = ''
  process.env.ANTHROPIC_API_KEY = ''
})

vi.mock('@payloadcms/ui', () => ({
  useConfig: () => ({ config: { admin: { custom: { seoAnalyzer: { features: { gscApi: true } } } } } }),
  useLocale: () => ({}),
  useTranslation: () => ({ i18n: { language: 'fr' } }),
}))

import { seoCache } from '../cache.js'
import { seoAnalyzerPlugin } from '../plugin.js'
import { createRealPayload, type RealPayload } from './support/realPayload.js'

const dom = new JSDOM('<!DOCTYPE html><body></body>', { url: 'http://localhost/admin' })
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'MutationObserver', 'getComputedStyle'] as const) {
  Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true })
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

const { render, screen, cleanup, fireEvent, waitFor } = await import('@testing-library/react')
const { SeoView } = await import('../components/SeoView.js')
const { ContentDecaySection } = await import('../components/ContentDecaySection.js')
const { CtrOpportunitiesPanel } = await import('../components/CtrOpportunitiesPanel.js')

let app: RealPayload
let admin: string
let editor: string

beforeAll(async () => {
  app = await createRealPayload({
    localization: { locales: ['fr', 'en'], defaultLocale: 'fr' },
    admin: { user: 'users' },
    collections: [
      {
        slug: 'users',
        auth: true,
        fields: [{ name: 'role', type: 'select', options: ['admin', 'editor'] }],
      },
      {
        slug: 'pages',
        versions: { drafts: true },
        access: {
          read: ({ req }) => (req.user ? true : { _status: { equals: 'published' } }),
          // Lets a refusal be provoked through the real access layer.
          update: ({ req }) => Boolean(req.user),
        },
        fields: [
          { name: 'title', type: 'text' },
          { name: 'slug', type: 'text' },
          { name: 'body', type: 'textarea' },
          // Host field: the plugin reads it but does not create it.
          { name: 'contentLastReviewed', type: 'text' },
          {
            name: 'meta',
            type: 'group',
            fields: [
              { name: 'title', type: 'text', localized: true },
              { name: 'description', type: 'text', localized: true },
            ],
          },
        ],
      },
      {
        slug: 'media',
        versions: { drafts: true },
        access: { read: ({ req }) => (req.user ? true : { _status: { equals: 'published' } }) },
        fields: [{ name: 'alt', type: 'text', localized: true }],
      },
    ],
    plugins: [seoAnalyzerPlugin({ collections: ['pages'], features: { warmCache: false, gscApi: true } })],
  })
  admin = await app.login('users', { email: 'admin@example.test', role: 'admin' })
  editor = await app.login('users', { email: 'editor@example.test', role: 'editor' })
}, 120_000)

afterAll(async () => {
  await app?.destroy()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

let counter = 0

/** A published page with an unreviewed draft on top of it. */
async function publishedWithDraft(): Promise<string> {
  counter += 1
  const created = await app.payload.create({
    collection: 'pages',
    locale: 'fr',
    data: {
      title: `Page ${counter}`,
      slug: `page-${counter}`,
      body: 'Texte publié',
      meta: { title: 'Titre publié', description: 'Description publiée' },
      _status: 'published',
    },
  })
  await app.payload.update({
    collection: 'pages',
    id: created.id,
    locale: 'fr',
    draft: true,
    data: { body: 'BROUILLON NON RELU' },
  })
  return String(created.id)
}

const publicView = async (id: string, locale = 'fr'): Promise<Doc | undefined> => {
  const res = await app.request(`/api/pages?where[id][equals]=${id}&locale=${locale}&fallback-locale=none`)
  return ((await res.json()) as { docs: Doc[] }).docs[0]
}

const latestDraft = async (id: string, locale = 'fr'): Promise<Doc> =>
  (await app.payload.findByID({
    collection: 'pages',
    id,
    draft: true,
    locale: locale as 'fr',
    fallbackLocale: false,
  })) as Doc

async function expectPublishedUntouchedAndDraftKept(id: string): Promise<void> {
  const live = await publicView(id)
  expect(live, 'the page is no longer public').toBeDefined()
  expect(live!.body).toBe('Texte publié')
  expect((await latestDraft(id)).body).toBe('BROUILLON NON RELU')
}

/** Route the browser's relative fetches into the real router, as `token`. */
function browserAs(token: string, stubs: Record<string, unknown> = {}): void {
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    const stub = Object.entries(stubs).find(([path]) => String(url).startsWith(path))
    if (stub) return Promise.resolve(Response.json(stub[1]))
    return app.request(String(url), { ...init, token })
  })
}

const post = (path: string, body: unknown, token = admin) =>
  app.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    token,
  })

/** Open the dashboard with an audit already computed. */
async function openDashboard(id: string): Promise<void> {
  await waitFor(
    async () => {
      const res = await app.request('/api/seo-plugin/audit', { token: admin })
      const data = (await res.json()) as { results?: Array<{ id: string | number }> }
      const listed = data.results?.some((r) => String(r.id) === id)
      // A build started by an earlier test may have cached a list without this page.
      if (res.status === 200 && !listed) seoCache.invalidate()
      expect(listed).toBe(true)
    },
    { timeout: 20_000, interval: 200 },
  )
  browserAs(admin)
  render(React.createElement(SeoView))
  const search = await screen.findByPlaceholderText(/Rechercher/i, undefined, { timeout: 10_000 })
  fireEvent.change(search, { target: { value: `page-${counter}` } })
}

// ---------------------------------------------------------------------------
// The five actions
// ---------------------------------------------------------------------------

describe('published page with a pending draft', { timeout: 60_000 }, () => {
  it('bulk apply of reviewed corrections', async () => {
    const id = await publishedWithDraft()

    const res = await post('/api/seo-plugin/ai-optimize-bulk', {
      apply: true,
      corrections: [{ collection: 'pages', id, metaTitle: 'Titre corrigé' }],
    })

    expect(((await res.json()) as { applied: number }).applied).toBe(1)
    await expectPublishedUntouchedAndDraftKept(id)
    expect((await latestDraft(id)).meta.title).toBe('Titre corrigé')
  })

  it('bulk optimize and apply in one call', async () => {
    const id = await publishedWithDraft()

    const res = await post('/api/seo-plugin/ai-optimize-bulk', { apply: true, ids: [`pages::${id}`] })

    expect(((await res.json()) as { applied: number }).applied).toBe(1)
    await expectPublishedUntouchedAndDraftKept(id)
  })

  it('inline meta edit from the dashboard', async () => {
    const id = await publishedWithDraft()
    await openDashboard(id)

    fireEvent.click(await screen.findByText(`Page ${counter}`))
    fireEvent.change(screen.getByLabelText(/meta title/i), { target: { value: 'Titre édité en ligne' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sauvegarder' }))

    await waitFor(async () => expect((await latestDraft(id)).meta.title).toBe('Titre édité en ligne'), {
      timeout: 10_000,
    })
    await expectPublishedUntouchedAndDraftKept(id)
    expect(await screen.findByText(/dans le brouillon/i, undefined, { timeout: 15_000 })).toBeTruthy()
  }, 60_000)

  it('an inline title edit keeps the description of the draft', async () => {
    const id = await publishedWithDraft()
    await app.payload.update({
      collection: 'pages',
      id,
      locale: 'fr',
      draft: true,
      data: { meta: { description: 'Description du brouillon' } },
    })
    await openDashboard(id)

    fireEvent.click(await screen.findByText(`Page ${counter}`))
    fireEvent.change(screen.getByLabelText(/meta title/i), { target: { value: 'Titre seul' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sauvegarder' }))

    await waitFor(async () => expect((await latestDraft(id)).meta.title).toBe('Titre seul'), { timeout: 10_000 })
    expect((await latestDraft(id)).meta.description).toBe('Description du brouillon')
  })

  it('bulk optimize scans the draft, and keeps the keyword set there', async () => {
    const id = await publishedWithDraft()
    await app.payload.update({
      collection: 'pages',
      id,
      locale: 'fr',
      draft: true,
      data: { focusKeyword: 'mot du brouillon' },
    })

    const res = await post('/api/seo-plugin/ai-optimize-bulk', { apply: true, ids: [`pages::${id}`] })

    const rows = ((await res.json()) as { results: Array<{ before: { focusKeyword: string }; savedAsDraft: boolean }> })
      .results
    expect(rows[0]!.before.focusKeyword).toBe('mot du brouillon')
    expect(rows[0]!.savedAsDraft).toBe(true)
    expect((await latestDraft(id)).focusKeyword).toBe('mot du brouillon')
  })

  it('a refused cornerstone or "mark reviewed" is shown, not swallowed', async () => {
    const id = await publishedWithDraft()
    const pages = app.payload.collections.pages!.config
    const update = pages.access.update
    pages.access.update = () => false
    try {
      await openDashboard(id)
      await screen.findByText(`Page ${counter}`)
      fireEvent.click(screen.getByRole('checkbox', { name: new RegExp(`Page ${counter}`) }))
      fireEvent.click(screen.getByRole('button', { name: 'Marquer pilier' }))
      expect((await screen.findByRole('alert', undefined, { timeout: 15_000 })).textContent).toContain(`pages/${id}`)
      cleanup()

      browserAs(editor)
      render(
        React.createElement(ContentDecaySection, {
          items: [{ collection: 'pages', id, title: 'Page', slug: 'page', updatedAt: '2020-01-01T00:00:00Z' } as never],
        }),
      )
      fireEvent.click(screen.getAllByRole('button')[0]!)
      fireEvent.click(await screen.findByRole('button', { name: 'Marquer révisé' }))
      expect(await screen.findByRole('alert')).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Marquer révisé' })).toBeTruthy()
    } finally {
      pages.access.update = update
    }
  })

  it('bulk cornerstone from the dashboard', async () => {
    const id = await publishedWithDraft()
    await openDashboard(id)

    await screen.findByText(`Page ${counter}`)
    fireEvent.click(screen.getByRole('checkbox', { name: new RegExp(`Page ${counter}`) }))
    fireEvent.click(screen.getByRole('button', { name: 'Marquer pilier' }))

    await waitFor(async () => expect((await latestDraft(id)).isCornerstone).toBe(true), { timeout: 10_000 })
    await expectPublishedUntouchedAndDraftKept(id)
    expect(await screen.findByText(/dans le brouillon/i, undefined, { timeout: 15_000 })).toBeTruthy()
  }, 60_000)

  it('"mark reviewed" by an editor', async () => {
    const id = await publishedWithDraft()
    browserAs(editor)
    render(
      React.createElement(ContentDecaySection, {
        items: [{ collection: 'pages', id, title: 'Page', slug: 'page', updatedAt: '2020-01-01T00:00:00Z' } as never],
      }),
    )

    fireEvent.click(screen.getAllByRole('button')[0]!)
    fireEvent.click(await screen.findByRole('button', { name: 'Marquer révisé' }))

    await waitFor(async () => expect((await latestDraft(id)).contentLastReviewed).toBeTruthy(), { timeout: 10_000 })
    await expectPublishedUntouchedAndDraftKept(id)
    expect(await screen.findByText(/dans le brouillon/i, undefined, { timeout: 15_000 })).toBeTruthy()
  })

  it('applying a CTR suggestion', async () => {
    const id = await publishedWithDraft()
    browserAs(admin, {
      // Google Search Console is the only thing stubbed.
      '/api/seo-plugin/ctr-opportunities': {
        opportunities: [
          {
            url: 'https://example.test/page',
            impressions: 100,
            clicks: 1,
            ctr: 0.01,
            position: 3,
            expectedCtr: 0.1,
            potentialClicks: 9,
            doc: { collection: 'pages', id },
          },
        ],
      },
    })
    render(React.createElement(CtrOpportunitiesPanel, { locale: 'fr' }))

    fireEvent.click(await screen.findByRole('button', { name: /Optimiser/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Appliquer' }, { timeout: 10_000 }))

    expect(await screen.findByText(/dans le brouillon/i, undefined, { timeout: 10_000 })).toBeTruthy()
    await expectPublishedUntouchedAndDraftKept(id)
  })
})

// ---------------------------------------------------------------------------
// Only the provided fields, in the requested locale
// ---------------------------------------------------------------------------

describe('a published page without a draft', () => {
  const published = async (): Promise<string> => {
    counter += 1
    const doc = await app.payload.create({
      collection: 'pages',
      locale: 'fr',
      data: {
        title: `Page ${counter}`,
        slug: `page-${counter}`,
        meta: { title: 'Titre FR', description: 'Description FR' },
        _status: 'published',
      },
    })
    await app.payload.update({
      collection: 'pages',
      id: doc.id,
      locale: 'en',
      data: { meta: { title: 'EN title', description: 'EN description' } },
    })
    return String(doc.id)
  }

  it('a title-only correction keeps the description, and goes live', async () => {
    const id = await published()

    await post('/api/seo-plugin/ai-optimize-bulk', {
      apply: true,
      corrections: [{ collection: 'pages', id, metaTitle: 'Nouveau titre' }],
    })

    expect((await publicView(id))!.meta).toMatchObject({ title: 'Nouveau titre', description: 'Description FR' })
  })

  it('?locale=en writes English and leaves French alone', async () => {
    const id = await published()

    await post('/api/seo-plugin/ai-optimize-bulk?locale=en', {
      apply: true,
      corrections: [{ collection: 'pages', id, metaTitle: 'Reviewed English proposal' }],
    })

    expect((await publicView(id, 'fr'))!.meta).toMatchObject({ title: 'Titre FR', description: 'Description FR' })
    expect((await publicView(id, 'en'))!.meta).toMatchObject({
      title: 'Reviewed English proposal',
      description: 'EN description',
    })
  })
})

describe('a CTR suggestion the server refuses', () => {
  it.each([403, 400])('shows the error, never "applied" (HTTP %i)', async (status) => {
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      if (String(url).startsWith('/api/seo-plugin/ctr-opportunities')) {
        return Promise.resolve(
          Response.json({
            opportunities: [
              {
                url: 'https://example.test/page',
                impressions: 100,
                clicks: 1,
                ctr: 0.01,
                position: 3,
                expectedCtr: 0.1,
                potentialClicks: 9,
                doc: { collection: 'pages', id: '1' },
              },
            ],
          }),
        )
      }
      if (String(url).startsWith('/api/seo-plugin/ai-optimize')) {
        return Promise.resolve(
          Response.json({ suggestions: { metaTitle: 'T', metaDescription: 'D', focusKeyword: '' }, current: {} }),
        )
      }
      expect(init?.method).toBe('PATCH')
      return Promise.resolve(Response.json({ errors: [{ message: `refused-${status}` }] }, { status }))
    })
    render(React.createElement(CtrOpportunitiesPanel, { locale: 'fr' }))

    fireEvent.click(await screen.findByRole('button', { name: /Optimiser/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Appliquer' }))

    expect(await screen.findByText(new RegExp(`refused-${status}`))).toBeTruthy()
    expect(screen.queryByText(/Appliqué/)).toBeNull()
  })
})

describe('alt text on a media collection with drafts', () => {
  it('does not push a pending draft online, and writes the requested locale', async () => {
    const media = await app.payload.create({
      collection: 'media',
      locale: 'fr',
      data: { alt: 'alt publié', _status: 'published' },
    })
    await app.payload.update({ collection: 'media', id: media.id, locale: 'fr', draft: true, data: { alt: 'brouillon' } })

    const res = await post('/api/seo-plugin/ai-alt-text?locale=en', { id: media.id, apply: true, altText: 'english alt' })

    expect(res.status).toBe(200)
    const live = await app.payload.findByID({ collection: 'media', id: media.id, locale: 'fr' })
    expect(live).toMatchObject({ alt: 'alt publié', _status: 'published' })
    const draftFr = await app.payload.findByID({ collection: 'media', id: media.id, locale: 'fr', draft: true })
    const draftEn = await app.payload.findByID({ collection: 'media', id: media.id, locale: 'en', draft: true })
    expect(draftFr.alt).toBe('brouillon')
    expect(draftEn.alt).toBe('english alt')
  })
})

describe('apply-fields keeps the guards of a REST update', () => {
  const patch = (body: unknown, token?: string) =>
    app.request('/api/seo-plugin/apply-fields', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      token,
    })

  it('refuses an anonymous caller and a collection the plugin does not manage', async () => {
    const body = { collection: 'pages', id: '1', data: { isCornerstone: true } }
    expect((await patch(body)).status).toBe(401)
    expect((await patch({ ...body, collection: 'users' }, admin)).status).toBe(403)
  })

  it('writes only the SEO fields', async () => {
    const id = await publishedWithDraft()

    const res = await patch({ collection: 'pages', id, data: { body: 'injected', _status: 'published' } }, admin)

    expect(res.status).toBe(400)
    await expectPublishedUntouchedAndDraftKept(id)
  })

  it("runs the caller's access control and passes Payload's status on", async () => {
    const id = await publishedWithDraft()
    const pages = app.payload.collections.pages!.config
    const update = pages.access.update
    pages.access.update = ({ req }) => (req.user as { role?: string } | null)?.role === 'admin'
    try {
      const res = await patch({ collection: 'pages', id, data: { isCornerstone: true } }, editor)
      expect(res.status).toBe(403)
      expect(((await res.json()) as { error: string }).error).toBeTruthy()
      expect((await latestDraft(id)).isCornerstone).toBeFalsy()
    } finally {
      pages.access.update = update
    }
  })

  it('logs and reports an unexpected failure', async () => {
    const id = await publishedWithDraft()
    const logged = vi.spyOn(app.payload.logger, 'error')
    const failing = vi.spyOn(app.payload, 'update').mockRejectedValueOnce(new Error('disk full'))

    const res = await patch({ collection: 'pages', id, data: { isCornerstone: true } }, admin)

    expect(res.status).toBe(500)
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('disk full'))
    failing.mockRestore()
    logged.mockRestore()
  })
})
