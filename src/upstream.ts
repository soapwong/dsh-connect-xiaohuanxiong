/**
 * SenseTime Xiaohuanxiong (`https://xiaohuanxiong.com/api/web/llm/v2`) wire client:
 * - Model discovery via `GET /api/web/llm/v2/model_catalog`
 * - Chat Completions via `POST /api/web/llm/v2/chat/completions`
 * - Thinking parameter translation (`raccoon_thinking_level`: `off` | `level_1`..`level_5`,
 *   enforcing `level_1` minimum when `can_disable: false`, stripping `reasoning_effort`,
 *   `thinking`, and `enable_thinking`)
 * - Header construction (`Authorization`, `X-Org-Code` when `office_identity !== 'personal'`,
 *   and `x-client-*` metadata)
 * - Exact upstream error classification for DSH's `classifyPiAiError`
 */

import {
  AUTH_REJECT_CODES,
  buildClientMetadataHeaders,
  XIAOHUANXIONG_DEFAULT_ORIGIN,
  type FetchLike,
} from './auth.ts'
import {
  DEFAULT_XIAOHUANXIONG_MODEL,
  mapEffortToRaccoonThinkingLevel,
  parseModelCatalogResponse,
  type ParsedModelCatalog,
  type RaccoonThinkingLevel,
  type XiaohuanxiongCatalog,
} from './catalog.ts'
import { redactSecrets, type XiaohuanxiongCredential } from './store.ts'
import type { XiaohuanxiongRateLimitScope } from './status-paths.ts'

export const XIAOHUANXIONG_LLM_V2_PATH = '/api/web/llm/v2'
export const DEFAULT_UPSTREAM_MAX_TOKENS = 80_000
export const RATE_LIMIT_BIZ_CODE = 200109
export const MIN_RETRY_AFTER_MS = 1_000
export const MAX_RETRY_AFTER_MS = 30 * 60_000

export type XiaohuanxiongErrorKind =
  | 'auth'
  | 'permission'
  | 'quota'
  | 'rate_limit'
  | 'context_length'
  | 'invalid_request'
  | 'server'

export interface ClassifiedUpstreamError {
  kind: XiaohuanxiongErrorKind
  httpStatus: number
  openAiType: string
  openAiCode: string
  message: string
  shouldRetryHeader?: 'false'
  retryAfterMs?: number
  rateLimitScope?: XiaohuanxiongRateLimitScope
}

export class XiaohuanxiongUpstreamError extends Error {
  readonly classified: ClassifiedUpstreamError
  readonly rawStatus: number
  readonly bizCode?: number
  readonly retryAfterMs?: number
  readonly rateLimitScope?: XiaohuanxiongRateLimitScope

  constructor(
    classified: ClassifiedUpstreamError,
    rawStatus: number,
    bizCode?: number,
  ) {
    super(classified.message)
    this.name = 'XiaohuanxiongUpstreamError'
    this.classified = classified
    this.rawStatus = rawStatus
    if (bizCode !== undefined) this.bizCode = bizCode
    if (classified.retryAfterMs !== undefined) this.retryAfterMs = classified.retryAfterMs
    if (classified.rateLimitScope !== undefined) this.rateLimitScope = classified.rateLimitScope
  }
}

export function buildUpstreamHeaders(
  credential: Pick<XiaohuanxiongCredential, 'accessToken' | 'officeIdentity'>,
  extra?: Readonly<Record<string, string>>,
): Record<string, string> {
  return {
    Authorization: `Bearer ${credential.accessToken}`,
    'Content-Type': 'application/json',
    ...buildClientMetadataHeaders(credential.officeIdentity),
    ...(extra ?? {}),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeMessages(messages: unknown): unknown[] {
  if (!Array.isArray(messages)) return []
  return messages.map(msg => {
    if (!isRecord(msg)) return msg
    const copy: Record<string, unknown> = { ...msg }
    if (Array.isArray(copy['tool_calls'])) {
      copy['tool_calls'] = copy['tool_calls'].map(tc => {
        if (!isRecord(tc)) return tc
        const fn = isRecord(tc['function']) ? { ...tc['function'] } : undefined
        if (fn !== undefined && fn['arguments'] !== undefined && typeof fn['arguments'] !== 'string') {
          fn['arguments'] = JSON.stringify(fn['arguments'])
        }
        return {
          ...tc,
          type: typeof tc['type'] === 'string' ? tc['type'] : 'function',
          ...(fn === undefined ? {} : { function: fn }),
        }
      })
    }
    return copy
  })
}

export interface PrepareChatOptions {
  defaultThinkingLevel?: RaccoonThinkingLevel | undefined
}

/**
 * Translate an incoming OpenAI Chat Completions JSON request body into the
 * exact payload expected by `POST https://xiaohuanxiong.com/api/web/llm/v2/chat/completions`.
 */
export function prepareXiaohuanxiongChatBody(
  rawBody: Record<string, unknown>,
  catalog: Pick<XiaohuanxiongCatalog, 'find' | 'defaultModelId'>,
  options: PrepareChatOptions = {},
): {
  upstreamBody: Record<string, unknown>
  wantsStream: boolean
  modelId: string
  thinkingLevel: RaccoonThinkingLevel
  hasTools: boolean
} {
  const requestedModel =
    typeof rawBody['model'] === 'string' && rawBody['model'].trim() !== ''
      ? rawBody['model'].trim()
      : catalog.defaultModelId() || DEFAULT_XIAOHUANXIONG_MODEL
  const modelInfo = catalog.find(requestedModel)

  // Extract caller thinking hint before stripping unsupported provider-native fields
  const rawThinkingHint =
    rawBody['raccoon_thinking_level'] !== undefined
      ? rawBody['raccoon_thinking_level']
      : rawBody['reasoning_effort'] !== undefined
        ? rawBody['reasoning_effort']
        : rawBody['thinking'] !== undefined
          ? rawBody['thinking']
          : rawBody['enable_thinking'] !== undefined
            ? rawBody['enable_thinking']
            : options.defaultThinkingLevel

  const thinkingLevel = mapEffortToRaccoonThinkingLevel(rawThinkingHint, modelInfo)

  const wantsStream = rawBody['stream'] !== false
  const modelMaxTokens = modelInfo?.maxTokens ?? 100_000
  const rawMaxTokens =
    typeof rawBody['max_tokens'] === 'number' && Number.isFinite(rawBody['max_tokens']) && rawBody['max_tokens'] > 0
      ? Math.floor(rawBody['max_tokens'])
      : typeof rawBody['max_completion_tokens'] === 'number' &&
          Number.isFinite(rawBody['max_completion_tokens']) &&
          rawBody['max_completion_tokens'] > 0
        ? Math.floor(rawBody['max_completion_tokens'])
        : Math.min(DEFAULT_UPSTREAM_MAX_TOKENS, modelMaxTokens)
  const clampedMaxTokens = Math.min(rawMaxTokens, modelMaxTokens)

  const upstreamBody: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rawBody)) {
    // Strip fields filtered or rejected by the Raccoon gateway
    if (
      key === 'reasoning_effort' ||
      key === 'thinking' ||
      key === 'enable_thinking' ||
      key === 'max_completion_tokens' ||
      key === 'store' ||
      key === 'metadata' ||
      key === 'service_tier'
    ) {
      continue
    }
    upstreamBody[key] = value
  }

  upstreamBody['model'] = requestedModel
  upstreamBody['messages'] = normalizeMessages(rawBody['messages'])
  upstreamBody['max_tokens'] = clampedMaxTokens
  upstreamBody['raccoon_thinking_level'] = thinkingLevel
  upstreamBody['stream'] = wantsStream

  if (wantsStream) {
    const existingStreamOpts = isRecord(rawBody['stream_options']) ? rawBody['stream_options'] : {}
    upstreamBody['stream_options'] = {
      ...existingStreamOpts,
      include_usage: true,
    }
  } else {
    delete upstreamBody['stream_options']
  }

  const hasTools = Array.isArray(upstreamBody['tools']) && upstreamBody['tools'].length > 0
  if (!hasTools) {
    delete upstreamBody['tools']
    delete upstreamBody['tool_choice']
  }

  return {
    upstreamBody,
    wantsStream,
    modelId: requestedModel,
    thinkingLevel,
    hasTools,
  }
}

const CONTEXT_OVERFLOW_REGEX =
  /prompt is too long|context[_\s-]*length|maximum context|too many tokens|token.*exceed|exceed.*context|input.*too long|request body too large|上下文.*(?:过长|超限|超出)|超出.*(?:上下文|最大长度|token)/iu

const QUOTA_EXHAUSTED_REGEX =
  /insufficient[_\s-]*quota|quota[_\s-]*exceeded|out of credits|credit.*exhaust|points.*exhaust|balance.*insufficient|积分不足|额度(?:不足|已用尽|耗尽)|余额不足|套餐.*用尽/iu

const AUTH_ERROR_REGEX =
  /authorization_verify_error|invalid[_\s-]*api[_\s-]*key|invalid[_\s-]*token|token.*expired|unauthorized|authentication|未登录|登录态(?:已过期|失效)/iu

const RATE_LIMIT_REGEX =
  /rate[_\s-]*limit|too many requests|model[_\s-]*busy|overloaded|server busy|频率限制|请求过于频繁|并发.*上限|繁忙/iu

const MODEL_RATE_LIMIT_REGEX =
  /model[_\s-]*busy|model.*(?:overloaded|rate[_\s-]*limit|unavailable|capacity)|(?:该|当前)?模型.*(?:繁忙|过载|限流|拥挤|并发)/iu

type HeaderLike =
  | { get(name: string): string | null }
  | Readonly<Record<string, string | string[] | undefined>>
  | null
  | undefined

function readHeader(headers: HeaderLike, name: string): string | undefined {
  if (headers === null || headers === undefined) return undefined
  if (typeof (headers as { get?: unknown }).get === 'function') {
    const val = (headers as { get(k: string): string | null }).get(name)
    return val !== null && val.trim() !== '' ? val.trim() : undefined
  }
  const target = name.toLowerCase()
  for (const [k, v] of Object.entries(headers as Record<string, string | string[] | undefined>)) {
    if (k.toLowerCase() !== target) continue
    const raw = Array.isArray(v) ? v[0] : v
    if (typeof raw === 'string' && raw.trim() !== '') return raw.trim()
  }
  return undefined
}

function clampRetryAfterMs(ms: number): number | undefined {
  if (!Number.isFinite(ms) || ms <= 0) return undefined
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.round(ms)))
}

function parseDurationStringMs(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    return clampRetryAfterMs(Number(trimmed) * 1000)
  }
  const match = /^(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|seconds?|m|min|minutes?)$/iu.exec(trimmed)
  if (!match) return undefined
  const num = Number(match[1])
  const unit = match[2]!.toLowerCase()
  if (unit.startsWith('ms') || unit.startsWith('millisecond')) return clampRetryAfterMs(num)
  if (unit.startsWith('m')) return clampRetryAfterMs(num * 60_000)
  return clampRetryAfterMs(num * 1000)
}

function extractBodyRetryAfterMs(parsedBody: unknown): number | undefined {
  const candidates: Record<string, unknown>[] = []
  if (isRecord(parsedBody)) {
    candidates.push(parsedBody)
    if (isRecord(parsedBody['error'])) candidates.push(parsedBody['error'])
    if (isRecord(parsedBody['data'])) candidates.push(parsedBody['data'])
  }
  for (const obj of candidates) {
    for (const msKey of ['retry_after_ms', 'retryAfterMs']) {
      const val = obj[msKey]
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
        return clampRetryAfterMs(val)
      }
      if (typeof val === 'string' && /^\d+(?:\.\d+)?$/u.test(val.trim())) {
        return clampRetryAfterMs(Number(val.trim()))
      }
    }
    for (const secKey of ['retry_after', 'retryAfter', 'wait_seconds', 'reset_after']) {
      const val = obj[secKey]
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
        return clampRetryAfterMs(val * 1000)
      }
      if (typeof val === 'string') {
        const parsed = parseDurationStringMs(val)
        if (parsed !== undefined) return parsed
      }
    }
  }
  return undefined
}

/**
 * Parse retry delay (in ms, clamped to `[1_000, 30 * 60_000]`) from upstream
 * response headers (`retry-after-ms`, `retry-after`, `x-ratelimit-reset-after`),
 * JSON error body fields, or message text hints.
 */
export function parseUpstreamRetryAfterMs(
  headers?: HeaderLike,
  parsedBody?: unknown,
  rawText = '',
  nowMs = Date.now(),
): number | undefined {
  // 1. `retry-after-ms`
  const retryAfterMsHeader = readHeader(headers, 'retry-after-ms')
  if (retryAfterMsHeader !== undefined) {
    const num = Number(retryAfterMsHeader)
    const clamped = clampRetryAfterMs(num)
    if (clamped !== undefined) return clamped
  }

  // 2. `retry-after` (numeric seconds or HTTP-date)
  const retryAfterHeader = readHeader(headers, 'retry-after')
  if (retryAfterHeader !== undefined) {
    if (/^\d+(?:\.\d+)?$/u.test(retryAfterHeader)) {
      const clamped = clampRetryAfterMs(Number(retryAfterHeader) * 1000)
      if (clamped !== undefined) return clamped
    } else {
      const dateMs = Date.parse(retryAfterHeader)
      if (Number.isFinite(dateMs) && dateMs > nowMs) {
        const clamped = clampRetryAfterMs(dateMs - nowMs)
        if (clamped !== undefined) return clamped
      }
    }
  }

  // 3. `x-ratelimit-reset-after`
  const resetAfterHeader = readHeader(headers, 'x-ratelimit-reset-after')
  if (resetAfterHeader !== undefined) {
    const parsed = parseDurationStringMs(resetAfterHeader)
    if (parsed !== undefined) return parsed
  }

  // 4. Structured JSON body fields
  const fromBody = extractBodyRetryAfterMs(parsedBody)
  if (fromBody !== undefined) return fromBody

  // 5. Text hint fallback
  const bodyMsg =
    isRecord(parsedBody) && typeof parsedBody['message'] === 'string'
      ? parsedBody['message']
      : isRecord(parsedBody) && isRecord(parsedBody['error']) && typeof parsedBody['error']['message'] === 'string'
        ? parsedBody['error']['message']
        : ''
  const textToScan = `${bodyMsg} ${rawText}`.trim()
  if (textToScan !== '') {
    const enMatch =
      /(?:retry|try again|wait)\s*(?:after|in)?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|seconds?|m|min|minutes?)\b/iu.exec(
        textToScan,
      )
    if (enMatch) {
      const num = Number(enMatch[1])
      const unit = enMatch[2]!.toLowerCase()
      const ms =
        unit.startsWith('ms') || unit.startsWith('millisecond')
          ? num
          : unit.startsWith('m')
            ? num * 60_000
            : num * 1000
      const clamped = clampRetryAfterMs(ms)
      if (clamped !== undefined) return clamped
    }
    const zhMatch = /(\d+(?:\.\d+)?)\s*(毫秒|秒|分钟?)\s*(?:后|之后|再试)/u.exec(textToScan)
    if (zhMatch) {
      const num = Number(zhMatch[1])
      const unit = zhMatch[2]!
      const ms = unit === '毫秒' ? num : unit.startsWith('分') ? num * 60_000 : num * 1000
      const clamped = clampRetryAfterMs(ms)
      if (clamped !== undefined) return clamped
    }
  }

  return undefined
}

/**
 * Classify an upstream HTTP or JSON envelope error into the exact OpenAI status/type/code
 * tuple recognized by DSH's `classifyPiAiError` and `pi-ai`'s `isContextOverflow`.
 */
export function classifyUpstreamFailure(
  httpStatus: number,
  parsedBody: unknown,
  rawText = '',
  shouldRetryHeader?: string | null,
  retryAfterMs?: number,
): ClassifiedUpstreamError {
  let bizCode: number | undefined
  let extractedMessage = ''
  let extractedType = ''
  let extractedCode = ''

  if (isRecord(parsedBody)) {
    if (typeof parsedBody['code'] === 'number') bizCode = parsedBody['code']
    if (typeof parsedBody['message'] === 'string') extractedMessage = parsedBody['message']
    else if (typeof parsedBody['msg'] === 'string') extractedMessage = parsedBody['msg']
    if (isRecord(parsedBody['error'])) {
      const errObj = parsedBody['error']
      if (typeof errObj['message'] === 'string' && errObj['message'] !== '') {
        extractedMessage = errObj['message']
      }
      if (typeof errObj['type'] === 'string') extractedType = errObj['type']
      if (typeof errObj['code'] === 'string') extractedCode = errObj['code']
      else if (typeof errObj['code'] === 'number') bizCode ??= errObj['code']
    }
  }

  const rawDetail = redactSecrets(
    extractedMessage || rawText.trim() || `Upstream error (HTTP ${httpStatus})`,
  )
  const combined = `${extractedType} ${extractedCode} ${bizCode ?? ''} ${rawDetail}`

  // 1. Auth rejected (`401` or biz code `200003` / `200009`)
  if (
    httpStatus === 401 ||
    (bizCode !== undefined && AUTH_REJECT_CODES.has(bizCode)) ||
    (httpStatus === 200 && AUTH_ERROR_REGEX.test(combined))
  ) {
    return {
      kind: 'auth',
      httpStatus: 401,
      openAiType: 'authentication_error',
      openAiCode: 'invalid_api_key',
      message: rawDetail,
      shouldRetryHeader: 'false',
    }
  }

  // 2. Account / permission forbidden (`403`)
  if (httpStatus === 403) {
    return {
      kind: 'permission',
      httpStatus: 403,
      openAiType: 'permission_error',
      openAiCode: 'permission_denied',
      message: rawDetail,
      shouldRetryHeader: 'false',
    }
  }

  // 3. Context window / body size exceeded -> prefix `'prompt is too long: ...'` so DSH auto-compacts!
  if (
    httpStatus === 413 ||
    ((httpStatus === 400 || httpStatus === 200 || httpStatus === 422) &&
      CONTEXT_OVERFLOW_REGEX.test(combined))
  ) {
    const normalizedMsg = rawDetail.toLowerCase().startsWith('prompt is too long:')
      ? rawDetail
      : `prompt is too long: ${rawDetail}`
    return {
      kind: 'context_length',
      httpStatus: 400,
      openAiType: 'invalid_request_error',
      openAiCode: 'context_length_exceeded',
      message: normalizedMsg,
      shouldRetryHeader: 'false',
    }
  }

  // 4. Quota exhausted -> DSH `QUOTA` (no retry)
  if (httpStatus === 402 || QUOTA_EXHAUSTED_REGEX.test(combined)) {
    return {
      kind: 'quota',
      httpStatus: 429,
      openAiType: 'insufficient_quota',
      openAiCode: 'quota_exceeded',
      message: rawDetail,
      shouldRetryHeader: 'false',
    }
  }

  // 5. Transient rate limit / busy -> DSH `RATE_LIMIT`
  if (httpStatus === 429 || bizCode === RATE_LIMIT_BIZ_CODE || RATE_LIMIT_REGEX.test(combined)) {
    const rateLimitScope: XiaohuanxiongRateLimitScope = MODEL_RATE_LIMIT_REGEX.test(combined)
      ? 'model'
      : 'account'
    return {
      kind: 'rate_limit',
      httpStatus: 429,
      openAiType: 'rate_limit_error',
      openAiCode: 'model_busy',
      message: rawDetail,
      rateLimitScope,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      ...(shouldRetryHeader?.trim().toLowerCase() === 'false' ? { shouldRetryHeader: 'false' as const } : {}),
    }
  }

  // 6. Other 4xx bad request -> DSH `INVALID_REQUEST`
  if (httpStatus >= 400 && httpStatus < 500) {
    return {
      kind: 'invalid_request',
      httpStatus: 400,
      openAiType: 'invalid_request_error',
      openAiCode: 'invalid_request',
      message: rawDetail,
      shouldRetryHeader: 'false',
    }
  }

  // 7. 5xx or unexpected upstream error -> DSH `SERVER`
  return {
    kind: 'server',
    httpStatus: 502,
    openAiType: 'upstream_error',
    openAiCode: 'upstream_error',
    message: rawDetail,
  }
}

/**
 * Detect SenseNova XML pseudo-tool-calls emitted inside `content` when native `tool_calls`
 * is empty: `<tool_call><function=NAME><parameter=KEY>VAL</parameter></function></tool_call>`.
 */
const SENSENOVA_TOOL_CALL_RE =
  /<tool_call>\s*<function=([A-Za-z_][\w.-]*)>\s*([\s\S]*?)\s*<\/function>\s*<\/tool_call>/gu
const SENSENOVA_PARAM_RE = /<parameter=([A-Za-z_][\w.-]*)>\s*([\s\S]*?)\s*<\/parameter>/gu

export interface RecoveredPseudoToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

export function extractSenseNovaPseudoToolCalls(content: string): {
  cleanedContent: string
  toolCalls: RecoveredPseudoToolCall[]
} {
  if (!content.includes('<tool_call>') || !content.includes('<function=')) {
    return { cleanedContent: content, toolCalls: [] }
  }
  const toolCalls: RecoveredPseudoToolCall[] = []
  let index = 0
  const cleanedContent = content
    .replace(SENSENOVA_TOOL_CALL_RE, (_full, fnName: string, body: string) => {
      const args: Record<string, unknown> = {}
      let pm: RegExpExecArray | null
      const paramRx = new RegExp(SENSENOVA_PARAM_RE.source, 'gu')
      while ((pm = paramRx.exec(body)) !== null) {
        const key = pm[1]!
        const rawVal = pm[2] ?? ''
        let parsedVal: unknown = rawVal
        const trimmed = rawVal.trim()
        if (
          (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
          (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
          trimmed === 'true' ||
          trimmed === 'false' ||
          trimmed === 'null' ||
          /^-?\d+(?:\.\d+)?$/u.test(trimmed)
        ) {
          try {
            parsedVal = JSON.parse(trimmed)
          } catch {
            parsedVal = rawVal
          }
        }
        args[key] = parsedVal
      }
      toolCalls.push({
        id: `call_sn_${Date.now()}_${index}`,
        type: 'function',
        function: {
          name: fnName,
          arguments: JSON.stringify(args),
        },
      })
      index += 1
      return ''
    })
    .trim()

  return { cleanedContent, toolCalls }
}

export interface UpstreamClientOptions {
  origin?: string
  fetch?: FetchLike
}

export type UpstreamChatResponse =
  | { kind: 'sse'; body: ReadableStream<Uint8Array>; contentType: string }
  | { kind: 'json'; payload: Record<string, unknown> }

export class XiaohuanxiongUpstreamClient {
  private readonly origin: string
  private readonly doFetch: FetchLike

  constructor(options: UpstreamClientOptions = {}) {
    this.origin = (options.origin ?? XIAOHUANXIONG_DEFAULT_ORIGIN).replace(/\/+$/u, '')
    this.doFetch = options.fetch ?? globalThis.fetch
  }

  baseUrl(): string {
    return `${this.origin}${XIAOHUANXIONG_LLM_V2_PATH}`
  }

  async fetchModelCatalog(
    credential: Pick<XiaohuanxiongCredential, 'accessToken' | 'officeIdentity'>,
    signal?: AbortSignal,
  ): Promise<ParsedModelCatalog> {
    const res = await this.doFetch(`${this.baseUrl()}/model_catalog`, {
      method: 'GET',
      headers: {
        ...buildUpstreamHeaders(credential),
        Accept: 'application/json',
      },
      ...(signal === undefined ? {} : { signal }),
    })

    const rawText = await res.text()
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      parsed = undefined
    }

    if (!res.ok) {
      const retryAfterMs = parseUpstreamRetryAfterMs(res.headers, parsed, rawText)
      const classified = classifyUpstreamFailure(
        res.status,
        parsed,
        rawText,
        res.headers.get('x-should-retry'),
        retryAfterMs,
      )
      throw new XiaohuanxiongUpstreamError(
        classified,
        res.status,
        isRecord(parsed) && typeof parsed['code'] === 'number' ? parsed['code'] : undefined,
      )
    }

    if (isRecord(parsed) && typeof parsed['code'] === 'number' && parsed['code'] !== 0) {
      const retryAfterMs = parseUpstreamRetryAfterMs(res.headers, parsed, rawText)
      const classified = classifyUpstreamFailure(
        res.status,
        parsed,
        rawText,
        res.headers.get('x-should-retry'),
        retryAfterMs,
      )
      throw new XiaohuanxiongUpstreamError(classified, res.status, parsed['code'])
    }

    return parseModelCatalogResponse(parsed)
  }

  async chatCompletions(
    credential: Pick<XiaohuanxiongCredential, 'accessToken' | 'officeIdentity'>,
    upstreamBody: Record<string, unknown>,
    signal?: AbortSignal,
    extraHeaders?: Record<string, string>,
  ): Promise<UpstreamChatResponse> {
    let res: Response
    try {
      res = await this.doFetch(`${this.baseUrl()}/chat/completions`, {
        method: 'POST',
        headers: {
          ...buildUpstreamHeaders(credential),
          ...(extraHeaders ?? {}),
          Accept: upstreamBody['stream'] === false ? 'application/json' : 'text/event-stream, application/json',
        },
        body: JSON.stringify(upstreamBody),
        ...(signal === undefined ? {} : { signal }),
      })
    } catch (error: unknown) {
      if ((error as { name?: string } | null)?.name === 'AbortError') throw error
      throw new XiaohuanxiongUpstreamError(
        {
          kind: 'server',
          httpStatus: 502,
          openAiType: 'upstream_error',
          openAiCode: 'upstream_error',
          message: `Upstream connection failed: ${redactSecrets(error)}`,
        },
        502,
      )
    }

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase()

    if (!res.ok) {
      const rawText = await res.text().catch(() => '')
      let parsed: unknown
      try {
        parsed = JSON.parse(rawText)
      } catch {
        parsed = undefined
      }
      const retryAfterMs = parseUpstreamRetryAfterMs(res.headers, parsed, rawText)
      const classified = classifyUpstreamFailure(
        res.status,
        parsed,
        rawText,
        res.headers.get('x-should-retry'),
        retryAfterMs,
      )
      throw new XiaohuanxiongUpstreamError(
        classified,
        res.status,
        isRecord(parsed) && typeof parsed['code'] === 'number' ? parsed['code'] : undefined,
      )
    }

    // Note: Raccoon gateway sometimes returns HTTP 200 with `application/json`
    // carrying a business error envelope `{"code": 200003, "message": "..."}`!
    if (!contentType.includes('text/event-stream')) {
      const rawText = await res.text()
      let parsed: unknown
      try {
        parsed = JSON.parse(rawText)
      } catch {
        throw new XiaohuanxiongUpstreamError(
          {
            kind: 'server',
            httpStatus: 502,
            openAiType: 'upstream_error',
            openAiCode: 'upstream_error',
            message: `Upstream returned non-JSON body: ${redactSecrets(rawText.slice(0, 200))}`,
          },
          res.status,
        )
      }

      if (
        isRecord(parsed) &&
        ((typeof parsed['code'] === 'number' && parsed['code'] !== 0 && !Array.isArray(parsed['choices'])) ||
          isRecord(parsed['error']))
      ) {
        const retryAfterMs = parseUpstreamRetryAfterMs(res.headers, parsed, rawText)
        const classified = classifyUpstreamFailure(
          res.status,
          parsed,
          rawText,
          res.headers.get('x-should-retry'),
          retryAfterMs,
        )
        throw new XiaohuanxiongUpstreamError(
          classified,
          res.status,
          typeof parsed['code'] === 'number' ? parsed['code'] : undefined,
        )
      }

      if (!isRecord(parsed)) {
        throw new XiaohuanxiongUpstreamError(
          {
            kind: 'server',
            httpStatus: 502,
            openAiType: 'upstream_error',
            openAiCode: 'upstream_error',
            message: 'Upstream returned unexpected JSON root',
          },
          res.status,
        )
      }

      return { kind: 'json', payload: parsed }
    }

    if (res.body === null) {
      throw new XiaohuanxiongUpstreamError(
        {
          kind: 'server',
          httpStatus: 502,
          openAiType: 'upstream_error',
          openAiCode: 'upstream_error',
          message: 'Upstream returned empty SSE stream body',
        },
        res.status,
      )
    }

    return { kind: 'sse', body: res.body, contentType }
  }
}
