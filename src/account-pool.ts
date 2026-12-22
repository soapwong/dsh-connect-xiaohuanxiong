/**
 * Pure domain logic for Xiaohuanxiong multi-account pool routing & health scoring.
 *
 * Zero filesystem or network side effects so all routing invariants are directly
 * unit-testable.
 */

import { isFreeModel, type XiaohuanxiongModelInfo } from './catalog.ts'
import type {
  XiaohuanxiongPointsBalance,
  XiaohuanxiongPoolExclusionReason,
  XiaohuanxiongPoolProbeView,
  XiaohuanxiongPoolStrategy,
} from './status-paths.ts'
import { isCredentialExpired, type XiaohuanxiongCredential } from './store.ts'

export interface PoolMemberInput {
  accountId: string
  credential: XiaohuanxiongCredential
  inPool: boolean
  points?: XiaohuanxiongPointsBalance | undefined
  probe?: XiaohuanxiongPoolProbeView | undefined
  inFlight?: number | undefined
}

export interface RankedPoolMember extends PoolMemberInput {
  eligible: boolean
  exclusion?: XiaohuanxiongPoolExclusionReason | undefined
  retryAtMs?: number | undefined
}

/**
 * Pick the probe model for batch account testing:
 * 1. Honor explicit `targetModelId` if present in catalog.
 * 2. Otherwise pick the first visible free model (`isFreeModel(m, nowMs)`).
 * 3. Never silently fall back to a paid model.
 */
export function resolveProbeModel(
  models: readonly XiaohuanxiongModelInfo[],
  explicitTargetModelId?: string,
  nowMs = Date.now(),
): { modelId?: string; isFree: boolean } {
  const trimmed = explicitTargetModelId?.trim()
  if (trimmed) {
    const found = models.find(m => m.id === trimmed)
    if (found !== undefined) {
      return { modelId: found.id, isFree: isFreeModel(found, nowMs) }
    }
  }
  const free = models.find(m => m.visible && isFreeModel(m, nowMs)) ?? models.find(m => isFreeModel(m, nowMs))
  if (free !== undefined) {
    return { modelId: free.id, isFree: true }
  }
  return { isFree: false }
}

/**
 * Determine whether a pool member is currently excluded from routing and why.
 */
export function exclusionOf(
  member: PoolMemberInput,
  modelId: string | undefined,
  creditFloor = 0,
  nowMs = Date.now(),
): { exclusion?: XiaohuanxiongPoolExclusionReason; retryAtMs?: number } {
  if (!member.inPool) {
    return { exclusion: 'excluded-by-user' }
  }

  if (
    member.credential.isIamToken &&
    !member.credential.refreshToken &&
    isCredentialExpired(member.credential, nowMs)
  ) {
    return { exclusion: 'expired-iam' }
  }

  if (
    member.points !== undefined &&
    creditFloor > 0 &&
    member.points.availablePoints <= creditFloor
  ) {
    return { exclusion: 'below-credit-floor' }
  }

  const probe = member.probe
  if (probe === undefined || probe.outcome === 'ok') {
    return {}
  }

  if (probe.outcome === 'out-of-credit') {
    // A newer positive balance read clears stale out-of-credit.
    if (
      member.points !== undefined &&
      member.points.fetchedAtMs > probe.atMs &&
      member.points.availablePoints > creditFloor
    ) {
      return {}
    }
    if (probe.retryAtMs !== undefined && nowMs >= probe.retryAtMs) {
      return {}
    }
    return {
      exclusion: 'out-of-credit',
      ...(probe.retryAtMs === undefined ? {} : { retryAtMs: probe.retryAtMs }),
    }
  }

  if (probe.outcome === 'rate-limited') {
    if (
      probe.rateLimitScope === 'model' &&
      (modelId === undefined || probe.modelId !== modelId)
    ) {
      return {}
    }
    if (probe.retryAtMs !== undefined && nowMs >= probe.retryAtMs) {
      return {}
    }
    return {
      exclusion: 'rate-limited',
      ...(probe.retryAtMs === undefined ? {} : { retryAtMs: probe.retryAtMs }),
    }
  }

  if (probe.outcome === 'transport-error') {
    if (probe.retryAtMs !== undefined && nowMs >= probe.retryAtMs) {
      return {}
    }
    return {
      exclusion: 'transport-cooldown',
      ...(probe.retryAtMs === undefined ? {} : { retryAtMs: probe.retryAtMs }),
    }
  }

  if (probe.outcome === 'auth-failed') {
    if (member.credential.updatedAtMs > probe.atMs) {
      return {}
    }
    if (probe.retryAtMs !== undefined && nowMs >= probe.retryAtMs) {
      return {}
    }
    return {
      exclusion: 'auth-failed',
      ...(probe.retryAtMs === undefined ? {} : { retryAtMs: probe.retryAtMs }),
    }
  }

  if (probe.outcome === 'model-unavailable') {
    // Model-specific unavailability only excludes if same model is still in cooldown.
    if (modelId !== undefined && probe.modelId !== undefined && probe.modelId !== modelId) {
      return {}
    }
    if (probe.retryAtMs !== undefined && nowMs >= probe.retryAtMs) {
      return {}
    }
    return {
      exclusion: 'model-unavailable',
      ...(probe.retryAtMs === undefined ? {} : { retryAtMs: probe.retryAtMs }),
    }
  }

  return {}
}

/**
 * Rank pool members deterministically:
 * - Eligible members come before excluded members.
 * - Under `'daily-first'` (default):
 *   - Eligible members with `dailyPoints > 0` always outrank members with `dailyPoints === 0` or unknown points.
 *   - Within the `dailyPoints > 0` tier: stay sticky on `lastRoutedAccountId` while it still has daily points;
 *     once its `dailyPoints` reaches `0`, automatically rotate to the next eligible member with `dailyPoints > 0`
 *     (preferring `ok` over untested, then highest `dailyPoints`, then highest `availablePoints`).
 *   - When no eligible member has `dailyPoints > 0`, fall back to sticky `lastRoutedAccountId`, then `ok` over
 *     untested, then highest `availablePoints`.
 * - Under `'sticky-balance'`:
 *   - Sticky on `lastRoutedAccountId` while healthy, then `ok` over untested, then highest `availablePoints`.
 */
export function rankPool(
  members: readonly PoolMemberInput[],
  options: {
    modelId?: string | undefined
    strategy?: XiaohuanxiongPoolStrategy | undefined
    creditFloor?: number | undefined
    lastRoutedAccountId?: string | undefined
    nowMs?: number | undefined
  } = {},
): RankedPoolMember[] {
  const nowMs = options.nowMs ?? Date.now()
  const creditFloor = options.creditFloor ?? 0
  const strategy: XiaohuanxiongPoolStrategy = options.strategy ?? 'daily-first'

  const annotated: RankedPoolMember[] = members.map(m => {
    const res = exclusionOf(m, options.modelId, creditFloor, nowMs)
    return {
      ...m,
      eligible: res.exclusion === undefined,
      ...(res.exclusion === undefined ? {} : { exclusion: res.exclusion }),
      ...(res.retryAtMs === undefined ? {} : { retryAtMs: res.retryAtMs }),
    }
  })

  return annotated.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1
    if (a.eligible && b.eligible) {
      const aInFlight = Math.max(0, a.inFlight ?? 0)
      const bInFlight = Math.max(0, b.inFlight ?? 0)
      if (strategy === 'daily-first') {
        const aHasDaily = a.points !== undefined && a.points.dailyPoints > 0 ? 1 : 0
        const bHasDaily = b.points !== undefined && b.points.dailyPoints > 0 ? 1 : 0
        if (aHasDaily !== bHasDaily) return bHasDaily - aHasDaily

        if (aInFlight !== bInFlight) return aInFlight - bInFlight

        if (options.lastRoutedAccountId !== undefined) {
          if (a.accountId === options.lastRoutedAccountId && b.accountId !== options.lastRoutedAccountId) {
            return -1
          }
          if (b.accountId === options.lastRoutedAccountId && a.accountId !== options.lastRoutedAccountId) {
            return 1
          }
        }

        const aOk = a.probe?.outcome === 'ok' ? 1 : 0
        const bOk = b.probe?.outcome === 'ok' ? 1 : 0
        if (aOk !== bOk) return bOk - aOk

        if (aHasDaily === 1 && bHasDaily === 1) {
          const aDaily = a.points!.dailyPoints
          const bDaily = b.points!.dailyPoints
          if (aDaily !== bDaily) return bDaily - aDaily
        }

        const aPts = a.points?.availablePoints ?? -1
        const bPts = b.points?.availablePoints ?? -1
        if (aPts !== bPts) return bPts - aPts
      } else {
        if (aInFlight !== bInFlight) return aInFlight - bInFlight

        if (options.lastRoutedAccountId !== undefined) {
          if (a.accountId === options.lastRoutedAccountId && b.accountId !== options.lastRoutedAccountId) {
            return -1
          }
          if (b.accountId === options.lastRoutedAccountId && a.accountId !== options.lastRoutedAccountId) {
            return 1
          }
        }
        const aOk = a.probe?.outcome === 'ok' ? 1 : 0
        const bOk = b.probe?.outcome === 'ok' ? 1 : 0
        if (aOk !== bOk) return bOk - aOk
        const aPts = a.points?.availablePoints ?? -1
        const bPts = b.points?.availablePoints ?? -1
        if (aPts !== bPts) return bPts - aPts
      }
    }
    return a.accountId.localeCompare(b.accountId)
  })
}

export function orderedFailoverCandidates(
  members: readonly PoolMemberInput[],
  options: {
    modelId?: string | undefined
    strategy?: XiaohuanxiongPoolStrategy | undefined
    creditFloor?: number | undefined
    lastRoutedAccountId?: string | undefined
    nowMs?: number | undefined
  } = {},
): RankedPoolMember[] {
  return rankPool(members, options).filter(m => m.eligible)
}
