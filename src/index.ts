/**
 * Cordis host entry for `dsh-connect-xiaohuanxiong`.
 *
 * Startup sequence (modeled on `dsh-connect-workbuddy`):
 * 1. Validate `trustedHosts` and construct Vault Store, Pool Store, Catalog,
 *    AuthManager, UpstreamClient, and Loopback HTTP Shim (`127.0.0.1:<ephemeral>`).
 * 2. Register disposal hooks (`shim.close()`, `auth.dispose()`, `clearHostHeartbeat()`).
 * 3. `await shim.ready` so `shim.baseUrl()` is bound before constructing `PiAiAdapter`.
 * 4. Register `PiAiAdapter` (with context-overflow rescue, per-model vision overrides,
 *    and per-turn points capture), configurable provider directory, and live model
 *    discovery under the host-assigned settings namespace.
 * 5. Write host heartbeat `~/.dsh/.xiaohuanxiong-host-heartbeat.json`.
 * 6. Optionally inject `webServer`, `web` (hosted MCP web search + safe `web.searchProvider`
 *    takeover/restore), and `tools` (`xiaohuanxiong_draw_image`) without blocking
 *    headless/TUI profiles.
 * 7. Refresh `/api/web/llm/v2/model_catalog` asynchronously in the background when signed in.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { AdapterRegistrationHandle, DirectoryRegistrationHandle } from '@deepseek-ai/dsh-llm'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import z from '@deepseek-ai/schemastery'
import {
  exclusionOf,
  orderedFailoverCandidates,
  rankPool,
  resolveProbeModel,
  type PoolMemberInput,
  type RankedPoolMember,
} from './account-pool.ts'
import {
  refreshAllBalances,
  testAllAccounts,
  type BatchTestResult,
} from './account-pool-run.ts'
import {
  XIAOHUANXIONG_POOL_STATE_FILENAME,
  XiaohuanxiongPoolStore,
  xiaohuanxiongPoolStateFile,
  type PoolRuntimeState,
} from './account-pool-store.ts'
import {
  adaptLegacyPiAiContext,
  createXiaohuanxiongAdapter,
  foldModernContext,
  repairAssistantTranscript,
  REQUEST_IMAGE_BUDGETS,
  xiaohuanxiongThinkingLevelMap,
  type XiaohuanxiongAdapterHandle,
} from './adapter.ts'
import {
  buildBrowserAuthorizeUrl,
  buildClientMetadataHeaders,
  buildQrLoginUrl,
  exchangeAuthorizationCode,
  fetchUserInfo,
  generateQrCodeToken,
  isXiaohuanxiongAuthError,
  isXiaohuanxiongPoolRoutingError,
  pollQrLoginCode,
  refreshAccessToken,
  verifyAndSaveToken,
  XiaohuanxiongAuthError,
  XiaohuanxiongAuthManager,
  XiaohuanxiongPoolRoutingError,
  type XiaohuanxiongRoutingResult,
} from './auth.ts'
import {
  DEFAULT_XIAOHUANXIONG_MODEL,
  effectiveBillingOf,
  FALLBACK_XIAOHUANXIONG_MODELS,
  isFreeModel,
  isRaccoonThinkingLevel,
  mapEffortToRaccoonThinkingLevel,
  parseModelCatalogResponse,
  RACCOON_THINKING_LEVELS,
  selectActiveModels,
  XIAOHUANXIONG_PROVIDER,
  XIAOHUANXIONG_PROVIDER_DISPLAY_NAME,
  XiaohuanxiongCatalog,
  xiaohuanxiongDisplayName,
  xiaohuanxiongInputModalities,
  type EffectiveBillingSnapshot,
  type ParsedModelCatalog,
  type RaccoonThinkingLevel,
  type XiaohuanxiongModelInfo,
} from './catalog.ts'
import {
  CATALOG_HOUR_MS,
  catalogRefreshIntervalMs,
  clampCatalogRefreshHours,
  DEFAULT_CATALOG_REFRESH_HOURS,
  DEFAULT_RATE_LIMIT_BACKOFF_MS,
  initialCatalogScheduleState,
  MAX_CATALOG_REFRESH_HOURS,
  MAX_RATE_LIMIT_BACKOFF_MS,
  MIN_CATALOG_REFRESH_HOURS,
  nextCatalogRefreshDelayMs,
  recordCatalogRefreshFailure,
  recordCatalogRefreshSuccess,
  TRANSIENT_ERROR_RETRY_MS,
  type CatalogRefreshFailureInfo,
  type CatalogScheduleState,
} from './catalog-schedule.ts'
import {
  createContextRescue,
  type ContextRescue,
  type ContextRescueDeps,
  type RescueAgents,
  type RescueCause,
  type RescueCompaction,
  type RescueTokenMeter,
} from './context-rescue.ts'
import {
  clearHostHeartbeat,
  isHeartbeatProcessAlive,
  readHostHeartbeat,
  writeHostHeartbeat,
  XIAOHUANXIONG_HOST_HEARTBEAT_FILENAME,
  xiaohuanxiongHostHeartbeatPath,
  type XiaohuanxiongHostHeartbeat,
  type XiaohuanxiongHostHeartbeatOwner,
} from './host-heartbeat.ts'
import {
  generateXiaohuanxiongImage,
  MAX_INPUT_IMAGE_BYTES,
  parseImageDataUrl,
  sniffImageMime,
  XiaohuanxiongImageError,
  type XiaohuanxiongImageResult,
} from './image-gen.ts'
import {
  createXiaohuanxiongImageTool,
  pruneTempDir,
  XIAOHUANXIONG_IMAGE_TOOL_NAME,
  type ImageToolDefinition,
  type XiaohuanxiongImageToolDeps,
} from './image-tool.ts'
import { assertTrustedAuthority } from './loopback.ts'
import {
  fetchPointsBalance,
  fetchPointsBills,
  fetchSessionPointsConsumed,
  fetchTurnPointsConsumed,
  type PointsFetchOptions,
  type XiaohuanxiongBillItemWithBiz,
} from './points.ts'
import {
  cooldownMsForOutcome,
  outcomeOfFailure,
  probeModelForAccount,
  RATE_LIMIT_BACKOFF_LADDER_MS,
  RATE_LIMIT_JITTER_RATIO,
} from './probe.ts'
import { createXiaohuanxiongShim, type XiaohuanxiongShim } from './shim.ts'
import {
  routeActionOf,
  unwrapVolatile,
  unwrapVolatileDeep,
  withRouteAction,
  XIAOHUANXIONG_ACCOUNTS_PATH,
  XIAOHUANXIONG_LOGIN_PATH,
  XIAOHUANXIONG_LOGOUT_PATH,
  XIAOHUANXIONG_MODELS_REFRESH_PATH,
  XIAOHUANXIONG_PLUGIN_ID,
  XIAOHUANXIONG_POINTS_PATH,
  XIAOHUANXIONG_POOL_PATH,
  XIAOHUANXIONG_PROBE_PATH,
  XIAOHUANXIONG_SETTINGS_NAMESPACE_CANDIDATES,
  XIAOHUANXIONG_SETTINGS_NS,
  XIAOHUANXIONG_STATUS_PATH,
  XIAOHUANXIONG_TRANSFER_PATH,
  type XiaohuanxiongAccountMode,
  type XiaohuanxiongBillItem,
  type XiaohuanxiongCreditPosition,
  type XiaohuanxiongPointsBalance,
  type XiaohuanxiongPoolStrategy,
  type XiaohuanxiongProbeResponse,
  type XiaohuanxiongRateLimitScope,
  type XiaohuanxiongWebPointsAccountRow,
  type XiaohuanxiongWebPointsSnapshot,
  type XiaohuanxiongWebPool,
  type XiaohuanxiongWebStatus,
} from './status-paths.ts'
import {
  canonicalAccountId,
  decodeJwtClaims,
  discoverDesktopAuthCandidates,
  isCredentialExpired,
  isSameXiaohuanxiongAccount,
  parseDesktopAuthJson,
  redactSecrets,
  resolveEnvCredential,
  xiaohuanxiongAccountId,
  XiaohuanxiongCredentialStore,
  xiaohuanxiongVaultDir,
  xiaohuanxiongVaultFile,
  type XiaohuanxiongAccountIdentity,
  type XiaohuanxiongCredential,
} from './store.ts'
import { measureTps } from './tps.ts'
import {
  credentialOfTransferRecord,
  parseTransferFile,
  previewTransferFile,
  transferRecordOf,
} from './transfer.ts'
import {
  captureXiaohuanxiongPoints,
  recordXiaohuanxiongPoints,
  XIAOHUANXIONG_POINTS_HEADER,
  xiaohuanxiongPointsRequestId,
} from './turn-credit-capture.ts'
import {
  buildUpstreamHeaders,
  classifyUpstreamFailure,
  extractSenseNovaPseudoToolCalls,
  MAX_RETRY_AFTER_MS,
  MIN_RETRY_AFTER_MS,
  parseUpstreamRetryAfterMs,
  prepareXiaohuanxiongChatBody,
  XiaohuanxiongUpstreamClient,
  XiaohuanxiongUpstreamError,
} from './upstream.ts'
import { XIAOHUANXIONG_CONNECT_VERSION } from './version.ts'
import {
  createXiaohuanxiongSearchProvider,
  parseMcpWebSearchResult,
  XIAOHUANXIONG_MCP_SEARCH_PATH,
  XIAOHUANXIONG_SEARCH_PROVIDER_ID,
  XIAOHUANXIONG_SEARCH_PROVIDER_TITLE,
  XiaohuanxiongWebSearchError,
  type WebSearchProviderLike,
  type WebSearchRequestLike,
  type WebSearchResultLike,
  type WebSearchSourceLike,
  type XiaohuanxiongSearchDeps,
} from './web-search.ts'
import {
  applyProviderSetting,
  clearWebSearchTakeover,
  planToOp,
  providerRestoreDecision,
  providerTakeoverDecision,
  readWebSearchTakeover,
  restorePlan,
  SEARCH_PROVIDER_PATH,
  takeoverPlan,
  WEB_SEARCH_TAKEOVER_FILENAME,
  WEB_SETTINGS_NS,
  webEntry,
  webSearchTakeoverPath,
  writeWebSearchTakeover,
  type ProviderSettingPlan,
  type SettingsPathOp,
  type WebSettingsService,
} from './web-search-provider-setting.ts'
import {
  buildXiaohuanxiongWebStatus,
  invalidatePointsCache,
  registerXiaohuanxiongStatusRoutes,
  updatePointsCache,
} from './web-status.ts'

export {
  adaptLegacyPiAiContext,
  applyProviderSetting,
  assertTrustedAuthority,
  buildBrowserAuthorizeUrl,
  buildClientMetadataHeaders,
  buildQrLoginUrl,
  buildUpstreamHeaders,
  buildXiaohuanxiongWebStatus,
  captureXiaohuanxiongPoints,
  CATALOG_HOUR_MS,
  catalogRefreshIntervalMs,
  clampCatalogRefreshHours,
  classifyUpstreamFailure,
  clearHostHeartbeat,
  clearWebSearchTakeover,
  cooldownMsForOutcome,
  createContextRescue,
  createXiaohuanxiongAdapter,
  createXiaohuanxiongImageTool,
  createXiaohuanxiongSearchProvider,
  createXiaohuanxiongShim,
  credentialOfTransferRecord,
  decodeJwtClaims,
  DEFAULT_CATALOG_REFRESH_HOURS,
  DEFAULT_RATE_LIMIT_BACKOFF_MS,
  DEFAULT_XIAOHUANXIONG_MODEL,
  discoverDesktopAuthCandidates,
  effectiveBillingOf,
  exchangeAuthorizationCode,
  exclusionOf,
  extractSenseNovaPseudoToolCalls,
  FALLBACK_XIAOHUANXIONG_MODELS,
  fetchPointsBalance,
  fetchPointsBills,
  fetchSessionPointsConsumed,
  fetchTurnPointsConsumed,
  fetchUserInfo,
  foldModernContext,
  generateQrCodeToken,
  generateXiaohuanxiongImage,
  initialCatalogScheduleState,
  invalidatePointsCache,
  isCredentialExpired,
  isFreeModel,
  isHeartbeatProcessAlive,
  isRaccoonThinkingLevel,
  isSameXiaohuanxiongAccount,
  isXiaohuanxiongAuthError,
  isXiaohuanxiongPoolRoutingError,
  mapEffortToRaccoonThinkingLevel,
  MAX_CATALOG_REFRESH_HOURS,
  MAX_INPUT_IMAGE_BYTES,
  MAX_RATE_LIMIT_BACKOFF_MS,
  MAX_RETRY_AFTER_MS,
  measureTps,
  MIN_CATALOG_REFRESH_HOURS,
  MIN_RETRY_AFTER_MS,
  nextCatalogRefreshDelayMs,
  orderedFailoverCandidates,
  outcomeOfFailure,
  parseDesktopAuthJson,
  parseImageDataUrl,
  parseMcpWebSearchResult,
  parseModelCatalogResponse,
  parseTransferFile,
  parseUpstreamRetryAfterMs,
  planToOp,
  pollQrLoginCode,
  prepareXiaohuanxiongChatBody,
  previewTransferFile,
  probeModelForAccount,
  providerRestoreDecision,
  providerTakeoverDecision,
  pruneTempDir,
  RACCOON_THINKING_LEVELS,
  rankPool,
  RATE_LIMIT_BACKOFF_LADDER_MS,
  RATE_LIMIT_JITTER_RATIO,
  readHostHeartbeat,
  readWebSearchTakeover,
  recordCatalogRefreshFailure,
  recordCatalogRefreshSuccess,
  recordXiaohuanxiongPoints,
  redactSecrets,
  refreshAccessToken,
  refreshAllBalances,
  registerXiaohuanxiongStatusRoutes,
  repairAssistantTranscript,
  REQUEST_IMAGE_BUDGETS,
  resolveEnvCredential,
  resolveProbeModel,
  restorePlan,
  routeActionOf,
  SEARCH_PROVIDER_PATH,
  selectActiveModels,
  sniffImageMime,
  takeoverPlan,
  testAllAccounts,
  TRANSIENT_ERROR_RETRY_MS,
  transferRecordOf,
  unwrapVolatile,
  unwrapVolatileDeep,
  updatePointsCache,
  verifyAndSaveToken,
  WEB_SEARCH_TAKEOVER_FILENAME,
  WEB_SETTINGS_NS,
  webEntry,
  webSearchTakeoverPath,
  withRouteAction,
  writeHostHeartbeat,
  writeWebSearchTakeover,
  xiaohuanxiongAccountId,
  XIAOHUANXIONG_ACCOUNTS_PATH,
  XiaohuanxiongAuthError,
  XiaohuanxiongAuthManager,
  XiaohuanxiongCatalog,
  XIAOHUANXIONG_CONNECT_VERSION,
  XiaohuanxiongCredentialStore,
  xiaohuanxiongDisplayName,
  XIAOHUANXIONG_HOST_HEARTBEAT_FILENAME,
  xiaohuanxiongHostHeartbeatPath,
  XiaohuanxiongImageError,
  XIAOHUANXIONG_IMAGE_TOOL_NAME,
  xiaohuanxiongInputModalities,
  XIAOHUANXIONG_LOGIN_PATH,
  XIAOHUANXIONG_LOGOUT_PATH,
  XIAOHUANXIONG_MCP_SEARCH_PATH,
  XIAOHUANXIONG_MODELS_REFRESH_PATH,
  XIAOHUANXIONG_PLUGIN_ID,
  XIAOHUANXIONG_POINTS_HEADER,
  XIAOHUANXIONG_POINTS_PATH,
  xiaohuanxiongPointsRequestId,
  XIAOHUANXIONG_POOL_PATH,
  XIAOHUANXIONG_POOL_STATE_FILENAME,
  xiaohuanxiongPoolStateFile,
  XiaohuanxiongPoolRoutingError,
  XiaohuanxiongPoolStore,
  XIAOHUANXIONG_PROBE_PATH,
  XIAOHUANXIONG_PROVIDER,
  XIAOHUANXIONG_PROVIDER_DISPLAY_NAME,
  XIAOHUANXIONG_SEARCH_PROVIDER_ID,
  XIAOHUANXIONG_SEARCH_PROVIDER_TITLE,
  XIAOHUANXIONG_SETTINGS_NAMESPACE_CANDIDATES,
  XIAOHUANXIONG_SETTINGS_NS,
  XIAOHUANXIONG_STATUS_PATH,
  xiaohuanxiongThinkingLevelMap,
  XIAOHUANXIONG_TRANSFER_PATH,
  XiaohuanxiongUpstreamClient,
  XiaohuanxiongUpstreamError,
  xiaohuanxiongVaultDir,
  xiaohuanxiongVaultFile,
  XiaohuanxiongWebSearchError,
  type BatchTestResult,
  type CatalogRefreshFailureInfo,
  type CatalogScheduleState,
  type ContextRescue,
  type ContextRescueDeps,
  type EffectiveBillingSnapshot,
  type ImageToolDefinition,
  type ParsedModelCatalog,
  type PointsFetchOptions,
  type PoolMemberInput,
  type PoolRuntimeState,
  type ProviderSettingPlan,
  type RaccoonThinkingLevel,
  type RankedPoolMember,
  type RescueCause,
  type SettingsPathOp,
  type WebSearchProviderLike,
  type WebSearchRequestLike,
  type WebSearchResultLike,
  type WebSearchSourceLike,
  type WebSettingsService,
  type XiaohuanxiongAccountIdentity,
  type XiaohuanxiongAccountMode,
  type XiaohuanxiongAdapterHandle,
  type XiaohuanxiongBillItem,
  type XiaohuanxiongBillItemWithBiz,
  type XiaohuanxiongCredential,
  type XiaohuanxiongCreditPosition,
  type XiaohuanxiongHostHeartbeat,
  type XiaohuanxiongHostHeartbeatOwner,
  type XiaohuanxiongImageResult,
  type XiaohuanxiongImageToolDeps,
  type XiaohuanxiongModelInfo,
  type XiaohuanxiongPointsBalance,
  type XiaohuanxiongPoolStrategy,
  type XiaohuanxiongProbeResponse,
  type XiaohuanxiongRateLimitScope,
  type XiaohuanxiongRoutingResult,
  type XiaohuanxiongSearchDeps,
  type XiaohuanxiongShim,
  type XiaohuanxiongWebPointsAccountRow,
  type XiaohuanxiongWebPointsSnapshot,
  type XiaohuanxiongWebPool,
  type XiaohuanxiongWebStatus,
}

export const name = 'dsh-connect-xiaohuanxiong'
export const inject = ['llm', 'settings']

export function asVolatile<T>(schema: z<T>): z<T> {
  if (typeof (schema as unknown as { volatile?: () => z<T> }).volatile === 'function') {
    return (schema as unknown as { volatile: () => z<T> }).volatile()
  }
  return schema
}

export function settingsNamespaceOf(ctx: unknown): SettingsNamespace {
  const id = (ctx as { fiber?: { entry?: { options?: { id?: unknown } } } })?.fiber?.entry?.options?.id
  return typeof id === 'string' && id !== ''
    ? (id as SettingsNamespace)
    : (XIAOHUANXIONG_SETTINGS_NS as SettingsNamespace)
}

export interface Config {
  enabled?: boolean
  authFile?: string
  autoImportDesktop?: boolean
  includeHiddenModels?: boolean
  defaultThinkingLevel?: '' | RaccoonThinkingLevel
  enabledModelIds?: string[]
  lastCatalog?: XiaohuanxiongModelInfo[]
  trustedHosts?: string[]
  origin?: string
  accountMode?: XiaohuanxiongAccountMode
  poolStrategy?: XiaohuanxiongPoolStrategy
  activeAccountId?: string
  poolExcludedAccountIds?: string[]
  poolTargetModelId?: string
  poolCreditFloor?: number
  catalogRefreshHours?: number
  modelImageInput?: Record<string, boolean>
  showCreditsInMainUi?: boolean
  creditPosition?: XiaohuanxiongCreditPosition
  showTurnPoints?: boolean
  enableWebSearch?: boolean
  enableImageTool?: boolean
  rateLimitShield?: boolean
}

const savedThinkingSchema = z.object({
  supported: z.boolean().default(true),
  canDisable: z.boolean().default(true),
  defaultLevel: z
    .union([
      z.const('off'),
      z.const('level_1'),
      z.const('level_2'),
      z.const('level_3'),
      z.const('level_4'),
      z.const('level_5'),
    ])
    .default('off'),
  levels: z.array(z.string()).default(['level_1', 'level_2', 'level_3', 'level_4', 'level_5']),
})

const savedBillingDiscountSchema = z.object({
  name: z.string().default(''),
  multiplier: z.number(),
  startAt: z.string().required(false),
  endAt: z.string().required(false),
  active: z.boolean().default(true),
})

const savedModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().default(''),
  visible: z.boolean().default(true),
  contextWindow: z.number().step(1).min(1).default(1_000_000),
  maxTokens: z.number().step(1).min(1).default(100_000),
  multimodal: z.boolean().default(false),
  tags: z.array(z.string()).default([]),
  thinking: savedThinkingSchema,
  billingMultiplier: z.number().default(1),
  billingEffectiveMultiplier: z.number().default(1),
  billingStatus: z.string().default('normal'),
  billingStatusNote: z.string().required(false),
  billingDiscounts: z.array(savedBillingDiscountSchema).required(false),
})

export const Config: z<Config> = z.object({
  enabled: asVolatile(
    z.boolean().default(true).description('Enable the SenseTime Xiaohuanxiong model provider in DSH.'),
  ) as unknown as z<boolean>,
  authFile: asVolatile(
    z
      .string()
      .default('')
      .description('Explicit path to SenseTime Xiaohuanxiong Desktop auth.json (optional override).'),
  ) as unknown as z<string>,
  autoImportDesktop: asVolatile(
    z
      .boolean()
      .default(true)
      .description(
        'Automatically read/import local SenseTime Xiaohuanxiong Desktop auth.json when vault has no saved credential yet.',
      ),
  ) as unknown as z<boolean>,
  includeHiddenModels: asVolatile(
    z
      .boolean()
      .default(false)
      .description('Offer hidden Raccoon-Work A/B variant models alongside visible models.'),
  ) as unknown as z<boolean>,
  defaultThinkingLevel: asVolatile(
    z
      .union([
        z.const(''),
        z.const('off'),
        z.const('level_1'),
        z.const('level_2'),
        z.const('level_3'),
        z.const('level_4'),
        z.const('level_5'),
      ])
      .default('')
      .description(
        'Override default raccoon_thinking_level when a request does not specify reasoning effort (empty = follow model catalog default).',
      ),
  ) as unknown as z<'' | RaccoonThinkingLevel>,
  enabledModelIds: asVolatile(
    z
      .array(z.string())
      .default([])
      .description('Explicitly enabled model IDs (empty = default Raccoon-Work + all visible models).'),
  ) as unknown as z<string[]>,
  lastCatalog: asVolatile(
    z
      .array(savedModelSchema)
      .default([])
      .description('Cached live model directory from /api/web/llm/v2/model_catalog.'),
  ) as unknown as z<XiaohuanxiongModelInfo[]>,
  trustedHosts: asVolatile(
    z
      .array(z.string())
      .default([])
      .description('Additional trusted reverse-proxy host[:port] authorities for Settings UI routes.'),
  ) as unknown as z<string[]>,
  accountMode: asVolatile(
    z
      .union([z.const('manual'), z.const('pool')])
      .default('manual')
      .description('Account routing mode: manual (selected account only) or pool (automatic failover across healthy accounts).'),
  ) as unknown as z<XiaohuanxiongAccountMode>,
  poolStrategy: asVolatile(
    z
      .union([z.const('daily-first'), z.const('sticky-balance')])
      .default('daily-first')
      .description('Pool scheduling strategy: daily-first (consume daily points first, then rotate) or sticky-balance.'),
  ) as unknown as z<XiaohuanxiongPoolStrategy>,
  activeAccountId: asVolatile(
    z
      .string()
      .default('')
      .description('Legacy compatibility field; Vault activeAccountId is the runtime source of truth.'),
  ) as unknown as z<string>,
  poolExcludedAccountIds: asVolatile(
    z
      .array(z.string())
      .default([])
      .description('Account IDs excluded from automatic pool failover and batch probing.'),
  ) as unknown as z<string[]>,
  poolTargetModelId: asVolatile(
    z
      .string()
      .default('')
      .description('Explicit model ID for pool health probing (empty = auto-pick first free catalog model).'),
  ) as unknown as z<string>,
  poolCreditFloor: asVolatile(
    z
      .number()
      .min(0)
      .default(0)
      .description('Minimum available points threshold below which pool routing skips an account (0 = disabled).'),
  ) as unknown as z<number>,
  catalogRefreshHours: asVolatile(
    z
      .number()
      .min(0)
      .max(MAX_CATALOG_REFRESH_HOURS)
      .default(DEFAULT_CATALOG_REFRESH_HOURS)
      .description('Periodic background model catalog refresh interval in hours (1-24; 0 disables periodic refresh).'),
  ) as unknown as z<number>,
  modelImageInput: asVolatile(
    z
      .dict(z.boolean())
      .default({})
      .description('Per-model image input capability override (modelId -> true/false; omitted = catalog default).'),
  ) as unknown as z<Record<string, boolean>>,
  showCreditsInMainUi: asVolatile(
    z
      .boolean()
      .default(true)
      .description('Show Xiaohuanxiong points indicator pill in DSH main chat UI when Xiaohuanxiong is selected.'),
  ) as unknown as z<boolean>,
  creditPosition: asVolatile(
    z
      .union([z.const('composer'), z.const('stats')])
      .default('composer')
      .description('Where to render the main UI points pill (composer input row or stats dock).'),
  ) as unknown as z<XiaohuanxiongCreditPosition>,
  showTurnPoints: asVolatile(
    z
      .boolean()
      .default(true)
      .description('Capture and display per-turn Xiaohuanxiong points spent on assistant messages.'),
  ) as unknown as z<boolean>,
  enableWebSearch: asVolatile(
    z
      .boolean()
      .default(false)
      .description('Register SenseTime Xiaohuanxiong hosted MCP web search in DSH and point web.searchProvider to it.'),
  ) as unknown as z<boolean>,
  enableImageTool: asVolatile(
    z
      .boolean()
      .default(false)
      .description('Register the xiaohuanxiong_draw_image agent tool for text-to-image and image editing (consumes points).'),
  ) as unknown as z<boolean>,
  rateLimitShield: asVolatile(
    z
      .boolean()
      .default(true)
      .description(
        'Enable client-side rate-limit protection (per-account request pacing, pre-flight cooldown circuit-breaker, and progressive 429 backoff).',
      ),
  ) as unknown as z<boolean>,
})

function readConfigSnapshot(
  raw: Config | undefined,
): Required<Omit<Config, 'origin'>> & { origin?: string } {
  const unwrapped = unwrapVolatileDeep(raw ?? {})
  const enabled = unwrapped.enabled !== false
  const authFile = typeof unwrapped.authFile === 'string' ? unwrapped.authFile.trim() : ''
  const autoImportDesktop = unwrapped.autoImportDesktop !== false
  const includeHiddenModels = unwrapped.includeHiddenModels === true
  const rawThinking = unwrapped.defaultThinkingLevel
  const defaultThinkingLevel: '' | RaccoonThinkingLevel = isRaccoonThinkingLevel(rawThinking)
    ? rawThinking
    : ''
  const enabledModelIds = Array.isArray(unwrapped.enabledModelIds)
    ? unwrapped.enabledModelIds.filter((id): id is string => typeof id === 'string' && id !== '')
    : []
  const lastCatalog = Array.isArray(unwrapped.lastCatalog)
    ? (unwrapped.lastCatalog.filter(
        m => typeof m === 'object' && m !== null && typeof (m as { id?: unknown }).id === 'string',
      ) as XiaohuanxiongModelInfo[])
    : []
  const trustedHosts = Array.isArray(unwrapped.trustedHosts)
    ? unwrapped.trustedHosts.filter((h): h is string => typeof h === 'string' && h.trim() !== '')
    : []
  const accountMode: XiaohuanxiongAccountMode = unwrapped.accountMode === 'pool' ? 'pool' : 'manual'
  const poolStrategy: XiaohuanxiongPoolStrategy =
    unwrapped.poolStrategy === 'sticky-balance' ? 'sticky-balance' : 'daily-first'
  const activeAccountId =
    typeof unwrapped.activeAccountId === 'string' ? unwrapped.activeAccountId.trim() : ''
  const poolExcludedAccountIds = Array.isArray(unwrapped.poolExcludedAccountIds)
    ? unwrapped.poolExcludedAccountIds.filter(
        (id): id is string => typeof id === 'string' && id.trim() !== '',
      )
    : []
  const poolTargetModelId =
    typeof unwrapped.poolTargetModelId === 'string' ? unwrapped.poolTargetModelId.trim() : ''
  const poolCreditFloor =
    typeof unwrapped.poolCreditFloor === 'number' &&
    Number.isFinite(unwrapped.poolCreditFloor) &&
    unwrapped.poolCreditFloor >= 0
      ? unwrapped.poolCreditFloor
      : 0
  const catalogRefreshHours = clampCatalogRefreshHours(
    typeof unwrapped.catalogRefreshHours === 'number' ? unwrapped.catalogRefreshHours : undefined,
  )
  const modelImageInput: Record<string, boolean> = {}
  if (
    typeof unwrapped.modelImageInput === 'object' &&
    unwrapped.modelImageInput !== null &&
    !Array.isArray(unwrapped.modelImageInput)
  ) {
    for (const [k, v] of Object.entries(unwrapped.modelImageInput as Record<string, unknown>)) {
      if (typeof v === 'boolean' && k.trim() !== '') {
        modelImageInput[k] = v
      }
    }
  }
  const showCreditsInMainUi = unwrapped.showCreditsInMainUi !== false
  const creditPosition: XiaohuanxiongCreditPosition =
    unwrapped.creditPosition === 'stats' ? 'stats' : 'composer'
  const showTurnPoints = unwrapped.showTurnPoints !== false
  const enableWebSearch = unwrapped.enableWebSearch === true
  const enableImageTool = unwrapped.enableImageTool === true
  const rateLimitShield = unwrapped.rateLimitShield !== false

  return {
    enabled,
    authFile,
    autoImportDesktop,
    includeHiddenModels,
    defaultThinkingLevel,
    enabledModelIds,
    lastCatalog,
    trustedHosts,
    accountMode,
    poolStrategy,
    activeAccountId,
    poolExcludedAccountIds,
    poolTargetModelId,
    poolCreditFloor,
    catalogRefreshHours,
    modelImageInput,
    showCreditsInMainUi,
    creditPosition,
    showTurnPoints,
    enableWebSearch,
    enableImageTool,
    rateLimitShield,
    ...(typeof unwrapped.origin === 'string' && unwrapped.origin.trim() !== ''
      ? { origin: unwrapped.origin.trim() }
      : {}),
  }
}

export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const current = () => readConfigSnapshot(config)

  // Validate configured trustedHosts upfront (fail-closed on malformed authority)
  for (const authority of current().trustedHosts) {
    assertTrustedAuthority(authority)
  }

  let stopped = false
  let heartbeatOwner: XiaohuanxiongHostHeartbeatOwner | undefined
  let heartbeatWrite: Promise<XiaohuanxiongHostHeartbeatOwner | undefined> | undefined

  const store = new XiaohuanxiongCredentialStore({
    authFile: () => {
      const f = current().authFile
      return f === '' ? undefined : f
    },
    autoImportDesktop: () => current().autoImportDesktop,
  })
  const poolStore = new XiaohuanxiongPoolStore()

  const initialSnap = current()
  let lastSyncedConfigActiveId = initialSnap.activeAccountId

  const catalog = new XiaohuanxiongCatalog(
    initialSnap.lastCatalog.length > 0 ? initialSnap.lastCatalog : FALLBACK_XIAOHUANXIONG_MODELS,
    initialSnap.lastCatalog.length > 0 ? 'saved' : 'fallback',
    {
      enabledModelIds: initialSnap.enabledModelIds,
      includeHiddenModels: initialSnap.includeHiddenModels,
    },
  )

  const client = new XiaohuanxiongUpstreamClient(
    initialSnap.origin === undefined ? {} : { origin: initialSnap.origin },
  )

  let adapterHandle: XiaohuanxiongAdapterHandle | undefined
  let catalogScheduleState: CatalogScheduleState = initialCatalogScheduleState()
  let catalogRefreshTimer: ReturnType<typeof setTimeout> | undefined
  const TURN_BALANCE_DEBOUNCE_MS = 15_000
  const turnBalanceTimers = new Map<string, ReturnType<typeof setTimeout>>()

  const clearCatalogRefreshTimer = (): void => {
    if (catalogRefreshTimer !== undefined) {
      clearTimeout(catalogRefreshTimer)
      catalogRefreshTimer = undefined
    }
  }

  const clearTurnBalanceTimers = (): void => {
    for (const timer of turnBalanceTimers.values()) {
      clearTimeout(timer)
    }
    turnBalanceTimers.clear()
  }

  const rescheduleCatalogRefresh = (): void => {
    clearCatalogRefreshTimer()
    const snap = current()
    if (stopped || !snap.enabled) return
    const delayMs = nextCatalogRefreshDelayMs(catalogScheduleState, snap.catalogRefreshHours)
    if (delayMs === undefined) return
    catalogRefreshTimer = setTimeout(() => {
      catalogRefreshTimer = undefined
      if (stopped || !current().enabled) return
      void (async () => {
        const existing = await store.resolve({ persistSilentImport: false })
        if (stopped || !current().enabled) return
        if (existing === undefined) {
          catalogScheduleState = recordCatalogRefreshSuccess(catalogScheduleState)
          rescheduleCatalogRefresh()
          return
        }
        // Mute background catalog refresh when active account is currently in rate-limited cooldown
        const liveSnap = current()
        if (liveSnap.accountMode === 'manual') {
          const aid = canonicalAccountId(existing)
          const pState = await poolStore.read().catch(() => undefined)
          const probe = pState?.probes[aid]
          if (
            probe?.outcome === 'rate-limited' &&
            probe.retryAtMs !== undefined &&
            Date.now() < probe.retryAtMs
          ) {
            catalogScheduleState = recordCatalogRefreshFailure(catalogScheduleState, {
              httpStatus: 429,
              retryAfterMs: probe.retryAtMs - Date.now(),
            })
            rescheduleCatalogRefresh()
            return
          }
        }
        try {
          await refreshLiveCatalog()
        } catch (error: unknown) {
          const httpStatus =
            error instanceof XiaohuanxiongUpstreamError
              ? error.classified.httpStatus
              : isXiaohuanxiongPoolRoutingError(error)
                ? error.httpStatus
                : undefined
          const retryAfterMs =
            error instanceof XiaohuanxiongUpstreamError
              ? error.retryAfterMs
              : isXiaohuanxiongPoolRoutingError(error)
                ? error.retryAfterMs
                : undefined
          catalogScheduleState = recordCatalogRefreshFailure(catalogScheduleState, {
            httpStatus,
            retryAfterMs,
          })
          rescheduleCatalogRefresh()
        }
      })()
    }, delayMs)
    catalogRefreshTimer.unref?.()
  }

  const refreshLiveCatalog = async (signal?: AbortSignal): Promise<ParsedModelCatalog> => {
    const snap = current()
    const candidates = await auth.resolveRoutingCandidates({
      accountMode: snap.accountMode,
      poolStrategy: snap.poolStrategy,
      poolExcludedAccountIds: snap.poolExcludedAccountIds,
      poolCreditFloor: snap.poolCreditFloor,
      poolStore,
    })
    const maxAttempts = snap.accountMode === 'pool' ? Math.min(3, candidates.length) : 1
    let lastError: unknown

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const candidate = candidates[attempt]!
      const credential = await auth.ensureFreshCredential(candidate, signal === undefined ? {} : { signal })
      const accountId = canonicalAccountId(credential)
      try {
        const parsed = await client.fetchModelCatalog(credential, signal)
        await poolStore.recordSuccess(accountId).catch(() => undefined)
        if (!stopped) {
          catalog.setCatalog(parsed.models, 'upstream', parsed.defaultModelId)
          adapterHandle?.invalidate()
          catalogScheduleState = recordCatalogRefreshSuccess(catalogScheduleState)
          rescheduleCatalogRefresh()
        }
        return parsed
      } catch (error: unknown) {
        lastError = error
        const isAbort = signal?.aborted || (error as { name?: unknown } | null)?.name === 'AbortError'
        if (isAbort) throw error

        if (error instanceof XiaohuanxiongUpstreamError || isXiaohuanxiongAuthError(error)) {
          const prevState = await poolStore.read().catch(() => undefined)
          const failed = outcomeOfFailure({
            status: error instanceof XiaohuanxiongUpstreamError ? error.classified.httpStatus : 401,
            bizCode: error.bizCode,
            code: error instanceof XiaohuanxiongUpstreamError ? error.classified.openAiCode : undefined,
            message: error.message,
            retryAfterMs: error instanceof XiaohuanxiongUpstreamError ? error.retryAfterMs : undefined,
            prevProbe: prevState?.probes[accountId],
            rateLimitScope: error instanceof XiaohuanxiongUpstreamError ? error.rateLimitScope : undefined,
            progressiveBackoff: snap.rateLimitShield,
          })
          if (failed.outcome !== undefined) {
            await poolStore
              .recordProbe(accountId, {
                outcome: failed.outcome,
                atMs: Date.now(),
                source: 'live-request',
                ...(failed.retryAtMs === undefined ? {} : { retryAtMs: failed.retryAtMs }),
                ...(failed.consecutiveRateLimits === undefined
                  ? {}
                  : { consecutiveRateLimits: failed.consecutiveRateLimits }),
                ...(failed.rateLimitScope === undefined
                  ? {}
                  : { rateLimitScope: failed.rateLimitScope }),
                message: failed.message,
              })
              .catch(() => undefined)
          }
        }

        const retryable =
          snap.accountMode === 'pool' &&
          attempt + 1 < maxAttempts &&
          (isXiaohuanxiongAuthError(error) ||
            (error instanceof XiaohuanxiongUpstreamError &&
              (error.classified.kind === 'rate_limit' ||
                error.classified.kind === 'auth' ||
                error.classified.kind === 'server')))
        if (!retryable) {
          throw error
        }
      }
    }

    throw lastError ?? new Error('Catalog refresh failed')
  }

  const auth = new XiaohuanxiongAuthManager(store, {
    ...(initialSnap.origin === undefined ? {} : { origin: initialSnap.origin }),
    onAuthenticated: () => {
      void refreshLiveCatalog().catch(() => {
        // Offline or transient catalog error keeps fallback catalog active
      })
    },
  })

  const shim = createXiaohuanxiongShim({
    auth,
    client,
    catalog,
    poolStore,
    accountMode: () => current().accountMode,
    poolStrategy: () => current().poolStrategy,
    poolExcludedAccountIds: () => current().poolExcludedAccountIds,
    poolCreditFloor: () => current().poolCreditFloor,
    rateLimitShield: () => current().rateLimitShield,
    isFreeModel: modelId => {
      const info = catalog.find(modelId)
      return info !== undefined && isFreeModel(info)
    },
    showTurnPoints: () => current().showTurnPoints,
    fetchTurnPoints: (cred, ids) => {
      const origin = current().origin
      return fetchTurnPointsConsumed(cred, ids, origin === undefined ? {} : { origin })
    },
    onTurnFinished: (cred, accountId) => {
      invalidatePointsCache(store, accountId)
      const prevTimer = turnBalanceTimers.get(accountId)
      if (prevTimer !== undefined) {
        clearTimeout(prevTimer)
      }
      const timer = setTimeout(() => {
        turnBalanceTimers.delete(accountId)
        if (stopped) return
        void (async () => {
          const pState = await poolStore.read().catch(() => undefined)
          const probe = pState?.probes[accountId]
          if (
            probe?.outcome === 'rate-limited' &&
            probe.retryAtMs !== undefined &&
            Date.now() < probe.retryAtMs
          ) {
            return
          }
          const origin = current().origin
          const bal = await fetchPointsBalance(cred, {
            ...(origin === undefined ? {} : { origin }),
            timeoutMs: 5_000,
          }).catch(() => undefined)
          if (bal !== undefined && !stopped) {
            updatePointsCache(store, accountId, bal)
            await poolStore.recordPoints(accountId, bal).catch(() => undefined)
          }
        })()
      }, TURN_BALANCE_DEBOUNCE_MS)
      timer.unref?.()
      turnBalanceTimers.set(accountId, timer)
    },
    defaultThinkingLevel: () => {
      const level = current().defaultThinkingLevel
      return level === '' ? undefined : level
    },
    logger: ctx.logger,
  })

  ctx.effect(() => () => {
    stopped = true
    clearCatalogRefreshTimer()
    clearTurnBalanceTimers()
    auth.dispose()
    void shim.close()
    void (async () => {
      const owner = heartbeatOwner ?? (await heartbeatWrite)
      await clearHostHeartbeat(owner).catch(() => {})
    })()
  })

  await shim.ready
  if (stopped) return

  const settingsNs = settingsNamespaceOf(ctx)
  const softGet = (serviceName: string): unknown => {
    const getter = (ctx as unknown as { get?: (key: string) => unknown }).get
    return typeof getter === 'function' ? getter.call(ctx, serviceName) : undefined
  }

  const contextRescue: ContextRescue = {
    rescue: (sessionId, window, cause) =>
      createContextRescue({
        meter: softGet('tokenMeter') as RescueTokenMeter | undefined,
        compaction: softGet('compaction') as RescueCompaction | undefined,
        agents: softGet('agents') as RescueAgents | undefined,
        log: (message, error) => {
          ctx.logger.warn(`dsh-connect-xiaohuanxiong: ${message}`, redactSecrets(error))
        },
      }).rescue(sessionId, window, cause),
  }

  adapterHandle = createXiaohuanxiongAdapter({
    shim,
    catalog,
    provider: XIAOHUANXIONG_PROVIDER,
    displayName: XIAOHUANXIONG_PROVIDER_DISPLAY_NAME,
    resolveAttachments: () => softGet('attachments') as AttachmentStore | undefined,
    modelImageInput: () => current().modelImageInput,
    showTurnPoints: () => current().showTurnPoints,
    contextRescue,
  })

  let adapterReg: AdapterRegistrationHandle | (() => void) | undefined
  let directoryReg: DirectoryRegistrationHandle | (() => void) | undefined

  const releaseHandle = (
    handle: AdapterRegistrationHandle | DirectoryRegistrationHandle | (() => void) | undefined,
  ): void => {
    if (handle === undefined) return
    if (typeof handle === 'function') {
      handle()
      return
    }
    if (typeof (handle as { dispose?: unknown }).dispose === 'function') {
      ;(handle as { dispose(): void }).dispose()
    }
  }

  try {
    adapterReg = ctx.llm.registerAdapter([XIAOHUANXIONG_PROVIDER], adapterHandle.adapter)
    directoryReg = ctx.llm.registerConfigurableProviders([
      {
        provider: XIAOHUANXIONG_PROVIDER,
        displayName: XIAOHUANXIONG_PROVIDER_DISPLAY_NAME,
        settingsNs,
        settingsPath: [],
        declared: false,
      },
    ])
  } catch (error: unknown) {
    releaseHandle(adapterReg)
    releaseHandle(directoryReg)
    ctx.logger.error('dsh-connect-xiaohuanxiong: provider registration failed', redactSecrets(error))
    return
  }

  ctx.effect(() => () => {
    releaseHandle(adapterReg)
    releaseHandle(directoryReg)
  })

  // Optional `web` search provider + safe `web.searchProvider` takeover/restore
  let webService: { registerSearchProvider(provider: WebSearchProviderLike): () => void } | undefined
  let disposeSearch: (() => void) | undefined
  let hostSearchTakenOver = false
  let takeoverInFlight = false

  const resolveToolCandidates = (): Promise<XiaohuanxiongCredential[]> => {
    const snap = current()
    return auth.resolveRoutingCandidates({
      accountMode: snap.accountMode,
      poolStrategy: snap.poolStrategy,
      poolExcludedAccountIds: snap.poolExcludedAccountIds,
      poolCreditFloor: snap.poolCreditFloor,
      poolStore,
    })
  }

  const searchProvider = createXiaohuanxiongSearchProvider({
    resolveCredential: () => auth.acquireValidCredential(),
    resolveCandidates: resolveToolCandidates,
    refreshToken: cred =>
      auth.ensureFreshCredential(cred, {
        forceRefresh: true,
        rejectedToken: cred.accessToken,
      }),
    poolStore,
    rateLimitShield: () => current().rateLimitShield,
    origin: () => current().origin,
    logger: ctx.logger,
  })

  const getWebSettings = (): WebSettingsService | undefined => {
    const raw = softGet('settings') as Partial<WebSettingsService> | undefined
    if (typeof raw?.describe !== 'function' || typeof raw?.mutate !== 'function') return undefined
    return raw as WebSettingsService
  }

  const takeOverHostSearchProvider = async (): Promise<void> => {
    if (disposeSearch === undefined || takeoverInFlight || hostSearchTakenOver) return
    const settings = getWebSettings()
    if (settings === undefined) return
    takeoverInFlight = true
    try {
      const entry = webEntry(settings)
      const decision = providerTakeoverDecision(entry, XIAOHUANXIONG_SEARCH_PROVIDER_ID)
      if (decision.kind === 'skip') {
        if (entry?.user?.[SEARCH_PROVIDER_PATH[0]] === XIAOHUANXIONG_SEARCH_PROVIDER_ID) {
          const existingMarker = await readWebSearchTakeover()
          if (existingMarker !== undefined) hostSearchTakenOver = true
        }
        return
      }
      await writeWebSearchTakeover(decision.restore)
      await applyProviderSetting(
        settings,
        takeoverPlan(XIAOHUANXIONG_SEARCH_PROVIDER_ID),
        entry!.revision,
      )
      if (stopped || !current().enabled || !current().enableWebSearch) {
        const latest = webEntry(settings)
        if (latest !== undefined) {
          await applyProviderSetting(settings, decision.restore, latest.revision).catch(() => {})
        }
        await clearWebSearchTakeover().catch(() => {})
        return
      }
      hostSearchTakenOver = true
    } catch (error: unknown) {
      await clearWebSearchTakeover().catch(() => {})
      ctx.logger.warn(
        'dsh-connect-xiaohuanxiong: could not update web.searchProvider automatically',
        redactSecrets(error),
      )
    } finally {
      takeoverInFlight = false
    }
  }

  const restoreHostSearchProvider = async (): Promise<void> => {
    const settings = getWebSettings()
    if (settings === undefined) return
    try {
      const marker = await readWebSearchTakeover()
      if (marker === undefined) {
        hostSearchTakenOver = false
        return
      }
      const entry = webEntry(settings)
      const decision = providerRestoreDecision(
        marker,
        entry?.user?.[SEARCH_PROVIDER_PATH[0]],
        XIAOHUANXIONG_SEARCH_PROVIDER_ID,
      )
      if (decision.kind === 'apply' && entry !== undefined) {
        await applyProviderSetting(settings, decision.plan, entry.revision)
      }
      await clearWebSearchTakeover()
      hostSearchTakenOver = false
    } catch (error: unknown) {
      ctx.logger.warn(
        'dsh-connect-xiaohuanxiong: could not restore web.searchProvider',
        redactSecrets(error),
      )
    }
  }

  const syncWebSearch = (): void => {
    const snap = current()
    const wanted = !stopped && snap.enabled && snap.enableWebSearch
    if (wanted) {
      if (disposeSearch === undefined && webService !== undefined) {
        try {
          disposeSearch = webService.registerSearchProvider(searchProvider)
        } catch (error: unknown) {
          ctx.logger.warn(
            'dsh-connect-xiaohuanxiong: could not register web search provider',
            redactSecrets(error),
          )
        }
      }
      if (disposeSearch !== undefined && !hostSearchTakenOver) {
        void takeOverHostSearchProvider()
      }
      return
    }
    if (disposeSearch !== undefined) {
      disposeSearch()
      disposeSearch = undefined
    }
    void restoreHostSearchProvider()
  }

  ctx.inject(['web'], webCtx => {
    const rawWeb = (
      webCtx as unknown as {
        web?: { registerSearchProvider?: (provider: WebSearchProviderLike) => () => void }
      }
    ).web
    if (rawWeb === undefined || typeof rawWeb.registerSearchProvider !== 'function') return
    webService = rawWeb as { registerSearchProvider(provider: WebSearchProviderLike): () => void }
    syncWebSearch()
    webCtx.effect(() => () => {
      disposeSearch?.()
      disposeSearch = undefined
      webService = undefined
      void restoreHostSearchProvider()
    })
  })

  // Optional `tools` registration for `xiaohuanxiong_draw_image`
  let toolsService: { register(definition: unknown): () => void } | undefined
  let disposeImageTool: (() => void) | undefined

  const imageTool = createXiaohuanxiongImageTool({
    resolveCredential: () => auth.acquireValidCredential(),
    resolveCandidates: resolveToolCandidates,
    refreshToken: cred =>
      auth.ensureFreshCredential(cred, {
        forceRefresh: true,
        rejectedToken: cred.accessToken,
      }),
    poolStore,
    rateLimitShield: () => current().rateLimitShield,
    origin: () => current().origin,
  })

  const syncImageTool = (): void => {
    const snap = current()
    const wanted = !stopped && snap.enabled && snap.enableImageTool
    if (wanted) {
      if (disposeImageTool === undefined && toolsService !== undefined) {
        try {
          disposeImageTool = toolsService.register(imageTool)
        } catch (error: unknown) {
          ctx.logger.warn(
            `dsh-connect-xiaohuanxiong: could not register ${XIAOHUANXIONG_IMAGE_TOOL_NAME}`,
            redactSecrets(error),
          )
        }
      }
      return
    }
    if (disposeImageTool !== undefined) {
      disposeImageTool()
      disposeImageTool = undefined
    }
  }

  ctx.inject(['tools'], toolsCtx => {
    const rawTools = (
      toolsCtx as unknown as {
        tools?: { register?: (definition: unknown) => () => void }
      }
    ).tools
    if (rawTools === undefined || typeof rawTools.register !== 'function') return
    toolsService = rawTools as { register(definition: unknown): () => void }
    syncImageTool()
    toolsCtx.effect(() => () => {
      disposeImageTool?.()
      disposeImageTool = undefined
      toolsService = undefined
    })
  })

  const syncLiveConfig = (): void => {
    const snap = current()
    for (const host of snap.trustedHosts) {
      assertTrustedAuthority(host)
    }
    if (snap.activeAccountId !== lastSyncedConfigActiveId) {
      lastSyncedConfigActiveId = snap.activeAccountId
      if (snap.activeAccountId !== '') {
        void store.selectAccount(snap.activeAccountId).catch(() => undefined)
      }
    }
    catalog.setFilter({
      enabledModelIds: snap.enabledModelIds,
      includeHiddenModels: snap.includeHiddenModels,
    })
    adapterHandle?.invalidate()

    // Support dynamic provider route withdrawal/restoration if host handle exposes `.replace(...)`
    if (
      adapterReg !== undefined &&
      typeof adapterReg === 'object' &&
      typeof (adapterReg as { replace?: unknown }).replace === 'function'
    ) {
      ;(adapterReg as { replace(routes: string[]): void }).replace(
        snap.enabled ? [XIAOHUANXIONG_PROVIDER] : [],
      )
    }
    if (
      directoryReg !== undefined &&
      typeof directoryReg === 'object' &&
      typeof (directoryReg as { replace?: unknown }).replace === 'function'
    ) {
      ;(directoryReg as {
        replace(
          entries: Array<{
            provider: string
            displayName: string
            settingsNs: SettingsNamespace
            settingsPath: string[]
            declared: boolean
          }>,
        ): void
      }).replace(
        snap.enabled
          ? [
              {
                provider: XIAOHUANXIONG_PROVIDER,
                displayName: XIAOHUANXIONG_PROVIDER_DISPLAY_NAME,
                settingsNs,
                settingsPath: [],
                declared: false,
              },
            ]
          : [],
      )
    }

    syncWebSearch()
    syncImageTool()
    rescheduleCatalogRefresh()
  }

  syncLiveConfig()

  // React to volatile settings updates without restarting in-flight streams
  const rawOn = (ctx as unknown as { on?: (event: string, cb: () => void) => () => void }).on
  if (typeof rawOn === 'function') {
    ctx.effect(() =>
      rawOn.call(ctx, 'loader/volatile-update', () => {
        try {
          syncLiveConfig()
        } catch (error: unknown) {
          ctx.logger.warn(
            'dsh-connect-xiaohuanxiong: volatile update rejected',
            redactSecrets(error),
          )
        }
      }),
    )
  }

  ctx.llm.registerModelDiscovery(settingsNs, async (request, signal) => {
    if (request.provider !== undefined && request.provider !== XIAOHUANXIONG_PROVIDER) {
      return []
    }
    if (!current().enabled) return []
    try {
      await refreshLiveCatalog(signal)
    } catch {
      // Fall back to current/offline catalog when not signed in yet or offline
    }
    const imageOverrides = current().modelImageInput
    return catalog.current().map(model => ({
      id: model.id,
      name: xiaohuanxiongDisplayName(model),
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      inputModalities: xiaohuanxiongInputModalities(model, imageOverrides[model.id]),
    }))
  })

  heartbeatWrite = writeHostHeartbeat()
    .then(owner => {
      heartbeatOwner = owner
      return owner
    })
    .catch((error: unknown) => {
      ctx.logger.warn(
        'dsh-connect-xiaohuanxiong: failed to write host heartbeat',
        redactSecrets(error),
      )
      return undefined
    })

  // Optional `webServer` injection: keeps `headless` and `tui` profiles working cleanly
  ctx.inject(['webServer'], webCtx => {
    registerXiaohuanxiongStatusRoutes(webCtx, {
      store,
      auth,
      catalog,
      poolStore,
      providerEnabled: () => current().enabled,
      autoImportDesktop: () => current().autoImportDesktop,
      includeHiddenModels: () => current().includeHiddenModels,
      enabledModelIds: () => current().enabledModelIds,
      accountMode: () => current().accountMode,
      poolStrategy: () => current().poolStrategy,
      poolExcludedAccountIds: () => current().poolExcludedAccountIds,
      poolTargetModelId: () => current().poolTargetModelId || undefined,
      poolCreditFloor: () => current().poolCreditFloor,
      modelImageInput: () => current().modelImageInput,
      features: () => {
        const s = current()
        return {
          enableWebSearch: s.enableWebSearch,
          enableImageTool: s.enableImageTool,
          showCreditsInMainUi: s.showCreditsInMainUi,
          creditPosition: s.creditPosition,
          showTurnPoints: s.showTurnPoints,
          catalogRefreshHours: s.catalogRefreshHours,
          rateLimitShield: s.rateLimitShield,
        }
      },
      origin: () => current().origin,
      trustedHosts: () => current().trustedHosts,
      refreshModels: signal => refreshLiveCatalog(signal),
      probeModel: async (modelId, signal) => {
        const started = Date.now()
        try {
          const response = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${shim.token()}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              model: modelId,
              messages: [{ role: 'user', content: 'Reply with the single word PONG.' }],
              max_tokens: 32,
              stream: false,
            }),
            ...(signal === undefined ? {} : { signal }),
          })
          const latencyMs = Date.now() - started
          const json = (await response.json()) as Record<string, unknown>
          if (!response.ok) {
            const errObj =
              typeof json['error'] === 'object' && json['error'] !== null
                ? (json['error'] as Record<string, unknown>)
                : {}
            return {
              ok: false,
              model: modelId,
              latencyMs,
              error:
                typeof errObj['message'] === 'string'
                  ? redactSecrets(errObj['message'])
                  : `HTTP ${response.status}`,
            }
          }
          const choices = Array.isArray(json['choices']) ? json['choices'] : []
          const first =
            choices.length > 0 && typeof choices[0] === 'object' && choices[0] !== null
              ? (choices[0] as Record<string, unknown>)
              : {}
          const msg =
            typeof first['message'] === 'object' && first['message'] !== null
              ? (first['message'] as Record<string, unknown>)
              : {}
          const replyPreview =
            typeof msg['content'] === 'string' ? msg['content'].trim().slice(0, 120) : ''
          const reasoningPreview =
            typeof msg['reasoning_content'] === 'string'
              ? msg['reasoning_content'].trim().slice(0, 120)
              : undefined
          return {
            ok: true,
            model: modelId,
            latencyMs,
            replyPreview,
            ...(reasoningPreview ? { reasoningPreview } : {}),
          }
        } catch (error: unknown) {
          return {
            ok: false,
            model: modelId,
            latencyMs: Date.now() - started,
            error: redactSecrets(error),
          }
        }
      },
    })
  })

  // Background live catalog sync on startup when credentials are available
  if (current().enabled) {
    void (async () => {
      const existing = await store.resolve({ persistSilentImport: false })
      if (existing === undefined || stopped) return
      try {
        await refreshLiveCatalog()
      } catch {
        // Keep fallback/saved catalog silently on cold offline start
      }
    })()
  }
}
