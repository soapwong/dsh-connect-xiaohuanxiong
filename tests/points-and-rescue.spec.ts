import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import {
  effectiveBillingOf,
  isFreeModel,
  type XiaohuanxiongModelInfo,
} from '../src/catalog.ts'
import {
  createContextRescue,
  type RescueAgent,
  type RescueSurfaceNode,
} from '../src/context-rescue.ts'
import {
  fetchPointsBalance,
  fetchPointsBills,
  fetchSessionPointsConsumed,
  fetchTurnPointsConsumed,
} from '../src/points.ts'
import type { XiaohuanxiongCredential } from '../src/store.ts'
import { measureTps } from '../src/tps.ts'
import {
  captureXiaohuanxiongPoints,
  recordXiaohuanxiongPoints,
  xiaohuanxiongPointsRequestId,
} from '../src/turn-credit-capture.ts'

function makeCred(officeIdentity = 'personal'): XiaohuanxiongCredential {
  return {
    accountId: `100000000001:${officeIdentity}`,
    accessToken: 'tok-points-fixture',
    officeIdentity,
    userId: '100000000001',
    isIamToken: false,
    expiresAtSec: Math.floor(Date.now() / 1000) + 7200,
    source: 'vault',
    updatedAtMs: Date.now(),
  }
}

function makeModel(overrides: Partial<XiaohuanxiongModelInfo>): XiaohuanxiongModelInfo {
  return {
    id: 'test-model',
    name: 'Test Model',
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

describe('points APIs, TPS measurement, turn-point ALS capture, context rescue & billing discounts', () => {
  it('fetchPointsBalance, fetchPointsBills, and fetchSessionPointsConsumed parse live shapes and handle failures cleanly', async () => {
    const cred = makeCred('org_pts')
    const seenUrls: string[] = []

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input)
      seenUrls.push(url)
      const hdrs = new Headers(init?.headers)
      expect(hdrs.get('authorization')).toBe('Bearer tok-points-fixture')
      expect(hdrs.get('x-org-code')).toBe('org_pts')

      if (url.endsWith('/api/web/points/v1/balance')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              available_points: 1250,
              daily_points: 100,
              monthly_points: 500,
              reward_points: 450,
              topup_points: 200,
              enterprise_topup_points: 0,
              total_chargeable_points: 1250,
              enterprise_reserved: true,
              topup_frozen: false,
            },
          }),
          { status: 200 },
        )
      }

      if (url.includes('/api/web/points/v2/bills')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              items: [
                {
                  bill_id: 'b-1',
                  event_name: '模型对话消耗',
                  points: -12,
                  created_at: '2026-12-17T08:00:00Z',
                  subtitle: 'raccoon-090dd3',
                  biz_type: 'llm',
                },
                {
                  // malformed item without bill_id should be skipped
                  event_name: 'broken',
                  points: -5,
                  created_at: '2026-12-17T07:00:00Z',
                },
              ],
            },
          }),
          { status: 200 },
        )
      }

      if (url.includes('/api/web/desktop/v1/sessions/sess-ok/points-consumed')) {
        return new Response(
          JSON.stringify({ code: 0, data: { total_points_consumed: 18 } }),
          { status: 200 },
        )
      }

      if (url.includes('/api/web/desktop/v1/sessions/sess-err/points-consumed')) {
        return new Response('server error', { status: 500 })
      }

      throw new Error(`Unexpected URL: ${url}`)
    }

    const balance = await fetchPointsBalance(cred, { fetcher: mockFetch })
    expect(balance).toMatchObject({
      availablePoints: 1250,
      dailyPoints: 100,
      monthlyPoints: 500,
      rewardPoints: 450,
      topupPoints: 200,
      enterpriseTopupPoints: 0,
      totalChargeablePoints: 1250,
      enterpriseReserved: true,
      topupFrozen: false,
    })
    expect(balance.fetchedAtMs).toBeGreaterThan(0)

    const bills = await fetchPointsBills(cred, { limit: 5, type: 'consume' }, { fetcher: mockFetch })
    expect(bills).toEqual([
      {
        billId: 'b-1',
        eventName: '模型对话消耗',
        points: -12,
        createdAt: '2026-12-17T08:00:00Z',
        subtitle: 'raccoon-090dd3',
        bizType: 'llm',
      },
    ])
    expect(seenUrls.some(u => u.includes('paging.limit=5') && u.includes('type=consume'))).toBe(true)

    expect(await fetchSessionPointsConsumed(cred, 'sess-ok', { fetcher: mockFetch })).toBe(18)
    expect(await fetchSessionPointsConsumed(cred, 'sess-err', { fetcher: mockFetch })).toBeNull()
    expect(await fetchSessionPointsConsumed(cred, '   ', { fetcher: mockFetch })).toBeNull()

    // Non-zero biz code rejects on balance & bills
    const failFetch: typeof globalThis.fetch = async () =>
      new Response(JSON.stringify({ code: 200003, message: 'unauthorized' }), { status: 200 })
    await expect(fetchPointsBalance(cred, { fetcher: failFetch })).rejects.toThrow(/200003/)
    await expect(fetchPointsBills(cred, {}, { fetcher: failFetch })).rejects.toThrow(/200003/)
  })

  it('fetchTurnPointsConsumed prefers positive session points and falls back to matching bills biz_id', async () => {
    const cred = makeCred('personal')
    let billsCalled = 0

    // 1. Session points returns > 0 -> returns directly without querying bills
    const sessionHitFetch: typeof globalThis.fetch = async input => {
      const url = String(input)
      if (url.includes('/points-consumed')) {
        return new Response(JSON.stringify({ code: 0, data: { total_points_consumed: 24 } }), {
          status: 200,
        })
      }
      if (url.includes('/points/v2/bills')) {
        billsCalled += 1
      }
      return new Response('unexpected', { status: 500 })
    }
    expect(
      await fetchTurnPointsConsumed(
        cred,
        { sessionId: 'dsh-sess-1', turnId: 'turn-1' },
        { fetcher: sessionHitFetch },
      ),
    ).toBe(24)
    expect(billsCalled).toBe(0)

    // 2. Session points returns 0 -> falls back to bills and matches biz_id containing turnId (negative points only)
    const billFallbackFetch: typeof globalThis.fetch = async input => {
      const url = String(input)
      if (url.includes('/points-consumed')) {
        return new Response(JSON.stringify({ code: 0, data: { total_points_consumed: 0 } }), {
          status: 200,
        })
      }
      if (url.includes('/points/v2/bills')) {
        expect(url).toContain('paging.limit=5')
        expect(url).toContain('type=all')
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              items: [
                {
                  bill_id: 'b-grant',
                  event_name: '每日签到',
                  points: 100,
                  created_at: '2026-12-17T08:01:00Z',
                  biz_id: 'turn-abc',
                },
                {
                  bill_id: 'b-turn',
                  event_name: '模型对话消耗',
                  points: -17,
                  created_at: '2026-12-17T08:00:00Z',
                  biz_id: 'chat:dsh-sess-2:turn-abc',
                },
              ],
            },
          }),
          { status: 200 },
        )
      }
      return new Response('unexpected', { status: 404 })
    }
    expect(
      await fetchTurnPointsConsumed(
        cred,
        { sessionId: 'dsh-sess-2', turnId: 'turn-abc' },
        { fetcher: billFallbackFetch },
      ),
    ).toBe(17)

    // 3. Session points fails (500) -> falls back to bills matching sessionId
    const sessionFailBillHit: typeof globalThis.fetch = async input => {
      const url = String(input)
      if (url.includes('/points-consumed')) {
        return new Response('error', { status: 500 })
      }
      if (url.includes('/points/v2/bills')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              items: [
                {
                  bill_id: 'b-sess',
                  event_name: '模型对话消耗',
                  points: -9,
                  created_at: '2026-12-17T08:00:00Z',
                  biz_id: 'dsh-sess-3',
                },
              ],
            },
          }),
          { status: 200 },
        )
      }
      return new Response('unexpected', { status: 404 })
    }
    expect(
      await fetchTurnPointsConsumed(
        cred,
        { sessionId: 'dsh-sess-3', turnId: 'turn-nomatch' },
        { fetcher: sessionFailBillHit },
      ),
    ).toBe(9)

    // 4. Both fail -> fails soft to null
    const bothFailFetch: typeof globalThis.fetch = async () => {
      throw new Error('network down')
    }
    expect(
      await fetchTurnPointsConsumed(
        cred,
        { sessionId: 'dsh-sess-4', turnId: 'turn-4' },
        { fetcher: bothFailFetch },
      ),
    ).toBeNull()
  })

  it('measureTps computes tokens/sec anchored at firstTokenAtMs (or startedAtMs) and rejects invalid samples', () => {
    // Anchored at firstTokenAtMs (500ms elapsed for 25 tokens -> 50.0 tps)
    expect(
      measureTps({
        outputTokens: 25,
        startedAtMs: 1_000,
        firstTokenAtMs: 1_500,
        finishedAtMs: 2_000,
      }),
    ).toBe(50)

    // Anchored at startedAtMs when firstTokenAtMs omitted (33 tokens in 1000ms -> 33)
    expect(
      measureTps({
        outputTokens: 33,
        startedAtMs: 1_000,
        finishedAtMs: 2_000,
      }),
    ).toBe(33)

    // Rounded to 1 decimal place (10 tokens in 300ms -> 33.3)
    expect(
      measureTps({
        outputTokens: 10,
        startedAtMs: 0,
        finishedAtMs: 300,
      }),
    ).toBe(33.3)

    // Invalid inputs -> undefined
    expect(measureTps({ outputTokens: 0, startedAtMs: 0, finishedAtMs: 1_000 })).toBeUndefined()
    expect(measureTps({ outputTokens: 10, startedAtMs: 1_000, finishedAtMs: 1_000 })).toBeUndefined()
    expect(measureTps({ outputTokens: -5, startedAtMs: 0, finishedAtMs: 1_000 })).toBeUndefined()
  })

  it('captureXiaohuanxiongPoints attaches settled per-turn points via AsyncLocalStorage and isolates concurrent streams', async () => {
    async function collect(pointsToRecord: readonly number[]): Promise<StreamChunk[]> {
      const out: StreamChunk[] = []
      const wrapped = captureXiaohuanxiongPoints(async function* () {
        const reqId = xiaohuanxiongPointsRequestId()
        expect(reqId).toBeDefined()
        yield { type: 'text-delta', index: 0, text: 'hello' }
        yield {
          type: 'usage',
          usage: { inputTokens: 10, outputTokens: 5 },
        }
        await new Promise(resolve => setTimeout(resolve, 10))
        for (const p of pointsToRecord) {
          recordXiaohuanxiongPoints(reqId, p)
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })
      for await (const chunk of wrapped) {
        out.push(chunk)
      }
      return out
    }

    const [streamA, streamB, streamNull] = await Promise.all([
      collect([7, 5, -3, Number.NaN]), // negative & NaN ignored -> sum = 12
      collect([30]),
      collect([]), // no points recorded -> null
    ])

    const usageA = streamA.find(c => c.type === 'usage') as
      | { type: 'usage'; usage: { xiaohuanxiongPoints?: number | null } }
      | undefined
    const usageB = streamB.find(c => c.type === 'usage') as
      | { type: 'usage'; usage: { xiaohuanxiongPoints?: number | null } }
      | undefined
    const usageNull = streamNull.find(c => c.type === 'usage') as
      | { type: 'usage'; usage: { xiaohuanxiongPoints?: number | null } }
      | undefined

    expect(usageA?.usage.xiaohuanxiongPoints).toBe(12)
    expect(usageB?.usage.xiaohuanxiongPoints).toBe(30)
    expect(usageNull?.usage.xiaohuanxiongPoints).toBeNull()

    // Ordering check: buffered usage is flushed immediately before finish
    expect(streamA.map(c => c.type)).toEqual(['text-delta', 'usage', 'finish'])
  })

  it('createContextRescue incrementally compacts for both window and body-bytes overflow causes', async () => {
    const makeHarness = (initialNodes: RescueSurfaceNode[]) => {
      let nodes = [...initialNodes]
      const compactedRanges: Array<[number, number]> = []
      const agent: RescueAgent = { session: { id: 'sess-rescue' } }
      const rescue = createContextRescue({
        agents: { get: id => (id === 'sess-rescue' ? agent : undefined) },
        meter: {
          measure: () => ({
            totalTokens: nodes.reduce((s, n) => s + n.tokens, 0),
            nodes: [...nodes],
          }),
        },
        compaction: {
          compactRegion: async (start, end) => {
            compactedRanges.push([start, end])
            // Replace compacted slice [start..end] with a single 50-token summary node
            const remaining = nodes.filter(n => n.seq < start || n.seq > end)
            nodes = [{ seq: end, tokens: 50 }, ...remaining].sort((a, b) => a.seq - b.seq)
          },
        },
      })
      return {
        rescue,
        compactedRanges,
        totalTokens: () => nodes.reduce((s, n) => s + n.tokens, 0),
      }
    }

    // 1. 'window' cause: 1100 tokens vs window=1000 (target = 600) compacts until <= 600
    const windowHarness = makeHarness([
      { seq: 1, tokens: 300 },
      { seq: 2, tokens: 300 },
      { seq: 3, tokens: 250 },
      { seq: 4, tokens: 250 },
    ])
    expect(await windowHarness.rescue.rescue('sess-rescue', 1000, 'window')).toBe(true)
    expect(windowHarness.compactedRanges.length).toBeGreaterThanOrEqual(1)
    expect(windowHarness.totalTokens()).toBeLessThanOrEqual(600)

    // Already under window target -> returns false without compacting
    expect(await windowHarness.rescue.rescue('sess-rescue', 1000, 'window')).toBe(false)

    // 2. 'body-bytes' cause: totalTokens=10000 is far below window=100000*0.6, yet body-bytes forces compaction to <= 55% (5500)
    const bodyHarness = makeHarness([
      { seq: 1, tokens: 3000 },
      { seq: 2, tokens: 3000 },
      { seq: 3, tokens: 3000 },
      { seq: 4, tokens: 1000 },
    ])
    expect(await bodyHarness.rescue.rescue('sess-rescue', 100_000, 'body-bytes')).toBe(true)
    expect(bodyHarness.compactedRanges.length).toBeGreaterThanOrEqual(1)
    expect(bodyHarness.totalTokens()).toBeLessThanOrEqual(5500)

    // 3. Missing session or missing deps -> returns false cleanly
    expect(await bodyHarness.rescue.rescue('unknown-session', 1000, 'window')).toBe(false)
    const noopRescue = createContextRescue({
      meter: undefined,
      compaction: undefined,
      agents: undefined,
    })
    expect(await noopRescue.rescue('sess-rescue', 1000, 'window')).toBe(false)
  })

  it('effectiveBillingOf honors active discount windows, reverts cleanly after expiry, and isFreeModel never misclassifies paid or missing multipliers', () => {
    const promoModel = makeModel({
      id: 'promo-flash',
      billingMultiplier: 0.5,
      billingEffectiveMultiplier: 0,
      billingStatus: 'limited_free',
      billingStatusNote: '限时免费',
      billingDiscounts: [
        {
          name: '冬季限免',
          multiplier: 0,
          startAt: '2026-12-10T00:00:00Z',
          endAt: '2026-12-20T00:00:00Z',
          active: true,
        },
      ],
    })

    // Inside window: free with note
    const during = effectiveBillingOf(promoModel, Date.parse('2026-12-15T12:00:00Z'))
    expect(during).toEqual({
      multiplier: 0.5,
      effectiveMultiplier: 0,
      status: 'limited_free',
      note: '冬季限免',
      isFree: true,
    })
    expect(isFreeModel(promoModel, Date.parse('2026-12-15T12:00:00Z'))).toBe(true)

    // Before startAt: reverts to base multiplier (normal, paid)
    const before = effectiveBillingOf(promoModel, Date.parse('2026-12-09T23:59:59Z'))
    expect(before).toEqual({
      multiplier: 0.5,
      effectiveMultiplier: 0.5,
      status: 'normal',
      isFree: false,
    })
    expect(isFreeModel(promoModel, Date.parse('2026-12-09T23:59:59Z'))).toBe(false)

    // After endAt (expired): reverts to base multiplier (normal, paid)
    const after = effectiveBillingOf(promoModel, Date.parse('2026-12-20T00:00:01Z'))
    expect(after).toEqual({
      multiplier: 0.5,
      effectiveMultiplier: 0.5,
      status: 'normal',
      isFree: false,
    })
    expect(isFreeModel(promoModel, Date.parse('2026-12-20T00:00:01Z'))).toBe(false)

    // Missing/NaN multipliers default to 1x and are NEVER treated as free
    const missingMult = makeModel({
      id: 'missing-mult',
      billingMultiplier: Number.NaN,
      billingEffectiveMultiplier: Number.NaN,
      billingStatus: 'normal',
    })
    expect(effectiveBillingOf(missingMult)).toEqual({
      multiplier: 1,
      effectiveMultiplier: 1,
      status: 'normal',
      isFree: false,
    })
    expect(isFreeModel(missingMult)).toBe(false)
  })
})
