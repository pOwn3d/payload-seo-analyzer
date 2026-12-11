/**
 * The four background jobs: each runs after boot then on its interval, and
 * stopping or restarting one leaves no timer behind.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const jobs = vi.hoisted(() => ({
  alerts: vi.fn(async () => ({ totalIssues: 0 })),
  rank: vi.fn(async () => ({ ok: false, reason: 'not_connected' })),
  retention: vi.fn(async () => ({ ran: false, results: [], totalDeleted: 0 })),
}))

vi.mock('../endpoints/alerts.js', () => ({
  getAlertConfig: () => ({ webhookUrl: 'https://hooks.example.test', emails: [] }),
  buildAlertDigest: jobs.alerts,
  deliverAlertDigest: async () => ({ sent: false }),
}))
vi.mock('../endpoints/rankTracking.js', () => ({ runRankSnapshot: jobs.rank }))
vi.mock('../retention.js', async (original) => ({
  ...(await original<typeof import('../retention.js')>()),
  purgeRetention: jobs.retention,
}))

import { startAlertsScheduler, stopAlertsScheduler } from '../alertsScheduler.js'
import { startRankTracker, stopRankTracker } from '../rankTracker.js'
import { startRetentionPurge, stopRetentionPurge } from '../retentionScheduler.js'
import { startCacheWarmUp, stopCacheWarmUp } from '../warmCache.js'

const warmUp = vi.fn(async () => ({ docs: [], totalPages: 1, hasNextPage: false }))
const payload = {
  find: warmUp,
  findGlobal: async () => ({}),
  findByID: async () => ({}),
  config: {},
  logger: { info: () => {}, warn: () => {}, error: () => {} },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
} as any

const HOUR = 60 * 60 * 1000

const SCHEDULERS = [
  { name: 'alerts', ran: jobs.alerts, start: () => startAlertsScheduler(payload), stop: stopAlertsScheduler, every: 24 * HOUR },
  { name: 'rank tracker', ran: jobs.rank, start: () => startRankTracker(payload, '/seo-plugin'), stop: stopRankTracker, every: 24 * HOUR },
  { name: 'retention', ran: jobs.retention, start: () => startRetentionPurge(payload, { 'seo-logs': 30 }), stop: stopRetentionPurge, every: 24 * HOUR },
  { name: 'cache warm-up', ran: warmUp, start: () => startCacheWarmUp(payload, '/seo-plugin', [], ['pages']), stop: stopCacheWarmUp, every: HOUR },
]

describe.each(SCHEDULERS)('$name scheduler', ({ ran, start, stop, every }) => {
  beforeEach(() => {
    vi.useFakeTimers()
    ran.mockClear()
  })
  afterEach(() => {
    stop()
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  /** How many times the job ran during the first interval after boot. */
  const runsOfOneStart = async () => {
    start()
    await vi.advanceTimersByTimeAsync(every - 1)
    const runs = ran.mock.calls.length
    stop()
    ran.mockClear()
    return runs
  }

  it('runs shortly after boot and again on its interval', async () => {
    start()
    await vi.advanceTimersByTimeAsync(every - 1)
    const first = ran.mock.calls.length
    expect(first).toBeGreaterThan(0)

    await vi.advanceTimersByTimeAsync(every)
    expect(ran.mock.calls.length).toBeGreaterThan(first)
  })

  it('does not run once stopped, not even the run planned after boot', async () => {
    start()
    stop()
    await vi.advanceTimersByTimeAsync(every * 2)
    expect(ran).not.toHaveBeenCalled()
  })

  it('started twice, runs as often as started once', async () => {
    const once = await runsOfOneStart()

    start()
    start()
    await vi.advanceTimersByTimeAsync(every - 1)

    expect(ran.mock.calls.length).toBe(once)
  })
})
