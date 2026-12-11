/**
 * An AI answer that is cut short, refused or unreadable is never written, and
 * the interface says so. Real Payload + SQLite and REST router; only the
 * Anthropic API is simulated, so nothing is billed.
 */
import { JSDOM } from 'jsdom'
import React from 'react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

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
const { CtrOpportunitiesPanel } = await import('../components/CtrOpportunitiesPanel.js')

type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

let app: RealPayload
let admin: string

// ---------------------------------------------------------------------------
// Simulated Anthropic API
// ---------------------------------------------------------------------------

interface ClaudeRequest {
  model: string
  max_tokens: number
}

/** What the simulated model answers to a request. */
let answer: (body: ClaudeRequest) => { status?: number; stop_reason?: string; content?: unknown[] }
let sent: ClaudeRequest[] = []

const SUGGESTIONS = JSON.stringify({
  metaTitle: 'Titre écrit par le modèle',
  metaDescription: 'Description écrite par le modèle.',
  focusKeyword: '',
  rationale: [],
})
const text = (value: string) => ({ type: 'text', text: value })
const truncated = (value = SUGGESTIONS) => () => ({ stop_reason: 'max_tokens', content: [text(value)] })

/** One `fetch` for the whole process: Anthropic is simulated, the rest is routed to Payload. */
function stubNetwork(): void {
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (String(url).startsWith('https://api.anthropic.com/')) {
      const body = JSON.parse(String(init?.body)) as ClaudeRequest
      sent.push(body)
      const { status = 200, ...payload } = answer(body)
      return Response.json(payload, { status })
    }
    if (String(url).startsWith('https://example.test/')) return new Response(new Uint8Array([1, 2, 3]))
    return app.request(String(url), { ...init, token: admin })
  })
}

beforeAll(async () => {
  app = await createRealPayload({
    admin: { user: 'users' },
    collections: [
      { slug: 'users', auth: true, fields: [{ name: 'role', type: 'select', options: ['admin'] }] },
      {
        slug: 'pages',
        fields: [
          { name: 'title', type: 'text' },
          { name: 'slug', type: 'text' },
          { name: 'body', type: 'textarea' },
          {
            name: 'meta',
            type: 'group',
            fields: [
              { name: 'title', type: 'text' },
              { name: 'description', type: 'text' },
            ],
          },
        ],
      },
      {
        slug: 'media',
        fields: [
          { name: 'alt', type: 'text' },
          { name: 'url', type: 'text' },
          { name: 'mimeType', type: 'text' },
        ],
      },
    ],
    plugins: [
      seoAnalyzerPlugin({
        collections: ['pages'],
        siteUrl: 'https://example.test',
        features: { warmCache: false, gscApi: true },
      }),
    ],
  })
  admin = await app.login('users', { email: 'admin@example.test', role: 'admin' })
}, 120_000)

afterAll(async () => {
  await app?.destroy()
})

beforeEach(() => {
  process.env.ANTHROPIC_API_KEY = 'test-key'
  process.env.SEO_AI_MODEL = ''
  sent = []
  answer = truncated()
  stubNetwork()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

let counter = 0
async function page(): Promise<string> {
  counter += 1
  const doc = await app.payload.create({
    collection: 'pages',
    data: {
      title: `Page ${counter}`,
      slug: `page-${counter}`,
      body: 'Un texte assez long pour que le générateur heuristique ait de quoi écrire une description.',
      meta: { title: 'Titre en place', description: 'Description en place' },
    },
  })
  return String(doc.id)
}

const read = async (collection: string, id: string): Promise<Doc> =>
  (await app.payload.findByID({ collection, id })) as Doc

const post = async (path: string, body: unknown) => {
  const res = await app.request(`/api/seo-plugin/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    token: admin,
  })
  return { status: res.status, body: (await res.json()) as Doc }
}

const IN_PLACE = { title: 'Titre en place', description: 'Description en place' }

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

describe('bulk optimization when the model fails', { timeout: 60_000 }, () => {
  it.each([
    ['truncated', truncated()],
    ['truncated', () => ({ stop_reason: 'model_context_window_exceeded', content: [text(SUGGESTIONS)] })],
    ['refusal', () => ({ stop_reason: 'refusal', content: [] })],
    ['invalid', () => ({ stop_reason: 'end_turn', content: [text('{"metaTitle": "cou')] })],
    ['error', () => ({ status: 400 })],
  ])('writes nothing and says why (%s)', async (reason, simulated) => {
    answer = simulated
    const id = await page()

    const { body } = await post('ai-optimize-bulk', { apply: true, ids: [`pages::${id}`] })

    expect((await read('pages', id)).meta).toMatchObject(IN_PLACE)
    expect(body).toMatchObject({ applied: 0, changedCount: 0, aiFailedCount: 1 })
    expect(body.results[0]).toMatchObject({ aiFailure: reason, applied: false, changed: false })
    // A preview must not hand out values that the apply step would then write.
    expect(body.results[0].after).toEqual(body.results[0].before)
  })

  it('still applies a complete answer', async () => {
    answer = () => ({ stop_reason: 'end_turn', content: [text(SUGGESTIONS)] })
    const id = await page()

    const { body } = await post('ai-optimize-bulk', { apply: true, ids: [`pages::${id}`] })

    expect(body).toMatchObject({ applied: 1, aiFailedCount: 0 })
    expect((await read('pages', id)).meta.title).toBe('Titre écrit par le modèle')
  })

  it('leaves room for the reasoning of a model that thinks before answering', async () => {
    // Thinking is spent from `max_tokens`: here 3000 tokens before the first word.
    answer = ({ max_tokens }) =>
      max_tokens > 4000
        ? { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, text(SUGGESTIONS)] }
        : { stop_reason: 'max_tokens', content: [{ type: 'thinking', thinking: '' }] }
    const id = await page()

    const { body } = await post('ai-optimize-bulk', { ids: [`pages::${id}`] })

    expect(body.results[0]).toMatchObject({ method: 'ai', changed: true })
  })
})

describe('single-page endpoints when the model fails', { timeout: 60_000 }, () => {
  it('ai-optimize marks its heuristic suggestions as a fallback', async () => {
    const id = await page()

    const { body } = await post('ai-optimize', { collection: 'pages', id })

    expect(body).toMatchObject({ method: 'heuristic', aiFailure: 'truncated' })
    expect(JSON.stringify(body.suggestions)).not.toContain('écrit par le modèle')
  })

  it('ai-rewrite does not return a cut-off value', async () => {
    answer = truncated('Titre coupé au mili')
    const id = await page()

    const { body } = await post('ai-rewrite', { collection: 'pages', id, field: 'title' })

    expect(body).toMatchObject({ method: 'heuristic', aiFailure: 'truncated' })
    expect(body.value).not.toContain('coupé')
  })

  it('ai-rewrite reads the text block that follows the reasoning', async () => {
    answer = () => ({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, text('Titre du modèle')] })
    const id = await page()

    const { body } = await post('ai-rewrite', { collection: 'pages', id, field: 'title' })

    expect(body).toMatchObject({ method: 'ai', value: 'Titre du modèle' })
  })

  it('ai-rewrite runs the model of SEO_AI_MODEL', async () => {
    process.env.SEO_AI_MODEL = 'claude-opus-5-5'
    const id = await page()

    await post('ai-rewrite', { collection: 'pages', id, field: 'title' })

    expect(sent.map((r) => r.model)).toEqual(['claude-opus-5-5'])
  })

  it('ai-alt-text writes nothing from a cut-off answer', async () => {
    answer = truncated('Une photo montrant un')
    const media = await app.payload.create({
      collection: 'media',
      data: { alt: '', url: '/media/photo.jpg', mimeType: 'image/jpeg' },
    })

    const { status, body } = await post('ai-alt-text', { id: media.id, apply: true })

    expect(status).toBe(502)
    expect(body).toMatchObject({ code: 'truncated' })
    expect((await read('media', String(media.id))).alt).toBeFalsy()
  })

  it('ai-content-brief names a cut-off answer for what it is', async () => {
    const { status, body } = await post('ai-content-brief', { keyword: 'plombier' })

    expect(status).toBe(502)
    expect(body).toMatchObject({ code: 'truncated' })
    expect(body.error).toMatch(/cut off/i)
  })
})

// ---------------------------------------------------------------------------
// Interface
// ---------------------------------------------------------------------------

describe('the interface signals a failed AI answer', { timeout: 60_000 }, () => {
  it('bulk preview: names the pages left alone and offers nothing to apply', async () => {
    const id = await page()
    await waitFor(
      async () => {
        const res = await app.request('/api/seo-plugin/audit', { token: admin })
        const data = (await res.json()) as { results?: Array<{ id: string | number }> }
        expect(data.results?.some((r) => String(r.id) === id)).toBe(true)
      },
      { timeout: 20_000, interval: 200 },
    )
    render(React.createElement(SeoView))

    fireEvent.click(await screen.findByRole('button', { name: /Optimiser le site/ }, { timeout: 10_000 }))

    const warning = await screen.findByRole('alert', undefined, { timeout: 20_000 })
    expect(warning.textContent).toMatch(/réponse de l'IA coupée/i)
    expect(warning.textContent).toContain(`Page ${counter}`)
    expect(screen.getByRole('button', { name: 'Appliquer (0)' })).toHaveProperty('disabled', true)
  })

  it('CTR panel: says the suggestion is not from the AI', async () => {
    const id = await page()
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (String(url).startsWith('/api/seo-plugin/ctr-opportunities')) {
        return Response.json({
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
        })
      }
      if (String(url).startsWith('https://api.anthropic.com/')) {
        return Response.json({ stop_reason: 'max_tokens', content: [text(SUGGESTIONS)] })
      }
      return app.request(String(url), { ...init, token: admin })
    })
    render(React.createElement(CtrOpportunitiesPanel, { locale: 'fr' }))

    fireEvent.click(await screen.findByRole('button', { name: /Optimiser/ }))

    expect(await screen.findByText(/réponse de l'IA coupée/i)).toBeTruthy()
  })
})
