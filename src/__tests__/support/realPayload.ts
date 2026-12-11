/**
 * A real Payload instance on a throwaway SQLite file, driven through the real
 * REST router. For behaviour that only the database can prove (drafts, versions,
 * locales, access control).
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sqliteAdapter } from '@payloadcms/db-sqlite'
import { buildConfig, getPayload, handleEndpoints } from 'payload'
import type { Config, Payload, SanitizedConfig } from 'payload'

export interface RealPayload {
  payload: Payload
  config: SanitizedConfig
  /** Send a request to the REST router, as the browser would. */
  request: (path: string, init?: RequestInit & { token?: string }) => Promise<Response>
  /** Create a user and return its bearer token. */
  login: (collection: string, data: Record<string, unknown>) => Promise<string>
  destroy: () => Promise<void>
}

export async function createRealPayload(
  config: Partial<Config>,
  // The SQLite adapter runs without transactions unless asked for them.
  { transactions = false }: { transactions?: boolean } = {},
): Promise<RealPayload> {
  const dir = mkdtempSync(join(tmpdir(), 'seo-payload-'))
  // Every database is new: Drizzle must not skip the push because an earlier instance had the same schema.
  process.env.PAYLOAD_FORCE_DRIZZLE_PUSH = 'true'
  const sanitized = await buildConfig({
    secret: randomUUID(),
    db: sqliteAdapter({
      client: { url: `file:${join(dir, 'test.db')}` },
      push: true,
      ...(transactions && { transactionOptions: {} }),
    }),
    telemetry: false,
    typescript: { autoGenerate: false },
    ...config,
  } as Config)
  const payload = await getPayload({ config: sanitized, key: dir })

  const request: RealPayload['request'] = (path, init = {}) => {
    const { token, ...rest } = init
    const headers = new Headers(rest.headers)
    if (token) headers.set('Authorization', `JWT ${token}`)
    return handleEndpoints({
      config: sanitized,
      payloadInstanceCacheKey: dir,
      request: new Request(`http://localhost${path}`, { ...rest, headers }),
    })
  }

  const login: RealPayload['login'] = async (collection, data) => {
    const credentials = { email: String(data.email), password: randomUUID() }
    await payload.create({ collection, data: { ...data, ...credentials } })
    const { token } = await payload.login({ collection, data: credentials })
    return token as string
  }

  return {
    payload,
    config: sanitized,
    request,
    login,
    destroy: async () => {
      await payload.destroy()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
