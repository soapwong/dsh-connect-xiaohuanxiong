/**
 * Per-account model health probe & upstream failure outcome classifier.
 */

import { type FetchLike, XIAOHUANXIONG_DEFAULT_ORIGIN } from './auth.ts'
import { FALLBACK_XIAOHUANXIONG_MODELS } from './catalog.ts'
import type {
  XiaohuanxiongPoolProbeView,
  XiaohuanxiongProbeOutcome,
  XiaohuanxiongRateLimitScope,
} from './status-paths.ts'
import { redactSecrets, type XiaohuanxiongCredential } from './store.ts'
import { measureTps } from './tps.ts'
import {
  buildUpstreamHeaders,
  classifyUpstreamFailure,
  parseUpstreamRetryAfterMs,
  XIAOHUANXIONG_LLM_V2_PATH,
} from './upstream.ts'

export const TRANSPORT_COOLDOWN_MS = 60_000
export const RATE_LIMIT_DEFAULT_COOLDOWN_MS = 90_000
export const RATE_LIMIT_BACKOFF_LADDER_MS = [90_000, 180_000, 360_000, 600_000] as const
export const RATE_LIMIT_JITTER_RATIO = 0.15
export const OUT_OF_CREDIT_COOLDOWN_MS = 10 * 60_000
export const AUTH_COOLDOWN_MS = 30 * 60_000
export const MODEL_UNAVAILABLE_COOLDOWN_MS = 5 * 60_000

export function cooldownMsForOutcome(outcome: XiaohuanxiongProbeOutcome): number {
  switch (outcome) {
    case 'ok':
      return 0
    case 'rate-limited':
      return RATE_LIMIT_DEFAULT_COOLDOWN_MS
    case 'out-of-credit':
      return OUT_OF_CREDIT_COOLDOWN_MS
    case 'auth-failed':
      return AUTH_COOLDOWN_MS
    case 'model-unavailable':
      return MODEL_UNAVAILABLE_COOLDOWN_MS
    case 'transport-error':
      return TRANSPORT_COOLDOWN_MS
  }
}

export function outcomeOfFailure(input: {
  status: number
  bizCode?: number | undefined
  code?: string | undefined
  message: string
  retryAfterMs?: number | undefined
  nowMs?: number | undefined
  prevProbe?: XiaohuanxiongPoolProbeView | undefined
  rateLimitScope?: XiaohuanxiongRateLimitScope | undefined
  progressiveBackoff?: boolean | undefined
  jitterRandom?: (() => number) | undefined
}): {
  outcome?: XiaohuanxiongProbeOutcome
  retryAtMs?: number
  message: string
  consecutiveRateLimits?: number
  rateLimitScope?: XiaohuanxiongRateLimitScope
} {
  const nowMs = input.nowMs ?? Date.now()
  const fakeBody: Record<string, unknown> = {
    message: input.message,
    ...(input.bizCode === undefined ? {} : { code: input.bizCode }),
    ...(input.code === undefined ? {} : { error: { code: input.code, message: input.message } }),
  }
  const classified = classifyUpstreamFailure(input.status, fakeBody, input.message, undefined, input.retryAfterMs)

  // Never poison account pool health on caller-side context overflow or non-model 4xx client errors.
  if (classified.kind === 'context_length') {
    return {
      message: redactSecrets(classified.message),
    }
  }
  if (
    classified.kind === 'invalid_request' &&
    !/model|not found|unsupported|unavailable/iu.test(classified.message)
  ) {
    return {
      message: redactSecrets(classified.message),
    }
  }

  let outcome: XiaohuanxiongProbeOutcome
  if (classified.kind === 'auth') {
    outcome = 'auth-failed'
  } else if (classified.kind === 'quota') {
    outcome = 'out-of-credit'
  } else if (classified.kind === 'rate_limit') {
    outcome = 'rate-limited'
  } else if (
    classified.kind === 'invalid_request' &&
    /model|not found|unsupported|unavailable/iu.test(classified.message)
  ) {
    outcome = 'model-unavailable'
  } else {
    outcome = 'transport-error'
  }

  let consecutiveRateLimits: number | undefined
  let rateLimitScope: XiaohuanxiongRateLimitScope | undefined
  let baseDelayMs = cooldownMsForOutcome(outcome)

  if (outcome === 'rate-limited') {
    const prevCount =
      input.prevProbe?.outcome === 'rate-limited'
        ? Math.max(1, input.prevProbe.consecutiveRateLimits ?? 1)
        : 0
    consecutiveRateLimits = prevCount + 1
    rateLimitScope = input.rateLimitScope ?? classified.rateLimitScope ?? 'account'

    if (input.progressiveBackoff === true) {
      const idx = Math.min(consecutiveRateLimits - 1, RATE_LIMIT_BACKOFF_LADDER_MS.length - 1)
      const ladderMs = RATE_LIMIT_BACKOFF_LADDER_MS[idx]!
      const rand = input.jitterRandom ? input.jitterRandom() : Math.random()
      const factor = 1 - RATE_LIMIT_JITTER_RATIO + 2 * RATE_LIMIT_JITTER_RATIO * rand
      baseDelayMs = Math.round(ladderMs * factor)
    } else {
      baseDelayMs = RATE_LIMIT_DEFAULT_COOLDOWN_MS
    }
  }

  const delayMs =
    input.retryAfterMs !== undefined && Number.isFinite(input.retryAfterMs) && input.retryAfterMs > 0
      ? input.retryAfterMs
      : baseDelayMs

  return {
    outcome,
    ...(delayMs > 0 ? { retryAtMs: nowMs + delayMs } : {}),
    message: redactSecrets(classified.message),
    ...(consecutiveRateLimits === undefined ? {} : { consecutiveRateLimits }),
    ...(rateLimitScope === undefined ? {} : { rateLimitScope }),
  }
}

export async function probeModelForAccount(
  cred: XiaohuanxiongCredential,
  modelId: string,
  options: {
    origin?: string | undefined
    fetcher?: FetchLike | undefined
    timeoutMs?: number | undefined
    signal?: AbortSignal | undefined
    canDisableThinking?: boolean | undefined
  } = {},
): Promise<XiaohuanxiongPoolProbeView> {
  const fetcher = options.fetcher ?? globalThis.fetch
  const origin = (options.origin?.trim() || XIAOHUANXIONG_DEFAULT_ORIGIN).replace(/\/+$/u, '')
  const canDisable =
    options.canDisableThinking ??
    FALLBACK_XIAOHUANXIONG_MODELS.find(m => m.id === modelId)?.thinking.canDisable ??
    true
  const startedAtMs = Date.now()

  try {
    const res = await fetcher(`${origin}${XIAOHUANXIONG_LLM_V2_PATH}/chat/completions`, {
      method: 'POST',
      headers: buildUpstreamHeaders(cred),
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 16,
        stream: true,
        stream_options: { include_usage: true },
        raccoon_thinking_level: canDisable ? 'off' : 'level_1',
      }),
      signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 20_000),
    })

    const contentType = res.headers.get('content-type') ?? ''
    if (!res.ok || contentType.includes('application/json')) {
      const bodyText = await res.text()
      let parsed: Record<string, unknown> | undefined
      try {
        parsed = JSON.parse(bodyText) as Record<string, unknown>
      } catch {
        parsed = undefined
      }
      const bizCode = typeof parsed?.['code'] === 'number' ? parsed['code'] : undefined
      const errObj =
        typeof parsed?.['error'] === 'object' && parsed['error'] !== null
          ? (parsed['error'] as Record<string, unknown>)
          : undefined
      const errCode = typeof errObj?.['code'] === 'string' ? errObj['code'] : undefined
      const message =
        (typeof errObj?.['message'] === 'string' && errObj['message']) ||
        (typeof parsed?.['message'] === 'string' && parsed['message']) ||
        bodyText ||
        `HTTP ${res.status}`

      const retryAfterMs = parseUpstreamRetryAfterMs(res.headers, parsed, bodyText)

      if (res.ok && bizCode === 0) {
        return {
          outcome: 'ok',
          atMs: Date.now(),
          source: 'test-batch',
          modelId,
          latencyMs: Date.now() - startedAtMs,
        }
      }

      const failed = outcomeOfFailure({
        status: res.ok ? 400 : res.status,
        bizCode,
        code: errCode,
        message,
        retryAfterMs,
      })
      return {
        outcome: failed.outcome ?? 'transport-error',
        atMs: Date.now(),
        source: 'test-batch',
        modelId,
        latencyMs: Date.now() - startedAtMs,
        ...(failed.retryAtMs === undefined ? {} : { retryAtMs: failed.retryAtMs }),
        ...(failed.consecutiveRateLimits === undefined
          ? {}
          : { consecutiveRateLimits: failed.consecutiveRateLimits }),
        ...(failed.rateLimitScope === undefined ? {} : { rateLimitScope: failed.rateLimitScope }),
        message: failed.message,
      }
    }

    const raw = await res.text()
    const finishedAtMs = Date.now()
    let outputTokens = 0
    for (const line of raw.split(/\r?\n/u)) {
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (payload === '' || payload === '[DONE]') continue
      try {
        const frame = JSON.parse(payload) as Record<string, unknown>
        const usage =
          typeof frame['usage'] === 'object' && frame['usage'] !== null
            ? (frame['usage'] as Record<string, unknown>)
            : undefined
        if (typeof usage?.['completion_tokens'] === 'number') {
          outputTokens = usage['completion_tokens']
        }
      } catch {
        // ignore partial SSE line
      }
    }

    const tps = measureTps({
      outputTokens: outputTokens > 0 ? outputTokens : 1,
      startedAtMs,
      finishedAtMs,
    })

    return {
      outcome: 'ok',
      atMs: finishedAtMs,
      source: 'test-batch',
      modelId,
      latencyMs: finishedAtMs - startedAtMs,
      ...(tps === undefined ? {} : { tps }),
    }
  } catch (error: unknown) {
    const failed = outcomeOfFailure({
      status: 502,
      message: error instanceof Error ? error.message : String(error),
    })
    return {
      outcome: failed.outcome ?? 'transport-error',
      atMs: Date.now(),
      source: 'test-batch',
      modelId,
      latencyMs: Date.now() - startedAtMs,
      ...(failed.retryAtMs === undefined ? {} : { retryAtMs: failed.retryAtMs }),
      message: failed.message,
    }
  }
}
