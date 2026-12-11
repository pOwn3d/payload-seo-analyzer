// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import React from 'react'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'

let fields: Record<string, { value: unknown }> = {}
let documentInfo: Record<string, unknown> = { collectionSlug: 'pages' }
const clientConfig = { config: { admin: { custom: { seoAnalyzer: { apiPath: '/api/seo-plugin' } } } } }

vi.mock('@payloadcms/ui', () => ({
  useAllFormFields: () => [fields, () => {}],
  useFormFields: (select: (state: [typeof fields]) => unknown) => select([fields]),
  useField: ({ path }: { path: string }) => ({ value: fields[path]?.value ?? '', setValue: () => {} }),
  useDocumentInfo: () => documentInfo,
  useConfig: () => clientConfig,
  useLocale: () => ({}),
  useTranslation: () => ({ i18n: { language: 'en' } }),
}))

import SeoAnalyzer from '../components/SeoAnalyzer.js'
import { MetaTitleField } from '../components/MetaTitleField.js'
// The component client.ts exports under the name metaFields() registers.
import { SerpPreviewField } from '../components/SerpPreviewField.js'
import { analyzeSeo } from '../index.js'
import type { SeoConfig } from '../types.js'

function serveConfig(config: SeoConfig, previewUrl = '') {
  const fetchMock = vi.fn(async (url: string) =>
    String(url).includes('/analysis-config')
      ? new Response(JSON.stringify({ config, previewUrl }))
      : new Response('{}', { status: 404 }),
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  documentInfo = { collectionSlug: 'pages' }
})

const form = (values: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(values).map(([path, value]) => [path, { value }]))

describe('the editor scores with the configuration of the server', () => {
  const values = { 'meta.title': 'A short title', slug: 'about' }

  it('leaves out a disabled rule group and applies the thresholds', async () => {
    fields = form(values)
    const config: SeoConfig = { disabledRules: ['title', 'social'], thresholds: { slugMaxLength: 3 } }
    serveConfig(config)
    const expected = analyzeSeo(
      { metaTitle: 'A short title', slug: 'about', isPost: false, isCornerstone: false, isGlobal: false },
      { ...config, locale: 'fr' },
    ).score
    const unconfigured = analyzeSeo({ metaTitle: 'A short title', slug: 'about' }, { locale: 'fr' }).score
    expect(expected).not.toBe(unconfigured)

    const { container } = render(<SeoAnalyzer />)
    await waitFor(() => expect(container.textContent).toContain(String(expected)))
    expect(screen.queryByText(/Meta title \(13/)).toBeNull()
  })

  it('judges the meta title counter with the configured limits', async () => {
    fields = form(values)
    serveConfig({ thresholds: { titleLengthMin: 5, titleLengthMax: 12 } })
    const { container } = render(<MetaTitleField path="meta.title" />)
    await waitFor(() => expect(container.textContent).toContain('13 / 12'))
  })
})

describe('search preview of the meta group', () => {
  it('shows the typed title and description under the configured domain', async () => {
    fields = form({
      'meta.title': 'Plumber in Brive',
      'meta.description': 'Call us today.',
      slug: 'plumbing',
    })
    documentInfo = { collectionSlug: 'posts' }
    serveConfig({}, 'https://www.acme.test')

    const { container } = render(<SerpPreviewField />)
    fireEvent.click(screen.getByRole('button', { expanded: false }))

    expect(screen.getByText('Plumber in Brive')).toBeTruthy()
    expect(screen.getByText('Call us today.')).toBeTruthy()
    await waitFor(() => expect(container.textContent).toContain('www.acme.test > posts > plumbing'))
    expect(container.textContent).not.toContain('example.com')
  })
})

describe('a cut-off AI answer in the editor', () => {
  it('says that the suggestions are not from the AI', async () => {
    // As in the admin: the id comes from the document context, not from a form field.
    documentInfo = { collectionSlug: 'pages', id: 1 }
    fields = form({ 'meta.title': 'A title', slug: 'about' })
    vi.stubGlobal('fetch', async (url: string) =>
      String(url).endsWith('/ai-optimize')
        ? Response.json({
            method: 'heuristic',
            aiFailure: 'truncated',
            current: { metaTitle: '', metaDescription: '', focusKeyword: '' },
            suggestions: { metaTitle: 'T', metaDescription: 'D', focusKeyword: '', rationale: [] },
          })
        : new Response('{}', { status: 404 }),
    )

    render(<SeoAnalyzer />)
    fireEvent.click(await screen.findByRole('button', { name: /Optimize with AI/ }))

    expect((await screen.findByRole('alert')).textContent).toMatch(/The AI answer was cut off/)
    expect(screen.queryByText(/API key not configured/)).toBeNull()
  })
})
