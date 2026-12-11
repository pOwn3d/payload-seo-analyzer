/**
 * Automatic redirects follow what the PUBLIC site serves: created after a
 * publication succeeded, with the collection's route, without loop or chain.
 * Real Payload + SQLite, real REST router.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CollectionConfig } from 'payload'
import { seoAnalyzerPlugin } from '../plugin.js'
import { createRealPayload, type RealPayload } from './support/realPayload.js'

const fields: CollectionConfig['fields'] = [
  { name: 'title', type: 'text', required: true },
  { name: 'slug', type: 'text', unique: true },
]

let app: RealPayload
let token: string

beforeAll(async () => {
  app = await createRealPayload({
    admin: { user: 'users' },
    collections: [
      { slug: 'users', auth: true, fields: [] },
      { slug: 'pages', versions: { drafts: { autosave: true } }, fields },
      { slug: 'posts', versions: { drafts: true }, fields },
      { slug: 'notes', fields },
      { slug: 'media', fields: [] },
    ],
    plugins: [
      seoAnalyzerPlugin({
        collections: ['pages', 'posts', 'notes'],
        collectionRoutes: { notes: 'blog' },
        features: { warmCache: false },
      }),
    ],
  })
  token = await app.login('users', { email: 'admin@example.test' })
}, 120_000)

afterAll(async () => {
  await app?.destroy()
})

beforeEach(async () => {
  for (const collection of ['seo-redirects', 'pages', 'posts', 'notes']) {
    await app.payload.delete({ collection, where: { id: { exists: true } } })
  }
})

const rules = async (): Promise<string[]> => {
  const { docs } = await app.payload.find({ collection: 'seo-redirects', limit: 100 })
  return docs.map((d) => `${d.from} -> ${d.to}`).sort()
}

const create = async (collection: string, slug: string, status = 'published'): Promise<string> => {
  const res = await app.request(`/api/${collection}${status === 'draft' ? '?draft=true' : ''}`, {
    method: 'POST',
    token,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: slug, slug, _status: status }),
  })
  expect(res.status).toBe(201)
  return String(((await res.json()) as { doc: { id: number } }).doc.id)
}

const save = (collection: string, id: string, data: Record<string, unknown>, query = '') =>
  app.request(`/api/${collection}/${id}${query}`, {
    method: 'PATCH',
    token,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })

const publish = async (collection: string, id: string, data: Record<string, unknown>) => {
  const res = await save(collection, id, { ...data, _status: 'published' })
  expect(res.status).toBe(200)
}

describe('nothing is created while the public URL has not changed', () => {
  it('a draft save', async () => {
    const id = await create('pages', 'live')

    expect((await save('pages', id, { slug: 'wip' }, '?draft=true')).status).toBe(200)

    expect(await rules()).toEqual([])
  })

  it('autosaves while the slug is being typed — then one rule, from the published URL', async () => {
    const id = await create('pages', 'tarifs')
    for (const slug of ['tarifs-', 'tarifs-2', 'tarifs-20', 'tarifs-2026']) {
      expect((await save('pages', id, { slug }, '?draft=true&autosave=true')).status).toBe(200)
    }
    expect(await rules()).toEqual([])

    await publish('pages', id, { slug: 'tarifs-2026' })

    expect(await rules()).toEqual(['/tarifs -> /tarifs-2026'])
  })

  it.each([
    ['a required field left empty', { slug: 'never-saved', title: '' }],
    ['a slug already taken', { slug: 'taken' }],
  ])('a refused save (%s)', async (_label, data) => {
    await create('pages', 'taken')
    const id = await create('pages', 'keep')

    expect((await save('pages', id, { ...data, _status: 'published' })).status).toBe(400)

    expect(await rules()).toEqual([])
  })

  it('a page that was never online', async () => {
    const id = await create('pages', 'brouillon', 'draft')

    await publish('pages', id, { slug: 'definitif' })

    expect(await rules()).toEqual([])
  })
})

describe('a published rename', () => {
  it('uses the collection route', async () => {
    await publish('posts', await create('posts', 'ancien'), { slug: 'nouveau' })
    expect((await save('notes', await create('notes', 'x'), { slug: 'y' })).status).toBe(200)

    expect(await rules()).toEqual(['/blog/x -> /blog/y', '/posts/ancien -> /posts/nouveau'])
  })

  it('back to the old slug leaves no loop', async () => {
    const id = await create('pages', 'aaa')

    await publish('pages', id, { slug: 'bbb' })
    await publish('pages', id, { slug: 'aaa' })

    expect(await rules()).toEqual(['/bbb -> /aaa'])
  })

  it('twice leaves no chain', async () => {
    const id = await create('pages', 'a')

    await publish('pages', id, { slug: 'b' })
    await publish('pages', id, { slug: 'c' })

    expect(await rules()).toEqual(['/a -> /c', '/b -> /c'])
  })

  it('replaces the rule an old URL already had instead of adding a second one', async () => {
    await app.payload.create({ collection: 'seo-redirects', data: { from: '/old', to: '/elsewhere' } })

    await publish('pages', await create('pages', 'old'), { slug: 'new' })

    expect(await rules()).toEqual(['/old -> /new'])
  })

  it('of several pending drafts at once (bulk publish) redirects each of them', async () => {
    for (const slug of ['one', 'two']) {
      const id = await create('pages', slug)
      expect((await save('pages', id, { slug: `${slug}-new` }, '?draft=true')).status).toBe(200)
    }

    const res = await app.request('/api/pages?draft=true&where[id][exists]=true', {
      method: 'PATCH',
      token,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ _status: 'published' }),
    })
    expect(res.status).toBe(200)

    expect(await rules()).toEqual(['/one -> /one-new', '/two -> /two-new'])
  })

  it('through a version restore counts only when the version is published', async () => {
    const id = await create('pages', 'first')
    await publish('pages', id, { slug: 'second' })
    const { docs } = await app.payload.findVersions({
      collection: 'pages',
      where: { and: [{ parent: { equals: id } }, { 'version.slug': { equals: 'first' } }] },
    })

    const restore = async (query: string) => {
      const res = await app.request(`/api/pages/versions/${docs[0].id}${query}`, { method: 'POST', token })
      expect(res.status).toBe(200)
    }

    await restore('?draft=true')
    expect(await rules()).toEqual(['/first -> /second'])

    await restore('')
    expect(await rules()).toEqual(['/second -> /first'])
  })

  it('never redirects the home page away, and points to "/" when a page becomes it', async () => {
    const home = await create('pages', 'home')
    await publish('pages', home, { slug: 'ancienne-accueil' })
    expect(await rules()).toEqual([])

    await publish('pages', await create('pages', 'landing'), { slug: 'home' })

    expect(await rules()).toEqual(['/landing -> /'])
  })
})

describe('when the redirect cannot be written', () => {
  /** A host-provided redirects collection the hook cannot satisfy. */
  const broken = (transactions: boolean) =>
    createRealPayload(
      {
        admin: { user: 'users' },
        collections: [
          { slug: 'users', auth: true, fields: [] },
          { slug: 'pages', fields },
          { slug: 'media', fields: [] },
          {
            slug: 'seo-redirects',
            fields: [
              { name: 'from', type: 'text' },
              { name: 'to', type: 'text' },
              { name: 'owner', type: 'text', required: true },
            ],
          },
        ],
        plugins: [seoAnalyzerPlugin({ collections: ['pages'], features: { warmCache: false } })],
      },
      { transactions },
    )

  it('without transactions: the page is saved and the failure logged', async () => {
    const other = await broken(false)
    try {
      const doc = await other.payload.create({ collection: 'pages', data: { title: 't', slug: 'one' } })
      const error = vi.spyOn(other.payload.logger, 'error')

      await other.payload.update({ collection: 'pages', id: doc.id, data: { slug: 'two' } })

      expect((await other.payload.findByID({ collection: 'pages', id: doc.id })).slug).toBe('two')
      expect(error).toHaveBeenCalledWith(expect.stringContaining('Auto-redirect failed'))
    } finally {
      await other.destroy()
    }
  }, 120_000)

  it('inside a transaction: the save fails instead of being silently rolled back', async () => {
    const other = await broken(true)
    try {
      const doc = await other.payload.create({ collection: 'pages', data: { title: 't', slug: 'one' } })

      await expect(
        other.payload.update({ collection: 'pages', id: doc.id, data: { slug: 'two' } }),
      ).rejects.toThrow()

      expect((await other.payload.findByID({ collection: 'pages', id: doc.id })).slug).toBe('one')
    } finally {
      await other.destroy()
    }
  }, 120_000)
})
