/**
 * SenseTime Xiaohuanxiong-backed web search provider for DSH's `ctx.web` seam.
 *
 * Calls the live-verified hosted MCP endpoint:
 *   POST https://xiaohuanxiong.com/api/web/mcp/web_search/v1/mcp
 * with lazy `initialize` session caching (`mcp-session-id`) and `tools/call`
 * (`web_search`).
 */

import {
  buildClientMetadataHeaders,
  XIAOHUANXIONG_DEFAULT_ORIGIN,
  type FetchLike,
} from './auth.ts'
import { redactSecrets, xiaohuanxiongAccountId, type XiaohuanxiongCredential } from './store.ts'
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
  refreshToken?(credential: XiaohuanxiongCredential): Promise<XiaohuanxiongCredential>
  isSignedIn?(): Promise<boolean> | boolean
  origin?: () => string | undefined
  fetcher?: FetchLike | undefined
  logger?: { warn(message: string): void }
}

export class XiaohuanxiongWebSearchError extends Error {
  readonly code: string
  readonly status?: number

  constructor(message: string, code: string, status?: number) {
    super(message)
    this.name = 'XiaohuanxiongWebSearchError'
    this.code = code
    if (status !== undefined) this.status = status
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
    if (!res.ok) {
      throw new XiaohuanxiongWebSearchError(
        `MCP initialize HTTP ${res.status}: ${redactSecrets(text).slice(0, 200)}`,
        res.status === 401 ? 'AUTH' : 'HTTP_ERROR',
        res.status,
      )
    }
    const sid = res.headers.get('mcp-session-id')
    if (!sid) {
      throw new XiaohuanxiongWebSearchError('Missing mcp-session-id header', 'MISSING_SESSION')
    }
    const accountId = cred.accountId ?? xiaohuanxiongAccountId(cred)
    sessionByAccount.set(accountId, sid)
    return sid
  }

  const runToolCall = async (
    cred: XiaohuanxiongCredential,
    request: WebSearchRequestLike,
    signal?: AbortSignal,
  ): Promise<WebSearchResultLike> => {
    const accountId = cred.accountId ?? xiaohuanxiongAccountId(cred)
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
      throw new XiaohuanxiongWebSearchError(
        `MCP web_search HTTP ${res.status}: ${redactSecrets(bodyText).slice(0, 200)}`,
        res.status === 401 ? 'AUTH' : 'HTTP_ERROR',
        res.status,
      )
    }
    const envelope = parseJsonRpcEnvelope(bodyText, res.headers.get('content-type') ?? '')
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
      let cred = await deps.resolveCredential()
      availableCached = true
      try {
        return await runToolCall(cred, request, signal)
      } catch (err: unknown) {
        if (
          err instanceof XiaohuanxiongWebSearchError &&
          err.status === 401 &&
          deps.refreshToken !== undefined
        ) {
          const accountId = cred.accountId ?? xiaohuanxiongAccountId(cred)
          sessionByAccount.delete(accountId)
          cred = await deps.refreshToken(cred)
          return await runToolCall(cred, request, signal)
        }
        throw err
      }
    },
  }
}
