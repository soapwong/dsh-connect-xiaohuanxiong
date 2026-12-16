import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  adaptLegacyPiAiContext,
  createXiaohuanxiongAdapter,
  foldModernContext,
  repairAssistantTranscript,
  REQUEST_IMAGE_BUDGETS,
} from '../src/adapter.ts'
import { XiaohuanxiongAuthManager } from '../src/auth.ts'
import { XiaohuanxiongCatalog } from '../src/catalog.ts'
import { createXiaohuanxiongShim } from '../src/shim.ts'
import { XiaohuanxiongCredentialStore } from '../src/store.ts'
import {
  buildUpstreamHeaders,
  classifyUpstreamFailure,
  extractSenseNovaPseudoToolCalls,
  prepareXiaohuanxiongChatBody,
  XiaohuanxiongUpstreamClient,
} from '../src/upstream.ts'

function buildTestJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return `${header}.${payload}.supersecret`
}

function makeSseStream(frames: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame))
      }
      controller.close()
    },
  })
}

describe('upstream translation, loopback shim security/SSE/retry, and PiAiAdapter', () => {
  const dirs: string[] = []
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
  })

  it('strips reasoning_effort/thinking/enable_thinking, maps raccoon_thinking_level, and sets X-Org-Code only for non-personal', () => {
    const catalog = new XiaohuanxiongCatalog()
    const preparedNoDisable = prepareXiaohuanxiongChatBody(
      {
        model: 'raccoon-090dd3',
        messages: [{ role: 'user', content: 'hi' }],
        reasoning_effort: 'off',
        thinking: { type: 'disabled' },
        enable_thinking: false,
      },
      catalog,
    )
    expect(preparedNoDisable.upstreamBody['raccoon_thinking_level']).toBe('level_1')
    expect(preparedNoDisable.upstreamBody['reasoning_effort']).toBeUndefined()
    expect(preparedNoDisable.upstreamBody['thinking']).toBeUndefined()
    expect(preparedNoDisable.upstreamBody['enable_thinking']).toBeUndefined()

    const preparedCanDisable = prepareXiaohuanxiongChatBody(
      {
        model: 'sn-deepseek-v4-1-flash-1214',
        messages: [{ role: 'user', content: 'hi' }],
        reasoning_effort: 'high',
      },
      catalog,
    )
    expect(preparedCanDisable.upstreamBody['raccoon_thinking_level']).toBe('level_4')

    const personalHeaders = buildUpstreamHeaders({
      accessToken: 'tok_test',
      officeIdentity: 'personal',
    })
    expect(personalHeaders['X-Org-Code']).toBeUndefined()
    expect(personalHeaders['x-client-name']).toBe('raccoon-work')

    const orgHeaders = buildUpstreamHeaders({
      accessToken: 'tok_test',
      officeIdentity: 'org_sensetime',
    })
    expect(orgHeaders['X-Org-Code']).toBe('org_sensetime')
  })

  it('classifies AUTH, QUOTA, RATE_LIMIT, prompt-too-long context overflow, INVALID_REQUEST, and SERVER errors accurately', () => {
    expect(classifyUpstreamFailure(401, { message: 'expired' })).toMatchObject({
      kind: 'auth',
      httpStatus: 401,
      openAiType: 'authentication_error',
      openAiCode: 'invalid_api_key',
    })
    expect(classifyUpstreamFailure(200, { code: 200003, message: 'authorization_verify_error' })).toMatchObject({
      kind: 'auth',
      httpStatus: 401,
      openAiCode: 'invalid_api_key',
    })
    expect(classifyUpstreamFailure(429, { message: '套餐积分不足' })).toMatchObject({
      kind: 'quota',
      httpStatus: 429,
      openAiType: 'insufficient_quota',
      openAiCode: 'quota_exceeded',
    })
    expect(classifyUpstreamFailure(429, { code: 200109, message: '请求过于频繁' })).toMatchObject({
      kind: 'rate_limit',
      httpStatus: 429,
      openAiType: 'rate_limit_error',
      openAiCode: 'model_busy',
    })
    const ctxErr = classifyUpstreamFailure(400, { message: 'maximum context length exceeded' })
    expect(ctxErr.kind).toBe('context_length')
    expect(ctxErr.httpStatus).toBe(400)
    expect(ctxErr.message.startsWith('prompt is too long:')).toBe(true)

    expect(classifyUpstreamFailure(400, { message: 'bad parameter temperature' })).toMatchObject({
      kind: 'invalid_request',
      httpStatus: 400,
    })
    expect(classifyUpstreamFailure(503, { message: 'gateway timeout' })).toMatchObject({
      kind: 'server',
      httpStatus: 502,
      openAiType: 'upstream_error',
    })
  })

  it('recovers SenseNova XML pseudo-tool-calls when native tool_calls is absent', () => {
    const recovered = extractSenseNovaPseudoToolCalls(
      'Checking weather...\n<tool_call><function=get_weather><parameter=city>Shanghai</parameter><parameter=days>3</parameter></function></tool_call>',
    )
    expect(recovered.cleanedContent).toBe('Checking weather...')
    expect(recovered.toolCalls).toHaveLength(1)
    expect(recovered.toolCalls[0]?.function.name).toBe('get_weather')
    expect(JSON.parse(recovered.toolCalls[0]!.function.arguments)).toEqual({
      city: 'Shanghai',
      days: 3,
    })
  })

  it('enforces 4 security gates on loopback shim, retries 401 with token refresh, and streams through PiAiAdapter', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'xhx-shim-'))
    dirs.push(scratch)
    const store = new XiaohuanxiongCredentialStore({
      dshHome: join(scratch, 'dsh'),
      homeDir: join(scratch, 'home'),
      env: {},
    })

    const expFuture = Math.floor(Date.now() / 1000) + 3600
    const staleToken = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '100000000001', exp: expFuture })
    const freshToken = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '100000000001', exp: expFuture + 3600 })

    await store.saveCredential(
      {
        accessToken: staleToken,
        refreshToken: 'rt-valid',
        officeIdentity: 'org_demo',
      },
      'manual',
    )

    const seenBodies: Record<string, unknown>[] = []
    const seenHeaders: Headers[] = []
    let chatCalls = 0

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/web/auth/v1/refresh')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { access_token: freshToken, refresh_token: 'rt-next' },
          }),
          { status: 200 },
        )
      }
      if (url.endsWith('/api/web/llm/v2/chat/completions')) {
        chatCalls += 1
        const hdrs = new Headers(init?.headers)
        seenHeaders.push(hdrs)
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        seenBodies.push(body)

        // First attempt rejects staleToken with business code 200003 -> shim refreshes and retries!
        if (hdrs.get('authorization') === `Bearer ${staleToken}`) {
          return new Response(
            JSON.stringify({ code: 200003, message: 'provider authorization_verify_error' }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }

        const sse = makeSseStream([
          'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1797422278,"model":"raccoon-090dd3","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}\n\n',
          'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1797422278,"model":"raccoon-090dd3","choices":[{"index":0,"delta":{"reasoning_content":"Thinking step 1."},"finish_reason":null}]}\n\n',
          'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1797422278,"model":"raccoon-090dd3","choices":[{"index":0,"delta":{"content":"Hello from Raccoon!"},"finish_reason":null}]}\n\n',
          'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1797422278,"model":"raccoon-090dd3","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
          'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1797422278,"model":"raccoon-090dd3","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20}}\n\n',
          'data: [DONE]\n\n',
        ])
        return new Response(sse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }

    const catalog = new XiaohuanxiongCatalog()
    const auth = new XiaohuanxiongAuthManager(store, {
      origin: 'https://xiaohuanxiong.com',
      fetch: mockFetch,
    })
    const client = new XiaohuanxiongUpstreamClient({
      origin: 'https://xiaohuanxiong.com',
      fetch: mockFetch,
    })
    const shim = createXiaohuanxiongShim({ auth, client, catalog })
    await shim.ready

    try {
      // Gate checks:
      // 1) Wrong Origin -> 403
      const badOrigin = await fetch(`${shim.baseUrl()}/v1/models`, {
        headers: {
          Authorization: `Bearer ${shim.token()}`,
          Origin: 'https://evil.example.com',
        },
      })
      expect(badOrigin.status).toBe(403)

      // 2) Missing/wrong Bearer -> 401
      const badAuth = await fetch(`${shim.baseUrl()}/v1/models`, {
        headers: { Authorization: 'Bearer wrong-token' },
      })
      expect(badAuth.status).toBe(401)

      // 3) Non-JSON POST -> 415
      const badCt = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${shim.token()}`,
          'Content-Type': 'text/plain',
        },
        body: '{}',
      })
      expect(badCt.status).toBe(415)

      // 4) Non-stream assembly + automatic 200003 refresh retry!
      const nonStreamRes = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${shim.token()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'raccoon-090dd3',
          messages: [{ role: 'user', content: 'Say hello' }],
          stream: false,
        }),
      })
      expect(nonStreamRes.status).toBe(200)
      expect(chatCalls).toBe(2) // 1 rejected with 200003 + 1 retried with refreshed token!
      expect(seenHeaders[1]?.get('x-org-code')).toBe('org_demo')
      const nonStreamJson = (await nonStreamRes.json()) as {
        choices: Array<{ message: { content: string; reasoning_content?: string } }>
      }
      expect(nonStreamJson.choices[0]?.message.content).toBe('Hello from Raccoon!')
      expect(nonStreamJson.choices[0]?.message.reasoning_content).toBe('Thinking step 1.')

      // 5) Real PiAiAdapter streaming call (with modern pi-ai 1.x foldModernContext + tools!)
      const { adapter } = createXiaohuanxiongAdapter({ shim, catalog })
      const models = await adapter.listModels('xiaohuanxiong')
      expect(models.length).toBe(10)

      const chunks: unknown[] = []
      for await (const chunk of adapter.stream({
        provider: 'xiaohuanxiong',
        model: 'raccoon-090dd3',
        system: 'You are Raccoon Assistant.',
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: 'Ping' }],
          },
        ] as never,
        tools: [
          {
            name: 'lookup_doc',
            description: 'Lookup document',
            parameters: { type: 'object', properties: { q: { type: 'string' } } } as never,
          },
        ],
      })) {
        chunks.push(chunk)
      }

      expect(chunks.length).toBeGreaterThan(0)
      const lastBody = seenBodies[seenBodies.length - 1]!
      // Proof that foldModernContext preserved BOTH systemPrompt and tools on pi-ai 1.10!
      expect(Array.isArray(lastBody['tools'])).toBe(true)
      expect((lastBody['messages'] as Array<{ role: string }>)[0]?.role).toBe('system')
      expect(lastBody['raccoon_thinking_level']).toBe('level_1')
    } finally {
      auth.dispose()
      await shim.close()
    }
  })

  it('folds modern pi-ai 1.x contexts, unfolds legacy 0.85 contexts, and repairs assistant transcripts', () => {
    expect(REQUEST_IMAGE_BUDGETS.requestImageBudgetCount).toBe(14)
    expect(REQUEST_IMAGE_BUDGETS.maxImageBytes).toBe(1_048_576)
    expect(REQUEST_IMAGE_BUDGETS.requestImageMaxBytes).toBe(1_048_576)

    const raw = {
      systemPrompt: 'Sys prompt',
      tools: [{ name: 't1', description: 'd', parameters: {} }],
      messages: [{ role: 'user', content: 'hi' }],
    } as never
    const folded = foldModernContext(raw) as unknown as {
      systemPrompt?: string
      tools?: unknown
      messages: Array<Record<string, unknown>>
    }
    expect(folded.systemPrompt).toBeUndefined()
    expect(folded.tools).toBeUndefined()
    expect(folded.messages[0]?.['role']).toBe('system')
    expect(Array.isArray(folded.messages[0]?.['toolsAdded'])).toBe(true)

    const unfolded = adaptLegacyPiAiContext(folded as never) as unknown as {
      systemPrompt?: string
      tools?: unknown[]
      messages: unknown[]
    }
    expect(unfolded.systemPrompt).toBe('Sys prompt')
    expect(unfolded.tools).toHaveLength(1)
    expect(unfolded.messages).toHaveLength(1)

    const repaired = repairAssistantTranscript({
      messages: [
        {
          role: 'assistant',
          provider: 'xiaohuanxiong',
          api: 'dsh-foreign',
          content: [{ type: 'thinking', thinking: 'our own thought' }],
        },
        {
          role: 'assistant',
          provider: 'other-provider',
          api: 'dsh-foreign',
          content: [
            { type: 'thinking', thinking: 'foreign secret thought' },
            { type: 'text', text: 'visible reply' },
          ],
        },
      ],
    } as never) as unknown as { messages: Array<Record<string, unknown>> }

    expect(repaired.messages[0]?.['api']).toBe('openai-completions')
    expect(
      (repaired.messages[0]?.['content'] as Array<Record<string, unknown>>)[0]?.['thinkingSignature'],
    ).toBe('reasoning_content')
    expect((repaired.messages[1]?.['content'] as unknown[]).length).toBe(1)
  })
})
