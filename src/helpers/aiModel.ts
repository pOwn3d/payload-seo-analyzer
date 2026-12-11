/**
 * The Claude calls of the AI endpoints: the model (also the one the health endpoint reports) and
 * the one way an answer is read, so no endpoint can mistake a failed answer for a result.
 * Sonnet 5.5 by default (quality/cost balance, vision-capable); SEO_AI_MODEL overrides it.
 */
import { fetchWithRetry } from './fetchWithRetry.js'

export const DEFAULT_AI_MODEL = 'claude-sonnet-5-5'

export function aiModel(): string {
  return process.env.SEO_AI_MODEL || DEFAULT_AI_MODEL
}

/**
 * Output ceiling of every call. Models that reason before answering spend it on the reasoning as
 * well, so it is far above the length of the answers; only generated tokens are billed.
 */
const MAX_OUTPUT_TOKENS = 16_000

/** Why there is no usable answer: cut off, declined, unreadable, or the API call failed. */
export type AiFailureReason = 'truncated' | 'refusal' | 'invalid' | 'error' | 'quota'

export class AiFailure extends Error {
  constructor(
    readonly reason: AiFailureReason,
    detail?: string,
  ) {
    super(detail || AI_FAILURE_MESSAGES[reason])
    this.name = 'AiFailure'
  }
}

export const AI_FAILURE_MESSAGES: Record<AiFailureReason, string> = {
  truncated: 'The model answer was cut off before the end.',
  refusal: 'The model declined to answer.',
  invalid: 'The model did not return a usable answer.',
  error: 'The AI request failed.',
  quota: 'The daily limit of AI requests is reached (SEO_AI_DAILY_LIMIT).',
}

export const aiFailureReason = (error: unknown): AiFailureReason =>
  error instanceof AiFailure ? error.reason : 'error'

const TRUNCATING_STOP_REASONS = new Set(['max_tokens', 'model_context_window_exceeded'])

const DEFAULT_DAILY_LIMIT = 500
let usage = { day: '', calls: 0 }

/** Count one model call against `SEO_AI_DAILY_LIMIT` (per server process, per UTC day). */
function takeFromDailyQuota(): void {
  const configured = Number(process.env.SEO_AI_DAILY_LIMIT || NaN)
  const limit = Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_DAILY_LIMIT
  const day = new Date().toISOString().slice(0, 10)
  if (usage.day !== day) usage = { day, calls: 0 }
  if (usage.calls >= limit) throw new AiFailure('quota')
  usage.calls++
}

/**
 * Send one message and return the answer text. Throws `AiFailure` rather than returning a partial
 * or empty answer. `thinking` and `effort` are not set: their accepted values depend on the model.
 */
export async function askClaude(opts: {
  apiKey: string
  model: string
  system: string
  content: string | Array<Record<string, unknown>>
}): Promise<string> {
  takeFromDailyQuota()
  const response = await fetchWithRetry('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': opts.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: opts.model,
      max_tokens: MAX_OUTPUT_TOKENS,
      system: opts.system,
      messages: [{ role: 'user', content: opts.content }],
    }),
  })

  if (!response.ok) {
    throw new AiFailure('error', `Claude API error ${response.status}: ${await response.text()}`)
  }

  const data = (await response.json()) as {
    stop_reason?: string
    content?: Array<{ type: string; text?: string }>
  }
  if (data.stop_reason === 'refusal') throw new AiFailure('refusal')
  if (data.stop_reason && TRUNCATING_STOP_REASONS.has(data.stop_reason)) throw new AiFailure('truncated')

  // The text block is not necessarily first: reasoning blocks come before it.
  const text = (data.content?.find((block) => block.type === 'text')?.text || '').trim()
  if (!text) throw new AiFailure('invalid')
  return text
}
