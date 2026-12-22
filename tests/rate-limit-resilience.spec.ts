import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { exclusionOf, rankPool, type PoolMemberInput } from '../src/account-pool.ts'
import { XiaohuanxiongPoolStore } from '../src/account-pool-store.ts'
import { isXiaohuanxiongPoolRoutingError, XiaohuanxiongAuthManager } from '../src/auth.ts'
import { XiaohuanxiongCatalog } from '../src/catalog.ts'
import { outcomeOfFailure } from '../src/probe.ts'
import { createXiaohuanxiongShim } from '../src/shim.ts'
import type { XiaohuanxiongPointsBalance } from '../src/status-paths.ts'
import { XiaohuanxiongCredentialStore, type XiaohuanxiongCredential } from '../src/store.ts'
import { XIAOHUANXIONG_POINTS_HEADER } from '../src/turn-credit-capture.ts'
import {
  MAX_RETRY_AFTER_MS,
  MIN_RETRY_AFTER_MS,
  parseUpstreamRetryAfterMs,
  XiaohuanxiongUpstreamClient,
} from '../src/upstream.ts'

function buildTestJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return `${header}.${payload}.supersecret`
}

function makeCred(overrides: Partial<XiaohuanxiongCredential> & { accountId: string }): XiaohuanxiongCredential {
  const nowSec = Math.floor(Date.now() / 1000)
  const userId = overrides.userId ?? overrides.accountId.split(':')[0] ?? '100000000001'
  return {
    accessToken: buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: userId, exp: nowSec + 7200 }),
    officeIdentity: 'personal',
    userId,
    isIamToken: false,
    expiresAtSec: nowSec + 7200,
    source: 'vault',
    updatedAtMs: 1_000,
    ...overrides,
  }
}

function makeBalance(dailyPoints: number, rewardPoints = 0, fetchedAtMs = 2_000): XiaohuanxiongPointsBalance {
  return {
    availablePoints: dailyPoints + rewardPoints,
    dailyPoints,
    monthlyPoints: 0,
    rewardPoints,
    topupPoints: 0,
    enterpriseTopupPoints: 0,
    totalChargeablePoints: dailyPoints + rewardPoints,
    enterpriseReserved: false,
    topupFrozen: false,
    fetchedAtMs,
  }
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

describe('v0.1.5 rate-limit shield, Retry-After parsing, progressive backoff, pool routing & SSE peek', () => {
  const dirs: string[] = []

  afterEach(async () => {
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true })
    }
  })

  it('parseUpstreamRetryAfterMs parses headers, HTTP-date, JSON body, text hints, and clamps to [1_000, 30*60_000]', () => {
    const nowMs = Date.parse('2026-12-22T00:00:00Z')

    // retry-after-ms header
    expect(parseUpstreamRetryAfterMs(new Headers({ 'retry-after-ms': '12500' }), undefined, '', nowMs)).toBe(12_500)

    // retry-after numeric seconds
    expect(parseUpstreamRetryAfterMs(new Headers({ 'retry-after': '42' }), undefined, '', nowMs)).toBe(42_000)

    // retry-after HTTP-date
    const futureDate = new Date(nowMs + 75_000).toUTCString()
    expect(parseUpstreamRetryAfterMs(new Headers({ 'retry-after': futureDate }), undefined, '', nowMs)).toBe(75_000)

    // x-ratelimit-reset-after (seconds, minutes, ms)
    expect(parseUpstreamRetryAfterMs({ 'x-ratelimit-reset-after': '30s' }, undefined, '', nowMs)).toBe(30_000)
    expect(parseUpstreamRetryAfterMs({ 'x-ratelimit-reset-after': '2m' }, undefined, '', nowMs)).toBe(120_000)
    expect(parseUpstreamRetryAfterMs({ 'x-ratelimit-reset-after': '2500ms' }, undefined, '', nowMs)).toBe(2_500)

    // JSON body fields (top-level, nested error, nested data)
    expect(parseUpstreamRetryAfterMs(undefined, { retry_after_ms: 8_500 }, '', nowMs)).toBe(8_500)
    expect(parseUpstreamRetryAfterMs(undefined, { error: { retry_after: 15 } }, '', nowMs)).toBe(15_000)
    expect(parseUpstreamRetryAfterMs(undefined, { data: { wait_seconds: '20s' } }, '', nowMs)).toBe(20_000)

    // Text hint fallback (English & Chinese)
    expect(parseUpstreamRetryAfterMs(undefined, undefined, 'Too many requests, retry after 25 seconds', nowMs)).toBe(
      25_000,
    )
    expect(parseUpstreamRetryAfterMs(undefined, { message: '请求过于频繁，请 45秒后再试' }, '', nowMs)).toBe(45_000)

    // Clamping to [1_000, 30 * 60_000]
    expect(parseUpstreamRetryAfterMs(new Headers({ 'retry-after-ms': '200' }), undefined, '', nowMs)).toBe(
      MIN_RETRY_AFTER_MS,
    )
    expect(parseUpstreamRetryAfterMs(new Headers({ 'retry-after': '99999' }), undefined, '', nowMs)).toBe(
      MAX_RETRY_AFTER_MS,
    )
    expect(parseUpstreamRetryAfterMs(undefined, undefined, 'no retry hint here', nowMs)).toBeUndefined()
  })

  it('outcomeOfFailure applies progressive backoff ladder with ±15% jitter vs flat 90s and avoids poisoning on context_length or non-model invalid_request', () => {
    const nowMs = 1_700_000_000_000

    // Progressive ladder: 90s -> 180s -> 360s -> 600s (clamped) with deterministic jitterRandom = 0.5 (factor = 1.0)
    const step1 = outcomeOfFailure({
      status: 429,
      bizCode: 200109,
      message: '请求过于频繁',
      nowMs,
      progressiveBackoff: true,
      jitterRandom: () => 0.5,
    })
    expect(step1.outcome).toBe('rate-limited')
    expect(step1.consecutiveRateLimits).toBe(1)
    expect(step1.retryAtMs).toBe(nowMs + 90_000)

    const step2 = outcomeOfFailure({
      status: 429,
      bizCode: 200109,
      message: '请求过于频繁',
      nowMs,
      prevProbe: { outcome: 'rate-limited', atMs: nowMs - 1000, source: 'live-request', consecutiveRateLimits: 1 },
      progressiveBackoff: true,
      jitterRandom: () => 0.5,
    })
    expect(step2.consecutiveRateLimits).toBe(2)
    expect(step2.retryAtMs).toBe(nowMs + 180_000)

    const step3 = outcomeOfFailure({
      status: 429,
      bizCode: 200109,
      message: '请求过于频繁',
      nowMs,
      prevProbe: { outcome: 'rate-limited', atMs: nowMs - 1000, source: 'live-request', consecutiveRateLimits: 2 },
      progressiveBackoff: true,
      jitterRandom: () => 0.5,
    })
    expect(step3.consecutiveRateLimits).toBe(3)
    expect(step3.retryAtMs).toBe(nowMs + 360_000)

    const step4 = outcomeOfFailure({
      status: 429,
      bizCode: 200109,
      message: '请求过于频繁',
      nowMs,
      prevProbe: { outcome: 'rate-limited', atMs: nowMs - 1000, source: 'live-request', consecutiveRateLimits: 3 },
      progressiveBackoff: true,
      jitterRandom: () => 0.5,
    })
    expect(step4.consecutiveRateLimits).toBe(4)
    expect(step4.retryAtMs).toBe(nowMs + 600_000)

    // ±15% jitter bounds on 90s base: [76_500, 103_500]
    const lowJitter = outcomeOfFailure({
      status: 429,
      message: 'rate limit',
      nowMs,
      progressiveBackoff: true,
      jitterRandom: () => 0,
    })
    const highJitter = outcomeOfFailure({
      status: 429,
      message: 'rate limit',
      nowMs,
      progressiveBackoff: true,
      jitterRandom: () => 1,
    })
    expect(lowJitter.retryAtMs).toBe(nowMs + 76_500)
    expect(highJitter.retryAtMs).toBe(nowMs + 103_500)

    // Flat 90s when progressiveBackoff: false
    const flat = outcomeOfFailure({
      status: 429,
      message: 'rate limit',
      nowMs,
      prevProbe: { outcome: 'rate-limited', atMs: nowMs - 1000, source: 'live-request', consecutiveRateLimits: 3 },
      progressiveBackoff: false,
    })
    expect(flat.consecutiveRateLimits).toBe(4)
    expect(flat.retryAtMs).toBe(nowMs + 90_000)

    // Non-poisoning: context_length and non-model invalid_request return outcome: undefined
    const ctxOverflow = outcomeOfFailure({
      status: 400,
      message: 'maximum context length exceeded',
      nowMs,
    })
    expect(ctxOverflow.outcome).toBeUndefined()

    const badParam = outcomeOfFailure({
      status: 400,
      message: 'invalid parameter temperature',
      nowMs,
    })
    expect(badParam.outcome).toBeUndefined()
  })

  it('exclusionOf distinguishes model-scoped vs account-scoped rate-limited, and rankPool spreads inFlight while preserving serial stickiness', () => {
    const nowMs = 1_700_000_500_000
    const nowSec = Math.floor(nowMs / 1000)

    // Model-scoped rate-limited excludes only the matching model
    const modelScoped: PoolMemberInput = {
      accountId: 'm1:personal',
      credential: makeCred({ accountId: 'm1:personal', expiresAtSec: nowSec + 3600 }),
      inPool: true,
      probe: {
        outcome: 'rate-limited',
        atMs: nowMs - 1000,
        retryAtMs: nowMs + 60_000,
        modelId: 'sn-qwen4-max',
        rateLimitScope: 'model',
        source: 'live-request',
      },
    }
    expect(exclusionOf(modelScoped, 'sn-qwen4-max', 0, nowMs)).toEqual({
      exclusion: 'rate-limited',
      retryAtMs: nowMs + 60_000,
    })
    expect(exclusionOf(modelScoped, 'raccoon-090dd3', 0, nowMs)).toEqual({})

    // Account-scoped rate-limited excludes every model
    const accountScoped: PoolMemberInput = {
      ...modelScoped,
      probe: {
        ...modelScoped.probe!,
        rateLimitScope: 'account',
      },
    }
    expect(exclusionOf(accountScoped, 'raccoon-090dd3', 0, nowMs)).toEqual({
      exclusion: 'rate-limited',
      retryAtMs: nowMs + 60_000,
    })

    // rankPool: concurrent inFlight spreading beats lastRoutedAccountId within same daily-points tier
    const members: PoolMemberInput[] = [
      {
        accountId: 'acct-a:personal',
        credential: makeCred({ accountId: 'acct-a:personal', expiresAtSec: nowSec + 3600 }),
        inPool: true,
        points: makeBalance(100, 50, nowMs),
        inFlight: 1,
      },
      {
        accountId: 'acct-b:personal',
        credential: makeCred({ accountId: 'acct-b:personal', expiresAtSec: nowSec + 3600 }),
        inPool: true,
        points: makeBalance(80, 50, nowMs),
        inFlight: 0,
      },
    ]
    const concurrentRanked = rankPool(members, {
      strategy: 'daily-first',
      lastRoutedAccountId: 'acct-a:personal',
      nowMs,
    })
    expect(concurrentRanked.map(m => m.accountId)).toEqual(['acct-b:personal', 'acct-a:personal'])

    // Serial calls (equal inFlight = 0): sticky lastRoutedAccountId stays first
    const serialRanked = rankPool(
      members.map(m => ({ ...m, inFlight: 0 })),
      {
        strategy: 'daily-first',
        lastRoutedAccountId: 'acct-a:personal',
        nowMs,
      },
    )
    expect(serialRanked.map(m => m.accountId)).toEqual(['acct-a:personal', 'acct-b:personal'])
  })

  it('resolveRoutingResult and resolveRoutingCandidates never silently bypass hard exclusions and report all-cooling earliestRetryAtMs', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'xhx-routing-'))
    dirs.push(scratch)
    const dshHome = join(scratch, 'dsh')
    const store = new XiaohuanxiongCredentialStore({ dshHome, homeDir: join(scratch, 'home'), env: {} })
    const poolStore = new XiaohuanxiongPoolStore({ dshHome })
    const auth = new XiaohuanxiongAuthManager(store)

    const nowMs = Date.now()
    const nowSec = Math.floor(nowMs / 1000)

    await store.upsertAccount(
      {
        accessToken: buildTestJwt({ iss: 'xiaohuanxiong.com/iam', id: '200000000001', exp: nowSec - 60 }),
        officeIdentity: 'personal',
        userId: '200000000001',
        expiresAtSec: nowSec - 60,
      },
      { origin: 'manual', setActive: true },
    )
    await store.upsertAccount(
      {
        accessToken: buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '200000000002', exp: nowSec + 3600 }),
        officeIdentity: 'personal',
        userId: '200000000002',
        expiresAtSec: nowSec + 3600,
      },
      { origin: 'manual', setActive: false },
    )

    try {
      // 1. Hard exclusion: acct1 is expired-iam, acct2 is excluded-by-user -> no-healthy (never bypassed)
      const resHard = await auth.resolveRoutingResult({
        accountMode: 'pool',
        poolStore,
        poolExcludedAccountIds: ['200000000002:personal'],
        nowMs,
      })
      expect(resHard).toEqual({ kind: 'no-healthy', reason: 'expired-iam' })
      await expect(
        auth.resolveRoutingCandidates({
          accountMode: 'pool',
          poolStore,
          poolExcludedAccountIds: ['200000000002:personal'],
          nowMs,
        }),
      ).rejects.toSatisfy((err: unknown) => isXiaohuanxiongPoolRoutingError(err) && err.code === 'POOL_NO_HEALTHY')

      // 2. Hard exclusion: out-of-credit on acct2 while acct1 is excluded-by-user
      await poolStore.recordProbe('200000000002:personal', {
        outcome: 'out-of-credit',
        atMs: nowMs - 1000,
        retryAtMs: nowMs + 600_000,
        source: 'live-request',
      })
      const resOoc = await auth.resolveRoutingResult({
        accountMode: 'pool',
        poolStore,
        poolExcludedAccountIds: ['200000000001:personal'],
        nowMs,
      })
      expect(resOoc).toEqual({ kind: 'no-healthy', reason: 'out-of-credit' })

      // 3. All-cooling: acct2 is rate-limited until nowMs + 45_000 -> all-cooling with earliestRetryAtMs
      await poolStore.recordProbe('200000000002:personal', {
        outcome: 'rate-limited',
        atMs: nowMs - 1000,
        retryAtMs: nowMs + 45_000,
        source: 'live-request',
      })
      const resCooling = await auth.resolveRoutingResult({
        accountMode: 'pool',
        poolStore,
        poolExcludedAccountIds: ['200000000001:personal'],
        nowMs,
      })
      expect(resCooling).toMatchObject({
        kind: 'all-cooling',
        earliestRetryAtMs: nowMs + 45_000,
        earliestAccountId: '200000000002:personal',
        coolingCount: 1,
        totalInPool: 1,
      })
      await expect(
        auth.resolveRoutingCandidates({
          accountMode: 'pool',
          poolStore,
          poolExcludedAccountIds: ['200000000001:personal'],
          nowMs,
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          isXiaohuanxiongPoolRoutingError(err) &&
          err.code === 'POOL_ALL_COOLING' &&
          err.httpStatus === 429 &&
          err.earliestRetryAtMs === nowMs + 45_000,
      )
    } finally {
      auth.dispose()
    }
  })

  it('shim rateLimitShield enforces >15s fail-fast 429, <=15s inline wait + half-open heal, and direct pass-through when false', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'xhx-shield-'))
    dirs.push(scratch)
    const dshHome = join(scratch, 'dsh')
    const store = new XiaohuanxiongCredentialStore({ dshHome, homeDir: join(scratch, 'home'), env: {} })
    const poolStore = new XiaohuanxiongPoolStore({ dshHome })
    const nowSec = Math.floor(Date.now() / 1000)

    await store.upsertAccount(
      {
        accessToken: buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '300000000001', exp: nowSec + 3600 }),
        officeIdentity: 'personal',
        userId: '300000000001',
      },
      { origin: 'manual', setActive: true },
    )

    let upstreamCalls = 0
    const mockFetch: typeof globalThis.fetch = async () => {
      upstreamCalls += 1
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-ok',
          object: 'chat.completion',
          created: nowSec,
          model: 'raccoon-090dd3',
          choices: [{ index: 0, message: { role: 'assistant', content: 'recovered' }, finish_reason: 'stop' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    let shieldOn = true
    const auth = new XiaohuanxiongAuthManager(store, { fetch: mockFetch })
    const client = new XiaohuanxiongUpstreamClient({ fetch: mockFetch })
    const catalog = new XiaohuanxiongCatalog()
    const shim = createXiaohuanxiongShim({
      auth,
      client,
      catalog,
      poolStore,
      accountMode: () => 'manual',
      rateLimitShield: () => shieldOn,
    })
    await shim.ready

    try {
      const postChat = () =>
        fetch(`${shim.baseUrl()}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${shim.token()}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: 'raccoon-090dd3',
            messages: [{ role: 'user', content: 'hi' }],
            stream: false,
          }),
        })

      // 1. >15s cooldown with shield ON -> zero-traffic fail-fast 429 with Retry-After & retry-after-ms
      await poolStore.recordProbe('300000000001:personal', {
        outcome: 'rate-limited',
        atMs: Date.now(),
        retryAtMs: Date.now() + 45_000,
        consecutiveRateLimits: 1,
        rateLimitScope: 'account',
        source: 'live-request',
      })
      const blocked = await postChat()
      expect(blocked.status).toBe(429)
      expect(upstreamCalls).toBe(0)
      expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(40)
      expect(Number(blocked.headers.get('retry-after-ms'))).toBeGreaterThanOrEqual(40_000)
      expect(blocked.headers.get('x-should-retry')).toBe('false')

      // 2. Shield OFF -> direct pass-through to upstream even while >15s cooldown is stored
      shieldOn = false
      const passed = await postChat()
      expect(passed.status).toBe(200)
      expect(upstreamCalls).toBe(1)

      // recordSuccess cleared the non-ok probe!
      const healedState = await poolStore.read()
      expect(healedState.probes['300000000001:personal']?.outcome).toBe('ok')
      expect(healedState.probes['300000000001:personal']?.retryAtMs).toBeUndefined()

      // 3. <=15s cooldown with shield ON -> waits inline, sends half-open probe, and heals on success
      shieldOn = true
      await poolStore.recordProbe('300000000001:personal', {
        outcome: 'rate-limited',
        atMs: Date.now(),
        retryAtMs: Date.now() + 80,
        consecutiveRateLimits: 2,
        rateLimitScope: 'account',
        source: 'live-request',
      })
      const inlineRecovered = await postChat()
      expect(inlineRecovered.status).toBe(200)
      expect(upstreamCalls).toBe(2)
      const afterInline = await poolStore.read()
      expect(afterInline.probes['300000000001:personal']?.outcome).toBe('ok')
    } finally {
      auth.dispose()
      await shim.close()
    }
  })

  it('shim peeks HTTP 200 SSE first-frame business error (200109) for failover and replays healthy SSE seamlessly', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'xhx-sse-peek-'))
    dirs.push(scratch)
    const dshHome = join(scratch, 'dsh')
    const store = new XiaohuanxiongCredentialStore({ dshHome, homeDir: join(scratch, 'home'), env: {} })
    const poolStore = new XiaohuanxiongPoolStore({ dshHome })
    const nowSec = Math.floor(Date.now() / 1000)

    const tok1 = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '400000000001', exp: nowSec + 3600 })
    const tok2 = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '400000000002', exp: nowSec + 3600 })
    await store.upsertAccount(
      { accessToken: tok1, officeIdentity: 'personal', userId: '400000000001' },
      { origin: 'manual', setActive: true },
    )
    await store.upsertAccount(
      { accessToken: tok2, officeIdentity: 'personal', userId: '400000000002' },
      { origin: 'manual', setActive: false },
    )

    const seenAuths: string[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      const authHeader = new Headers(init?.headers).get('authorization') ?? ''
      seenAuths.push(authHeader)
      if (authHeader === `Bearer ${tok1}`) {
        // HTTP 200 text/event-stream containing business rate-limit code 200109 in first frame!
        const errSse = makeSseStream([
          'data: {"code":200109,"message":"请求过于频繁，请稍后重试"}\n\n',
        ])
        return new Response(errSse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        })
      }
      const okSse = makeSseStream([
        'data: {"id":"chatcmpl-2","object":"chat.completion.chunk","created":1797422278,"model":"raccoon-090dd3","choices":[{"index":0,"delta":{"content":"Hello "},"finish_reason":null}]}\n\n',
        'data: {"id":"chatcmpl-2","object":"chat.completion.chunk","created":1797422278,"model":"raccoon-090dd3","choices":[{"index":0,"delta":{"content":"world!"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ])
      return new Response(okSse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      })
    }

    const auth = new XiaohuanxiongAuthManager(store, { fetch: mockFetch })
    const client = new XiaohuanxiongUpstreamClient({ fetch: mockFetch })
    const catalog = new XiaohuanxiongCatalog()
    const shim = createXiaohuanxiongShim({
      auth,
      client,
      catalog,
      poolStore,
      accountMode: () => 'pool',
      rateLimitShield: () => true,
    })
    await shim.ready

    try {
      const res = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${shim.token()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'raccoon-090dd3',
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
        }),
      })
      expect(res.status).toBe(200)
      const text = await res.text()
      expect(text).toContain('Hello ')
      expect(text).toContain('world!')
      expect(text).toContain('[DONE]')
      expect(seenAuths).toEqual([`Bearer ${tok1}`, `Bearer ${tok2}`])

      const state = await poolStore.read()
      expect(state.probes['400000000001:personal']?.outcome).toBe('rate-limited')
      expect(state.lastRoutedAccountId).toBe('400000000002:personal')
    } finally {
      auth.dispose()
      await shim.close()
    }
  })

  it('shim never poisons poolStore on AbortError or context_length, and skips fetchTurnPoints when isFreeModel returns true', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'xhx-nonpoison-'))
    dirs.push(scratch)
    const dshHome = join(scratch, 'dsh')
    const store = new XiaohuanxiongCredentialStore({ dshHome, homeDir: join(scratch, 'home'), env: {} })
    const poolStore = new XiaohuanxiongPoolStore({ dshHome })
    const nowSec = Math.floor(Date.now() / 1000)

    await store.upsertAccount(
      {
        accessToken: buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '500000000001', exp: nowSec + 3600 }),
        officeIdentity: 'personal',
        userId: '500000000001',
      },
      { origin: 'manual', setActive: true },
    )

    let mode: 'context-overflow' | 'abort' | 'ok' = 'context-overflow'
    let turnPointsCalls = 0
    let freeFlag = true

    const mockFetch: typeof globalThis.fetch = async () => {
      if (mode === 'context-overflow') {
        return new Response(JSON.stringify({ message: 'maximum context length exceeded' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (mode === 'abort') {
        const err = new Error('The operation was aborted')
        err.name = 'AbortError'
        throw err
      }
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-free',
          object: 'chat.completion',
          created: nowSec,
          model: 'sn-sensenova-6-9-flash',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const auth = new XiaohuanxiongAuthManager(store, { fetch: mockFetch })
    const client = new XiaohuanxiongUpstreamClient({ fetch: mockFetch })
    const catalog = new XiaohuanxiongCatalog()
    const shim = createXiaohuanxiongShim({
      auth,
      client,
      catalog,
      poolStore,
      accountMode: () => 'manual',
      rateLimitShield: () => false,
      isFreeModel: () => freeFlag,
      showTurnPoints: () => true,
      fetchTurnPoints: async () => {
        turnPointsCalls += 1
        return 1.5
      },
    })
    await shim.ready

    try {
      // 1. context_length -> 400, poolStore remains unpoisoned
      const ctxRes = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${shim.token()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'sn-sensenova-6-9-flash',
          messages: [{ role: 'user', content: 'huge' }],
          stream: false,
        }),
      })
      expect(ctxRes.status).toBe(400)
      expect((await poolStore.read()).probes['500000000001:personal']).toBeUndefined()

      // 2. AbortError -> poolStore remains unpoisoned
      mode = 'abort'
      const abortRes = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${shim.token()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'sn-sensenova-6-9-flash',
          messages: [{ role: 'user', content: 'cancel' }],
          stream: false,
        }),
      })
      expect(abortRes.status).toBe(200) // empty close on abort
      expect((await poolStore.read()).probes['500000000001:personal']).toBeUndefined()

      // 3. Free model skips fetchTurnPoints; paid model calls fetchTurnPoints
      mode = 'ok'
      freeFlag = true
      const freeRes = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${shim.token()}`,
          'Content-Type': 'application/json',
          [XIAOHUANXIONG_POINTS_HEADER]: 'req-free-1',
        },
        body: JSON.stringify({
          model: 'sn-sensenova-6-9-flash',
          messages: [{ role: 'user', content: 'free' }],
          stream: false,
        }),
      })
      expect(freeRes.status).toBe(200)
      expect(turnPointsCalls).toBe(0)

      freeFlag = false
      const paidRes = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${shim.token()}`,
          'Content-Type': 'application/json',
          [XIAOHUANXIONG_POINTS_HEADER]: 'req-paid-1',
        },
        body: JSON.stringify({
          model: 'raccoon-090dd3',
          messages: [{ role: 'user', content: 'paid' }],
          stream: false,
        }),
      })
      expect(paidRes.status).toBe(200)
      expect(turnPointsCalls).toBe(1)
    } finally {
      auth.dispose()
      await shim.close()
    }
  })
})
