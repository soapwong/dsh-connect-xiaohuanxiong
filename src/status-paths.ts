/**
 * Browser-safe shared constants, route paths, volatile unwrapping, and types
 * between the Host and Browser client bundles.
 *
 * CRITICAL: Zero Node built-in imports may appear in this file.
 */

export const XIAOHUANXIONG_PLUGIN_ID = 'dsh-connect-xiaohuanxiong'
export const XIAOHUANXIONG_PROVIDER = 'xiaohuanxiong'
export const XIAOHUANXIONG_PROVIDER_DISPLAY_NAME = '商汤小浣熊 (Xiaohuanxiong)'
export const XIAOHUANXIONG_GITHUB_URL = 'https://github.com/soapwong/dsh-connect-xiaohuanxiong'

export const XIAOHUANXIONG_SETTINGS_NS = 'xiaohuanxiong'
export const XIAOHUANXIONG_SETTINGS_SECTION_ID = 'xiaohuanxiong'
export const XIAOHUANXIONG_SETTINGS_SECTION_ORDER = 58
export const XIAOHUANXIONG_SETTINGS_NAMESPACE_CANDIDATES = [
  'xiaohuanxiong',
  'dsh-connect-xiaohuanxiong',
  'include:dsh-connect-xiaohuanxiong',
] as const

export const XIAOHUANXIONG_ROUTE_PREFIX = '/plugins/dsh-connect-xiaohuanxiong'
export const XIAOHUANXIONG_STATUS_PATH = `${XIAOHUANXIONG_ROUTE_PREFIX}/status`
export const XIAOHUANXIONG_LOGIN_PATH = `${XIAOHUANXIONG_ROUTE_PREFIX}/login`
export const XIAOHUANXIONG_LOGOUT_PATH = `${XIAOHUANXIONG_ROUTE_PREFIX}/logout`
export const XIAOHUANXIONG_MODELS_REFRESH_PATH = `${XIAOHUANXIONG_ROUTE_PREFIX}/models/refresh`
export const XIAOHUANXIONG_PROBE_PATH = `${XIAOHUANXIONG_ROUTE_PREFIX}/probe`
export const XIAOHUANXIONG_ACCOUNTS_PATH = `${XIAOHUANXIONG_ROUTE_PREFIX}/accounts`
export const XIAOHUANXIONG_POOL_PATH = `${XIAOHUANXIONG_ROUTE_PREFIX}/pool`
export const XIAOHUANXIONG_TRANSFER_PATH = `${XIAOHUANXIONG_ROUTE_PREFIX}/transfer`
export const XIAOHUANXIONG_POINTS_PATH = `${XIAOHUANXIONG_ROUTE_PREFIX}/points`

export const LOGIN_POLL_INTERVAL_MS = 2_000

export type RaccoonThinkingLevel = 'off' | 'level_1' | 'level_2' | 'level_3' | 'level_4' | 'level_5'

export type XiaohuanxiongAuthSource = 'vault' | 'desktop' | 'env' | 'none'

export type XiaohuanxiongLoginAction =
  | 'import'
  | 'qr-start'
  | 'qr-poll'
  | 'browser-start'
  | 'browser-poll'
  | 'token'

export type XiaohuanxiongAccountsAction = 'select' | 'remove' | 'switch-org' | 'refresh-points'
export type XiaohuanxiongPoolAction = 'test-all' | 'reset-probes' | 'probe-one' | 'clear-probe'
export type XiaohuanxiongTransferAction = 'export' | 'preview' | 'import'

export function withRouteAction(basePath: string, action: string): string {
  return `${basePath}?action=${encodeURIComponent(action)}`
}

export function routeActionOf(url: string): string | undefined {
  const idx = url.indexOf('?')
  if (idx === -1) return undefined
  const raw = new URLSearchParams(url.slice(idx + 1)).get('action')
  return raw !== null && raw !== '' ? raw : undefined
}

export function withLoginAction(action: XiaohuanxiongLoginAction): string {
  return `${XIAOHUANXIONG_LOGIN_PATH}?action=${action}`
}

export function loginActionOf(url: string): XiaohuanxiongLoginAction | undefined {
  const raw = routeActionOf(url)
  if (
    raw === 'import' ||
    raw === 'qr-start' ||
    raw === 'qr-poll' ||
    raw === 'browser-start' ||
    raw === 'browser-poll' ||
    raw === 'token'
  ) {
    return raw
  }
  return undefined
}

export type XiaohuanxiongAccountMode = 'manual' | 'pool'
export type XiaohuanxiongPoolStrategy = 'daily-first' | 'sticky-balance'
export type XiaohuanxiongCreditPosition = 'composer' | 'stats'

export interface XiaohuanxiongPointsBalance {
  availablePoints: number
  dailyPoints: number
  monthlyPoints: number
  rewardPoints: number
  topupPoints: number
  enterpriseTopupPoints: number
  totalChargeablePoints: number
  enterpriseReserved: boolean
  topupFrozen: boolean
  fetchedAtMs: number
}

export interface XiaohuanxiongBillItem {
  billId: string
  eventName: string
  points: number
  createdAt: string
  subtitle?: string
  bizType?: string
}

export interface XiaohuanxiongOrgInfo {
  orgCode: string
  orgName: string
  role?: string
}

export type XiaohuanxiongProbeOutcome =
  | 'ok'
  | 'rate-limited'
  | 'out-of-credit'
  | 'auth-failed'
  | 'model-unavailable'
  | 'transport-error'

export type XiaohuanxiongRateLimitScope = 'account' | 'model'

export interface XiaohuanxiongPoolProbeView {
  outcome: XiaohuanxiongProbeOutcome
  atMs: number
  source: 'test-batch' | 'live-request'
  retryAtMs?: number
  modelId?: string
  latencyMs?: number
  tps?: number
  message?: string
  consecutiveRateLimits?: number
  rateLimitScope?: XiaohuanxiongRateLimitScope
}

export type XiaohuanxiongPoolExclusionReason =
  | 'excluded-by-user'
  | 'below-credit-floor'
  | 'auth-failed'
  | 'out-of-credit'
  | 'rate-limited'
  | 'model-unavailable'
  | 'transport-cooldown'
  | 'expired-iam'

export interface XiaohuanxiongWebPoolMember {
  accountId: string
  userId?: string
  userName?: string
  officeIdentity: string
  orgName?: string
  inPool: boolean
  eligible: boolean
  exclusion?: XiaohuanxiongPoolExclusionReason
  retryAtMs?: number
  points?: XiaohuanxiongPointsBalance
  probe?: XiaohuanxiongPoolProbeView
}

export interface XiaohuanxiongWebPool {
  mode: XiaohuanxiongAccountMode
  strategy: XiaohuanxiongPoolStrategy
  targetModelId?: string
  resolvedProbeModelId?: string
  probeModelIsFree: boolean
  creditFloor: number
  activeAccountId?: string
  lastRoutedAccountId?: string
  earliestRetryAtMs?: number
  accounts: readonly XiaohuanxiongWebPoolMember[]
}

export interface XiaohuanxiongWebAccountSummary {
  accountId: string
  userId?: string
  userName?: string
  officeIdentity: string
  orgName?: string
  orgs?: readonly XiaohuanxiongOrgInfo[]
  source: Exclude<XiaohuanxiongAuthSource, 'none'>
  isIamToken: boolean
  expiresAtMs?: number
  hasRefreshToken: boolean
  isActive: boolean
  inPool: boolean
  updatedAtMs: number
  points?: XiaohuanxiongPointsBalance
  probe?: XiaohuanxiongPoolProbeView
}

export interface XiaohuanxiongTransferRecord {
  account_id?: string
  access_token: string
  refresh_token?: string
  office_identity?: string
  org_name?: string
  user_id?: string
  user_uuid?: string
  user_name?: string
  expires_at_ms?: number
  updated_at_ms?: number
}

export interface XiaohuanxiongTransferPreviewEntry {
  index: number
  accountId: string
  userId?: string
  userName?: string
  officeIdentity: string
  orgName?: string
  hasToken: boolean
  duplicate: boolean
  valid: boolean
  expiresAtMs?: number
  error?: string
}

export interface XiaohuanxiongTransferPreview {
  total: number
  validCount: number
  duplicateCount: number
  invalidCount: number
  entries: readonly XiaohuanxiongTransferPreviewEntry[]
}

export interface XiaohuanxiongBillingDiscount {
  name: string
  multiplier: number
  startAt?: string
  endAt?: string
  active: boolean
}

export interface XiaohuanxiongWebAccount {
  signedIn: boolean
  source: XiaohuanxiongAuthSource
  accountId?: string
  userId?: string
  userName?: string
  officeIdentity: string
  orgName?: string
  orgs?: readonly XiaohuanxiongOrgInfo[]
  isIamToken?: boolean
  expiresAtMs?: number
  hasRefreshToken?: boolean
  loggedOutExplicitly?: boolean
}

export interface XiaohuanxiongWebDesktopCandidate {
  label: string
  found: boolean
  hasToken: boolean
  officeIdentity?: string
}

export interface XiaohuanxiongWebModel {
  id: string
  name: string
  description: string
  visible: boolean
  enabled: boolean
  contextWindow: number
  maxTokens: number
  multimodal: boolean
  imageInputEnabled: boolean
  imageInputOverride?: boolean
  canDisableThinking: boolean
  defaultThinkingLevel: RaccoonThinkingLevel
  thinkingLevels: readonly RaccoonThinkingLevel[]
  billingMultiplier: number
  billingEffectiveMultiplier: number
  billingStatus: string
  billingStatusNote?: string
  billingDiscounts?: readonly XiaohuanxiongBillingDiscount[]
}

export interface XiaohuanxiongWebFeatures {
  enableWebSearch: boolean
  enableImageTool: boolean
  showCreditsInMainUi: boolean
  creditPosition: XiaohuanxiongCreditPosition
  showTurnPoints: boolean
  catalogRefreshHours: number
  rateLimitShield?: boolean
}

export interface XiaohuanxiongWebPointsAccountRow {
  accountId: string
  userName?: string
  officeIdentity: string
  orgName?: string
  isActive: boolean
  points?: XiaohuanxiongPointsBalance
  probe?: XiaohuanxiongPoolProbeView
  eligible?: boolean
  exclusion?: XiaohuanxiongPoolExclusionReason
  retryAtMs?: number
  expiresAtMs?: number
  isIamToken?: boolean
}

export interface XiaohuanxiongWebPointsSnapshot {
  activeAccountId?: string
  accountMode?: XiaohuanxiongAccountMode
  points?: XiaohuanxiongPointsBalance
  recentBills?: readonly XiaohuanxiongBillItem[]
  accounts?: readonly XiaohuanxiongWebPointsAccountRow[]
  fetchedAtMs: number
}

export interface XiaohuanxiongWebStatus {
  pluginVersion: string
  providerId: string
  providerEnabled: boolean
  autoImportDesktop: boolean
  includeHiddenModels: boolean
  catalogSource: 'upstream' | 'saved' | 'fallback'
  defaultModelId: string
  account: XiaohuanxiongWebAccount
  accounts: readonly XiaohuanxiongWebAccountSummary[]
  activeAccountId?: string
  points?: XiaohuanxiongPointsBalance
  recentBills?: readonly XiaohuanxiongBillItem[]
  pool: XiaohuanxiongWebPool
  features: XiaohuanxiongWebFeatures
  desktopDetected: boolean
  desktopCandidates: readonly XiaohuanxiongWebDesktopCandidate[]
  models: readonly XiaohuanxiongWebModel[]
  enabledModelIds: readonly string[]
  serverTimeMs: number
  statusError?: string
}

export interface XiaohuanxiongLoginStartResponse {
  ok: true
  mode: 'qr' | 'browser'
  loginId: string
  url: string
  qrSvg?: string
  expiresAtMs: number
}

export interface XiaohuanxiongLoginPollResponse {
  done: boolean
  status: 'pending' | 'logging' | 'canceled' | 'expired' | 'success' | 'error'
  account?: XiaohuanxiongWebAccount
  error?: string
}

export interface XiaohuanxiongProbeResponse {
  ok: boolean
  model: string
  latencyMs: number
  replyPreview?: string
  reasoningPreview?: string
  error?: string
}

/** Peel one `{ get(): T }` volatile live reference if present. */
export function unwrapVolatile<T>(value: T): T {
  if (
    value !== null &&
    typeof value === 'object' &&
    'get' in (value as object) &&
    typeof (value as { get?: unknown }).get === 'function'
  ) {
    return ((value as unknown as { get(): T }).get)()
  }
  return value
}

/** Deeply peel volatile `{ get(): T }` wrappers before serialization or validation. */
export function unwrapVolatileDeep<T>(value: T, seen = new WeakSet<object>()): T {
  const peeled = unwrapVolatile(value)
  if (peeled === null || typeof peeled !== 'object') return peeled
  if (seen.has(peeled as object)) return peeled
  seen.add(peeled as object)
  if (Array.isArray(peeled)) {
    return peeled.map(item => unwrapVolatileDeep(item, seen)) as unknown as T
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(peeled as Record<string, unknown>)) {
    out[k] = unwrapVolatileDeep(v, seen)
  }
  return out as T
}
