/**
 * Same-origin HTTP routes mounted on DSH's optional `webServer` service under
 * `/plugins/dsh-connect-xiaohuanxiong/{status,login,logout,models/refresh,probe,points,accounts,pool,transfer}`.
 *
 * Security invariants:
 * - Every route checks `hostMatchesListener` and `originIsLoopback`.
 * - Zero raw tokens or OS user paths are ever returned in status, points, or transfer preview.
 * - Transfer export is strictly restricted to verified loopback (`hostIsLoopback` + `originIsLoopback`).
 * - Each route is registered in its own `ctx.effect` so hot-reload disposal is atomic.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { rankPool, resolveProbeModel, type PoolMemberInput } from './account-pool.ts'
import { refreshAllBalances, testAllAccounts } from './account-pool-run.ts'
import { XiaohuanxiongPoolStore } from './account-pool-store.ts'
import type { FetchLike, XiaohuanxiongAuthManager } from './auth.ts'
import {
  DEFAULT_XIAOHUANXIONG_MODEL,
  selectActiveModels,
  toWebModel,
  type ParsedModelCatalog,
  type XiaohuanxiongCatalog,
} from './catalog.ts'
import { DEFAULT_CATALOG_REFRESH_HOURS } from './catalog-schedule.ts'
import {
  hostIsLoopback,
  hostMatchesListener,
  originIsLoopback,
  type TrustedHosts,
} from './loopback.ts'
import { fetchPointsBalance, fetchPointsBills } from './points.ts'
import { probeModelForAccount } from './probe.ts'
import {
  loginActionOf,
  routeActionOf,
  XIAOHUANXIONG_ACCOUNTS_PATH,
  XIAOHUANXIONG_LOGIN_PATH,
  XIAOHUANXIONG_LOGOUT_PATH,
  XIAOHUANXIONG_MODELS_REFRESH_PATH,
  XIAOHUANXIONG_POINTS_PATH,
  XIAOHUANXIONG_POOL_PATH,
  XIAOHUANXIONG_PROBE_PATH,
  XIAOHUANXIONG_PROVIDER,
  XIAOHUANXIONG_STATUS_PATH,
  XIAOHUANXIONG_TRANSFER_PATH,
  type XiaohuanxiongAccountMode,
  type XiaohuanxiongBillItem,
  type XiaohuanxiongPointsBalance,
  type XiaohuanxiongPoolProbeView,
  type XiaohuanxiongPoolStrategy,
  type XiaohuanxiongProbeResponse,
  type XiaohuanxiongWebAccountSummary,
  type XiaohuanxiongWebFeatures,
  type XiaohuanxiongWebPointsAccountRow,
  type XiaohuanxiongWebPointsSnapshot,
  type XiaohuanxiongWebPool,
  type XiaohuanxiongWebPoolMember,
  type XiaohuanxiongWebStatus,
} from './status-paths.ts'
import {
  canonicalAccountId,
  redactSecrets,
  toWebAccount,
  type XiaohuanxiongCredential,
  type XiaohuanxiongCredentialStore,
} from './store.ts'
import {
  credentialOfTransferRecord,
  parseTransferFile,
  previewTransferFile,
  transferRecordOf,
} from './transfer.ts'
import { XIAOHUANXIONG_CONNECT_VERSION } from './version.ts'

export interface XiaohuanxiongStatusRouteDeps {
  store: XiaohuanxiongCredentialStore
  auth: XiaohuanxiongAuthManager
  catalog: XiaohuanxiongCatalog
  providerEnabled: () => boolean
  autoImportDesktop: () => boolean
  includeHiddenModels: () => boolean
  enabledModelIds: () => readonly string[]
  trustedHosts?: TrustedHosts
  refreshModels: (signal?: AbortSignal) => Promise<ParsedModelCatalog>
  probeModel: (modelId: string, signal?: AbortSignal) => Promise<XiaohuanxiongProbeResponse>
  poolStore?: XiaohuanxiongPoolStore
  accountMode?: () => XiaohuanxiongAccountMode
  poolStrategy?: () => XiaohuanxiongPoolStrategy
  poolExcludedAccountIds?: () => readonly string[]
  poolTargetModelId?: () => string | undefined
  poolCreditFloor?: () => number
  modelImageInput?: () => Readonly<Record<string, boolean>>
  features?: () => XiaohuanxiongWebFeatures
  origin?: () => string | undefined
  fetcher?: FetchLike | undefined
}

const MAX_WEB_JSON_BODY = 64 * 1024
const MAX_TRANSFER_JSON_BODY = 2 * 1024 * 1024
const POINTS_CACHE_TTL_MS = 60_000

const DEFAULT_FEATURES: XiaohuanxiongWebFeatures = {
  enableWebSearch: false,
  enableImageTool: false,
  showCreditsInMainUi: true,
  creditPosition: 'composer',
  showTurnPoints: true,
  catalogRefreshHours: DEFAULT_CATALOG_REFRESH_HOURS,
  rateLimitShield: true,
}

interface AccountPointsCacheEntry {
  points?: XiaohuanxiongPointsBalance
  recentBills?: readonly XiaohuanxiongBillItem[]
  attemptedAtMs: number
}

const pointsCacheByStore = new WeakMap<
  XiaohuanxiongCredentialStore,
  Map<string, AccountPointsCacheEntry>
>()

const fallbackPoolStoreByStore = new WeakMap<
  XiaohuanxiongCredentialStore,
  XiaohuanxiongPoolStore
>()

function getPointsCache(store: XiaohuanxiongCredentialStore): Map<string, AccountPointsCacheEntry> {
  let map = pointsCacheByStore.get(store)
  if (map === undefined) {
    map = new Map()
    pointsCacheByStore.set(store, map)
  }
  return map
}

export function invalidatePointsCache(
  store: XiaohuanxiongCredentialStore,
  accountId?: string,
): void {
  const map = pointsCacheByStore.get(store)
  if (map === undefined) return
  if (accountId === undefined) {
    map.clear()
  } else {
    map.delete(accountId)
  }
}

export function updatePointsCache(
  store: XiaohuanxiongCredentialStore,
  accountId: string,
  points: XiaohuanxiongPointsBalance,
): void {
  const map = getPointsCache(store)
  const prev = map.get(accountId)
  map.set(accountId, {
    points,
    ...(prev?.recentBills === undefined ? {} : { recentBills: prev.recentBills }),
    attemptedAtMs: Date.now(),
  })
}

function getPoolStore(deps: XiaohuanxiongStatusRouteDeps): XiaohuanxiongPoolStore {
  if (deps.poolStore !== undefined) return deps.poolStore
  let fallback = fallbackPoolStoreByStore.get(deps.store)
  if (fallback === undefined) {
    fallback = new XiaohuanxiongPoolStore({ dshHome: dirname(deps.store.vaultDir()) })
    fallbackPoolStoreByStore.set(deps.store, fallback)
  }
  return fallback
}

const idOf = canonicalAccountId

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const text = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(Buffer.byteLength(text)),
  })
  res.end(text)
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_WEB_JSON_BODY,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += buf.length
    if (total > maxBytes) {
      throw new Error(`Request body exceeds ${Math.round(maxBytes / 1024)} KiB`)
    }
    chunks.push(buf)
  }
  if (total === 0) return {}
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Expected JSON object body')
  }
  return parsed as Record<string, unknown>
}

function requireSameListenerLoopback(
  req: IncomingMessage,
  res: ServerResponse,
  trustedHosts?: TrustedHosts,
): boolean {
  const localAddress = req.socket?.localAddress
  if (!hostMatchesListener(req.headers.host, localAddress, trustedHosts)) {
    sendJson(res, 403, { reason: 'host-not-trusted', error: 'Host header is not trusted' })
    return false
  }
  if (!originIsLoopback(req.headers.origin, localAddress, trustedHosts)) {
    sendJson(res, 403, { reason: 'origin-not-trusted', error: 'Origin header is not trusted' })
    return false
  }
  return true
}

function pointsFetchOptions(
  deps: XiaohuanxiongStatusRouteDeps,
  timeoutMs: number,
): { origin?: string | undefined; fetcher?: FetchLike | undefined; timeoutMs: number } {
  const origin = deps.origin?.()
  return {
    ...(origin === undefined ? {} : { origin }),
    ...(deps.fetcher === undefined ? {} : { fetcher: deps.fetcher }),
    timeoutMs,
  }
}

async function listEffectiveAccounts(deps: XiaohuanxiongStatusRouteDeps): Promise<{
  accounts: XiaohuanxiongCredential[]
  activeAccountId?: string
  activeCred?: XiaohuanxiongCredential
  loggedOut: boolean
}> {
  const [listed, resolved] = await Promise.all([
    deps.store.listAccounts({ includeDesktop: true }),
    deps.store.resolve({ persistSilentImport: false }),
  ])

  const byId = new Map<string, XiaohuanxiongCredential>()
  for (const cred of listed.accounts) {
    const aid = idOf(cred)
    byId.set(aid, { ...cred, accountId: aid })
  }
  if (resolved !== undefined) {
    const aid = idOf(resolved)
    if (!byId.has(aid)) {
      byId.set(aid, { ...resolved, accountId: aid })
    }
  }

  const accounts = [...byId.values()]
  const activeAccountId =
    listed.activeAccountId !== undefined && byId.has(listed.activeAccountId)
      ? listed.activeAccountId
      : resolved !== undefined
        ? idOf(resolved)
        : accounts[0] !== undefined
          ? idOf(accounts[0])
          : undefined

  const activeCred = activeAccountId !== undefined ? byId.get(activeAccountId) ?? resolved : resolved

  return {
    accounts,
    ...(activeAccountId === undefined ? {} : { activeAccountId }),
    ...(activeCred === undefined ? {} : { activeCred }),
    loggedOut: listed.loggedOut,
  }
}

async function resolveActivePointsAndBills(
  deps: XiaohuanxiongStatusRouteDeps,
  activeCred: XiaohuanxiongCredential,
  activeAccountId: string,
  poolStore: XiaohuanxiongPoolStore,
  cachedPoolPoints: XiaohuanxiongPointsBalance | undefined,
  forceRefresh: boolean,
  activeProbe?: XiaohuanxiongPoolProbeView,
): Promise<{
  points?: XiaohuanxiongPointsBalance
  recentBills?: readonly XiaohuanxiongBillItem[]
}> {
  const cache = getPointsCache(deps.store)
  const entry = cache.get(activeAccountId)
  const nowMs = Date.now()

  const isCooling =
    !forceRefresh &&
    activeProbe?.outcome === 'rate-limited' &&
    activeProbe.retryAtMs !== undefined &&
    nowMs < activeProbe.retryAtMs

  if (isCooling || (!forceRefresh && entry !== undefined && nowMs - entry.attemptedAtMs < POINTS_CACHE_TTL_MS)) {
    const points = entry?.points ?? cachedPoolPoints
    return {
      ...(points === undefined ? {} : { points }),
      ...(entry?.recentBills === undefined ? {} : { recentBills: entry.recentBills }),
    }
  }

  const freshCred = await deps.auth.ensureFreshCredential(activeCred).catch(() => activeCred)
  const opts = pointsFetchOptions(deps, forceRefresh ? 8_000 : 3_000)
  const [balRes, billsRes] = await Promise.allSettled([
    fetchPointsBalance(freshCred, opts),
    fetchPointsBills(freshCred, { limit: 10 }, opts),
  ])

  const points =
    balRes.status === 'fulfilled' ? balRes.value : (entry?.points ?? cachedPoolPoints)
  const recentBills =
    billsRes.status === 'fulfilled' ? billsRes.value : entry?.recentBills

  if (balRes.status === 'fulfilled') {
    await poolStore.recordPoints(activeAccountId, balRes.value).catch(() => undefined)
  }

  cache.set(activeAccountId, {
    ...(points === undefined ? {} : { points }),
    ...(recentBills === undefined ? {} : { recentBills }),
    attemptedAtMs: Date.now(),
  })

  return {
    ...(points === undefined ? {} : { points }),
    ...(recentBills === undefined ? {} : { recentBills }),
  }
}

function extractTransferText(body: Record<string, unknown>): string {
  if (typeof body['text'] === 'string') return body['text']
  if (typeof body['content'] === 'string') return body['content']
  if (
    body['accounts'] !== undefined ||
    body['data'] !== undefined ||
    body['records'] !== undefined
  ) {
    return JSON.stringify(body)
  }
  return ''
}

export async function buildXiaohuanxiongWebStatus(
  deps: XiaohuanxiongStatusRouteDeps,
): Promise<XiaohuanxiongWebStatus> {
  const poolStore = getPoolStore(deps)
  const [effective, desktopCandidates, poolState] = await Promise.all([
    listEffectiveAccounts(deps),
    deps.store.webDesktopCandidates(),
    poolStore.read(),
  ])

  const { accounts, activeAccountId, activeCred, loggedOut } = effective
  const nowMs = Date.now()

  let activePoints: XiaohuanxiongPointsBalance | undefined
  let recentBills: readonly XiaohuanxiongBillItem[] | undefined

  if (activeCred !== undefined && activeAccountId !== undefined) {
    const resolved = await resolveActivePointsAndBills(
      deps,
      activeCred,
      activeAccountId,
      poolStore,
      poolState.points[activeAccountId],
      false,
      poolState.probes[activeAccountId],
    )
    activePoints = resolved.points
    recentBills = resolved.recentBills
  }

  const allModels = deps.catalog.all()
  const activeIds = new Set(
    selectActiveModels(allModels, {
      enabledModelIds: deps.enabledModelIds(),
      includeHiddenModels: deps.includeHiddenModels(),
      defaultModelId: deps.catalog.defaultModelId(),
    }).map(m => m.id),
  )

  const excludedSet = new Set(deps.poolExcludedAccountIds?.() ?? [])
  const pointsCache = getPointsCache(deps.store)

  const accountPointsOf = (aid: string): XiaohuanxiongPointsBalance | undefined => {
    if (aid === activeAccountId && activePoints !== undefined) return activePoints
    return pointsCache.get(aid)?.points ?? poolState.points[aid]
  }

  const accountSummaries: XiaohuanxiongWebAccountSummary[] = accounts.map(cred => {
    const aid = idOf(cred)
    const pts = accountPointsOf(aid)
    const probe = poolState.probes[aid]
    return {
      accountId: aid,
      ...(cred.userId === undefined ? {} : { userId: cred.userId }),
      ...(cred.userName === undefined ? {} : { userName: cred.userName }),
      officeIdentity: cred.officeIdentity || 'personal',
      ...(cred.orgName === undefined ? {} : { orgName: cred.orgName }),
      ...(cred.orgs === undefined ? {} : { orgs: cred.orgs }),
      source: cred.source,
      isIamToken: cred.isIamToken,
      ...(cred.expiresAtSec === undefined ? {} : { expiresAtMs: cred.expiresAtSec * 1000 }),
      hasRefreshToken: Boolean(cred.refreshToken),
      isActive: aid === activeAccountId,
      inPool: !excludedSet.has(aid),
      updatedAtMs: cred.updatedAtMs,
      ...(pts === undefined ? {} : { points: pts }),
      ...(probe === undefined ? {} : { probe }),
    }
  })

  const mode: XiaohuanxiongAccountMode = deps.accountMode?.() ?? 'manual'
  const strategy: XiaohuanxiongPoolStrategy = deps.poolStrategy?.() ?? 'daily-first'
  const targetModelId = deps.poolTargetModelId?.()?.trim() || undefined
  const creditFloor = Math.max(0, deps.poolCreditFloor?.() ?? 0)
  const resolvedProbe = resolveProbeModel(allModels, targetModelId, nowMs)

  const memberInputs: PoolMemberInput[] = accounts.map(cred => {
    const aid = idOf(cred)
    const pts = accountPointsOf(aid)
    const probe = poolState.probes[aid]
    return {
      accountId: aid,
      credential: cred,
      inPool: !excludedSet.has(aid),
      ...(pts === undefined ? {} : { points: pts }),
      ...(probe === undefined ? {} : { probe }),
    }
  })

  const ranked = rankPool(memberInputs, {
    ...(resolvedProbe.modelId === undefined ? {} : { modelId: resolvedProbe.modelId }),
    strategy,
    creditFloor,
    ...(poolState.lastRoutedAccountId !== undefined
      ? { lastRoutedAccountId: poolState.lastRoutedAccountId }
      : activeAccountId !== undefined
        ? { lastRoutedAccountId: activeAccountId }
        : {}),
    nowMs,
  })

  const poolMembers: XiaohuanxiongWebPoolMember[] = ranked.map(item => ({
    accountId: item.accountId,
    ...(item.credential.userId === undefined ? {} : { userId: item.credential.userId }),
    ...(item.credential.userName === undefined ? {} : { userName: item.credential.userName }),
    officeIdentity: item.credential.officeIdentity || 'personal',
    ...(item.credential.orgName === undefined ? {} : { orgName: item.credential.orgName }),
    inPool: item.inPool,
    eligible: item.eligible,
    ...(item.exclusion === undefined ? {} : { exclusion: item.exclusion }),
    ...(item.retryAtMs === undefined ? {} : { retryAtMs: item.retryAtMs }),
    ...(item.points === undefined ? {} : { points: item.points }),
    ...(item.probe === undefined ? {} : { probe: item.probe }),
  }))

  const anyEligible = poolMembers.some(m => m.eligible)
  let earliestRetryAtMs: number | undefined
  if (!anyEligible) {
    const retryTimes = poolMembers
      .filter(m => m.inPool && m.retryAtMs !== undefined && m.retryAtMs > nowMs)
      .map(m => m.retryAtMs!)
    if (retryTimes.length > 0) {
      earliestRetryAtMs = Math.min(...retryTimes)
    }
  }

  const pool: XiaohuanxiongWebPool = {
    mode,
    strategy,
    ...(targetModelId === undefined ? {} : { targetModelId }),
    ...(resolvedProbe.modelId === undefined ? {} : { resolvedProbeModelId: resolvedProbe.modelId }),
    probeModelIsFree: resolvedProbe.isFree,
    creditFloor,
    ...(activeAccountId === undefined ? {} : { activeAccountId }),
    ...(poolState.lastRoutedAccountId === undefined
      ? {}
      : { lastRoutedAccountId: poolState.lastRoutedAccountId }),
    ...(earliestRetryAtMs === undefined ? {} : { earliestRetryAtMs }),
    accounts: poolMembers,
  }

  const imageOverrides = deps.modelImageInput?.() ?? {}
  const features = deps.features?.() ?? DEFAULT_FEATURES

  return {
    pluginVersion: XIAOHUANXIONG_CONNECT_VERSION,
    providerId: XIAOHUANXIONG_PROVIDER,
    providerEnabled: deps.providerEnabled(),
    autoImportDesktop: deps.autoImportDesktop(),
    includeHiddenModels: deps.includeHiddenModels(),
    catalogSource: deps.catalog.source(),
    defaultModelId: deps.catalog.defaultModelId(),
    account: toWebAccount(activeCred, loggedOut),
    accounts: accountSummaries,
    ...(activeAccountId === undefined ? {} : { activeAccountId }),
    ...(activePoints === undefined ? {} : { points: activePoints }),
    ...(recentBills === undefined ? {} : { recentBills }),
    pool,
    features,
    desktopDetected: desktopCandidates.some(c => c.hasToken),
    desktopCandidates,
    models: allModels.map(m => toWebModel(m, activeIds.has(m.id), imageOverrides[m.id])),
    enabledModelIds: [...deps.enabledModelIds()],
    serverTimeMs: Date.now(),
  }
}

export function registerXiaohuanxiongStatusRoutes(
  ctx: Context,
  deps: XiaohuanxiongStatusRouteDeps,
): void {
  ctx.effect(() => {
    const disposers: Array<() => void> = []

    const mount = (spec: {
      path: string
      method: 'GET' | 'POST'
      auth?: 'anonymous'
      handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
    }): void => {
      const entry = {
        kind: 'exact' as const,
        path: spec.path,
        ...(spec.auth === undefined ? {} : { auth: spec.auth }),
        handler: async (req: IncomingMessage, res: ServerResponse) => {
          if (!requireSameListenerLoopback(req, res, deps.trustedHosts)) return
          if (req.method !== spec.method) {
            sendJson(res, 405, { error: 'method not allowed' })
            return
          }
          try {
            await spec.handler(req, res)
          } catch (error: unknown) {
            sendJson(res, 500, { error: redactSecrets(error) })
          }
        },
      }
      disposers.push(
        ctx.effect(() =>
          ctx.webServer.register(entry as Parameters<typeof ctx.webServer.register>[0]),
        ),
      )
    }

    // 1. Read-only status snapshot (`auth: 'anonymous'` for DSH 0.2.3+/0.3.x in-process reads)
    mount({
      path: XIAOHUANXIONG_STATUS_PATH,
      method: 'GET',
      auth: 'anonymous',
      handler: async (_req, res) => {
        sendJson(res, 200, await buildXiaohuanxiongWebStatus(deps))
      },
    })

    // 2. Unified login route (`?action=import|qr-start|qr-poll|browser-start|browser-poll|token`)
    mount({
      path: XIAOHUANXIONG_LOGIN_PATH,
      method: 'POST',
      handler: async (req, res) => {
        const action = loginActionOf(req.url ?? '')
        if (action === undefined) {
          sendJson(res, 400, {
            error:
              "Missing or invalid ?action= (expected 'import', 'qr-start', 'qr-poll', 'browser-start', 'browser-poll', or 'token')",
          })
          return
        }

        if (action === 'import') {
          try {
            const cred = await deps.auth.importDesktopAndVerify()
            sendJson(res, 200, {
              ok: true,
              account: toWebAccount(cred, false),
            })
          } catch (error: unknown) {
            sendJson(res, 400, { ok: false, error: redactSecrets(error) })
          }
          return
        }

        if (action === 'qr-start') {
          sendJson(res, 200, deps.auth.startQrSession())
          return
        }

        if (action === 'qr-poll') {
          let body: Record<string, unknown>
          try {
            body = await readJsonBody(req)
          } catch (error: unknown) {
            sendJson(res, 400, { error: redactSecrets(error) })
            return
          }
          const loginId = typeof body['loginId'] === 'string' ? body['loginId'].trim() : ''
          if (loginId === '') {
            sendJson(res, 400, { error: 'loginId is required' })
            return
          }
          sendJson(res, 200, await deps.auth.pollQrSession(loginId))
          return
        }

        if (action === 'browser-start') {
          const { start } = await deps.auth.startBrowserOAuthSession()
          sendJson(res, 200, start)
          return
        }

        if (action === 'browser-poll') {
          let body: Record<string, unknown>
          try {
            body = await readJsonBody(req)
          } catch (error: unknown) {
            sendJson(res, 400, { error: redactSecrets(error) })
            return
          }
          const loginId = typeof body['loginId'] === 'string' ? body['loginId'].trim() : ''
          if (loginId === '') {
            sendJson(res, 400, { error: 'loginId is required' })
            return
          }
          sendJson(res, 200, deps.auth.pollBrowserSession(loginId))
          return
        }

        // `action === 'token'`
        let body: Record<string, unknown>
        try {
          body = await readJsonBody(req)
        } catch (error: unknown) {
          sendJson(res, 400, { error: redactSecrets(error) })
          return
        }
        const accessToken =
          typeof body['accessToken'] === 'string' ? body['accessToken'].trim() : ''
        if (accessToken === '') {
          sendJson(res, 400, { error: 'accessToken is required' })
          return
        }
        const refreshToken =
          typeof body['refreshToken'] === 'string' && body['refreshToken'].trim() !== ''
            ? body['refreshToken'].trim()
            : undefined
        const officeIdentity =
          typeof body['officeIdentity'] === 'string' && body['officeIdentity'].trim() !== ''
            ? body['officeIdentity'].trim()
            : undefined

        try {
          const saved = await deps.auth.loginWithManualToken({
            accessToken,
            refreshToken,
            officeIdentity,
          })
          sendJson(res, 200, { ok: true, account: toWebAccount(saved, false) })
        } catch (error: unknown) {
          sendJson(res, 400, { ok: false, error: redactSecrets(error) })
        }
      },
    })

    // 3. Logout (clears plugin vault copy only; never revokes Desktop app sign-in)
    mount({
      path: XIAOHUANXIONG_LOGOUT_PATH,
      method: 'POST',
      handler: async (_req, res) => {
        await deps.store.logout()
        getPointsCache(deps.store).clear()
        sendJson(res, 200, {
          ok: true,
          account: toWebAccount(undefined, true),
        })
      },
    })

    // 4. Live model catalog refresh
    mount({
      path: XIAOHUANXIONG_MODELS_REFRESH_PATH,
      method: 'POST',
      handler: async (_req, res) => {
        try {
          await deps.refreshModels()
          sendJson(res, 200, await buildXiaohuanxiongWebStatus(deps))
        } catch (error: unknown) {
          sendJson(res, 400, { ok: false, error: redactSecrets(error) })
        }
      },
    })

    // 5. Minimal live chat completion probe
    mount({
      path: XIAOHUANXIONG_PROBE_PATH,
      method: 'POST',
      handler: async (req, res) => {
        let body: Record<string, unknown>
        try {
          body = await readJsonBody(req)
        } catch (error: unknown) {
          sendJson(res, 400, { error: redactSecrets(error) })
          return
        }
        const model =
          typeof body['model'] === 'string' && body['model'].trim() !== ''
            ? body['model'].trim()
            : deps.catalog.defaultModelId() || DEFAULT_XIAOHUANXIONG_MODEL
        const result = await deps.probeModel(model)
        sendJson(res, 200, result)
      },
    })

    // 6. Read-only points balance & bills (`GET /points`, `?all=1` refreshes every account on demand)
    mount({
      path: XIAOHUANXIONG_POINTS_PATH,
      method: 'GET',
      auth: 'anonymous',
      handler: async (req, res) => {
        const poolStore = getPoolStore(deps)
        const urlObj = new URL(req.url ?? XIAOHUANXIONG_POINTS_PATH, 'http://127.0.0.1')
        const wantAll =
          urlObj.searchParams.get('all') === '1' || urlObj.searchParams.get('all') === 'true'

        const { accounts, activeAccountId, activeCred } = await listEffectiveAccounts(deps)
        const poolState = await poolStore.read()
        const cache = getPointsCache(deps.store)
        const opts = pointsFetchOptions(deps, 8_000)

        let points: XiaohuanxiongPointsBalance | undefined
        let recentBills: readonly XiaohuanxiongBillItem[] | undefined
        const refreshedMap: Record<string, XiaohuanxiongPointsBalance> = {}

        if (wantAll) {
          const allBalances = await refreshAllBalances({
            accounts,
            poolStore,
            fetchBalanceFn: async cred => {
              const fresh = await deps.auth.ensureFreshCredential(cred).catch(() => cred)
              return fetchPointsBalance(fresh, opts)
            },
          })
          const nowMs = Date.now()
          for (const [aid, bal] of Object.entries(allBalances)) {
            refreshedMap[aid] = bal
            const prev = cache.get(aid)
            cache.set(aid, {
              points: bal,
              ...(prev?.recentBills === undefined ? {} : { recentBills: prev.recentBills }),
              attemptedAtMs: nowMs,
            })
          }
          if (activeAccountId !== undefined) {
            points =
              refreshedMap[activeAccountId] ??
              cache.get(activeAccountId)?.points ??
              poolState.points[activeAccountId]
          }
          if (activeCred !== undefined && activeAccountId !== undefined) {
            const fresh = await deps.auth.ensureFreshCredential(activeCred).catch(() => activeCred)
            recentBills = await fetchPointsBills(fresh, { limit: 10 }, opts).catch(
              () => cache.get(activeAccountId)?.recentBills,
            )
            if (recentBills !== undefined) {
              const prev = cache.get(activeAccountId)
              cache.set(activeAccountId, {
                ...(points === undefined ? {} : { points }),
                recentBills,
                attemptedAtMs: prev?.attemptedAtMs ?? Date.now(),
              })
            }
          }
        } else if (activeCred !== undefined && activeAccountId !== undefined) {
          const active = await resolveActivePointsAndBills(
            deps,
            activeCred,
            activeAccountId,
            poolStore,
            poolState.points[activeAccountId],
            true,
          )
          points = active.points
          recentBills = active.recentBills
        }

        const nowForPoints = Date.now()
        const excludedSet = new Set(deps.poolExcludedAccountIds?.() ?? [])
        const creditFloor = Math.max(0, deps.poolCreditFloor?.() ?? 0)
        const mode: XiaohuanxiongAccountMode = deps.accountMode?.() ?? 'manual'
        const strategy: XiaohuanxiongPoolStrategy = deps.poolStrategy?.() ?? 'daily-first'

        const memberInputs: PoolMemberInput[] = accounts.map(cred => {
          const aid = idOf(cred)
          const bal =
            refreshedMap[aid] ??
            (aid === activeAccountId ? points : undefined) ??
            cache.get(aid)?.points ??
            poolState.points[aid]
          const probe = poolState.probes[aid]
          return {
            accountId: aid,
            credential: cred,
            inPool: !excludedSet.has(aid),
            ...(bal === undefined ? {} : { points: bal }),
            ...(probe === undefined ? {} : { probe }),
          }
        })
        const rankedById = new Map(
          rankPool(memberInputs, {
            strategy,
            creditFloor,
            ...(poolState.lastRoutedAccountId !== undefined
              ? { lastRoutedAccountId: poolState.lastRoutedAccountId }
              : activeAccountId !== undefined
                ? { lastRoutedAccountId: activeAccountId }
                : {}),
            nowMs: nowForPoints,
          }).map(item => [item.accountId, item]),
        )

        const snapshotAccounts: XiaohuanxiongWebPointsAccountRow[] = accounts.map(cred => {
          const aid = idOf(cred)
          const bal =
            refreshedMap[aid] ??
            (aid === activeAccountId ? points : undefined) ??
            cache.get(aid)?.points ??
            poolState.points[aid]
          const probe = poolState.probes[aid]
          const ranked = rankedById.get(aid)
          return {
            accountId: aid,
            ...(cred.userName === undefined ? {} : { userName: cred.userName }),
            officeIdentity: cred.officeIdentity || 'personal',
            ...(cred.orgName === undefined ? {} : { orgName: cred.orgName }),
            isActive: aid === activeAccountId,
            ...(bal === undefined ? {} : { points: bal }),
            ...(probe === undefined ? {} : { probe }),
            ...(ranked === undefined ? {} : { eligible: ranked.eligible }),
            ...(ranked?.exclusion === undefined ? {} : { exclusion: ranked.exclusion }),
            ...(ranked?.retryAtMs === undefined ? {} : { retryAtMs: ranked.retryAtMs }),
            ...(cred.expiresAtSec === undefined ? {} : { expiresAtMs: cred.expiresAtSec * 1000 }),
            isIamToken: cred.isIamToken,
          }
        })

        const snapshot: XiaohuanxiongWebPointsSnapshot = {
          ...(activeAccountId === undefined ? {} : { activeAccountId }),
          accountMode: mode,
          ...(points === undefined ? {} : { points }),
          ...(recentBills === undefined ? {} : { recentBills }),
          accounts: snapshotAccounts,
          fetchedAtMs: Date.now(),
        }
        sendJson(res, 200, snapshot)
      },
    })

    // 7. Multi-account operations (`?action=select|remove|switch-org|refresh-points`)
    mount({
      path: XIAOHUANXIONG_ACCOUNTS_PATH,
      method: 'POST',
      handler: async (req, res) => {
        const action = routeActionOf(req.url ?? '')
        if (
          action !== 'select' &&
          action !== 'remove' &&
          action !== 'switch-org' &&
          action !== 'refresh-points'
        ) {
          sendJson(res, 400, {
            ok: false,
            error:
              "Missing or invalid ?action= (expected 'select', 'remove', 'switch-org', or 'refresh-points')",
          })
          return
        }

        let body: Record<string, unknown>
        try {
          body = await readJsonBody(req)
        } catch (error: unknown) {
          sendJson(res, 400, { ok: false, error: redactSecrets(error) })
          return
        }

        if (action === 'select') {
          const accountId = typeof body['accountId'] === 'string' ? body['accountId'].trim() : ''
          if (accountId === '') {
            sendJson(res, 400, { ok: false, error: 'accountId is required' })
            return
          }
          try {
            const selected = await deps.store.selectAccount(accountId)
            const status = await buildXiaohuanxiongWebStatus(deps)
            sendJson(res, 200, {
              ok: true,
              activeAccountId: idOf(selected),
              account: toWebAccount(selected, false),
              status,
            })
          } catch (error: unknown) {
            sendJson(res, 400, { ok: false, error: redactSecrets(error) })
          }
          return
        }

        if (action === 'remove') {
          const accountId = typeof body['accountId'] === 'string' ? body['accountId'].trim() : ''
          if (accountId === '') {
            sendJson(res, 400, { ok: false, error: 'accountId is required' })
            return
          }
          const result = await deps.store.removeAccount(accountId)
          getPointsCache(deps.store).delete(accountId)
          const status = await buildXiaohuanxiongWebStatus(deps)
          sendJson(res, 200, {
            ok: true,
            remaining: result.remaining,
            ...(result.activeAccountId === undefined
              ? {}
              : { activeAccountId: result.activeAccountId }),
            status,
          })
          return
        }

        if (action === 'switch-org') {
          const listed = await deps.store.listAccounts({ includeDesktop: true })
          const accountId =
            typeof body['accountId'] === 'string' && body['accountId'].trim() !== ''
              ? body['accountId'].trim()
              : listed.activeAccountId ?? ''
          const officeIdentity =
            typeof body['officeIdentity'] === 'string' ? body['officeIdentity'].trim() : ''
          const orgName =
            typeof body['orgName'] === 'string' && body['orgName'].trim() !== ''
              ? body['orgName'].trim()
              : undefined
          if (accountId === '' || officeIdentity === '') {
            sendJson(res, 400, { ok: false, error: 'accountId and officeIdentity are required' })
            return
          }
          try {
            const switched = await deps.store.switchAccountOrg(accountId, officeIdentity, orgName)
            const status = await buildXiaohuanxiongWebStatus(deps)
            sendJson(res, 200, {
              ok: true,
              activeAccountId: idOf(switched),
              account: toWebAccount(switched, false),
              status,
            })
          } catch (error: unknown) {
            sendJson(res, 400, { ok: false, error: redactSecrets(error) })
          }
          return
        }

        // `action === 'refresh-points'`
        const poolStore = getPoolStore(deps)
        const cache = getPointsCache(deps.store)
        const opts = pointsFetchOptions(deps, 8_000)
        const targetAccountId =
          typeof body['accountId'] === 'string' && body['accountId'].trim() !== ''
            ? body['accountId'].trim()
            : undefined

        const { accounts, activeAccountId } = await listEffectiveAccounts(deps)
        const poolState = await poolStore.read()

        if (targetAccountId !== undefined) {
          const target = accounts.find(a => idOf(a) === targetAccountId)
          if (target === undefined) {
            sendJson(res, 404, { ok: false, error: `Account ${targetAccountId} not found` })
            return
          }
          const refreshed = await resolveActivePointsAndBills(
            deps,
            target,
            targetAccountId,
            poolStore,
            poolState.points[targetAccountId],
            true,
          )
          const status = await buildXiaohuanxiongWebStatus(deps)
          sendJson(res, 200, {
            ok: true,
            ...(refreshed.points === undefined ? {} : { points: refreshed.points }),
            status,
          })
          return
        }

        const refreshedAll = await refreshAllBalances({
          accounts,
          poolStore,
          fetchBalanceFn: async cred => {
            const fresh = await deps.auth.ensureFreshCredential(cred).catch(() => cred)
            return fetchPointsBalance(fresh, opts)
          },
        })
        const nowMs = Date.now()
        for (const [aid, bal] of Object.entries(refreshedAll)) {
          const prev = cache.get(aid)
          cache.set(aid, {
            points: bal,
            ...(prev?.recentBills === undefined ? {} : { recentBills: prev.recentBills }),
            attemptedAtMs: nowMs,
          })
        }
        if (activeAccountId !== undefined) {
          const activeCred = accounts.find(a => idOf(a) === activeAccountId)
          if (activeCred !== undefined) {
            const fresh = await deps.auth.ensureFreshCredential(activeCred).catch(() => activeCred)
            const bills = await fetchPointsBills(fresh, { limit: 10 }, opts).catch(() => undefined)
            const prev = cache.get(activeAccountId)
            const pts = refreshedAll[activeAccountId] ?? prev?.points ?? poolState.points[activeAccountId]
            cache.set(activeAccountId, {
              ...(pts === undefined ? {} : { points: pts }),
              ...(bills !== undefined
                ? { recentBills: bills }
                : prev?.recentBills !== undefined
                  ? { recentBills: prev.recentBills }
                  : {}),
              attemptedAtMs: Date.now(),
            })
          }
        }

        const status = await buildXiaohuanxiongWebStatus(deps)
        sendJson(res, 200, {
          ok: true,
          ...(status.points === undefined ? {} : { points: status.points }),
          status,
        })
      },
    })

    // 8. Account pool probe & reset (`?action=test-all|probe-one|reset-probes|clear-probe`)
    mount({
      path: XIAOHUANXIONG_POOL_PATH,
      method: 'POST',
      handler: async (req, res) => {
        const action = routeActionOf(req.url ?? '')
        if (
          action !== 'test-all' &&
          action !== 'probe-one' &&
          action !== 'reset-probes' &&
          action !== 'clear-probe'
        ) {
          sendJson(res, 400, {
            ok: false,
            error:
              "Missing or invalid ?action= (expected 'test-all', 'probe-one', 'reset-probes', or 'clear-probe')",
          })
          return
        }

        let body: Record<string, unknown>
        try {
          body = await readJsonBody(req)
        } catch (error: unknown) {
          sendJson(res, 400, { ok: false, error: redactSecrets(error) })
          return
        }

        const poolStore = getPoolStore(deps)

        if (action === 'reset-probes') {
          await poolStore.resetProbes()
          const status = await buildXiaohuanxiongWebStatus(deps)
          sendJson(res, 200, { ok: true, status })
          return
        }

        if (action === 'clear-probe') {
          const accountId = typeof body['accountId'] === 'string' ? body['accountId'].trim() : ''
          if (accountId === '') {
            sendJson(res, 400, { ok: false, error: 'accountId is required' })
            return
          }
          await poolStore.clearProbe(accountId)
          const status = await buildXiaohuanxiongWebStatus(deps)
          sendJson(res, 200, { ok: true, accountId, status })
          return
        }

        const explicitModel =
          typeof body['model'] === 'string' && body['model'].trim() !== ''
            ? body['model'].trim()
            : typeof body['modelId'] === 'string' && body['modelId'].trim() !== ''
              ? body['modelId'].trim()
              : deps.poolTargetModelId?.()?.trim() || undefined

        const resolvedProbe = resolveProbeModel(deps.catalog.all(), explicitModel)
        if (resolvedProbe.modelId === undefined) {
          sendJson(res, 400, {
            ok: false,
            reason: 'no-probe-model',
            error:
              'No free model is available in the catalog and no explicit probe model was provided. Select a probe model explicitly before testing.',
          })
          return
        }

        const probeModelId = resolvedProbe.modelId
        const modelInfo = deps.catalog.find(probeModelId)
        const origin = deps.origin?.()
        const cache = getPointsCache(deps.store)

        if (action === 'probe-one') {
          const accountId = typeof body['accountId'] === 'string' ? body['accountId'].trim() : ''
          if (accountId === '') {
            sendJson(res, 400, { ok: false, error: 'accountId is required' })
            return
          }
          const { accounts } = await listEffectiveAccounts(deps)
          const cred = accounts.find(a => idOf(a) === accountId)
          if (cred === undefined) {
            sendJson(res, 404, { ok: false, error: `Account ${accountId} not found` })
            return
          }
          const fresh = await deps.auth.ensureFreshCredential(cred).catch(() => cred)
          const [probe, points] = await Promise.all([
            probeModelForAccount(fresh, probeModelId, {
              ...(origin === undefined ? {} : { origin }),
              ...(deps.fetcher === undefined ? {} : { fetcher: deps.fetcher }),
              ...(modelInfo === undefined
                ? {}
                : { canDisableThinking: modelInfo.thinking.canDisable }),
            }),
            fetchPointsBalance(fresh, pointsFetchOptions(deps, 8_000)).catch(() => undefined),
          ])
          await poolStore.recordProbe(accountId, { ...probe, source: 'test-batch' })
          if (points !== undefined) {
            await poolStore.recordPoints(accountId, points)
            const prev = cache.get(accountId)
            cache.set(accountId, {
              points,
              ...(prev?.recentBills === undefined ? {} : { recentBills: prev.recentBills }),
              attemptedAtMs: Date.now(),
            })
          }
          const status = await buildXiaohuanxiongWebStatus(deps)
          sendJson(res, 200, {
            ok: true,
            accountId,
            modelId: probeModelId,
            isFree: resolvedProbe.isFree,
            probe,
            ...(points === undefined ? {} : { points }),
            status,
          })
          return
        }

        // `action === 'test-all'`
        const { accounts } = await listEffectiveAccounts(deps)
        if (accounts.length === 0) {
          sendJson(res, 400, { ok: false, reason: 'no-accounts', error: 'No signed-in accounts to test' })
          return
        }

        const requestedIds = Array.isArray(body['accountIds'])
          ? new Set(body['accountIds'].filter((id): id is string => typeof id === 'string' && id !== ''))
          : undefined
        const excludedSet = new Set(deps.poolExcludedAccountIds?.() ?? [])
        const targets =
          requestedIds !== undefined
            ? accounts.filter(a => requestedIds.has(idOf(a)))
            : body['includeExcluded'] === true
              ? accounts
              : accounts.filter(a => !excludedSet.has(idOf(a)))

        if (targets.length === 0) {
          sendJson(res, 400, {
            ok: false,
            reason: 'no-members',
            error: 'No pool-eligible accounts selected for testing',
          })
          return
        }

        const results = await testAllAccounts({
          accounts: targets,
          targetModelId: probeModelId,
          poolStore,
          probeFn: async (cred, modelId) => {
            const fresh = await deps.auth.ensureFreshCredential(cred).catch(() => cred)
            return probeModelForAccount(fresh, modelId, {
              ...(origin === undefined ? {} : { origin }),
              ...(deps.fetcher === undefined ? {} : { fetcher: deps.fetcher }),
              ...(modelInfo === undefined
                ? {}
                : { canDisableThinking: modelInfo.thinking.canDisable }),
            })
          },
          fetchBalanceFn: async cred => {
            const fresh = await deps.auth.ensureFreshCredential(cred).catch(() => cred)
            const bal = await fetchPointsBalance(fresh, pointsFetchOptions(deps, 8_000))
            const aid = idOf(cred)
            const prev = cache.get(aid)
            cache.set(aid, {
              points: bal,
              ...(prev?.recentBills === undefined ? {} : { recentBills: prev.recentBills }),
              attemptedAtMs: Date.now(),
            })
            return bal
          },
        })

        const status = await buildXiaohuanxiongWebStatus(deps)
        sendJson(res, 200, {
          ok: true,
          modelId: probeModelId,
          isFree: resolvedProbe.isFree,
          results,
          status,
        })
      },
    })

    // 9. Batch account transfer (`?action=export|preview|import`)
    mount({
      path: XIAOHUANXIONG_TRANSFER_PATH,
      method: 'POST',
      handler: async (req, res) => {
        const action = routeActionOf(req.url ?? '')
        if (action !== 'export' && action !== 'preview' && action !== 'import') {
          sendJson(res, 400, {
            ok: false,
            error: "Missing or invalid ?action= (expected 'export', 'preview', or 'import')",
          })
          return
        }

        let body: Record<string, unknown>
        try {
          body = await readJsonBody(req, MAX_TRANSFER_JSON_BODY)
        } catch (error: unknown) {
          sendJson(res, 400, { ok: false, error: redactSecrets(error) })
          return
        }

        if (action === 'export') {
          // Strict loopback-only fence for raw token export (never permit reverse-proxy trustedHosts)
          if (!hostIsLoopback(req.headers.host) || !originIsLoopback(req.headers.origin)) {
            sendJson(res, 403, {
              ok: false,
              reason: 'loopback-required',
              error: 'Account export is only permitted on verified loopback hosts',
            })
            return
          }
          const { accounts } = await listEffectiveAccounts(deps)
          const rawIds = body['accountIds']
          let selected = accounts
          if (Array.isArray(rawIds)) {
            const wanted = new Set(
              rawIds.filter((id): id is string => typeof id === 'string' && id.trim() !== ''),
            )
            if (wanted.size === 0) {
              sendJson(res, 400, { ok: false, error: 'Select at least one account to export' })
              return
            }
            selected = accounts.filter(a => wanted.has(idOf(a)))
          }
          const records = selected.map(transferRecordOf)
          sendJson(res, 200, {
            ok: true,
            version: 1,
            exportedAt: new Date().toISOString(),
            accounts: records,
          })
          return
        }

        if (action === 'preview') {
          const text = extractTransferText(body)
          try {
            const records = parseTransferFile(text)
            const { accounts } = await listEffectiveAccounts(deps)
            const existingIds = new Set(accounts.map(idOf))
            const preview = previewTransferFile(records, existingIds)
            // Strictly token-free preview
            sendJson(res, 200, { ok: true, ...preview })
          } catch (error: unknown) {
            sendJson(res, 400, { ok: false, error: redactSecrets(error) })
          }
          return
        }

        // `action === 'import'`
        const text = extractTransferText(body)
        let records
        try {
          records = parseTransferFile(text)
        } catch (error: unknown) {
          sendJson(res, 400, { ok: false, error: redactSecrets(error) })
          return
        }

        const selectedIndexes = Array.isArray(body['indexes'])
          ? new Set(
              body['indexes'].filter(
                (n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0,
              ),
            )
          : undefined
        const selectedAccountIds = Array.isArray(body['accountIds'])
          ? new Set(
              body['accountIds'].filter(
                (id): id is string => typeof id === 'string' && id.trim() !== '',
              ),
            )
          : undefined

        const before = await listEffectiveAccounts(deps)
        const existingIds = new Set(before.accounts.map(idOf))
        const hadActive = before.activeAccountId !== undefined && before.accounts.length > 0

        let imported = 0
        let updated = 0
        let skipped = 0

        for (let i = 0; i < records.length; i++) {
          if (selectedIndexes !== undefined && !selectedIndexes.has(i)) {
            continue
          }
          const record = records[i]!
          let cred: XiaohuanxiongCredential
          try {
            cred = credentialOfTransferRecord(record)
          } catch {
            skipped += 1
            continue
          }
          const aid = idOf(cred)
          if (selectedAccountIds !== undefined && !selectedAccountIds.has(aid)) {
            continue
          }
          const isDup = existingIds.has(aid)
          const setActive = (!hadActive && imported === 0) || body['setActive'] === true
          await deps.store.upsertAccount(
            {
              accessToken: cred.accessToken,
              ...(cred.refreshToken === undefined ? {} : { refreshToken: cred.refreshToken }),
              officeIdentity: cred.officeIdentity,
              ...(cred.orgName === undefined ? {} : { orgName: cred.orgName }),
              ...(cred.userId === undefined ? {} : { userId: cred.userId }),
              ...(cred.userUuid === undefined ? {} : { userUuid: cred.userUuid }),
              ...(cred.userName === undefined ? {} : { userName: cred.userName }),
              ...(cred.issuedAtSec === undefined ? {} : { issuedAtSec: cred.issuedAtSec }),
              ...(cred.expiresAtSec === undefined ? {} : { expiresAtSec: cred.expiresAtSec }),
            },
            { origin: 'manual', setActive },
          )
          existingIds.add(aid)
          imported += 1
          if (isDup) updated += 1
        }

        const status = await buildXiaohuanxiongWebStatus(deps)
        sendJson(res, 200, {
          ok: true,
          imported,
          updated,
          skipped,
          status,
        })
      },
    })

    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          // already disposed
        }
      }
    }
  }, 'dsh-connect-xiaohuanxiong: web status routes')
}
