/**
 * Runtime state persistence for account pool probes, cached points balances, and
 * last routed account (`~/.dsh/xiaohuanxiong-vault/pool-state.json`).
 *
 * Kept separate from `ctx.settings` so background probes and live request
 * failures never overwrite user Settings drafts.
 */

import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { resolveDshHome, withFileLock, writeFileAtomic } from './host-peers.ts'
import type { XiaohuanxiongPointsBalance, XiaohuanxiongPoolProbeView } from './status-paths.ts'
import { XIAOHUANXIONG_VAULT_DIRNAME } from './store.ts'

export const XIAOHUANXIONG_POOL_STATE_FILENAME = 'pool-state.json'

export interface PoolRuntimeState {
  version: 1
  probes: Record<string, XiaohuanxiongPoolProbeView>
  points: Record<string, XiaohuanxiongPointsBalance>
  lastRoutedAccountId?: string
  updatedAtMs: number
}

export function xiaohuanxiongPoolStateFile(
  dshHome?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(resolveDshHome(dshHome, env), XIAOHUANXIONG_VAULT_DIRNAME, XIAOHUANXIONG_POOL_STATE_FILENAME)
}

function emptyState(): PoolRuntimeState {
  return {
    version: 1,
    probes: {},
    points: {},
    updatedAtMs: 0,
  }
}

export class XiaohuanxiongPoolStore {
  private readonly filePath: string

  constructor(options: { dshHome?: string; env?: NodeJS.ProcessEnv } = {}) {
    this.filePath = xiaohuanxiongPoolStateFile(options.dshHome, options.env ?? process.env)
  }

  path(): string {
    return this.filePath
  }

  async read(): Promise<PoolRuntimeState> {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (typeof parsed !== 'object' || parsed === null || parsed['version'] !== 1) {
        return emptyState()
      }
      const probes =
        typeof parsed['probes'] === 'object' && parsed['probes'] !== null && !Array.isArray(parsed['probes'])
          ? (parsed['probes'] as Record<string, XiaohuanxiongPoolProbeView>)
          : {}
      const points =
        typeof parsed['points'] === 'object' && parsed['points'] !== null && !Array.isArray(parsed['points'])
          ? (parsed['points'] as Record<string, XiaohuanxiongPointsBalance>)
          : {}
      const lastRoutedAccountId =
        typeof parsed['lastRoutedAccountId'] === 'string' && parsed['lastRoutedAccountId'] !== ''
          ? parsed['lastRoutedAccountId']
          : undefined
      return {
        version: 1,
        probes,
        points,
        ...(lastRoutedAccountId === undefined ? {} : { lastRoutedAccountId }),
        updatedAtMs: typeof parsed['updatedAtMs'] === 'number' ? parsed['updatedAtMs'] : 0,
      }
    } catch {
      return emptyState()
    }
  }

  private async update(mutator: (state: PoolRuntimeState) => PoolRuntimeState): Promise<PoolRuntimeState> {
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 })
    let nextState = emptyState()
    await withFileLock(this.filePath, async () => {
      const current = await this.read()
      nextState = mutator(current)
      nextState.updatedAtMs = Date.now()
      await writeFileAtomic(this.filePath, `${JSON.stringify(nextState, null, 2)}\n`, {
        mode: 0o600,
        dirMode: 0o700,
      })
    })
    return nextState
  }

  async recordProbe(accountId: string, probe: XiaohuanxiongPoolProbeView): Promise<PoolRuntimeState> {
    return this.update(state => ({
      ...state,
      probes: {
        ...state.probes,
        [accountId]: probe,
      },
    }))
  }

  async recordPoints(accountId: string, balance: XiaohuanxiongPointsBalance): Promise<PoolRuntimeState> {
    return this.update(state => ({
      ...state,
      points: {
        ...state.points,
        [accountId]: balance,
      },
    }))
  }

  async recordLastRouted(accountId: string): Promise<PoolRuntimeState> {
    return this.update(state => ({
      ...state,
      lastRoutedAccountId: accountId,
    }))
  }

  async recordSuccess(accountId: string, modelId?: string): Promise<PoolRuntimeState> {
    return this.update(state => {
      const prev = state.probes[accountId]
      const needsHeal =
        prev !== undefined &&
        (prev.outcome !== 'ok' || (prev.consecutiveRateLimits ?? 0) > 0 || prev.retryAtMs !== undefined)
      if (!needsHeal) {
        return {
          ...state,
          lastRoutedAccountId: accountId,
        }
      }
      return {
        ...state,
        lastRoutedAccountId: accountId,
        probes: {
          ...state.probes,
          [accountId]: {
            outcome: 'ok',
            atMs: Date.now(),
            source: 'live-request',
            ...(modelId === undefined ? {} : { modelId }),
          },
        },
      }
    })
  }

  async clearProbe(accountId: string): Promise<PoolRuntimeState> {
    return this.update(state => {
      if (!(accountId in state.probes)) return state
      const nextProbes = { ...state.probes }
      delete nextProbes[accountId]
      return {
        ...state,
        probes: nextProbes,
      }
    })
  }

  async resetProbes(): Promise<PoolRuntimeState> {
    return this.update(state => ({
      ...state,
      probes: {},
    }))
  }
}
