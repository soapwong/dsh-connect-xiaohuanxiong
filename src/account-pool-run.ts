/**
 * Bounded-concurrency batch runners for account pool health probing and
 * read-only points balance refresh.
 */

import type { XiaohuanxiongPointsBalance, XiaohuanxiongPoolProbeView } from './status-paths.ts'
import { xiaohuanxiongAccountId, type XiaohuanxiongCredential } from './store.ts'
import type { XiaohuanxiongPoolStore } from './account-pool-store.ts'

async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const limit = Math.max(1, Math.min(concurrency, items.length))

  const run = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const idx = nextIndex++
      results[idx] = await worker(items[idx]!)
    }
  }

  await Promise.all(Array.from({ length: limit }, () => run()))
  return results
}

export interface BatchTestResult {
  accountId: string
  probe: XiaohuanxiongPoolProbeView
  points?: XiaohuanxiongPointsBalance | undefined
}

export async function testAllAccounts(options: {
  accounts: readonly XiaohuanxiongCredential[]
  targetModelId: string
  poolStore: XiaohuanxiongPoolStore
  probeFn: (cred: XiaohuanxiongCredential, modelId: string) => Promise<XiaohuanxiongPoolProbeView>
  fetchBalanceFn: (cred: XiaohuanxiongCredential) => Promise<XiaohuanxiongPointsBalance>
  concurrency?: number | undefined
}): Promise<BatchTestResult[]> {
  return mapConcurrent(options.accounts, options.concurrency ?? 3, async cred => {
    const accountId = cred.accountId ?? xiaohuanxiongAccountId(cred)
    const [probe, points] = await Promise.all([
      options.probeFn(cred, options.targetModelId),
      options.fetchBalanceFn(cred).catch(() => undefined),
    ])
    await options.poolStore.recordProbe(accountId, { ...probe, source: 'test-batch' })
    if (points !== undefined) {
      await options.poolStore.recordPoints(accountId, points)
    }
    return {
      accountId,
      probe: { ...probe, source: 'test-batch' },
      ...(points === undefined ? {} : { points }),
    }
  })
}

export async function refreshAllBalances(options: {
  accounts: readonly XiaohuanxiongCredential[]
  poolStore: XiaohuanxiongPoolStore
  fetchBalanceFn: (cred: XiaohuanxiongCredential) => Promise<XiaohuanxiongPointsBalance>
  concurrency?: number | undefined
}): Promise<Record<string, XiaohuanxiongPointsBalance>> {
  const out: Record<string, XiaohuanxiongPointsBalance> = {}
  await mapConcurrent(options.accounts, options.concurrency ?? 4, async cred => {
    const accountId = cred.accountId ?? xiaohuanxiongAccountId(cred)
    try {
      const balance = await options.fetchBalanceFn(cred)
      out[accountId] = balance
      await options.poolStore.recordPoints(accountId, balance)
    } catch {
      // keep stale balance when refresh fails
    }
  })
  return out
}
