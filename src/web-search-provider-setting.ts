/**
 * Safely sync host `web.searchProvider` with `enableWebSearch` without leaving a
 * dangling provider ID when disabled or uninstalled.
 */

import { mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { resolveDshHome, withFileLock, writeFileAtomic } from './host-peers.ts'
import { XIAOHUANXIONG_VAULT_DIRNAME } from './store.ts'

export const WEB_SETTINGS_NS = 'web'
export const SEARCH_PROVIDER_PATH = ['searchProvider'] as const
export const WEB_SEARCH_TAKEOVER_FILENAME = 'web-search-takeover.json'

export type SettingsPathOp =
  | { op: 'set'; path: string[]; value: string }
  | { op: 'unset'; path: string[] }

export interface WebSettingsService {
  describe(): readonly {
    ns: string
    revision: number
    user?: Record<string, unknown>
    base?: Record<string, unknown>
  }[]
  mutate(ns: string, ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<unknown>
}

export type ProviderSettingPlan = { kind: 'set'; value: string } | { kind: 'unset' }

export function restorePlan(
  snapshot: { user?: Record<string, unknown>; base?: Record<string, unknown> } | undefined,
  ownId?: string,
): ProviderSettingPlan {
  const from = (section: Record<string, unknown> | undefined): string | undefined => {
    const value = section?.[SEARCH_PROVIDER_PATH[0]]
    if (typeof value !== 'string' || value === '') return undefined
    if (ownId !== undefined && value === ownId) return undefined
    return value
  }
  const saved = from(snapshot?.user) ?? from(snapshot?.base)
  return saved === undefined ? { kind: 'unset' } : { kind: 'set', value: saved }
}

export function takeoverPlan(providerId: string): ProviderSettingPlan {
  return { kind: 'set', value: providerId }
}

export function providerTakeoverDecision(
  entry: { user?: Record<string, unknown>; base?: Record<string, unknown> } | undefined,
  ownId: string,
): { kind: 'skip' } | { kind: 'takeover'; restore: ProviderSettingPlan } {
  if (entry === undefined) return { kind: 'skip' }
  if (entry.user?.[SEARCH_PROVIDER_PATH[0]] === ownId) return { kind: 'skip' }
  return { kind: 'takeover', restore: restorePlan(entry, ownId) }
}

export function providerRestoreDecision(
  marker: ProviderSettingPlan | undefined,
  currentValue: unknown,
  ownId: string,
): { kind: 'skip' } | { kind: 'apply'; plan: ProviderSettingPlan } {
  if (marker === undefined || currentValue !== ownId) return { kind: 'skip' }
  return { kind: 'apply', plan: marker }
}

export function planToOp(plan: ProviderSettingPlan): SettingsPathOp {
  return plan.kind === 'set'
    ? { op: 'set', path: [...SEARCH_PROVIDER_PATH], value: plan.value }
    : { op: 'unset', path: [...SEARCH_PROVIDER_PATH] }
}

export function webEntry(settings: WebSettingsService) {
  return settings.describe().find(e => e.ns === WEB_SETTINGS_NS)
}

export async function applyProviderSetting(
  settings: WebSettingsService,
  plan: ProviderSettingPlan,
  expectedRevision: number,
): Promise<void> {
  await settings.mutate(WEB_SETTINGS_NS, [planToOp(plan)], expectedRevision)
}

export function webSearchTakeoverPath(
  dshHome?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(resolveDshHome(dshHome, env), XIAOHUANXIONG_VAULT_DIRNAME, WEB_SEARCH_TAKEOVER_FILENAME)
}

export async function readWebSearchTakeover(
  filePath = webSearchTakeoverPath(),
): Promise<ProviderSettingPlan | undefined> {
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (parsed['kind'] === 'unset') return { kind: 'unset' }
    if (parsed['kind'] === 'set' && typeof parsed['value'] === 'string' && parsed['value'] !== '') {
      return { kind: 'set', value: parsed['value'] }
    }
    return undefined
  } catch {
    return undefined
  }
}

export async function writeWebSearchTakeover(
  plan: ProviderSettingPlan,
  filePath = webSearchTakeoverPath(),
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  await withFileLock(filePath, async () => {
    await writeFileAtomic(filePath, `${JSON.stringify(plan)}\n`, { mode: 0o600, dirMode: 0o700 })
  })
}

export async function clearWebSearchTakeover(filePath = webSearchTakeoverPath()): Promise<void> {
  try {
    await rm(filePath, { force: true })
  } catch {
    // ignore missing file
  }
}
