/**
 * SenseTime Xiaohuanxiong-backed web search provider for DSH's `ctx.web` seam.
 *
 * Calls the live-verified hosted MCP endpoint:
 *   POST https://xiaohuanxiong.com/api/web/mcp/web_search/v1/mcp
 * with lazy `initialize` session caching (`mcp-session-id`) and `tools/call`
 * (`web_search`).
 */

import type { XiaohuanxiongPoolStore } from './account-pool-store.ts'
import {
  AUTH_REJECT_CODES,
  buildClientMetadataHeaders,
  isXiaohuanxiongPoolRoutingError,
  XIAOHUANXIONG_DEFAULT_ORIGIN,
  type FetchLike,
} from './auth.ts'
import { outcomeOfFailure } from './probe.ts'
import { canonicalAccountId, redactSecrets, type XiaohuanxiongCredential } from './store.ts'
import { parseUpstreamRetryAfterMs, RATE_LIMIT_BIZ_CODE } from './upstream.ts'
import { XIAOHUANXIONG_CONNECT_VERSION } from './version.ts'

export const XIAOHUANXIONG_SEARCH_PROVIDER_ID = 'dsh-connect-xiaohuanxiong-search'
export const XIAOHUANXIONG_SEARCH_PROVIDER_TITLE = '商汤小浣熊联网搜索 (Xiaohuanxiong)'
export const XIAOHUANXIONG_MCP_SEARCH_PATH = '/api/web/mcp/web_search/v1/mcp'

const DEFAULT_MAX_RESULTS = 10
const DEFAULT_MAX_CONTENT_CHARS = 30_000

export interface WebSearchProviderLike {
  readonly id: string
  readonly title: string
  readonly description?: string
  available(): boolean
  search(request: WebSearchRequestLike, signal?: AbortSignal): Promise<WebSearchResultLike>
}

export interface WebSearchRequestLike {
  readonly query: string
  readonly maxResults?: number
  readonly llmProvider?: string
  readonly timeRange?: string
  readonly authLevel?: number
}

export interface WebSearchSourceLike {
  readonly url: string
  readonly title?: string
  readonly snippet?: string
  readonly publishedAt?: string
}

export interface WebSearchResultLike {
  readonly content?: string
  readonly sources: readonly WebSearchSourceLike[]
  readonly truncated: boolean
}

export interface XiaohuanxiongSearchDeps {
  resolveCredential(): Promise<XiaohuanxiongCredential>
  resolveCandidates?(): Promise<XiaohuanxiongCredential[]>
  refreshToken?(credential: XiaohuanxiongCredential): Promise<XiaohuanxiongCredential>
  poolStore?: XiaohuanxiongPoolStore
  rateLimitShield?: () => boolean
  isSignedIn?(): Promise<boolean> | boolean
  origin?: () => string | undefined
  fetcher?: FetchLike | undefined
  logger?: { warn(message: string): void }
}

export class XiaohuanxiongWebSearchError extends Error {
  readonly code: string
  readonly status?: number
  readonly bizCode?: number
  readonly retryAfterMs?: number

  constructor(
    message: string,
    code: string,
    status?: number,
    details?: { bizCode?: number; retryAfterMs?: number },
  ) {
    super(message)
    this.name = 'XiaohuanxiongWebSearchError'
    this.code = code
    if (status !== undefined) this.status = status
    if (details?.bizCode !== undefined) this.bizCode = details.bizCode
    if (details?.retryAfterMs !== undefined) this.retryAfterMs = details.retryAfterMs
  }
}

function mcpHeaders(cred: XiaohuanxiongCredential, sessionId?: string): Record<string, string> {
  return {
    Authorization: `Bearer ${cred.accessToken}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...buildClientMetadataHeaders(cred.officeIdentity),
    ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
  }
}

function parseJsonRpcEnvelope(text: string, contentType: string): Record<string, unknown> {
  if (contentType.includes('text/event-stream') || /^\s*event:\s*/mu.test(text) || /^\s*data:\s*/mu.test(text)) {
    const dataLines: string[] = []
    for (const line of text.split(/\r?\n/u)) {
      if (line.startsWith('data:')) {
        const payload = line.slice(5).trim()
        if (payload && payload !== '[DONE]') {
          dataLines.push(payload)
        }
      }
    }
    for (let i = dataLines.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(dataLines[i]!) as Record<string, unknown>
      } catch {
        // try earlier frame
      }
    }
    throw new XiaohuanxiongWebSearchError('Empty SSE payload from Xiaohuanxiong MCP search', 'INVALID_RESPONSE')
  }
  return JSON.parse(text) as Record<string, unknown>
}

export function parseMcpWebSearchResult(
  envelope: Record<string, unknown>,
  maxResults = DEFAULT_MAX_RESULTS,
  maxContentChars = DEFAULT_MAX_CONTENT_CHARS,
): WebSearchResultLike {
  if (typeof envelope['error'] === 'object' && envelope['error'] !== null) {
    const err = envelope['error'] as Record<string, unknown>
    throw new XiaohuanxiongWebSearchError(
      redactSecrets(err['message'] ?? 'MCP search error'),
      'MCP_ERROR',
    )
  }
  const result =
    typeof envelope['result'] === 'object' && envelope['result'] !== null
      ? (envelope['result'] as Record<string, unknown>)
      : undefined
  const contentBlocks = Array.isArray(result?.['content']) ? result['content'] : []
  let innerText = ''
  for (const block of contentBlocks) {
    if (typeof block === 'object' && block !== null && (block as Record<string, unknown>)['type'] === 'text') {
      const txt = (block as Record<string, unknown>)['text']
      if (typeof txt === 'string' && txt.trim() !== '') {
        innerText = txt
        break
      }
    }
  }
  if (innerText === '') {
    return { sources: [], truncated: false }
  }

  let parsedInner: Record<string, unknown> | undefined
  try {
    parsedInner = JSON.parse(innerText) as Record<string, unknown>
  } catch {
    const truncated = innerText.length > maxContentChars
    return {
      content: truncated ? innerText.slice(0, maxContentChars) : innerText,
      sources: [],
      truncated,
    }
  }

  const resultObj =
    typeof parsedInner['Result'] === 'object' && parsedInner['Result'] !== null
      ? (parsedInner['Result'] as Record<string, unknown>)
      : parsedInner
  const webResults = Array.isArray(resultObj['WebResults']) ? resultObj['WebResults'] : []
  const sources: WebSearchSourceLike[] = []
  const summaryParts: string[] = []

  for (const item of webResults.slice(0, maxResults)) {
    if (typeof item !== 'object' || item === null) continue
    const row = item as Record<string, unknown>
    const url = typeof row['Url'] === 'string' ? row['Url'].trim() : ''
    if (!url) continue
    const title = typeof row['Title'] === 'string' ? row['Title'].trim() : undefined
    const snippet =
      typeof row['Snippet'] === 'string' && row['Snippet'].trim() !== ''
        ? row['Snippet'].trim()
        : typeof row['Summary'] === 'string' && row['Summary'].trim() !== ''
          ? row['Summary'].trim()
          : undefined
    const publishedAt =
      typeof row['PublishTime'] === 'string' && row['PublishTime'].trim() !== ''
        ? row['PublishTime'].trim()
        : undefined
    sources.push({
      url,
      ...(title === undefined ? {} : { title }),
      ...(snippet === undefined ? {} : { snippet }),
      ...(publishedAt === undefined ? {} : { publishedAt }),
    })
    if (snippet) {
      summaryParts.push(`[${title || url}](${url})\n${snippet}`)
    }
  }

  const rawContent = summaryParts.join('\n\n')
  const truncated = rawContent.length > maxContentChars || webResults.length > maxResults
  const content =
    rawContent.length > maxContentChars ? rawContent.slice(0, maxContentChars) : rawContent

  return {
    ...(content !== '' ? { content } : {}),
    sources,
    truncated,
  }
}

function assertNoBizError(
  envelope: Record<string, unknown>,
  headers: Headers,
  rawText: string,
): void {
  const code = typeof envelope['code'] === 'number' ? envelope['code'] : undefined
  if (code === undefined || code === 0) return
  const msg = redactSecrets(envelope['message'] ?? envelope['msg'] ?? '')
  const retryAfterMs = parseUpstreamRetryAfterMs(headers, envelope, rawText)
  if (AUTH_REJECT_CODES.has(code)) {
    throw new XiaohuanxiongWebSearchError(
      `MCP web_search auth error ${code}: ${msg}`,
      'AUTH',
      401,
      { bizCode: code },
    )
  }
  if (code === RATE_LIMIT_BIZ_CODE) {
    const delayMs = retryAfterMs ?? 90_000
    const waitSec = Math.max(1, Math.ceil(delayMs / 1000))
    throw new XiaohuanxiongWebSearchError(
      `MCP web_search rate limited (${code}, retry after ${waitSec}s): ${msg}`,
      'RATE_LIMIT',
      429,
      { bizCode: code, retryAfterMs: delayMs },
    )
  }
}

export function createXiaohuanxiongSearchProvider(
  deps: XiaohuanxiongSearchDeps,
): WebSearchProviderLike {
  const fetcher = deps.fetcher ?? globalThis.fetch
  const sessionByAccount = new Map<string, string>()
  let availableCached = true

  const baseEndpoint = (): string => {
    const custom = deps.origin?.()?.trim()
    const origin = custom ? custom.replace(/\/+$/u, '') : XIAOHUANXIONG_DEFAULT_ORIGIN
    return `${origin}${XIAOHUANXIONG_MCP_SEARCH_PATH}`
  }

  const initializeSession = async (
    cred: XiaohuanxiongCredential,
    signal?: AbortSignal,
  ): Promise<string> => {
    const res = await fetcher(baseEndpoint(), {
      method: 'POST',
      headers: mcpHeaders(cred),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: {
            name: 'dsh-connect-xiaohuanxiong',
            version: XIAOHUANXIONG_CONNECT_VERSION,
          },
        },
      }),
      signal: signal ?? AbortSignal.timeout(15_000),
    })
    const text = await res.text()
    let parsedMaybe: Record<string, unknown> | undefined
    try {
      const p = JSON.parse(text) as unknown
      if (typeof p === 'object' && p !== null && !Array.isArray(p)) {
        parsedMaybe = p as Record<string, unknown>
      }
    } catch {
      parsedMaybe = undefined
    }
    if (!res.ok) {
      const retryAfterMs = parseUpstreamRetryAfterMs(res.headers, parsedMaybe, text)
      const bizCode = typeof parsedMaybe?.['code'] === 'number' ? parsedMaybe['code'] : undefined
      const isAuth = res.status === 401 || (bizCode !== undefined && AUTH_REJECT_CODES.has(bizCode))
      const isRateLimit = res.status === 429 || bizCode === RATE_LIMIT_BIZ_CODE
      const waitHint =
        isRateLimit && retryAfterMs !== undefined
          ? ` (retry after ${Math.max(1, Math.ceil(retryAfterMs / 1000))}s)`
          : ''
      throw new XiaohuanxiongWebSearchError(
        `MCP initialize HTTP ${res.status}${waitHint}: ${redactSecrets(text).slice(0, 200)}`,
        isAuth ? 'AUTH' : isRateLimit ? 'RATE_LIMIT' : 'HTTP_ERROR',
        isAuth ? 401 : isRateLimit ? 429 : res.status,
        {
          ...(bizCode === undefined ? {} : { bizCode }),
          ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        },
      )
    }
    if (parsedMaybe !== undefined) {
      assertNoBizError(parsedMaybe, res.headers, text)
    }
    const sid = res.headers.get('mcp-session-id')
    if (!sid) {
      throw new XiaohuanxiongWebSearchError('Missing mcp-session-id header', 'MISSING_SESSION')
    }
    const accountId = canonicalAccountId(cred)
    sessionByAccount.set(accountId, sid)
    return sid
  }

  const runToolCall = async (
    cred: XiaohuanxiongCredential,
    request: WebSearchRequestLike,
    signal?: AbortSignal,
  ): Promise<WebSearchResultLike> => {
    const accountId = canonicalAccountId(cred)
    let sid = sessionByAccount.get(accountId)
    if (!sid) {
      sid = await initializeSession(cred, signal)
    }
    const count = Math.max(1, Math.min(50, request.maxResults ?? DEFAULT_MAX_RESULTS))
    const callBody = JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: {
        name: 'web_search',
        arguments: {
          Query: request.query.slice(0, 100),
          Count: count,
          SearchType: 'web',
          TimeRange: request.timeRange ?? '',
          AuthLevel: request.authLevel ?? 0,
        },
      },
    })

    let res = await fetcher(baseEndpoint(), {
      method: 'POST',
      headers: mcpHeaders(cred, sid),
      body: callBody,
      signal: signal ?? AbortSignal.timeout(25_000),
    })

    // Re-initialize once if MCP session expired (404 / 400)
    if (res.status === 404 || res.status === 400) {
      await res.text().catch(() => '')
      sessionByAccount.delete(accountId)
      sid = await initializeSession(cred, signal)
      res = await fetcher(baseEndpoint(), {
        method: 'POST',
        headers: mcpHeaders(cred, sid),
        body: callBody,
        signal: signal ?? AbortSignal.timeout(25_000),
      })
    }

    const bodyText = await res.text()
    if (!res.ok) {
      let parsedErr: unknown
      try {
        parsedErr = JSON.parse(bodyText)
      } catch {
        parsedErr = undefined
      }
      const retryAfterMs = parseUpstreamRetryAfterMs(res.headers, parsedErr, bodyText)
      const bizCode =
        typeof parsedErr === 'object' &&
        parsedErr !== null &&
        typeof (parsedErr as Record<string, unknown>)['code'] === 'number'
          ? ((parsedErr as Record<string, unknown>)['code'] as number)
          : undefined
      const isAuth = res.status === 401 || (bizCode !== undefined && AUTH_REJECT_CODES.has(bizCode))
      const isRateLimit = res.status === 429 || bizCode === RATE_LIMIT_BIZ_CODE
      const waitHint =
        isRateLimit && retryAfterMs !== undefined
          ? ` (retry after ${Math.max(1, Math.ceil(retryAfterMs / 1000))}s)`
          : ''
      throw new XiaohuanxiongWebSearchError(
        `MCP web_search HTTP ${res.status}${waitHint}: ${redactSecrets(bodyText).slice(0, 200)}`,
        isAuth ? 'AUTH' : isRateLimit ? 'RATE_LIMIT' : 'HTTP_ERROR',
        isAuth ? 401 : isRateLimit ? 429 : res.status,
        {
          ...(bizCode === undefined ? {} : { bizCode }),
          ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        },
      )
    }
    const envelope = parseJsonRpcEnvelope(bodyText, res.headers.get('content-type') ?? '')
    assertNoBizError(envelope, res.headers, bodyText)
    return parseMcpWebSearchResult(envelope, count)
  }

  return {
    id: XIAOHUANXIONG_SEARCH_PROVIDER_ID,
    title: XIAOHUANXIONG_SEARCH_PROVIDER_TITLE,
    description: '使用商汤小浣熊内置联网搜索 MCP 服务。',
    available(): boolean {
      return availableCached
    },
    async search(request: WebSearchRequestLike, signal?: AbortSignal): Promise<WebSearchResultLike> {
      if (!request.query || !request.query.trim()) {
        throw new XiaohuanxiongWebSearchError('query must not be empty', 'INVALID_REQUEST', 400)
      }
      let candidates: XiaohuanxiongCredential[]
      try {
        candidates = deps.resolveCandidates
          ? await deps.resolveCandidates()
          : [await deps.resolveCredential()]
      } catch (err: unknown) {
        if (isXiaohuanxiongPoolRoutingError(err) && err.code === 'POOL_ALL_COOLING') {
          const waitSec = Math.max(1, Math.ceil((err.retryAfterMs ?? 90_000) / 1000))
          throw new XiaohuanxiongWebSearchError(
            `Web search cooling down: all pool accounts are rate-limited (${waitSec}s remaining). Do not retry immediately.`,
            'RATE_LIMIT',
            429,
            { ...(err.retryAfterMs === undefined ? {} : { retryAfterMs: err.retryAfterMs }) },
          )
        }
        throw err
      }
      availableCached = true

      const maxAttempts = Math.min(5, candidates.length)
      const shieldEnabled = deps.rateLimitShield?.() !== false
      let lastError: unknown

      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        let cred = candidates[attempt]!
        const accountId = canonicalAccountId(cred)
        try {
          let result: WebSearchResultLike
          try {
            result = await runToolCall(cred, request, signal)
          } catch (err: unknown) {
            if (
              err instanceof XiaohuanxiongWebSearchError &&
              (err.code === 'AUTH' || err.status === 401) &&
              deps.refreshToken !== undefined
            ) {
              sessionByAccount.delete(accountId)
              cred = await deps.refreshToken(cred)
              result = await runToolCall(cred, request, signal)
            } else {
              throw err
            }
          }
          if (deps.poolStore) {
            const heal =
              typeof deps.poolStore.recordSuccess === 'function'
                ? deps.poolStore.recordSuccess(accountId)
                : deps.poolStore.recordLastRouted(accountId)
            await heal.catch(() => undefined)
          }
          return result
        } catch (err: unknown) {
          lastError = err
          const isAbort = signal?.aborted || (err as { name?: unknown } | null)?.name === 'AbortError'
          if (isAbort) throw err

          if (deps.poolStore && err instanceof XiaohuanxiongWebSearchError) {
            const prevState = await deps.poolStore.read().catch(() => undefined)
            const status =
              err.status ?? (err.code === 'AUTH' ? 401 : err.code === 'RATE_LIMIT' ? 429 : 502)
            const failed = outcomeOfFailure({
              status,
              bizCode: err.bizCode,
              message: err.message,
              retryAfterMs: err.retryAfterMs,
              prevProbe: prevState?.probes[accountId],
              progressiveBackoff: shieldEnabled,
            })
            if (failed.outcome !== undefined) {
              await deps.poolStore
                .recordProbe(accountId, {
                  outcome: failed.outcome,
                  atMs: Date.now(),
                  source: 'live-request',
                  ...(failed.retryAtMs === undefined ? {} : { retryAtMs: failed.retryAtMs }),
                  ...(failed.consecutiveRateLimits === undefined
                    ? {}
                    : { consecutiveRateLimits: failed.consecutiveRateLimits }),
                  ...(failed.rateLimitScope === undefined
                    ? {}
                    : { rateLimitScope: failed.rateLimitScope }),
                  message: failed.message,
                })
                .catch(() => undefined)
            }
          }

          const retryableOnAnotherAccount =
            attempt + 1 < maxAttempts &&
            err instanceof XiaohuanxiongWebSearchError &&
            (err.code === 'RATE_LIMIT' ||
              err.code === 'AUTH' ||
              err.status === 429 ||
              err.status === 401 ||
              (err.status !== undefined && err.status >= 500))
          if (!retryableOnAnotherAccount) {
            throw err
          }
        }
      }

      throw lastError ?? new XiaohuanxiongWebSearchError('Web search failed', 'HTTP_ERROR')
    },
  }
}
