import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  exclusionOf,
  orderedFailoverCandidates,
  rankPool,
  resolveProbeModel,
  type PoolMemberInput,
} from '../src/account-pool.ts'
import { refreshAllBalances, testAllAccounts } from '../src/account-pool-run.ts'
import { XiaohuanxiongPoolStore } from '../src/account-pool-store.ts'
import { XiaohuanxiongAuthManager } from '../src/auth.ts'
import {
  FALLBACK_XIAOHUANXIONG_MODELS,
  XiaohuanxiongCatalog,
  type XiaohuanxiongModelInfo,
} from '../src/catalog.ts'
import { createXiaohuanxiongShim } from '../src/shim.ts'
import type { XiaohuanxiongPointsBalance } from '../src/status-paths.ts'
import { XiaohuanxiongCredentialStore, type XiaohuanxiongCredential } from '../src/store.ts'
import { XiaohuanxiongUpstreamClient } from '../src/upstream.ts'

function buildTestJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return `${header}.${payload}.supersecret`
}

function makeCred(overrides: Partial<XiaohuanxiongCredential> & { accountId: string }): XiaohuanxiongCredential {
  const nowSec = Math.floor(Date.now() / 1000)
  return {
    accessToken: buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: overrides.userId ?? '100000000001', exp: nowSec + 7200 }),
    officeIdentity: 'personal',
    isIamToken: false,
    expiresAtSec: nowSec + 7200,
    source: 'vault',
    updatedAtMs: 1_000,
    ...overrides,
  }
}

function makeBalance(availablePoints: number, fetchedAtMs = 2_000): XiaohuanxiongPointsBalance {
  return {
    availablePoints,
    dailyPoints: Math.min(availablePoints, 100),
    monthlyPoints: 0,
    rewardPoints: Math.max(0, availablePoints - 100),
    topupPoints: 0,
    enterpriseTopupPoints: 0,
    totalChargeablePoints: availablePoints,
    enterpriseReserved: false,
    topupFrozen: false,
    fetchedAtMs,
  }
}

function makeModel(overrides: Partial<XiaohuanxiongModelInfo> & { id: string }): XiaohuanxiongModelInfo {
  return {
    name: overrides.id,
    description: '',
    visible: true,
    contextWindow: 1_000_000,
    maxTokens: 100_000,
    multimodal: true,
    tags: [],
    thinking: {
      supported: true,
      canDisable: true,
      defaultLevel: 'off',
      levels: ['level_1', 'level_3', 'level_5'],
    },
    billingMultiplier: 1,
    billingEffectiveMultiplier: 1,
    billingStatus: 'normal',
    ...overrides,
  }
}

describe('account pool routing, probe model selection, batch probing & live shim failover', () => {
  const dirs: string[] = []

  afterEach(async () => {
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true })
    }
  })

  it('resolveProbeModel selects only explicitly free models by default and never treats missing multipliers as free or falls back to paid models', () => {
    const nowMs = Date.parse('2026-12-17T12:00:00Z')

    // 1. Catalog with visible free model picks it
    const picked = resolveProbeModel(FALLBACK_XIAOHUANXIONG_MODELS, undefined, nowMs)
    expect(picked).toEqual({ modelId: 'sn-sensenova-6-9-flash', isFree: true })

    // 2. Catalog with ONLY paid models (including NaN / missing multiplier) NEVER treats missing as free and NEVER falls back to paid
    const paidOnly: XiaohuanxiongModelInfo[] = [
      makeModel({
        id: 'paid-normal',
        billingMultiplier: 1,
        billingEffectiveMultiplier: 1,
        billingStatus: 'normal',
      }),
      makeModel({
        id: 'missing-mult',
        billingMultiplier: Number.NaN,
        billingEffectiveMultiplier: Number.NaN,
        billingStatus: 'normal',
      }),
      makeModel({
        id: 'expired-promo',
        billingMultiplier: 0.5,
        billingEffectiveMultiplier: 0,
        billingStatus: 'limited_free',
        billingDiscounts: [
          {
            name: 'Ended Promo',
            multiplier: 0,
            startAt: '2026-12-01T00:00:00Z',
            endAt: '2026-12-10T00:00:00Z',
            active: true,
          },
        ],
      }),
    ]
    const none = resolveProbeModel(paidOnly, undefined, nowMs)
    expect(none.modelId).toBeUndefined()
    expect(none.isFree).toBe(false)

    // 3. Explicit target model is honored and reports isFree honestly
    const explicitPaid = resolveProbeModel(paidOnly, 'paid-normal', nowMs)
    expect(explicitPaid).toEqual({ modelId: 'paid-normal', isFree: false })

    // 4. Prefers visible free model over hidden free model
    const mixedFree = [
      makeModel({ id: 'hidden-free', visible: false, billingEffectiveMultiplier: 0, billingStatus: 'limited_free' }),
      makeModel({ id: 'visible-free', visible: true, billingEffectiveMultiplier: 0, billingStatus: 'limited_free' }),
    ]
    expect(resolveProbeModel(mixedFree, undefined, nowMs)).toEqual({
      modelId: 'visible-free',
      isFree: true,
    })
  })

  it('exclusionOf evaluates user exclusion, expired-iam, creditFloor, cooldown expiry, positive balance clearing out-of-credit, auth-failed, and model-unavailable', () => {
    const nowMs = 1_700_000_100_000
    const nowSec = Math.floor(nowMs / 1000)

    // excluded-by-user
    expect(
      exclusionOf(
        { accountId: 'a', credential: makeCred({ accountId: 'a' }), inPool: false },
        'raccoon-090dd3',
        0,
        nowMs,
      ),
    ).toEqual({ exclusion: 'excluded-by-user' })

    // expired-iam (IAM token without refreshToken past exp)
    expect(
      exclusionOf(
        {
          accountId: 'iam-expired',
          credential: makeCred({
            accountId: 'iam-expired',
            isIamToken: true,
            expiresAtSec: nowSec - 10,
          }),
          inPool: true,
        },
        'raccoon-090dd3',
        0,
        nowMs,
      ),
    ).toEqual({ exclusion: 'expired-iam' })

    // below-credit-floor (availablePoints <= creditFloor)
    expect(
      exclusionOf(
        {
          accountId: 'low-pts',
          credential: makeCred({ accountId: 'low-pts', expiresAtSec: nowSec + 3600 }),
          inPool: true,
          points: makeBalance(50, nowMs),
        },
        'raccoon-090dd3',
        50,
        nowMs,
      ),
    ).toEqual({ exclusion: 'below-credit-floor' })

    expect(
      exclusionOf(
        {
          accountId: 'above-pts',
          credential: makeCred({ accountId: 'above-pts', expiresAtSec: nowSec + 3600 }),
          inPool: true,
          points: makeBalance(51, nowMs),
        },
        'raccoon-090dd3',
        50,
        nowMs,
      ),
    ).toEqual({})

    // rate-limited before and after cooldown expiry
    const rateLimitedMember: PoolMemberInput = {
      accountId: 'rl',
      credential: makeCred({ accountId: 'rl', expiresAtSec: nowSec + 3600 }),
      inPool: true,
      probe: {
        outcome: 'rate-limited',
        atMs: nowMs - 30_000,
        retryAtMs: nowMs + 60_000,
        source: 'live-request',
      },
    }
    expect(exclusionOf(rateLimitedMember, 'raccoon-090dd3', 0, nowMs)).toEqual({
      exclusion: 'rate-limited',
      retryAtMs: nowMs + 60_000,
    })
    expect(exclusionOf(rateLimitedMember, 'raccoon-090dd3', 0, nowMs + 60_000)).toEqual({})

    // out-of-credit cleared by a newer positive balance read above creditFloor
    const oocMember: PoolMemberInput = {
      accountId: 'ooc',
      credential: makeCred({ accountId: 'ooc', expiresAtSec: nowSec + 3600 }),
      inPool: true,
      probe: {
        outcome: 'out-of-credit',
        atMs: nowMs - 20_000,
        retryAtMs: nowMs + 300_000,
        source: 'live-request',
      },
      points: makeBalance(200, nowMs - 30_000), // older than probe -> stays excluded
    }
    expect(exclusionOf(oocMember, 'raccoon-090dd3', 10, nowMs)).toEqual({
      exclusion: 'out-of-credit',
      retryAtMs: nowMs + 300_000,
    })
    const oocRecovered: PoolMemberInput = {
      ...oocMember,
      points: makeBalance(200, nowMs - 5_000), // newer than probe -> clears stale out-of-credit
    }
    expect(exclusionOf(oocRecovered, 'raccoon-090dd3', 10, nowMs)).toEqual({})

    // auth-failed stays excluded until credential is updated or cooldown expires
    const authFailed: PoolMemberInput = {
      accountId: 'af',
      credential: makeCred({ accountId: 'af', expiresAtSec: nowSec + 3600, updatedAtMs: nowMs - 50_000 }),
      inPool: true,
      probe: {
        outcome: 'auth-failed',
        atMs: nowMs - 10_000,
        retryAtMs: nowMs + 600_000,
        source: 'live-request',
      },
    }
    expect(exclusionOf(authFailed, 'raccoon-090dd3', 0, nowMs)).toEqual({
      exclusion: 'auth-failed',
      retryAtMs: nowMs + 600_000,
    })
    const authRelogged: PoolMemberInput = {
      ...authFailed,
      credential: makeCred({ accountId: 'af', expiresAtSec: nowSec + 3600, updatedAtMs: nowMs - 1_000 }),
    }
    expect(exclusionOf(authRelogged, 'raccoon-090dd3', 0, nowMs)).toEqual({})

    // model-unavailable excludes only the failing model
    const modelUnavail: PoolMemberInput = {
      accountId: 'mu',
      credential: makeCred({ accountId: 'mu', expiresAtSec: nowSec + 3600 }),
      inPool: true,
      probe: {
        outcome: 'model-unavailable',
        atMs: nowMs - 1_000,
        retryAtMs: nowMs + 60_000,
        modelId: 'sn-qwen4-max',
        source: 'test-batch',
      },
    }
    expect(exclusionOf(modelUnavail, 'sn-qwen4-max', 0, nowMs)).toEqual({
      exclusion: 'model-unavailable',
      retryAtMs: nowMs + 60_000,
    })
    expect(exclusionOf(modelUnavail, 'raccoon-090dd3', 0, nowMs)).toEqual({})
  })

  it('rankPool preserves sticky lastRoutedAccountId, prioritizes ok probes and higher points, and pushes excluded accounts last', () => {
    const nowMs = 1_700_000_200_000
    const nowSec = Math.floor(nowMs / 1000)

    const members: PoolMemberInput[] = [
      {
        accountId: 'acct-excluded',
        credential: makeCred({ accountId: 'acct-excluded', expiresAtSec: nowSec + 3600 }),
        inPool: true,
        points: makeBalance(9999, nowMs),
        probe: { outcome: 'rate-limited', atMs: nowMs - 1000, retryAtMs: nowMs + 60_000, source: 'live-request' },
      },
      {
        accountId: 'acct-untested-rich',
        credential: makeCred({ accountId: 'acct-untested-rich', expiresAtSec: nowSec + 3600 }),
        inPool: true,
        points: makeBalance(5000, nowMs),
      },
      {
        accountId: 'acct-ok-mid',
        credential: makeCred({ accountId: 'acct-ok-mid', expiresAtSec: nowSec + 3600 }),
        inPool: true,
        points: makeBalance(300, nowMs),
        probe: { outcome: 'ok', atMs: nowMs - 1000, source: 'test-batch' },
      },
      {
        accountId: 'acct-ok-high',
        credential: makeCred({ accountId: 'acct-ok-high', expiresAtSec: nowSec + 3600 }),
        inPool: true,
        points: makeBalance(1200, nowMs),
        probe: { outcome: 'ok', atMs: nowMs - 1000, source: 'test-batch' },
      },
      {
        accountId: 'acct-sticky',
        credential: makeCred({ accountId: 'acct-sticky', expiresAtSec: nowSec + 3600 }),
        inPool: true,
        points: makeBalance(100, nowMs),
      },
    ]

    const ranked = rankPool(members, {
      modelId: 'raccoon-090dd3',
      lastRoutedAccountId: 'acct-sticky',
      nowMs,
    })

    expect(ranked.map(m => m.accountId)).toEqual([
      'acct-sticky',
      'acct-ok-high',
      'acct-ok-mid',
      'acct-untested-rich',
      'acct-excluded',
    ])
    expect(ranked[4]?.eligible).toBe(false)
    expect(ranked[4]?.exclusion).toBe('rate-limited')

    const eligibleOnly = orderedFailoverCandidates(members, {
      modelId: 'raccoon-090dd3',
      lastRoutedAccountId: 'acct-sticky',
      nowMs,
    })
    expect(eligibleOnly.map(m => m.accountId)).toEqual([
      'acct-sticky',
      'acct-ok-high',
      'acct-ok-mid',
      'acct-untested-rich',
    ])
  })

  it('rankPool daily-first prioritizes dailyPoints > 0, rotates off dailyPoints === 0, and falls back cleanly vs sticky-balance', () => {
    const nowMs = 1_700_000_250_000
    const nowSec = Math.floor(nowMs / 1000)

    const makeCustomBalance = (
      availablePoints: number,
      dailyPoints: number,
    ): XiaohuanxiongPointsBalance => ({
      ...makeBalance(availablePoints, nowMs),
      dailyPoints,
    })

    const members: PoolMemberInput[] = [
      {
        accountId: 'acct-sticky-no-daily',
        credential: makeCred({ accountId: 'acct-sticky-no-daily', expiresAtSec: nowSec + 3600 }),
        inPool: true,
        points: makeCustomBalance(5000, 0),
        probe: { outcome: 'ok', atMs: nowMs - 1000, source: 'test-batch' },
      },
      {
        accountId: 'acct-unknown-pts',
        credential: makeCred({ accountId: 'acct-unknown-pts', expiresAtSec: nowSec + 3600 }),
        inPool: true,
        probe: { outcome: 'ok', atMs: nowMs - 1000, source: 'test-batch' },
      },
      {
        accountId: 'acct-daily-untested',
        credential: makeCred({ accountId: 'acct-daily-untested', expiresAtSec: nowSec + 3600 }),
        inPool: true,
        points: makeCustomBalance(300, 100),
      },
      {
        accountId: 'acct-daily-ok-low',
        credential: makeCred({ accountId: 'acct-daily-ok-low', expiresAtSec: nowSec + 3600 }),
        inPool: true,
        points: makeCustomBalance(800, 40),
        probe: { outcome: 'ok', atMs: nowMs - 1000, source: 'test-batch' },
      },
      {
        accountId: 'acct-daily-ok-high',
        credential: makeCred({ accountId: 'acct-daily-ok-high', expiresAtSec: nowSec + 3600 }),
        inPool: true,
        points: makeCustomBalance(200, 80),
        probe: { outcome: 'ok', atMs: nowMs - 1000, source: 'test-batch' },
      },
    ]

    // 1. Default strategy ('daily-first'): lastRouted has dailyPoints === 0 -> rotates to acct-daily-ok-high
    const dailyFirst = rankPool(members, {
      strategy: 'daily-first',
      lastRoutedAccountId: 'acct-sticky-no-daily',
      nowMs,
    })
    expect(dailyFirst.map(m => m.accountId)).toEqual([
      'acct-daily-ok-high',
      'acct-daily-ok-low',
      'acct-daily-untested',
      'acct-sticky-no-daily',
      'acct-unknown-pts',
    ])

    // 2. Stay sticky within the dailyPoints > 0 tier while lastRouted still has dailyPoints > 0
    const dailySticky = rankPool(members, {
      strategy: 'daily-first',
      lastRoutedAccountId: 'acct-daily-ok-low',
      nowMs,
    })
    expect(dailySticky.map(m => m.accountId)).toEqual([
      'acct-daily-ok-low',
      'acct-daily-ok-high',
      'acct-daily-untested',
      'acct-sticky-no-daily',
      'acct-unknown-pts',
    ])

    // 3. When NO eligible member has dailyPoints > 0, fall back to sticky -> ok -> availablePoints
    const noDailyMembers: PoolMemberInput[] = [
      {
        accountId: 'a-sticky-zero',
        credential: makeCred({ accountId: 'a-sticky-zero', expiresAtSec: nowSec + 3600 }),
        inPool: true,
        points: makeCustomBalance(100, 0),
      },
      {
        accountId: 'b-ok-rich',
        credential: makeCred({ accountId: 'b-ok-rich', expiresAtSec: nowSec + 3600 }),
        inPool: true,
        points: makeCustomBalance(2000, 0),
        probe: { outcome: 'ok', atMs: nowMs - 1000, source: 'test-batch' },
      },
      {
        accountId: 'c-unknown',
        credential: makeCred({ accountId: 'c-unknown', expiresAtSec: nowSec + 3600 }),
        inPool: true,
      },
    ]
    expect(
      orderedFailoverCandidates(noDailyMembers, {
        strategy: 'daily-first',
        lastRoutedAccountId: 'a-sticky-zero',
        nowMs,
      }).map(m => m.accountId),
    ).toEqual(['a-sticky-zero', 'b-ok-rich', 'c-unknown'])

    // 4. 'sticky-balance' keeps sticky even when dailyPoints === 0 and ranks by ok + availablePoints
    const stickyBalance = rankPool(members, {
      strategy: 'sticky-balance',
      lastRoutedAccountId: 'acct-sticky-no-daily',
      nowMs,
    })
    expect(stickyBalance.map(m => m.accountId)).toEqual([
      'acct-sticky-no-daily',
      'acct-daily-ok-low',
      'acct-daily-ok-high',
      'acct-unknown-pts',
      'acct-daily-untested',
    ])
  })

  it('testAllAccounts respects concurrency limit, persists probes & balances, and survives balance fetch failures', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'xhx-pool-batch-'))
    dirs.push(scratch)
    const poolStore = new XiaohuanxiongPoolStore({ dshHome: join(scratch, 'dsh') })

    const accounts = [
      makeCred({ accountId: '100000000001:personal', userId: '100000000001' }),
      makeCred({ accountId: '100000000002:personal', userId: '100000000002' }),
      makeCred({ accountId: '100000000003:personal', userId: '100000000003' }),
      makeCred({ accountId: '200000000003:personal', userId: '200000000003' }),
    ]

    let active = 0
    let maxObserved = 0

    const results = await testAllAccounts({
      accounts,
      targetModelId: 'sn-sensenova-6-9-flash',
      poolStore,
      concurrency: 2,
      probeFn: async (cred, modelId) => {
        active += 1
        maxObserved = Math.max(maxObserved, active)
        await new Promise(resolve => setTimeout(resolve, 15))
        active -= 1
        return {
          outcome: cred.accountId === '100000000002:personal' ? 'rate-limited' : 'ok',
          atMs: Date.now(),
          source: 'test-batch',
          modelId,
          latencyMs: 42,
          tps: 55.2,
        }
      },
      fetchBalanceFn: async cred => {
        if (cred.accountId === '100000000003:personal') {
          throw new Error('temporary network error')
        }
        return makeBalance(cred.accountId === '100000000001:personal' ? 500 : 120)
      },
    })

    expect(maxObserved).toBeLessThanOrEqual(2)
    expect(results).toHaveLength(4)
    expect(results.find(r => r.accountId === '100000000003:personal')?.points).toBeUndefined()

    const persisted = await poolStore.read()
    expect(Object.keys(persisted.probes)).toHaveLength(4)
    expect(persisted.probes['100000000002:personal']?.outcome).toBe('rate-limited')
    expect(persisted.points['100000000001:personal']?.availablePoints).toBe(500)
    expect(persisted.points['100000000003:personal']).toBeUndefined()

    // refreshAllBalances preserves existing balances on error and updates healthy ones
    const refreshed = await refreshAllBalances({
      accounts: accounts.slice(0, 2),
      poolStore,
      fetchBalanceFn: async cred => {
        if (cred.accountId === '100000000001:personal') throw new Error('offline')
        return makeBalance(888)
      },
    })
    expect(refreshed['100000000002:personal']?.availablePoints).toBe(888)
    const afterRefresh = await poolStore.read()
    expect(afterRefresh.points['100000000001:personal']?.availablePoints).toBe(500)
    expect(afterRefresh.points['100000000002:personal']?.availablePoints).toBe(888)

    // resetProbes wipes probes without dropping points
    await poolStore.resetProbes()
    const afterReset = await poolStore.read()
    expect(Object.keys(afterReset.probes)).toHaveLength(0)
    expect(afterReset.points['100000000002:personal']?.availablePoints).toBe(888)
  })

  it('shim transparently fails over from Account A to Account B on 429 and 401 in pool mode, but strictly never switches in manual mode', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'xhx-shim-pool-'))
    dirs.push(scratch)
    const dshHome = join(scratch, 'dsh')
    const store = new XiaohuanxiongCredentialStore({
      dshHome,
      homeDir: join(scratch, 'empty-home'),
      env: {},
    })
    const poolStore = new XiaohuanxiongPoolStore({ dshHome })

    const expFuture = Math.floor(Date.now() / 1000) + 7200
    const tokenA = buildTestJwt({ iss: 'xiaohuanxiong.com/iam', id: '100000000001', exp: expFuture })
    const tokenB = buildTestJwt({ iss: 'xiaohuanxiong.com/iam', id: '100000000002', exp: expFuture })

    const credA = await store.upsertAccount(
      { accessToken: tokenA, officeIdentity: 'personal', userId: '100000000001', userName: 'Alpha' },
      { origin: 'manual', setActive: true },
    )
    const credB = await store.upsertAccount(
      { accessToken: tokenB, officeIdentity: 'personal', userId: '100000000002', userName: 'Beta' },
      { origin: 'manual', setActive: false },
    )
    const idA = credA.accountId!
    const idB = credB.accountId!

    // Give A higher points and sticky status so A is always tried first
    await poolStore.recordPoints(idA, makeBalance(1000))
    await poolStore.recordPoints(idB, makeBalance(500))
    await poolStore.recordLastRouted(idA)

    let mode: 'pool' | 'manual' = 'pool'
    let failModeForA: '429' | '401' = '429'
    const attemptedTokens: string[] = []

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input)
      if (!url.endsWith('/api/web/llm/v2/chat/completions')) {
        throw new Error(`Unexpected URL: ${url}`)
      }
      const authHeader = new Headers(init?.headers).get('authorization') ?? ''
      const tok = authHeader.replace(/^Bearer\s+/iu, '')
      attemptedTokens.push(tok)

      if (tok === tokenA) {
        if (failModeForA === '429') {
          return new Response(
            JSON.stringify({ code: 200109, message: '请求过于频繁，请稍后重试' }),
            { status: 429, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(
          JSON.stringify({ code: 200003, message: 'authorization_verify_error' }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        )
      }

      return new Response(
        JSON.stringify({
          id: 'chatcmpl-failover',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'raccoon-090dd3',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: `served-by-B-after-${failModeForA}` },
              finish_reason: 'stop',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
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
    const shim = createXiaohuanxiongShim({
      auth,
      client,
      catalog,
      poolStore,
      accountMode: () => mode,
      activeAccountId: () => idA,
    })
    await shim.ready

    try {
      // 1. Pool mode: Account A returns 429 -> transparently fails over to Account B
      const res429 = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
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
      expect(res429.status).toBe(200)
      const json429 = (await res429.json()) as {
        choices: Array<{ message: { content: string } }>
      }
      expect(json429.choices[0]?.message.content).toBe('served-by-B-after-429')
      expect(attemptedTokens).toEqual([tokenA, tokenB])

      const stateAfter429 = await poolStore.read()
      expect(stateAfter429.lastRoutedAccountId).toBe(idB)
      expect(stateAfter429.probes[idA]?.source).toBe('live-request')
      expect(stateAfter429.probes[idA]?.outcome).toBe('rate-limited')

      // 2. Pool mode: reset probes, make A sticky again, A returns 401 (unrefreshable IAM) -> transparently fails over to B
      await poolStore.resetProbes()
      await poolStore.recordLastRouted(idA)
      attemptedTokens.length = 0
      failModeForA = '401'

      const res401 = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${shim.token()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'raccoon-090dd3',
          messages: [{ role: 'user', content: 'hi again' }],
          stream: false,
        }),
      })
      expect(res401.status).toBe(200)
      const json401 = (await res401.json()) as {
        choices: Array<{ message: { content: string } }>
      }
      expect(json401.choices[0]?.message.content).toBe('served-by-B-after-401')
      expect(attemptedTokens).toEqual([tokenA, tokenB])

      const stateAfter401 = await poolStore.read()
      expect(stateAfter401.lastRoutedAccountId).toBe(idB)
      expect(stateAfter401.probes[idA]?.outcome).toBe('auth-failed')

      // 3. Manual mode: strictly does NOT switch from Account A to Account B on 429
      await poolStore.resetProbes()
      await poolStore.recordLastRouted(idA)
      attemptedTokens.length = 0
      mode = 'manual'
      failModeForA = '429'

      const resManual = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${shim.token()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'raccoon-090dd3',
          messages: [{ role: 'user', content: 'manual check' }],
          stream: false,
        }),
      })
      expect(resManual.status).toBe(429)
      expect(attemptedTokens).toEqual([tokenA])
    } finally {
      auth.dispose()
      await shim.close()
    }
  })
})
