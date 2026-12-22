/**
 * Local loopback (`127.0.0.1:<ephemeral>`) OpenAI-compatible HTTP shim:
 * - Four inbound security gates (`Host` loopback, `Origin` loopback, timing-safe
 *   per-process `Bearer` secret, JSON `Content-Type` + 64 MiB body cap)
 * - `GET /healthz`
 * - `GET /v1/models`
 * - `POST /v1/chat/completions` (streaming SSE + non-streaming JSON, single-retry
 *   token refresh on upstream 401/200003, `reasoning` -> `reasoning_content`
 *   normalization, SenseNova XML pseudo-tool-call recovery, and exact error mapping)
 */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { XiaohuanxiongPoolStore } from './account-pool-store.ts'
import {
  isXiaohuanxiongAuthError,
  isXiaohuanxiongPoolRoutingError,
  type XiaohuanxiongAuthManager,
} from './auth.ts'
import type { RaccoonThinkingLevel, XiaohuanxiongCatalog } from './catalog.ts'
import { hostIsLoopback, originIsLoopback } from './loopback.ts'
import { outcomeOfFailure } from './probe.ts'
import type {
  XiaohuanxiongAccountMode,
  XiaohuanxiongPoolStrategy,
} from './status-paths.ts'
import { canonicalAccountId, redactSecrets, type XiaohuanxiongCredential } from './store.ts'
import { recordXiaohuanxiongPoints, XIAOHUANXIONG_POINTS_HEADER } from './turn-credit-capture.ts'
import {
  classifyUpstreamFailure,
  extractSenseNovaPseudoToolCalls,
  parseUpstreamRetryAfterMs,
  prepareXiaohuanxiongChatBody,
  XiaohuanxiongUpstreamError,
  type XiaohuanxiongUpstreamClient,
} from './upstream.ts'

export interface ShimLogger {
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

export interface XiaohuanxiongShim {
  ready: Promise<void>
  baseUrl(): string
  token(): string
  close(): Promise<void>
}

export interface XiaohuanxiongShimOptions {
  auth: Pick<XiaohuanxiongAuthManager, 'acquireValidCredential'> &
    Partial<
      Pick<
        XiaohuanxiongAuthManager,
        'ensureFreshCredential' | 'resolveRoutingCandidates' | 'resolveRoutingResult'
      >
    >
  client: Pick<XiaohuanxiongUpstreamClient, 'chatCompletions'>
  catalog: XiaohuanxiongCatalog
  poolStore?: XiaohuanxiongPoolStore
  accountMode?: () => XiaohuanxiongAccountMode
  poolStrategy?: () => XiaohuanxiongPoolStrategy
  poolExcludedAccountIds?: () => readonly string[]
  poolCreditFloor?: () => number
  rateLimitShield?: () => boolean
  isFreeModel?: (modelId: string) => boolean
  showTurnPoints?: () => boolean
  fetchTurnPoints?: (
    cred: XiaohuanxiongCredential,
    ids: { sessionId: string; turnId: string },
  ) => Promise<number | null>
  fetchSessionPoints?: (cred: XiaohuanxiongCredential, sessionId: string) => Promise<number | null>
  onTurnFinished?: (cred: XiaohuanxiongCredential, accountId: string) => void | Promise<void>
  defaultThinkingLevel?: () => RaccoonThinkingLevel | undefined
  logger?: ShimLogger
}

export const REQUEST_BODY_LIMIT = 64 * 1024 * 1024
export const SHIM_MIN_PACING_INTERVAL_MS = 400
export const SHIM_INLINE_COOLDOWN_WAIT_MAX_MS = 15_000
const SHIM_HALF_OPEN_BUSY_RETRY_MS = 5_000
const SSE_FIRST_FRAME_PEEK_MAX_BYTES = 64 * 1024

// Fetch spec bad ports that Node's undici `fetch` refuses to connect to
const FETCH_BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6697, 10080,
])

export class RequestBodyTooLargeError extends Error {
  constructor(readonly limitBytes: number) {
    super(`request body too large (limit ${limitBytes} bytes)`)
    this.name = 'RequestBodyTooLargeError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isJsonContentType(req: IncomingMessage): boolean {
  const ct = req.headers['content-type']
  return typeof ct === 'string' && ct.trim().toLowerCase().startsWith('application/json')
}

function verifyBearerSecret(authHeader: string | undefined, expectedSecret: string): boolean {
  if (typeof authHeader !== 'string') return false
  const match = /^Bearer\s+(\S+)$/iu.exec(authHeader.trim())
  if (match === null || !match[1]) return false
  const actual = Buffer.from(match[1], 'utf8')
  const expected = Buffer.from(expectedSecret, 'utf8')
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > REQUEST_BODY_LIMIT) {
        chunks.length = 0
        req.removeAllListeners('data')
        req.removeAllListeners('end')
        req.pause()
        reject(new RequestBodyTooLargeError(REQUEST_BODY_LIMIT))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function writeJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload)),
    ...(extraHeaders ?? {}),
  })
  res.end(payload)
}

function writeOpenAiError(
  res: ServerResponse,
  status: number,
  type: string,
  code: string,
  message: string,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  let headers: Record<string, string> | undefined = extraHeaders ? { ...extraHeaders } : undefined
  if (status === 429) {
    headers ??= {}
    if (headers['retry-after-ms'] === undefined && headers['Retry-After'] === undefined) {
      headers['Retry-After'] = '5'
      headers['retry-after-ms'] = '5000'
    } else if (headers['Retry-After'] === undefined && headers['retry-after-ms'] !== undefined) {
      const ms = Number(headers['retry-after-ms'])
      headers['Retry-After'] = String(Math.max(1, Math.ceil((Number.isFinite(ms) ? ms : 5_000) / 1000)))
    } else if (headers['retry-after-ms'] === undefined && headers['Retry-After'] !== undefined) {
      const sec = Number(headers['Retry-After'])
      headers['retry-after-ms'] = String(Math.max(1_000, Math.round((Number.isFinite(sec) ? sec : 5) * 1000)))
    }
  }
  writeJson(
    res,
    status,
    {
      error: {
        message: redactSecrets(message),
        type,
        code,
      },
    },
    headers,
  )
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  const name = (error as { name?: unknown } | null)?.name
  return name === 'AbortError'
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) {
    const err = new Error('The operation was aborted')
    err.name = 'AbortError'
    return Promise.reject(err)
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      const err = new Error('The operation was aborted')
      err.name = 'AbortError'
      reject(err)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function formatRateLimitHeaders(retryAfterMs: number, shouldRetryFalse = false): Record<string, string> {
  const clampedMs = Math.max(1_000, Math.round(retryAfterMs))
  const sec = Math.max(1, Math.ceil(clampedMs / 1000))
  return {
    'Retry-After': String(sec),
    'retry-after-ms': String(clampedMs),
    ...(shouldRetryFalse ? { 'x-should-retry': 'false' } : {}),
  }
}

/**
 * Peek the first non-empty SSE `data:` frame before sending HTTP 200 headers.
 * If the gateway emitted a business error JSON inside an HTTP 200 `text/event-stream`
 * response (`code !== 0 && !choices`, or top-level `error`), throw `XiaohuanxiongUpstreamError`
 * so the request enters normal 401 refresh / pool failover instead of producing a fake empty reply.
 * Otherwise replay all peeked bytes seamlessly.
 */
async function peekSseFirstFrame(
  body: ReadableStream<Uint8Array>,
): Promise<ReadableStream<Uint8Array>> {
  const reader = body.getReader()
  const buffered: Uint8Array[] = []
  const decoder = new TextDecoder('utf-8')
  let bufferedBytes = 0
  let text = ''
  let firstDataPayload: string | undefined

  const tryExtractFirstData = (buf: string, eof: boolean): string | undefined => {
    const lines = buf.split(/\r?\n/u)
    const limit = eof ? lines.length : Math.max(0, lines.length - 1)
    for (let i = 0; i < limit; i += 1) {
      const line = lines[i]!
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (payload === '' || payload === '[DONE]') continue
      return payload
    }
    return undefined
  }

  try {
    while (bufferedBytes < SSE_FIRST_FRAME_PEEK_MAX_BYTES) {
      const { value, done } = await reader.read()
      if (done) {
        text += decoder.decode()
        firstDataPayload = tryExtractFirstData(text, true)
        break
      }
      if (value !== undefined && value.byteLength > 0) {
        buffered.push(value)
        bufferedBytes += value.byteLength
        text += decoder.decode(value, { stream: true })
        firstDataPayload = tryExtractFirstData(text, false)
        if (firstDataPayload !== undefined) break
      }
    }
  } catch (error: unknown) {
    reader.releaseLock()
    throw error
  }

  if (firstDataPayload !== undefined) {
    let parsed: unknown
    try {
      parsed = JSON.parse(firstDataPayload)
    } catch {
      parsed = undefined
    }
    if (
      isRecord(parsed) &&
      ((typeof parsed['code'] === 'number' && parsed['code'] !== 0 && !Array.isArray(parsed['choices'])) ||
        isRecord(parsed['error']))
    ) {
      await reader.cancel().catch(() => undefined)
      const retryAfterMs = parseUpstreamRetryAfterMs(undefined, parsed, firstDataPayload)
      const classified = classifyUpstreamFailure(200, parsed, firstDataPayload, undefined, retryAfterMs)
      throw new XiaohuanxiongUpstreamError(
        classified,
        200,
        typeof parsed['code'] === 'number' ? parsed['code'] : undefined,
      )
    }
  }

  let index = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index < buffered.length) {
        controller.enqueue(buffered[index]!)
        index += 1
        return
      }
      const { value, done } = await reader.read()
      if (done) {
        controller.close()
        return
      }
      if (value !== undefined) {
        controller.enqueue(value)
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined)
    },
  })
}

/**
 * Normalize one parsed OpenAI SSE chunk JSON object:
 * - Promotes `delta.reasoning` to `delta.reasoning_content` if `reasoning_content` is absent.
 * - Normalizes `sn-sensenova-*` pseudo-tool-call XML if buffered.
 */
function normalizeChunkPayload(chunk: Record<string, unknown>): Record<string, unknown> {
  const choices = chunk['choices']
  if (!Array.isArray(choices) || choices.length === 0) return chunk
  let mutated = false
  const nextChoices = choices.map(choice => {
    if (!isRecord(choice) || !isRecord(choice['delta'])) return choice
    const delta = choice['delta']
    if (
      delta['reasoning_content'] === undefined &&
      typeof delta['reasoning'] === 'string' &&
      delta['reasoning'] !== ''
    ) {
      mutated = true
      const nextDelta = { ...delta, reasoning_content: delta['reasoning'] }
      return { ...choice, delta: nextDelta }
    }
    return choice
  })
  return mutated ? { ...chunk, choices: nextChoices } : chunk
}

/**
 * Pipe an upstream SSE `ReadableStream<Uint8Array>` to `res`, guaranteeing:
 * - Clean `\n\n` event framing (never glues `[DONE]` onto an unterminated frame)
 * - `delta.reasoning` -> `delta.reasoning_content` normalization
 * - Optional SenseNova XML `<tool_call><function=...>` pseudo-tool-call recovery
 * - Synthetic `data: [DONE]\n\n` terminator if upstream omitted it
 */
async function pipeNormalizedSseStream(
  upstreamBody: ReadableStream<Uint8Array>,
  res: ServerResponse,
  options: {
    recoverPseudoTools: boolean
    modelId: string
    logger?: ShimLogger | undefined
  },
): Promise<void> {
  const decoder = new TextDecoder('utf-8')
  const source = Readable.fromWeb(upstreamBody as Parameters<typeof Readable.fromWeb>[0])
  let carry = ''
  let sawDone = false
  let sawNativeToolCalls = false
  let holdingPseudoXml = false
  let heldContent = ''
  let templateChunk: Record<string, unknown> = {
    id: `chatcmpl-${Date.now()}`,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: options.modelId,
  }

  const writeSseData = (dataPayload: string): void => {
    if (!res.writableEnded && res.writable) {
      res.write(`data: ${dataPayload}\n\n`)
    }
  }

  const flushHeldPseudoContent = (forceEmitFinish: boolean): void => {
    if (!holdingPseudoXml) return
    holdingPseudoXml = false
    const { cleanedContent, toolCalls } = extractSenseNovaPseudoToolCalls(heldContent)
    heldContent = ''
    if (cleanedContent !== '') {
      writeSseData(
        JSON.stringify({
          ...templateChunk,
          choices: [{ index: 0, delta: { content: cleanedContent }, finish_reason: null }],
        }),
      )
    }
    if (toolCalls.length > 0) {
      sawNativeToolCalls = true
      writeSseData(
        JSON.stringify({
          ...templateChunk,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: toolCalls.map((tc, idx) => ({
                  index: idx,
                  id: tc.id,
                  type: 'function',
                  function: tc.function,
                })),
              },
              finish_reason: null,
            },
          ],
        }),
      )
      if (forceEmitFinish) {
        writeSseData(
          JSON.stringify({
            ...templateChunk,
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          }),
        )
      }
    }
  }

  const processDataLine = (rawData: string): void => {
    const trimmed = rawData.trim()
    if (trimmed === '') return
    if (trimmed === '[DONE]') {
      flushHeldPseudoContent(true)
      sawDone = true
      writeSseData('[DONE]')
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      writeSseData(trimmed)
      return
    }

    if (!isRecord(parsed)) {
      writeSseData(trimmed)
      return
    }

    const normalized = normalizeChunkPayload(parsed)
    if (typeof normalized['id'] === 'string') {
      templateChunk = {
        id: normalized['id'],
        object: 'chat.completion.chunk',
        created:
          typeof normalized['created'] === 'number'
            ? normalized['created']
            : Math.floor(Date.now() / 1000),
        model: typeof normalized['model'] === 'string' ? normalized['model'] : options.modelId,
      }
    }

    const choices = Array.isArray(normalized['choices']) ? normalized['choices'] : []
    const firstChoice = choices.length > 0 && isRecord(choices[0]) ? choices[0] : undefined
    const delta = firstChoice && isRecord(firstChoice['delta']) ? firstChoice['delta'] : undefined

    if (delta && Array.isArray(delta['tool_calls']) && delta['tool_calls'].length > 0) {
      sawNativeToolCalls = true
      if (holdingPseudoXml && heldContent !== '') {
        holdingPseudoXml = false
        writeSseData(
          JSON.stringify({
            ...templateChunk,
            choices: [{ index: 0, delta: { content: heldContent }, finish_reason: null }],
          }),
        )
        heldContent = ''
      }
    }

    if (options.recoverPseudoTools && !sawNativeToolCalls && delta && typeof delta['content'] === 'string') {
      const piece = delta['content']
      if (holdingPseudoXml || piece.includes('<tool_call')) {
        holdingPseudoXml = true
        heldContent += piece
        // Emit any reasoning_content present in the same chunk so thinking streams live
        if (typeof delta['reasoning_content'] === 'string' && delta['reasoning_content'] !== '') {
          writeSseData(
            JSON.stringify({
              ...normalized,
              choices: [
                {
                  ...firstChoice,
                  delta: { reasoning_content: delta['reasoning_content'] },
                  finish_reason: null,
                },
              ],
            }),
          )
        }
        if (typeof firstChoice?.['finish_reason'] === 'string' && firstChoice['finish_reason'] !== '') {
          flushHeldPseudoContent(false)
          const finishReason = sawNativeToolCalls ? 'tool_calls' : firstChoice['finish_reason']
          writeSseData(
            JSON.stringify({
              ...templateChunk,
              choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
            }),
          )
        }
        return
      }
    }

    if (
      holdingPseudoXml &&
      firstChoice &&
      typeof firstChoice['finish_reason'] === 'string' &&
      firstChoice['finish_reason'] !== ''
    ) {
      flushHeldPseudoContent(false)
      const finishReason = sawNativeToolCalls ? 'tool_calls' : firstChoice['finish_reason']
      writeSseData(
        JSON.stringify({
          ...normalized,
          choices: [{ ...firstChoice, delta: {}, finish_reason: finishReason }],
        }),
      )
      return
    }

    writeSseData(JSON.stringify(normalized))
  }

  const processEventBlock = (block: string): void => {
    const lines = block.split(/\r?\n/u)
    const dataLines: string[] = []
    for (const line of lines) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart())
      }
    }
    if (dataLines.length > 0) {
      processDataLine(dataLines.join('\n'))
    }
  }

  try {
    for await (const chunk of source) {
      carry += decoder.decode(chunk as Buffer, { stream: true })
      let match: RegExpExecArray | null
      while ((match = /\r?\n\r?\n/u.exec(carry)) !== null) {
        const block = carry.slice(0, match.index)
        carry = carry.slice(match.index + match[0].length)
        processEventBlock(block)
      }
    }
    carry += decoder.decode()
    if (carry.trim() !== '') {
      processEventBlock(carry)
    }
  } catch (error: unknown) {
    if ((error as { name?: string } | null)?.name !== 'AbortError') {
      options.logger?.warn('dsh-connect-xiaohuanxiong: upstream SSE stream interrupted', redactSecrets(error))
    }
  }

  flushHeldPseudoContent(true)
  if (!sawDone) {
    writeSseData('[DONE]')
  }
}

/**
 * Convert a non-stream JSON `chat.completion` object into SSE frames when the caller
 * requested `stream: true` but upstream returned `application/json`.
 */
function writeJsonCompletionAsSse(
  payload: Record<string, unknown>,
  res: ServerResponse,
  modelId: string,
  recoverPseudoTools: boolean,
): void {
  const id = typeof payload['id'] === 'string' ? payload['id'] : `chatcmpl-${Date.now()}`
  const created =
    typeof payload['created'] === 'number' ? payload['created'] : Math.floor(Date.now() / 1000)
  const model = typeof payload['model'] === 'string' ? payload['model'] : modelId
  const choices = Array.isArray(payload['choices']) ? payload['choices'] : []
  const first = choices.length > 0 && isRecord(choices[0]) ? choices[0] : {}
  const msg = isRecord(first['message']) ? first['message'] : {}

  let content = typeof msg['content'] === 'string' ? msg['content'] : ''
  const reasoning =
    typeof msg['reasoning_content'] === 'string'
      ? msg['reasoning_content']
      : typeof msg['reasoning'] === 'string'
        ? msg['reasoning']
        : ''
  let toolCalls = Array.isArray(msg['tool_calls']) ? msg['tool_calls'] : []
  let finishReason = typeof first['finish_reason'] === 'string' ? first['finish_reason'] : 'stop'

  if (recoverPseudoTools && toolCalls.length === 0 && content.includes('<tool_call>')) {
    const recovered = extractSenseNovaPseudoToolCalls(content)
    if (recovered.toolCalls.length > 0) {
      content = recovered.cleanedContent
      toolCalls = recovered.toolCalls
      finishReason = 'tool_calls'
    }
  }

  const emit = (obj: unknown): void => {
    res.write(`data: ${JSON.stringify(obj)}\n\n`)
  }

  emit({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
  })
  if (reasoning !== '') {
    emit({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta: { reasoning_content: reasoning }, finish_reason: null }],
    })
  }
  if (content !== '') {
    emit({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta: { content }, finish_reason: null }],
    })
  }
  if (toolCalls.length > 0) {
    emit({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: toolCalls.map((tc, idx) =>
              isRecord(tc) ? { index: idx, ...tc } : tc,
            ),
          },
          finish_reason: null,
        },
      ],
    })
  }
  emit({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
  })
  if (isRecord(payload['usage'])) {
    emit({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [],
      usage: payload['usage'],
    })
  }
  res.write('data: [DONE]\n\n')
}

/**
 * Assemble a non-stream `chat.completion` JSON response if the caller requested
 * `stream: false` and upstream responded with `text/event-stream`.
 */
async function collectSseIntoJsonCompletion(
  upstreamBody: ReadableStream<Uint8Array>,
  modelId: string,
  recoverPseudoTools: boolean,
): Promise<Record<string, unknown>> {
  const decoder = new TextDecoder('utf-8')
  const source = Readable.fromWeb(upstreamBody as Parameters<typeof Readable.fromWeb>[0])
  let raw = ''
  for await (const chunk of source) {
    raw += decoder.decode(chunk as Buffer, { stream: true })
  }
  raw += decoder.decode()

  let id = `chatcmpl-${Date.now()}`
  let created = Math.floor(Date.now() / 1000)
  let model = modelId
  let content = ''
  let reasoning = ''
  let finishReason = 'stop'
  let usage: Record<string, unknown> | undefined
  const toolCallsByIndex = new Map<
    number,
    { id: string; type: 'function'; function: { name: string; arguments: string } }
  >()

  for (const line of raw.split(/\r?\n/u)) {
    if (!line.startsWith('data:')) continue
    const data = line.slice(5).trim()
    if (data === '' || data === '[DONE]') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(data)
    } catch {
      continue
    }
    if (!isRecord(parsed)) continue
    if (typeof parsed['id'] === 'string') id = parsed['id']
    if (typeof parsed['created'] === 'number') created = parsed['created']
    if (typeof parsed['model'] === 'string') model = parsed['model']
    if (isRecord(parsed['usage'])) usage = parsed['usage']

    const choices = Array.isArray(parsed['choices']) ? parsed['choices'] : []
    const c0 = choices.length > 0 && isRecord(choices[0]) ? choices[0] : undefined
    if (c0 === undefined) continue
    if (typeof c0['finish_reason'] === 'string' && c0['finish_reason'] !== '') {
      finishReason = c0['finish_reason']
    }
    const delta = isRecord(c0['delta']) ? c0['delta'] : undefined
    if (delta === undefined) continue
    if (typeof delta['content'] === 'string') content += delta['content']
    if (typeof delta['reasoning_content'] === 'string') reasoning += delta['reasoning_content']
    else if (typeof delta['reasoning'] === 'string') reasoning += delta['reasoning']

    if (Array.isArray(delta['tool_calls'])) {
      for (const tc of delta['tool_calls']) {
        if (!isRecord(tc)) continue
        const idx = typeof tc['index'] === 'number' ? tc['index'] : 0
        const existing = toolCallsByIndex.get(idx) ?? {
          id: typeof tc['id'] === 'string' ? tc['id'] : `call_${idx}`,
          type: 'function' as const,
          function: { name: '', arguments: '' },
        }
        if (typeof tc['id'] === 'string' && tc['id'] !== '') existing.id = tc['id']
        if (isRecord(tc['function'])) {
          if (typeof tc['function']['name'] === 'string') {
            existing.function.name += tc['function']['name']
          }
          if (typeof tc['function']['arguments'] === 'string') {
            existing.function.arguments += tc['function']['arguments']
          }
        }
        toolCallsByIndex.set(idx, existing)
      }
    }
  }

  let toolCalls = [...toolCallsByIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v)

  if (recoverPseudoTools && toolCalls.length === 0 && content.includes('<tool_call>')) {
    const recovered = extractSenseNovaPseudoToolCalls(content)
    if (recovered.toolCalls.length > 0) {
      content = recovered.cleanedContent
      toolCalls = recovered.toolCalls
      finishReason = 'tool_calls'
    }
  }

  const message: Record<string, unknown> = {
    role: 'assistant',
    content: toolCalls.length > 0 && content === '' ? null : content,
  }
  if (reasoning !== '') message['reasoning_content'] = reasoning
  if (toolCalls.length > 0) message['tool_calls'] = toolCalls

  return {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: finishReason,
      },
    ],
    ...(usage === undefined ? {} : { usage }),
  }
}

async function listenOnReachableLoopbackPort(server: Server): Promise<number> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const port = await new Promise<number>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        if (addr === null || typeof addr === 'string') {
          reject(new Error('Expected TCP AddressInfo on 127.0.0.1'))
          return
        }
        resolve(addr.port)
      })
    })
    if (!FETCH_BAD_PORTS.has(port)) return port
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  throw new Error('Failed to allocate a client-reachable loopback port')
}

export function createXiaohuanxiongShim(options: XiaohuanxiongShimOptions): XiaohuanxiongShim {
  const secret = randomBytes(32).toString('base64url')
  let boundPort = 0

  // Runtime per-account concurrency, pacing, and half-open probe tracking
  const inFlightByAccount = new Map<string, number>()
  const nextDispatchAtByAccount = new Map<string, number>()
  const halfOpenProbeInFlight = new Set<string>()

  const incrementInFlight = (accountId: string): void => {
    inFlightByAccount.set(accountId, (inFlightByAccount.get(accountId) ?? 0) + 1)
  }

  const decrementInFlight = (accountId: string): void => {
    const next = (inFlightByAccount.get(accountId) ?? 1) - 1
    if (next <= 0) {
      inFlightByAccount.delete(accountId)
    } else {
      inFlightByAccount.set(accountId, next)
    }
  }

  const paceAccountDispatch = async (accountId: string, signal: AbortSignal): Promise<void> => {
    const now = Date.now()
    const scheduledAt = Math.max(now, nextDispatchAtByAccount.get(accountId) ?? 0)
    nextDispatchAtByAccount.set(accountId, scheduledAt + SHIM_MIN_PACING_INTERVAL_MS)
    const waitMs = scheduledAt - now
    if (waitMs > 0) {
      await abortableSleep(waitMs, signal)
    }
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // Gate 1 & 2: Host and Origin MUST be loopback on every route
    if (!hostIsLoopback(req.headers.host)) {
      writeOpenAiError(res, 403, 'forbidden', 'forbidden_host', 'Non-loopback Host header rejected')
      return
    }
    if (!originIsLoopback(req.headers.origin)) {
      writeOpenAiError(res, 403, 'forbidden', 'forbidden_origin', 'Non-loopback Origin header rejected')
      return
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1')

    if (url.pathname === '/healthz') {
      if (req.method !== 'GET') {
        writeOpenAiError(res, 405, 'invalid_request_error', 'method_not_allowed', 'Method not allowed')
        return
      }
      writeJson(res, 200, { ok: true })
      return
    }

    // Gate 3: Every `/v1/*` route requires timing-safe Bearer secret match
    if (!verifyBearerSecret(req.headers.authorization, secret)) {
      writeOpenAiError(res, 401, 'authentication_error', 'unauthorized', 'Invalid loopback shim token')
      return
    }

    if (url.pathname === '/v1/models') {
      if (req.method !== 'GET') {
        writeOpenAiError(res, 405, 'invalid_request_error', 'method_not_allowed', 'Method not allowed')
        return
      }
      const data = options.catalog.current().map(m => ({
        id: m.id,
        object: 'model',
        created: 0,
        owned_by: 'xiaohuanxiong',
      }))
      writeJson(res, 200, { object: 'list', data })
      return
    }

    if (url.pathname === '/v1/chat/completions') {
      if (req.method !== 'POST') {
        writeOpenAiError(res, 405, 'invalid_request_error', 'method_not_allowed', 'Method not allowed')
        return
      }
      // Gate 4: Content-Type JSON + 64 MiB body limit
      if (!isJsonContentType(req)) {
        writeOpenAiError(
          res,
          415,
          'invalid_request_error',
          'unsupported_media_type',
          'Content-Type must be application/json',
        )
        return
      }

      let bodyBuf: Buffer
      try {
        bodyBuf = await readBody(req)
      } catch (error: unknown) {
        if (error instanceof RequestBodyTooLargeError) {
          writeOpenAiError(
            res,
            413,
            'invalid_request_error',
            'payload_too_large',
            `prompt is too long: ${error.message}`,
          )
          return
        }
        writeOpenAiError(res, 400, 'invalid_request_error', 'bad_body', redactSecrets(error))
        return
      }

      let rawBody: unknown
      try {
        rawBody = JSON.parse(bodyBuf.toString('utf8'))
      } catch {
        writeOpenAiError(res, 400, 'invalid_request_error', 'invalid_json', 'Malformed JSON request body')
        return
      }
      if (!isRecord(rawBody)) {
        writeOpenAiError(
          res,
          400,
          'invalid_request_error',
          'invalid_json',
          'Chat completions body must be a JSON object',
        )
        return
      }

      const abortController = new AbortController()
      const onClientClose = (): void => {
        if (!res.writableEnded) abortController.abort()
      }
      res.on('close', onClientClose)

      try {
        const prepared = prepareXiaohuanxiongChatBody(rawBody, options.catalog, {
          defaultThinkingLevel: options.defaultThinkingLevel?.(),
        })
        const recoverPseudoTools =
          prepared.hasTools || prepared.modelId.toLowerCase().includes('sensenova')

        const mode = options.accountMode?.() ?? 'manual'
        const poolStrategy = options.poolStrategy?.()
        const poolExcludedAccountIds = options.poolExcludedAccountIds?.()
        const poolCreditFloor = options.poolCreditFloor?.()
        const shieldEnabled = options.rateLimitShield?.() !== false

        let candidates: XiaohuanxiongCredential[]
        let halfOpenAccountId: string | undefined

        if (options.auth.resolveRoutingResult) {
          const routed = await options.auth.resolveRoutingResult({
            modelId: prepared.modelId,
            accountMode: mode,
            ...(poolStrategy === undefined ? {} : { poolStrategy }),
            ...(poolExcludedAccountIds === undefined ? {} : { poolExcludedAccountIds }),
            ...(poolCreditFloor === undefined ? {} : { poolCreditFloor }),
            ...(options.poolStore === undefined ? {} : { poolStore: options.poolStore }),
            inFlightByAccount,
          })
          if (routed.kind === 'candidates') {
            candidates = routed.credentials
          } else if (routed.kind === 'all-cooling') {
            const remainingMs = routed.earliestRetryAtMs - Date.now()
            if (shieldEnabled && remainingMs <= SHIM_INLINE_COOLDOWN_WAIT_MAX_MS) {
              if (remainingMs > 0) {
                await abortableSleep(remainingMs, abortController.signal)
              }
              if (halfOpenProbeInFlight.has(routed.earliestAccountId)) {
                writeOpenAiError(
                  res,
                  429,
                  'rate_limit_error',
                  'model_busy',
                  `账号池正在尝试恢复探测，请 ${Math.ceil(SHIM_HALF_OPEN_BUSY_RETRY_MS / 1000)}s 后重试。`,
                  formatRateLimitHeaders(SHIM_HALF_OPEN_BUSY_RETRY_MS, false),
                )
                return
              }
              halfOpenAccountId = routed.earliestAccountId
              halfOpenProbeInFlight.add(halfOpenAccountId)
              candidates = [routed.earliestCredential]
            } else {
              const clampedMs = Math.max(1_000, remainingMs)
              const waitSec = Math.max(1, Math.ceil(clampedMs / 1000))
              writeOpenAiError(
                res,
                429,
                'rate_limit_error',
                'model_busy',
                `账号池中全部 ${routed.coolingCount}/${routed.totalInPool} 个账号正在限流冷却中（最快 ${waitSec}s 后恢复）。请稍后重试，或添加更多账号 / 在设置中点击清除冷却。 (All pool accounts cooling down; retry in ${waitSec}s)`,
                formatRateLimitHeaders(clampedMs, true),
              )
              return
            }
          } else {
            const status =
              routed.reason === 'auth-failed' || routed.reason === 'expired-iam'
                ? 401
                : routed.reason === 'out-of-credit' || routed.reason === 'below-credit-floor'
                  ? 429
                  : 503
            const openAiType =
              status === 401
                ? 'authentication_error'
                : status === 429
                  ? 'insufficient_quota'
                  : 'service_unavailable'
            const openAiCode =
              status === 401
                ? 'invalid_api_key'
                : status === 429
                  ? 'quota_exceeded'
                  : 'pool_unavailable'
            writeOpenAiError(
              res,
              status,
              openAiType,
              openAiCode,
              `账号池当前无可用健康账号（原因：${routed.reason}）。请检查设置中的账号状态、积分阈值或重新登录。 (No healthy account in pool: ${routed.reason})`,
              { 'x-should-retry': 'false' },
            )
            return
          }
        } else if (options.auth.resolveRoutingCandidates) {
          candidates = await options.auth.resolveRoutingCandidates({
            modelId: prepared.modelId,
            accountMode: mode,
            ...(poolStrategy === undefined ? {} : { poolStrategy }),
            ...(poolExcludedAccountIds === undefined ? {} : { poolExcludedAccountIds }),
            ...(poolCreditFloor === undefined ? {} : { poolCreditFloor }),
            ...(options.poolStore === undefined ? {} : { poolStore: options.poolStore }),
            inFlightByAccount,
          })
        } else {
          candidates = [await options.auth.acquireValidCredential({ signal: abortController.signal })]
        }

        // Local pre-flight cooldown circuit-breaker in `manual` mode (behind `rateLimitShield`)
        if (mode === 'manual' && shieldEnabled && options.poolStore && candidates.length > 0) {
          const activeId = canonicalAccountId(candidates[0]!)
          const poolState = await options.poolStore.read().catch(() => undefined)
          const probe = poolState?.probes[activeId]
          const appliesToModel =
            probe?.outcome === 'rate-limited' &&
            (probe.rateLimitScope !== 'model' || probe.modelId === prepared.modelId)
          if (appliesToModel && probe.retryAtMs !== undefined) {
            const remainingMs = probe.retryAtMs - Date.now()
            if (remainingMs > SHIM_INLINE_COOLDOWN_WAIT_MAX_MS) {
              const waitSec = Math.max(1, Math.ceil(remainingMs / 1000))
              writeOpenAiError(
                res,
                429,
                'rate_limit_error',
                'model_busy',
                `当前账号触发上游限流，冷却保护中（剩余 ${waitSec}s）。请稍后重试，或在设置中开启账号池 / 切换账号 / 点击「清除冷却」。 (Account rate-limited; retry in ${waitSec}s)`,
                formatRateLimitHeaders(remainingMs, true),
              )
              return
            }
            if (remainingMs > 0) {
              await abortableSleep(remainingMs, abortController.signal)
              if (halfOpenProbeInFlight.has(activeId)) {
                writeOpenAiError(
                  res,
                  429,
                  'rate_limit_error',
                  'model_busy',
                  `当前账号正在尝试恢复探测，请 ${Math.ceil(SHIM_HALF_OPEN_BUSY_RETRY_MS / 1000)}s 后重试。`,
                  formatRateLimitHeaders(SHIM_HALF_OPEN_BUSY_RETRY_MS, false),
                )
                return
              }
              halfOpenAccountId = activeId
              halfOpenProbeInFlight.add(halfOpenAccountId)
            }
          }
        }

        const sessionId = `dsh-${randomUUID()}`
        const turnId = `turn-${randomUUID()}`
        const extraHeaders = {
          'X-RACCOON-Session-ID': sessionId,
          'X-RACCOON-Turn-ID': turnId,
        }

        const maxAttempts = mode === 'pool' ? Math.min(5, candidates.length) : 1
        let credential = candidates[0]!
        let activeInFlightAccountId: string | undefined
        let upstreamRes: Awaited<ReturnType<XiaohuanxiongUpstreamClient['chatCompletions']>> | undefined
        let lastError: unknown

        try {
          for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
            const candidate = candidates[attempt]!
            credential = options.auth.ensureFreshCredential
              ? await options.auth.ensureFreshCredential(candidate, { signal: abortController.signal })
              : candidate
            const accountId = canonicalAccountId(credential)

            if (shieldEnabled) {
              await paceAccountDispatch(accountId, abortController.signal)
            }

            incrementInFlight(accountId)
            activeInFlightAccountId = accountId

            try {
              const callAndPeek = async (
                cred: XiaohuanxiongCredential,
              ): Promise<Awaited<ReturnType<XiaohuanxiongUpstreamClient['chatCompletions']>>> => {
                const rawRes = await options.client.chatCompletions(
                  cred,
                  prepared.upstreamBody,
                  abortController.signal,
                  extraHeaders,
                )
                if (rawRes.kind === 'sse') {
                  const peekedBody = await peekSseFirstFrame(rawRes.body)
                  return { ...rawRes, body: peekedBody }
                }
                return rawRes
              }

              try {
                upstreamRes = await callAndPeek(credential)
              } catch (error: unknown) {
                // Single automatic refresh + retry on upstream 401 / 200003 before failover
                if (error instanceof XiaohuanxiongUpstreamError && error.classified.kind === 'auth') {
                  const refreshed = options.auth.ensureFreshCredential
                    ? await options.auth.ensureFreshCredential(credential, {
                        forceRefresh: true,
                        rejectedToken: credential.accessToken,
                        signal: abortController.signal,
                      })
                    : await options.auth.acquireValidCredential({
                        forceRefresh: true,
                        rejectedToken: credential.accessToken,
                        signal: abortController.signal,
                      })
                  credential = refreshed
                  upstreamRes = await callAndPeek(credential)
                } else {
                  throw error
                }
              }

              if (options.poolStore) {
                const healPromise =
                  typeof options.poolStore.recordSuccess === 'function'
                    ? options.poolStore.recordSuccess(accountId, prepared.modelId)
                    : options.poolStore.recordLastRouted(accountId)
                await healPromise.catch(() => undefined)
              }
              break
            } catch (error: unknown) {
              decrementInFlight(accountId)
              activeInFlightAccountId = undefined
              lastError = error

              // Never poison pool state on client aborts
              if (isAbortError(error, abortController.signal)) {
                throw error
              }

              if (
                options.poolStore &&
                (error instanceof XiaohuanxiongUpstreamError || isXiaohuanxiongAuthError(error))
              ) {
                const prevState = await options.poolStore.read().catch(() => undefined)
                const prevProbe = prevState?.probes[accountId]
                const status =
                  error instanceof XiaohuanxiongUpstreamError ? error.classified.httpStatus : 401
                const bizCode =
                  error instanceof XiaohuanxiongUpstreamError
                    ? error.bizCode
                    : error.bizCode
                const code =
                  error instanceof XiaohuanxiongUpstreamError
                    ? error.classified.openAiCode
                    : undefined
                const retryAfterMs =
                  error instanceof XiaohuanxiongUpstreamError ? error.retryAfterMs : undefined
                const rateLimitScope =
                  error instanceof XiaohuanxiongUpstreamError ? error.rateLimitScope : undefined

                const failed = outcomeOfFailure({
                  status,
                  bizCode,
                  code,
                  message: error instanceof Error ? error.message : String(error),
                  retryAfterMs,
                  prevProbe,
                  rateLimitScope,
                  progressiveBackoff: shieldEnabled,
                })
                if (failed.outcome !== undefined) {
                  await options.poolStore
                    .recordProbe(accountId, {
                      outcome: failed.outcome,
                      atMs: Date.now(),
                      source: 'live-request',
                      modelId: prepared.modelId,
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
                mode === 'pool' &&
                attempt + 1 < maxAttempts &&
                (isXiaohuanxiongAuthError(error) ||
                  (error instanceof XiaohuanxiongUpstreamError &&
                    (error.classified.kind === 'rate_limit' ||
                      error.classified.kind === 'quota' ||
                      error.classified.kind === 'auth' ||
                      error.classified.kind === 'server')))
              if (!retryableOnAnotherAccount) {
                throw error
              }
            }
          }

          if (upstreamRes === undefined) {
            throw lastError ?? new Error('No upstream response available')
          }

          const isFree = options.isFreeModel?.(prepared.modelId) === true
          const captureTurnPoints = async (): Promise<void> => {
            if (isFree) return
            const reqId = req.headers[XIAOHUANXIONG_POINTS_HEADER]
            if (reqId !== undefined && options.showTurnPoints?.() === true) {
              const pts =
                options.fetchTurnPoints !== undefined
                  ? await options.fetchTurnPoints(credential, { sessionId, turnId }).catch(() => null)
                  : options.fetchSessionPoints !== undefined
                    ? await options.fetchSessionPoints(credential, sessionId).catch(() => null)
                    : null
              if (pts !== null) {
                recordXiaohuanxiongPoints(reqId, pts)
              }
            }
          }

          const notifyTurnFinished = (): void => {
            if (options.onTurnFinished === undefined) return
            const aid = canonicalAccountId(credential)
            void Promise.resolve(options.onTurnFinished(credential, aid)).catch(() => undefined)
          }

          if (prepared.wantsStream) {
            res.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive',
              'X-Accel-Buffering': 'no',
            })
            if (upstreamRes.kind === 'sse') {
              await pipeNormalizedSseStream(upstreamRes.body, res, {
                recoverPseudoTools,
                modelId: prepared.modelId,
                logger: options.logger,
              })
            } else {
              writeJsonCompletionAsSse(upstreamRes.payload, res, prepared.modelId, recoverPseudoTools)
            }
            await captureTurnPoints()
            if (!res.writableEnded) res.end()
            notifyTurnFinished()
            return
          }

          // Non-streaming caller (`stream === false`)
          if (upstreamRes.kind === 'json') {
            let payload = upstreamRes.payload
            if (recoverPseudoTools && Array.isArray(payload['choices']) && isRecord(payload['choices'][0])) {
              const c0 = payload['choices'][0]
              const msg = isRecord(c0['message']) ? c0['message'] : undefined
              if (
                msg &&
                !Array.isArray(msg['tool_calls']) &&
                typeof msg['content'] === 'string' &&
                msg['content'].includes('<tool_call>')
              ) {
                const recovered = extractSenseNovaPseudoToolCalls(msg['content'])
                if (recovered.toolCalls.length > 0) {
                  payload = {
                    ...payload,
                    choices: [
                      {
                        ...c0,
                        finish_reason: 'tool_calls',
                        message: {
                          ...msg,
                          content: recovered.cleanedContent === '' ? null : recovered.cleanedContent,
                          tool_calls: recovered.toolCalls,
                        },
                      },
                    ],
                  }
                }
              }
            }
            await captureTurnPoints()
            writeJson(res, 200, payload)
            notifyTurnFinished()
            return
          }

          const collected = await collectSseIntoJsonCompletion(
            upstreamRes.body,
            prepared.modelId,
            recoverPseudoTools,
          )
          await captureTurnPoints()
          writeJson(res, 200, collected)
          notifyTurnFinished()
        } finally {
          if (activeInFlightAccountId !== undefined) {
            decrementInFlight(activeInFlightAccountId)
            activeInFlightAccountId = undefined
          }
          if (halfOpenAccountId !== undefined) {
            halfOpenProbeInFlight.delete(halfOpenAccountId)
            halfOpenAccountId = undefined
          }
        }
      } catch (error: unknown) {
        if (isAbortError(error, abortController.signal) || res.headersSent) {
          if (!res.writableEnded) res.end()
          return
        }
        if (isXiaohuanxiongAuthError(error)) {
          writeOpenAiError(
            res,
            401,
            'authentication_error',
            'invalid_api_key',
            error.message,
            { 'x-should-retry': 'false' },
          )
          return
        }
        if (isXiaohuanxiongPoolRoutingError(error)) {
          const openAiType =
            error.httpStatus === 401
              ? 'authentication_error'
              : error.code === 'POOL_ALL_COOLING'
                ? 'rate_limit_error'
                : error.httpStatus === 429
                  ? 'insufficient_quota'
                  : 'service_unavailable'
          const openAiCode =
            error.httpStatus === 401
              ? 'invalid_api_key'
              : error.code === 'POOL_ALL_COOLING'
                ? 'model_busy'
                : error.httpStatus === 429
                  ? 'quota_exceeded'
                  : 'pool_unavailable'
          const headers =
            error.httpStatus === 429 && error.retryAfterMs !== undefined
              ? formatRateLimitHeaders(error.retryAfterMs, true)
              : { 'x-should-retry': 'false' }
          writeOpenAiError(res, error.httpStatus, openAiType, openAiCode, error.message, headers)
          return
        }
        if (error instanceof XiaohuanxiongUpstreamError) {
          const c = error.classified
          if (c.httpStatus === 429) {
            const retryMs = error.retryAfterMs ?? 90_000
            const waitSec = Math.max(1, Math.ceil(retryMs / 1000))
            const msg =
              c.kind === 'rate_limit'
                ? `${c.message}（上游限流，建议 ${waitSec}s 后重试，或开启账号池 / 切换账号）`
                : c.message
            writeOpenAiError(
              res,
              429,
              c.openAiType,
              c.openAiCode,
              msg,
              formatRateLimitHeaders(retryMs, c.shouldRetryHeader === 'false'),
            )
            return
          }
          writeOpenAiError(
            res,
            c.httpStatus,
            c.openAiType,
            c.openAiCode,
            c.message,
            c.shouldRetryHeader === 'false'
              ? { 'x-should-retry': 'false', 'retry-after': '0' }
              : undefined,
          )
          return
        }
        writeOpenAiError(res, 502, 'upstream_error', 'upstream_error', redactSecrets(error))
      } finally {
        res.off('close', onClientClose)
      }
      return
    }

    writeOpenAiError(res, 404, 'invalid_request_error', 'not_found', `Unknown route ${url.pathname}`)
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((err: unknown) => {
      options.logger?.error('dsh-connect-xiaohuanxiong: unhandled shim error', redactSecrets(err))
      if (!res.headersSent) {
        writeOpenAiError(res, 500, 'server_error', 'internal_error', 'Internal shim error')
      } else if (!res.writableEnded) {
        res.end()
      }
    })
  })

  const ready = listenOnReachableLoopbackPort(server).then(port => {
    boundPort = port
  })

  return {
    ready,
    baseUrl(): string {
      if (boundPort === 0) throw new Error('XiaohuanxiongShim.baseUrl() accessed before ready')
      return `http://127.0.0.1:${boundPort}`
    },
    token(): string {
      return secret
    },
    close(): Promise<void> {
      return new Promise(resolve => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      })
    },
  }
}
