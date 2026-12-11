import { describe, it, expect } from 'vitest'
import { analyzeSeo } from '../index.js'
import { buildSeoInputFromDoc } from '../endpoints/validate.js'
import { countKeywordOccurrences, keywordMatchesText, extractTextFromLexical } from '../helpers.js'
import type { SeoConfig, SeoInput } from '../types.js'

const text = (value: string, format = 0) => ({ type: 'text', text: value, format })
const paragraph = (...children: unknown[]) => ({ type: 'paragraph', children })
const lexical = (...children: unknown[]) => ({ root: { type: 'root', children } })
const words = (count: number) => Array.from({ length: count }, (_, i) => `mot${i}`).join(' ')

function check(input: SeoInput, config: SeoConfig, id: string) {
  return analyzeSeo(input, { locale: 'en', ...config }).checks.find((c) => c.id === id)
}

describe('custom thresholds are applied by the rules', () => {
  it('title length', () => {
    const input: SeoInput = { metaTitle: 'A'.repeat(45) }
    expect(check(input, {}, 'title-length')?.status).toBe('pass')
    const custom = check(input, { thresholds: { titleLengthMin: 50, titleLengthMax: 70 } }, 'title-length')
    expect(custom?.status).toBe('warning')
    expect(custom?.message).toContain('50')
    expect(custom?.message).toContain('70')
    expect(check(input, { thresholds: { titleLengthMax: 40 } }, 'title-length')?.status).toBe('warning')
  })

  it('meta description length, including on cornerstone content', () => {
    const input: SeoInput = { metaDescription: 'a'.repeat(100), isCornerstone: true }
    expect(check(input, {}, 'meta-desc-length')?.status).toBe('warning')
    const thresholds = { metaDescLengthMin: 80, metaDescLengthMax: 110 }
    expect(check(input, { thresholds }, 'meta-desc-length')?.status).toBe('pass')
    expect(check(input, { thresholds }, 'cornerstone-meta-description')?.status).toBe('pass')
  })

  it('minimum words, for pages and for posts', () => {
    const page: SeoInput = { slug: 'about', content: lexical(paragraph(text(words(150)))) }
    expect(check(page, {}, 'content-wordcount')?.status).toBe('warning')
    expect(check(page, { thresholds: { minWordsGeneric: 120 } }, 'content-wordcount')?.status).toBe('pass')

    const post: SeoInput = { ...page, isPost: true }
    const raised = check(post, { thresholds: { minWordsPost: 140 } }, 'content-wordcount')
    expect(raised?.status).toBe('pass')
    expect(check(post, {}, 'content-wordcount')?.message).toContain('800')

    // A minimum below the built-in "thin" floor is honoured too.
    const short: SeoInput = { slug: 'about', content: lexical(paragraph(text(words(60)))) }
    expect(check(short, { thresholds: { minWordsGeneric: 50 } }, 'content-wordcount')?.status).toBe('pass')
  })

  it('maximum keyword density', () => {
    const input: SeoInput = {
      focusKeyword: 'plombier',
      content: lexical(paragraph(text(`${words(96)} plombier plombier plombier plombier`))),
    }
    expect(check(input, {}, 'content-keyword-density')?.status).toBe('fail')
    expect(check(input, { thresholds: { keywordDensityMax: 6 } }, 'content-keyword-density')?.status).toBe('pass')
  })

  it('Flesch pass mark', () => {
    const input: SeoInput = { content: lexical(paragraph(text('The cat sat on the mat. '.repeat(20)))) }
    expect(check(input, {}, 'readability-flesch')?.status).toBe('pass')
    expect(check(input, { thresholds: { fleschScorePass: 200 } }, 'readability-flesch')?.status).not.toBe('pass')
  })

  it('slug length', () => {
    const input: SeoInput = { slug: 'a-rather-long-slug-for-this-page' }
    expect(check(input, {}, 'slug-length')?.status).toBe('pass')
    const custom = check(input, { thresholds: { slugMaxLength: 10 } }, 'slug-length')
    expect(custom?.status).toBe('warning')
    expect(custom?.message).toContain('10')
  })
})

describe('the content field is read for every collection', () => {
  it('counts the words of an "articles" document', () => {
    const doc = { slug: 'x', content: lexical(paragraph(text(words(400)))) }
    const analysis = analyzeSeo(buildSeoInputFromDoc(doc, 'articles'), { locale: 'en' })
    expect(analysis.checks.find((c) => c.id === 'content-wordcount')?.message).toContain('400')
  })
})

describe('images that were not populated are not judged', () => {
  const upload = (value: unknown) => ({ type: 'upload', relationTo: 'media', value })

  it('does not report an id-only image as missing its alt text', () => {
    const input: SeoInput = {
      content: lexical(upload(12)),
      blocks: [{ blockType: 'mediaBlock', media: 'abc' }],
    }
    expect(check(input, {}, 'images-alt')).toBeUndefined()
    expect(check(input, {}, 'images-present')?.status).toBe('pass')
  })

  it('still judges the populated ones, and only them', () => {
    const missing = check({ content: lexical(upload({ id: 1 }), upload(12)) }, {}, 'images-alt')
    expect(missing?.status).toBe('fail')
    const fine = check({ content: lexical(upload({ id: 1, alt: 'A red door' }), upload(12)) }, {}, 'images-alt')
    expect(fine?.status).toBe('pass')
  })
})

describe('keyword counting', () => {
  it('reads a word that is only partly formatted or linked as one word', () => {
    const tree = lexical(
      paragraph(text('Plom'), text('bier', 1), text(' à Brive, plom'), {
        type: 'link',
        fields: { url: '/x' },
        children: [text('bier')],
      }),
      paragraph(text('Suite')),
    )
    expect(extractTextFromLexical(tree).replace(/\s+/g, ' ')).toBe('Plombier à Brive, plombier Suite')
  })

  it('matches whole words, plural included', () => {
    expect(keywordMatchesText('art', 'carton de depart')).toBe(false)
    expect(countKeywordOccurrences('art', 'carton de depart', 3).exactCount).toBe(0)
    expect(keywordMatchesText('art', "l'art et les arts")).toBe(true)
    expect(countKeywordOccurrences('art', "l'art et les arts", 4).exactCount).toBe(2)
    expect(keywordMatchesText('next.js', 'agence next.js.')).toBe(true)
    // Scripts written without spaces have no word boundary to look for.
    expect(keywordMatchesText('東京', '東京都の案内')).toBe(true)
  })

  it('does not find a keyword inside another word of a slug or an alt text', () => {
    const input: SeoInput = { slug: 'carton-depart', focusKeyword: 'art' }
    expect(check(input, {}, 'slug-keyword')?.status).toBe('warning')
  })
})
