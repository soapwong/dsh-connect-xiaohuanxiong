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

export const XIAOHUANXIONG_LLM_V2_PATH = '/api/web/llm/v2'
export const DEFAULT_UPSTREAM_MAX_TOKENS = 80_000
export const RATE_LIMIT_BIZ_CODE = 200109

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
}

export class XiaohuanxiongUpstreamError extends Error {
  readonly classified: ClassifiedUpstreamError
  readonly rawStatus: number
  readonly bizCode?: number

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

/**
 * Classify an upstream HTTP or JSON envelope error into the exact OpenAI status/type/code
 * tuple recognized by DSH's `classifyPiAiError` and `pi-ai`'s `isContextOverflow`.
 */
export function classifyUpstreamFailure(
  httpStatus: number,
  parsedBody: unknown,
  rawText = '',
  shouldRetryHeader?: string | null,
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
    return {
      kind: 'rate_limit',
      httpStatus: 429,
      openAiType: 'rate_limit_error',
      openAiCode: 'model_busy',
      message: rawDetail,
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
      const classified = classifyUpstreamFailure(
        res.status,
        parsed,
        rawText,
        res.headers.get('x-should-retry'),
      )
      throw new XiaohuanxiongUpstreamError(
        classified,
        res.status,
        isRecord(parsed) && typeof parsed['code'] === 'number' ? parsed['code'] : undefined,
      )
    }

    if (isRecord(parsed) && typeof parsed['code'] === 'number' && parsed['code'] !== 0) {
      const classified = classifyUpstreamFailure(
        res.status,
        parsed,
        rawText,
        res.headers.get('x-should-retry'),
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
      const classified = classifyUpstreamFailure(
        res.status,
        parsed,
        rawText,
        res.headers.get('x-should-retry'),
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
        const classified = classifyUpstreamFailure(
          res.status,
          parsed,
          rawText,
          res.headers.get('x-should-retry'),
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
