/**
 * `PiAiAdapter` integration for SenseTime Xiaohuanxiong (`xiaohuanxiong`):
 * - Uses `createProvider` + `openAICompletionsApi` pointed at `${shim.baseUrl()}/v1`
 * - Bridges `pi-ai` 0.85 (`adaptLegacyPiAiContext`) and `pi-ai` 0.87+/1.x
 *   (`foldModernContext`) so `systemPrompt` and `tools` (`toolsAdded`) reach
 *   DSH 0.3.x without loss
 * - Includes `REQUEST_IMAGE_BUDGETS` for DSH 0.2.2/0.3.x attachment handling
 * - Aligns owned assistant message identities & `thinkingSignature: 'reasoning_content'`,
 *   drops unsigned cross-provider foreign thinking blocks, and advertises per-model
 *   thinking levels (`canDisable` -> `off: 'off' | null`, `minimal`..`max`)
 */

import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { ReasoningEffortId, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmModelReasoningInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import type { PiAiAdapterOptions, ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { createProvider } from '@earendil-works/pi-ai'
import type {
  Api,
  AuthContext,
  Context,
  CredentialStore,
  Message,
  Model,
  Provider,
  ProviderStreams,
} from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import {
  defaultDshEffortOf,
  effectiveBillingOf,
  supportedDshEffortsOf,
  XIAOHUANXIONG_PROVIDER,
  XIAOHUANXIONG_PROVIDER_DISPLAY_NAME,
  xiaohuanxiongDisplayName,
  xiaohuanxiongInputModalities,
  type XiaohuanxiongCatalog,
  type XiaohuanxiongModelInfo,
} from './catalog.ts'
import type { ContextRescue } from './context-rescue.ts'
import { piAiRuntimeInfo, type PiAiGeneration } from './pi-ai-runtime.ts'
import type { XiaohuanxiongShim } from './shim.ts'
import {
  captureXiaohuanxiongPoints,
  XIAOHUANXIONG_POINTS_HEADER,
  xiaohuanxiongPointsRequestId,
} from './turn-credit-capture.ts'

export const XIAOHUANXIONG_STREAM_IDLE_TIMEOUT_MS = 300_000
export const HOST_FOREIGN_API = 'dsh-foreign'
export const XIAOHUANXIONG_FALLBACK_SYSTEM_PROMPT = 'You are a helpful assistant.'

/**
 * Required image-request budgets across DSH 0.2.2 and 0.2.3+/0.3.x
 * (`requestImageMaxBytes` + `maxImageBytes` + `requestImageBudgetCount: 14`).
 */
export const REQUEST_IMAGE_BUDGETS = {
  maxRequestImages: 1_000_000,
  imageOffloadCountQuantum: 1_000_000,
  maxRequestImageBytes: 20_971_520,
  requestImagePixelBudget: 4_194_304,
  requestImageMaxBytes: 1_048_576,
  maxImageBytes: 1_048_576,
  requestImageBudgetCount: 14,
} as const

const INERT_AUTH: { credentials: CredentialStore; authContext: AuthContext } = {
  credentials: {
    async read() {
      return undefined
    },
    async list() {
      return []
    },
    async modify() {
      throw new Error('dsh-connect-xiaohuanxiong: provider uses vault auth via loopback shim')
    },
    async delete() {},
  },
  authContext: {
    async env() {
      return undefined
    },
    async fileExists() {
      return false
    },
  },
}

const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const

const THINKING_LEVEL_KEYS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
type PiThinkingLevelKey = (typeof THINKING_LEVEL_KEYS)[number]
export type XiaohuanxiongThinkingLevelMap = Partial<Record<'off' | PiThinkingLevelKey, string | null>>

export interface LlmModelBadge {
  text: string | ({ en: string } & Record<string, string>)
  tone: 'neutral' | 'info' | 'success' | 'warning'
}

export function xiaohuanxiongThinkingLevelMap(
  info: XiaohuanxiongModelInfo,
): XiaohuanxiongThinkingLevelMap | undefined {
  if (!info.thinking.supported) return undefined
  const supported = supportedDshEffortsOf(info)
  const map: XiaohuanxiongThinkingLevelMap = {}
  for (const level of THINKING_LEVEL_KEYS) {
    map[level] = supported.includes(level) ? level : null
  }
  map.off = info.thinking.canDisable ? 'off' : null
  return map
}

function toPiModel(
  info: XiaohuanxiongModelInfo,
  baseUrl: string,
  providerId: string,
  imageInputOverride?: boolean,
): Model<Api> {
  const thinkingLevelMap = xiaohuanxiongThinkingLevelMap(info)
  return {
    id: info.id,
    name: xiaohuanxiongDisplayName(info),
    api: 'openai-completions',
    provider: providerId,
    baseUrl,
    input: xiaohuanxiongInputModalities(info, imageInputOverride),
    cost: NO_COST,
    contextWindow: info.contextWindow,
    maxTokens: info.maxTokens,
    reasoning: thinkingLevelMap !== undefined,
    ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
    compat: {
      supportsReasoningEffort: thinkingLevelMap !== undefined,
    },
  } as unknown as Model<Api>
}

function replayToolState(
  message: Message,
  state: Map<string, NonNullable<Context['tools']>[number]>,
): void {
  const removed = (message as { toolsRemoved?: unknown }).toolsRemoved
  if (Array.isArray(removed)) {
    for (const tool of removed) {
      const name = (tool as { name?: unknown } | null)?.name
      if (typeof name === 'string') state.delete(name)
    }
  }
  const added = (message as { toolsAdded?: unknown }).toolsAdded
  if (Array.isArray(added)) {
    for (const tool of added) {
      const name = (tool as { name?: unknown } | null)?.name
      if (typeof name === 'string') {
        state.set(name, tool as NonNullable<Context['tools']>[number])
      }
    }
  }
}

function systemTextOf(message: Message): string {
  const content = (message as { content?: unknown }).content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const texts: string[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const candidate = block as { type?: unknown; text?: unknown }
    if (candidate.type === 'text' && typeof candidate.text === 'string') {
      texts.push(candidate.text)
    }
  }
  return texts.join('\n\n')
}

/**
 * Unfold a normalized `0.87+` transcript back into flat `{ systemPrompt, tools, messages }`
 * when running against a legacy `0.85.x` `pi-ai` copy.
 */
export function adaptLegacyPiAiContext(context: Context): Context {
  if (context === null || typeof context !== 'object') return context
  if (context.systemPrompt) return context
  const messages = Array.isArray(context.messages) ? context.messages : undefined
  if (messages === undefined) return context

  const systemTexts: string[] = []
  const rest: Message[] = []
  const toolState = new Map<string, NonNullable<Context['tools']>[number]>()
  let sawSystemMessage = false

  for (const message of messages) {
    const role = (message as { role?: unknown } | null)?.role
    if (role !== 'system') {
      rest.push(message)
      continue
    }
    sawSystemMessage = true
    const text = systemTextOf(message)
    if (text !== '') systemTexts.push(text)
    replayToolState(message, toolState)
  }

  const head = rest[0] as { role?: unknown } | undefined
  const needsFallback = !sawSystemMessage && head !== undefined && head.role !== 'system'
  if (!sawSystemMessage && !needsFallback) return context

  const systemPrompt =
    systemTexts.length > 0
      ? systemTexts.join('\n\n')
      : sawSystemMessage
        ? undefined
        : XIAOHUANXIONG_FALLBACK_SYSTEM_PROMPT

  const tools = Array.isArray(context.tools) ? undefined : [...toolState.values()]

  return {
    ...context,
    ...(systemPrompt === undefined ? {} : { systemPrompt }),
    ...(tools !== undefined && tools.length > 0 ? { tools } : {}),
    messages: rest,
  }
}

/**
 * Fold `dsh-llm-pi-ai`'s raw `{ systemPrompt, tools, messages }` envelope into a
 * normalized leading `{ role: 'system', content, toolsAdded, timestamp: 0 }` message
 * for DSH 0.3.x (`pi-ai` 1.x).
 */
export function foldModernContext(context: Context): Context {
  const prompt = context.systemPrompt
  const tools = context.tools
  const hasPrompt = prompt !== undefined && prompt !== ''
  const hasTools = Array.isArray(tools) && tools.length > 0
  if (!hasPrompt && !hasTools) return context

  const system = {
    role: 'system',
    content: prompt ?? '',
    ...(hasTools ? { toolsAdded: tools } : {}),
    timestamp: 0,
  } as unknown as Message

  const { systemPrompt: _prompt, tools: _tools, ...rest } = context as Context & {
    systemPrompt?: string
    tools?: Context['tools']
  }
  return { ...rest, messages: [system, ...context.messages] } as Context
}

/**
 * Align replayed assistant messages owned by this provider and restore missing
 * `thinkingSignature: 'reasoning_content'`, while stripping unsigned thinking blocks
 * from foreign providers so `pi-ai` never flattens another provider's private reasoning
 * into visible prose.
 */
export function repairAssistantTranscript(
  context: Context,
  providerId: string = XIAOHUANXIONG_PROVIDER,
): Context {
  const messages = context.messages
  if (!Array.isArray(messages) || messages.length === 0) return context
  let changed = false

  const next = messages.map(message => {
    if (typeof message !== 'object' || message === null) return message
    const record = message as unknown as Record<string, unknown>
    if (record['role'] !== 'assistant') return message

    const msgProvider = record['provider']
    const isOurs = msgProvider === providerId

    if (isOurs) {
      let msgChanged = false
      let nextRecord = record
      if (record['api'] === HOST_FOREIGN_API) {
        nextRecord = { ...nextRecord, api: 'openai-completions' }
        msgChanged = true
      }
      if (Array.isArray(nextRecord['content'])) {
        let blocksChanged = false
        const nextBlocks = (nextRecord['content'] as unknown[]).map(block => {
          if (typeof block !== 'object' || block === null) return block
          const fields = block as Record<string, unknown>
          if (
            fields['type'] === 'thinking' &&
            fields['redacted'] !== true &&
            fields['thinkingSignature'] === undefined &&
            typeof fields['thinking'] === 'string' &&
            fields['thinking'].trim() !== ''
          ) {
            blocksChanged = true
            return { ...fields, thinkingSignature: 'reasoning_content' }
          }
          return block
        })
        if (blocksChanged) {
          nextRecord = { ...nextRecord, content: nextBlocks }
          msgChanged = true
        }
      }
      if (msgChanged) {
        changed = true
        return nextRecord as unknown as typeof message
      }
      return message
    }

    // Foreign provider turn: drop unsigned `thinking` blocks so they don't leak into prose
    if (Array.isArray(record['content'])) {
      const filtered = (record['content'] as unknown[]).filter(block => {
        if (typeof block !== 'object' || block === null) return true
        const fields = block as Record<string, unknown>
        if (fields['type'] === 'thinking' && fields['redacted'] !== true) return false
        return true
      })
      if (filtered.length !== (record['content'] as unknown[]).length) {
        changed = true
        return { ...record, content: filtered } as unknown as typeof message
      }
    }
    return message
  })

  return changed ? ({ ...context, messages: next } as Context) : context
}

function transcript<T>(context: Context): T {
  return context as unknown as T
}

function withPointsHeader<T extends { headers?: Record<string, string | null> | undefined }>(
  options: T | undefined,
): T | undefined {
  const reqId = xiaohuanxiongPointsRequestId()
  if (reqId === undefined) return options
  return {
    ...(options ?? {}),
    headers: {
      ...(options?.headers ?? {}),
      [XIAOHUANXIONG_POINTS_HEADER]: reqId,
    },
  } as unknown as T
}

function withBridgedContext(
  api: ProviderStreams,
  generation: PiAiGeneration,
  providerId: string,
): ProviderStreams {
  const prepare = (context: Context): Context => {
    const folded =
      generation === 'modern' ? foldModernContext(context) : adaptLegacyPiAiContext(context)
    return repairAssistantTranscript(folded, providerId)
  }

  return {
    ...api,
    stream: (model, context, options) =>
      api.stream(model, transcript<Parameters<typeof api.stream>[1]>(prepare(context)), withPointsHeader(options)),
    streamSimple: (model, context, options) =>
      api.streamSimple(
        model,
        transcript<Parameters<typeof api.streamSimple>[1]>(prepare(context)),
        withPointsHeader(options),
      ),
  }
}

const NO_REASONING_EFFORT = ReasoningEffortId('off')
const NO_REASONING_EFFORTS: LlmModelReasoningInfo = {
  efforts: [{ id: NO_REASONING_EFFORT, name: 'Off' }],
}

class XiaohuanxiongPiAiAdapter extends PiAiAdapter {
  private readonly effortCapable: (model: string) => boolean
  private readonly defaultEffort: (model: string) => string | undefined
  private readonly modelBadge: (model: string) => LlmModelBadge | undefined
  private readonly showTurnPoints: () => boolean
  private readonly contextRescue: ContextRescue | undefined
  private readonly contextWindowOf: (model: string) => number

  constructor(
    config: PiAiAdapterOptions,
    effortCapable: (model: string) => boolean,
    defaultEffort: (model: string) => string | undefined,
    modelBadge: (model: string) => LlmModelBadge | undefined,
    showTurnPoints: () => boolean,
    contextRescue: ContextRescue | undefined,
    contextWindowOf: (model: string) => number,
  ) {
    super(config)
    this.effortCapable = effortCapable
    this.defaultEffort = defaultEffort
    this.modelBadge = modelBadge
    this.showTurnPoints = showTurnPoints
    this.contextRescue = contextRescue
    this.contextWindowOf = contextWindowOf
  }

  override async listModels(provider: string): Promise<LlmModelInfo[]> {
    const models = await super.listModels(provider)
    return models.map(model => {
      const badge = this.modelBadge(model.id)
      return { ...model, ...(badge === undefined ? {} : { badge }) }
    })
  }

  override async resolveModel(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    return this.advertiseDefaultEffort(
      this.advertiseOffOnly(await super.resolveModel(provider, model, signal)),
    )
  }

  private wrapStream(
    run: () => AsyncIterable<StreamChunk>,
    options: GenerateOptions,
  ): AsyncIterable<StreamChunk> {
    const withPoints = this.showTurnPoints() ? () => captureXiaohuanxiongPoints(run) : run
    const rescue = this.contextRescue
    const sessionId = (options as { sessionId?: unknown }).sessionId
    if (rescue === undefined || typeof sessionId !== 'string' || sessionId === '') {
      return withPoints()
    }
    const windowSize = this.contextWindowOf(options.model)
    return (async function* () {
      try {
        yield* withPoints()
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        if (/prompt is too long|payload too large|413/iu.test(msg)) {
          const cause = /payload too large|413/iu.test(msg) ? 'body-bytes' : 'window'
          await rescue.rescue(sessionId, windowSize, cause).catch(() => false)
        }
        throw err
      }
    })()
  }

  override async prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<PreparedAdapterCall> {
    const call = await super.prepareCall(provider, model, signal)
    return {
      model: this.advertiseDefaultEffort(this.advertiseOffOnly(call.model)),
      stream: (options: GenerateOptions): AsyncIterable<StreamChunk> =>
        this.wrapStream(() => call.stream(this.pinEffort(options)), options),
    }
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const pinned = this.pinEffort(options)
    return this.wrapStream(() => super.stream(pinned), pinned)
  }

  private advertiseDefaultEffort(info: LlmResolvedModelInfo): LlmResolvedModelInfo {
    if (info.reasoning === undefined) return info
    const effort = this.defaultEffort(info.id)
    if (effort === undefined) return info
    if (!info.reasoning.efforts.some(level => level.id === effort)) return info
    if (info.reasoning.defaultEffort === effort) return info
    return {
      ...info,
      reasoning: { ...info.reasoning, defaultEffort: ReasoningEffortId(effort) },
    }
  }

  private advertiseOffOnly(info: LlmResolvedModelInfo): LlmResolvedModelInfo {
    return info.reasoning === undefined ? { ...info, reasoning: NO_REASONING_EFFORTS } : info
  }

  private pinEffort(options: GenerateOptions): GenerateOptions {
    if (this.effortCapable(options.model)) return options
    return options.reasoningEffort === NO_REASONING_EFFORT
      ? options
      : { ...options, reasoningEffort: NO_REASONING_EFFORT }
  }
}

export interface XiaohuanxiongAdapterOptions {
  shim: XiaohuanxiongShim
  catalog: XiaohuanxiongCatalog
  provider?: string
  displayName?: string
  resolveAttachments?: () => AttachmentStore | undefined
  modelImageInput?: () => Record<string, boolean>
  showTurnPoints?: () => boolean
  contextRescue?: ContextRescue
  piAiGeneration?: PiAiGeneration
}

export interface XiaohuanxiongAdapterHandle {
  adapter: PiAiAdapter
  invalidate: () => void
}

export function createXiaohuanxiongAdapter(
  options: XiaohuanxiongAdapterOptions,
): XiaohuanxiongAdapterHandle {
  const providerId = options.provider ?? XIAOHUANXIONG_PROVIDER
  const displayName = options.displayName ?? XIAOHUANXIONG_PROVIDER_DISPLAY_NAME
  const generation = options.piAiGeneration ?? piAiRuntimeInfo().generation

  const buildModels = (): Model<Api>[] => {
    const baseUrl = `${options.shim.baseUrl()}/v1`
    const overrides = options.modelImageInput?.() ?? {}
    return options.catalog
      .current()
      .map(info => toPiModel(info, baseUrl, providerId, overrides[info.id]))
  }

  const base = createProvider({
    id: providerId,
    name: displayName,
    auth: {
      apiKey: {
        name: 'Xiaohuanxiong loopback bearer token',
        async resolve({ credential }) {
          const apiKey = credential?.key
          return apiKey === undefined || apiKey.length === 0
            ? undefined
            : { auth: { apiKey }, source: 'Xiaohuanxiong' }
        },
      },
    },
    models: buildModels(),
    api: withBridgedContext(openAICompletionsApi(), generation, providerId),
  })

  const provider: Provider = { ...base, getModels: () => buildModels() }

  const buildProfiles = (): Map<string, ResolvedPiAiProviderProfile> =>
    new Map([
      [
        providerId,
        {
          provider: providerId,
          displayName,
          streamIdleTimeoutMs: XIAOHUANXIONG_STREAM_IDLE_TIMEOUT_MS,
          retryPolicy: resolveRetryPolicy(
            {
              mode: 'normal',
              maxRetries: 2,
              backoff: { initialDelayMs: 2_000, maxDelayMs: 30_000, jitterRatio: 0.2 },
            },
            'dsh-connect-xiaohuanxiong retryPolicy',
          ),
          configuredMaxTokens: new Map(),
          modelErrors: new Map(),
          reasoning: 'minimal',
          ...REQUEST_IMAGE_BUDGETS,
          piProvider: provider,
        },
      ],
    ])

  let profiles = buildProfiles()

  const effortCapable = (modelId: string): boolean => {
    const info = options.catalog.find(modelId)
    return info !== undefined && xiaohuanxiongThinkingLevelMap(info) !== undefined
  }

  const resolveDefaultEffort = (modelId: string): string | undefined => {
    const info = options.catalog.find(modelId)
    if (info === undefined) return undefined
    return defaultDshEffortOf(info)
  }

  const resolveModelBadge = (modelId: string): LlmModelBadge | undefined => {
    const info = options.catalog.find(modelId)
    if (info === undefined) return undefined
    const billing = effectiveBillingOf(info)
    if (billing.isFree) {
      return { text: { en: 'Free', zh: billing.note ?? '限免' }, tone: 'success' }
    }
    if (billing.status === 'discount') {
      return { text: { en: 'Sale', zh: billing.note ?? '折扣' }, tone: 'info' }
    }
    return undefined
  }

  const adapter = new XiaohuanxiongPiAiAdapter(
    {
      profiles: () => profiles,
      auth: INERT_AUTH,
      resolveApiKey: async () => options.shim.token(),
      ...(options.resolveAttachments === undefined
        ? {}
        : { resolveAttachments: options.resolveAttachments }),
    },
    effortCapable,
    resolveDefaultEffort,
    resolveModelBadge,
    () => options.showTurnPoints?.() !== false,
    options.contextRescue,
    modelId => options.catalog.find(modelId)?.contextWindow ?? 1_000_000,
  )

  return {
    adapter,
    invalidate: () => {
      profiles = buildProfiles()
    },
  }
}
