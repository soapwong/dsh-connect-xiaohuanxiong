/**
 * Cordis host entry for `dsh-connect-xiaohuanxiong`.
 *
 * Startup sequence (modeled on `dsh-connect-workbuddy`):
 * 1. Validate `trustedHosts` and construct Vault Store, Catalog, AuthManager,
 *    UpstreamClient, and Loopback HTTP Shim (`127.0.0.1:<ephemeral>`).
 * 2. Register disposal hooks (`shim.close()`, `auth.dispose()`, `clearHostHeartbeat()`).
 * 3. `await shim.ready` so `shim.baseUrl()` is bound before constructing `PiAiAdapter`.
 * 4. Register `PiAiAdapter`, configurable provider directory, and live model discovery
 *    under the host-assigned settings namespace (`ctx.fiber?.entry?.options?.id ?? 'xiaohuanxiong'`).
 * 5. Write host heartbeat `~/.dsh/.xiaohuanxiong-host-heartbeat.json`.
 * 6. Optionally inject `webServer` to serve Settings UI routes without blocking headless/TUI profiles.
 * 7. Refresh `/api/web/llm/v2/model_catalog` asynchronously in the background when signed in.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { AdapterRegistrationHandle, DirectoryRegistrationHandle } from '@deepseek-ai/dsh-llm'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import z from '@deepseek-ai/schemastery'
import {
  createXiaohuanxiongAdapter,
  foldModernContext,
  adaptLegacyPiAiContext,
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
  pollQrLoginCode,
  refreshAccessToken,
  verifyAndSaveToken,
  XiaohuanxiongAuthError,
  XiaohuanxiongAuthManager,
} from './auth.ts'
import {
  DEFAULT_XIAOHUANXIONG_MODEL,
  FALLBACK_XIAOHUANXIONG_MODELS,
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
  type ParsedModelCatalog,
  type RaccoonThinkingLevel,
  type XiaohuanxiongModelInfo,
} from './catalog.ts'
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
import { assertTrustedAuthority } from './loopback.ts'
import { createXiaohuanxiongShim, type XiaohuanxiongShim } from './shim.ts'
import {
  unwrapVolatile,
  unwrapVolatileDeep,
  XIAOHUANXIONG_LOGIN_PATH,
  XIAOHUANXIONG_LOGOUT_PATH,
  XIAOHUANXIONG_MODELS_REFRESH_PATH,
  XIAOHUANXIONG_PLUGIN_ID,
  XIAOHUANXIONG_PROBE_PATH,
  XIAOHUANXIONG_SETTINGS_NAMESPACE_CANDIDATES,
  XIAOHUANXIONG_SETTINGS_NS,
  XIAOHUANXIONG_STATUS_PATH,
  type XiaohuanxiongProbeResponse,
} from './status-paths.ts'
import {
  decodeJwtClaims,
  discoverDesktopAuthCandidates,
  parseDesktopAuthJson,
  redactSecrets,
  resolveEnvCredential,
  XiaohuanxiongCredentialStore,
  xiaohuanxiongVaultDir,
  xiaohuanxiongVaultFile,
  type XiaohuanxiongCredential,
} from './store.ts'
import {
  buildUpstreamHeaders,
  classifyUpstreamFailure,
  extractSenseNovaPseudoToolCalls,
  prepareXiaohuanxiongChatBody,
  XiaohuanxiongUpstreamClient,
  XiaohuanxiongUpstreamError,
} from './upstream.ts'
import { XIAOHUANXIONG_CONNECT_VERSION } from './version.ts'
import {
  buildXiaohuanxiongWebStatus,
  registerXiaohuanxiongStatusRoutes,
} from './web-status.ts'

export {
  adaptLegacyPiAiContext,
  assertTrustedAuthority,
  buildBrowserAuthorizeUrl,
  buildClientMetadataHeaders,
  buildQrLoginUrl,
  buildUpstreamHeaders,
  buildXiaohuanxiongWebStatus,
  classifyUpstreamFailure,
  clearHostHeartbeat,
  createXiaohuanxiongAdapter,
  createXiaohuanxiongShim,
  decodeJwtClaims,
  DEFAULT_XIAOHUANXIONG_MODEL,
  discoverDesktopAuthCandidates,
  exchangeAuthorizationCode,
  extractSenseNovaPseudoToolCalls,
  FALLBACK_XIAOHUANXIONG_MODELS,
  fetchUserInfo,
  foldModernContext,
  generateQrCodeToken,
  isHeartbeatProcessAlive,
  isRaccoonThinkingLevel,
  isXiaohuanxiongAuthError,
  mapEffortToRaccoonThinkingLevel,
  parseDesktopAuthJson,
  parseModelCatalogResponse,
  pollQrLoginCode,
  prepareXiaohuanxiongChatBody,
  RACCOON_THINKING_LEVELS,
  readHostHeartbeat,
  redactSecrets,
  refreshAccessToken,
  registerXiaohuanxiongStatusRoutes,
  repairAssistantTranscript,
  REQUEST_IMAGE_BUDGETS,
  resolveEnvCredential,
  selectActiveModels,
  unwrapVolatile,
  unwrapVolatileDeep,
  verifyAndSaveToken,
  writeHostHeartbeat,
  XiaohuanxiongAuthError,
  XiaohuanxiongAuthManager,
  XiaohuanxiongCatalog,
  XIAOHUANXIONG_CONNECT_VERSION,
  XiaohuanxiongCredentialStore,
  xiaohuanxiongDisplayName,
  XIAOHUANXIONG_HOST_HEARTBEAT_FILENAME,
  xiaohuanxiongHostHeartbeatPath,
  xiaohuanxiongInputModalities,
  XIAOHUANXIONG_LOGIN_PATH,
  XIAOHUANXIONG_LOGOUT_PATH,
  XIAOHUANXIONG_MODELS_REFRESH_PATH,
  XIAOHUANXIONG_PLUGIN_ID,
  XIAOHUANXIONG_PROBE_PATH,
  XIAOHUANXIONG_PROVIDER,
  XIAOHUANXIONG_PROVIDER_DISPLAY_NAME,
  XIAOHUANXIONG_SETTINGS_NAMESPACE_CANDIDATES,
  XIAOHUANXIONG_SETTINGS_NS,
  XIAOHUANXIONG_STATUS_PATH,
  xiaohuanxiongThinkingLevelMap,
  XiaohuanxiongUpstreamClient,
  XiaohuanxiongUpstreamError,
  xiaohuanxiongVaultDir,
  xiaohuanxiongVaultFile,
  type ParsedModelCatalog,
  type RaccoonThinkingLevel,
  type XiaohuanxiongAdapterHandle,
  type XiaohuanxiongCredential,
  type XiaohuanxiongHostHeartbeat,
  type XiaohuanxiongHostHeartbeatOwner,
  type XiaohuanxiongModelInfo,
  type XiaohuanxiongProbeResponse,
  type XiaohuanxiongShim,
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
})

function readConfigSnapshot(raw: Config | undefined): Required<Omit<Config, 'origin'>> & { origin?: string } {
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
  return {
    enabled,
    authFile,
    autoImportDesktop,
    includeHiddenModels,
    defaultThinkingLevel,
    enabledModelIds,
    lastCatalog,
    trustedHosts,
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

  const initialSnap = current()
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

  const refreshLiveCatalog = async (signal?: AbortSignal): Promise<ParsedModelCatalog> => {
    const credential = await auth.acquireValidCredential(
      signal === undefined ? {} : { signal },
    )
    const parsed = await client.fetchModelCatalog(credential, signal)
    if (!stopped) {
      catalog.setCatalog(parsed.models, 'upstream', parsed.defaultModelId)
      adapterHandle?.invalidate()
    }
    return parsed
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
    defaultThinkingLevel: () => {
      const level = current().defaultThinkingLevel
      return level === '' ? undefined : level
    },
    logger: ctx.logger,
  })

  ctx.effect(() => () => {
    stopped = true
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

  adapterHandle = createXiaohuanxiongAdapter({
    shim,
    catalog,
    provider: XIAOHUANXIONG_PROVIDER,
    displayName: XIAOHUANXIONG_PROVIDER_DISPLAY_NAME,
    resolveAttachments: () => softGet('attachments') as AttachmentStore | undefined,
  })

  let adapterReg: AdapterRegistrationHandle | (() => void) | undefined
  let directoryReg: DirectoryRegistrationHandle | (() => void) | undefined

  const releaseHandle = (handle: AdapterRegistrationHandle | DirectoryRegistrationHandle | (() => void) | undefined): void => {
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

  const syncLiveConfig = (): void => {
    const snap = current()
    for (const host of snap.trustedHosts) {
      assertTrustedAuthority(host)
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
          ctx.logger.warn('dsh-connect-xiaohuanxiong: volatile update rejected', redactSecrets(error))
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
    return catalog.current().map(model => ({
      id: model.id,
      name: xiaohuanxiongDisplayName(model),
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      inputModalities: xiaohuanxiongInputModalities(model),
    }))
  })

  heartbeatWrite = writeHostHeartbeat()
    .then(owner => {
      heartbeatOwner = owner
      return owner
    })
    .catch((error: unknown) => {
      ctx.logger.warn('dsh-connect-xiaohuanxiong: failed to write host heartbeat', redactSecrets(error))
      return undefined
    })

  // Optional `webServer` injection: keeps `headless` and `tui` profiles working cleanly
  ctx.inject(['webServer'], webCtx => {
    registerXiaohuanxiongStatusRoutes(webCtx, {
      store,
      auth,
      catalog,
      providerEnabled: () => current().enabled,
      autoImportDesktop: () => current().autoImportDesktop,
      includeHiddenModels: () => current().includeHiddenModels,
      enabledModelIds: () => current().enabledModelIds,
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
