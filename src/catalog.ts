/**
 * SenseTime Xiaohuanxiong (Raccoon) model catalog, live `/api/web/llm/v2/model_catalog`
 * parser, 12-model offline fallback catalog, and `raccoon_thinking_level` mapping.
 */

import {
  XIAOHUANXIONG_PROVIDER,
  XIAOHUANXIONG_PROVIDER_DISPLAY_NAME,
  type RaccoonThinkingLevel,
  type XiaohuanxiongBillingDiscount,
  type XiaohuanxiongWebModel,
} from './status-paths.ts'

export { XIAOHUANXIONG_PROVIDER, XIAOHUANXIONG_PROVIDER_DISPLAY_NAME }
export type { RaccoonThinkingLevel }

export const DEFAULT_XIAOHUANXIONG_MODEL = 'raccoon-090dd3'

export const RACCOON_THINKING_LEVELS: readonly RaccoonThinkingLevel[] = [
  'off',
  'level_1',
  'level_2',
  'level_3',
  'level_4',
  'level_5',
] as const

export type DshThinkingEffort = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export interface XiaohuanxiongThinkingSpec {
  supported: boolean
  canDisable: boolean
  defaultLevel: RaccoonThinkingLevel
  levels: readonly RaccoonThinkingLevel[]
}

export interface XiaohuanxiongModelInfo {
  id: string
  name: string
  description: string
  visible: boolean
  contextWindow: number
  maxTokens: number
  multimodal: boolean
  tags: readonly string[]
  thinking: XiaohuanxiongThinkingSpec
  billingMultiplier: number
  billingEffectiveMultiplier: number
  billingStatus: string
  billingStatusNote?: string
  billingDiscounts?: readonly XiaohuanxiongBillingDiscount[]
}

export interface ParsedModelCatalog {
  defaultModelId: string
  models: XiaohuanxiongModelInfo[]
}

const ALL_FIVE_LEVELS: readonly RaccoonThinkingLevel[] = [
  'level_1',
  'level_2',
  'level_3',
  'level_4',
  'level_5',
]

const THREE_LEVELS_135: readonly RaccoonThinkingLevel[] = ['level_1', 'level_3', 'level_5']
const FOUR_LEVELS_1245: readonly RaccoonThinkingLevel[] = ['level_1', 'level_2', 'level_4', 'level_5']

/**
 * Complete 12-model offline fallback catalog verified live against
 * `GET https://xiaohuanxiong.com/api/web/llm/v2/model_catalog`.
 */
export const FALLBACK_XIAOHUANXIONG_MODELS: readonly XiaohuanxiongModelInfo[] = [
  {
    id: 'raccoon-090dd3',
    name: 'Raccoon-Work',
    description: '适合复杂办公任务、代码开发、调试和图像识别等任务',
    visible: false,
    contextWindow: 1_000_000,
    maxTokens: 100_000,
    multimodal: true,
    tags: ['general', 'office', 'code', 'vision', 'debug', 'analysis', 'html', 'reasoning', 'auto'],
    thinking: {
      supported: true,
      canDisable: false,
      defaultLevel: 'level_1',
      levels: ALL_FIVE_LEVELS,
    },
    billingMultiplier: 1,
    billingEffectiveMultiplier: 1,
    billingStatus: 'normal',
  },
  {
    id: 'raccoon-19b265',
    name: 'Raccoon-Work-260817-A',
    description: '适合复杂办公任务、代码开发和综合分析等任务',
    visible: false,
    contextWindow: 1_000_000,
    maxTokens: 100_000,
    multimodal: false,
    tags: ['general', 'office', 'code', 'analysis'],
    thinking: {
      supported: true,
      canDisable: false,
      defaultLevel: 'level_1',
      levels: ALL_FIVE_LEVELS,
    },
    billingMultiplier: 1,
    billingEffectiveMultiplier: 1,
    billingStatus: 'normal',
  },
  {
    id: 'raccoon-405a1c',
    name: 'Raccoon-Work-260817-B',
    description: '适合通用对话、轻量代码和内容处理等任务',
    visible: false,
    contextWindow: 1_000_000,
    maxTokens: 100_000,
    multimodal: false,
    tags: ['general', 'chat', 'rewrite', 'summary', 'fast'],
    thinking: {
      supported: true,
      canDisable: false,
      defaultLevel: 'level_1',
      levels: ALL_FIVE_LEVELS,
    },
    billingMultiplier: 1,
    billingEffectiveMultiplier: 1,
    billingStatus: 'normal',
  },
  {
    id: 'sn-sensenova-6-9-flash',
    name: 'SenseNova-6.9-Flash',
    description: '适合简单问答、内容改写和摘要等轻量任务，响应速度更快',
    visible: true,
    contextWindow: 1_000_000,
    maxTokens: 100_000,
    multimodal: true,
    tags: ['general', 'chat', 'rewrite', 'summary', 'fast', 'vision'],
    thinking: {
      supported: true,
      canDisable: true,
      defaultLevel: 'off',
      levels: THREE_LEVELS_135,
    },
    billingMultiplier: 0.5,
    billingEffectiveMultiplier: 0,
    billingStatus: 'limited_free',
  },
  {
    id: 'sn-sensenova-6-8-flash-lite',
    name: 'SenseNova-6.8-Flash-Lite',
    description: '适合简单问答、内容改写和摘要等轻量任务，响应速度更快',
    visible: true,
    contextWindow: 262_144,
    maxTokens: 65_536,
    multimodal: true,
    tags: ['general', 'chat', 'rewrite', 'summary', 'fast', 'vision'],
    thinking: {
      supported: true,
      canDisable: true,
      defaultLevel: 'off',
      levels: FOUR_LEVELS_1245,
    },
    billingMultiplier: 0.5,
    billingEffectiveMultiplier: 0,
    billingStatus: 'limited_free',
  },
  {
    id: 'sn-qwen4-max',
    name: 'Qwen4-Max',
    description: '适合复杂办公、代码开发、分析和推理任务',
    visible: true,
    contextWindow: 1_000_000,
    maxTokens: 100_000,
    multimodal: true,
    tags: ['general', 'office', 'code', 'analysis', 'html', 'reasoning', 'vision'],
    thinking: {
      supported: true,
      canDisable: true,
      defaultLevel: 'off',
      levels: THREE_LEVELS_135,
    },
    billingMultiplier: 0.75,
    billingEffectiveMultiplier: 0.75,
    billingStatus: 'normal',
  },
  {
    id: 'sn-minimax-m4',
    name: 'MiniMax-M4',
    description: '适合复杂办公、代码开发、分析和推理任务',
    visible: true,
    contextWindow: 1_000_000,
    maxTokens: 262_144,
    multimodal: true,
    tags: ['general', 'office', 'code', 'analysis', 'html', 'reasoning', 'vision'],
    thinking: {
      supported: true,
      canDisable: false,
      defaultLevel: 'level_1',
      levels: ALL_FIVE_LEVELS,
    },
    billingMultiplier: 1,
    billingEffectiveMultiplier: 0.75,
    billingStatus: 'discount',
  },
  {
    id: 'sn-glm-5-4',
    name: 'GLM-5.4',
    description: '适合复杂办公任务、代码开发和调试等任务',
    visible: true,
    contextWindow: 1_000_000,
    maxTokens: 100_000,
    multimodal: true,
    tags: ['general', 'office', 'code', 'debug', 'analysis', 'html', 'reasoning', 'vision'],
    thinking: {
      supported: true,
      canDisable: false,
      defaultLevel: 'level_1',
      levels: THREE_LEVELS_135,
    },
    billingMultiplier: 1,
    billingEffectiveMultiplier: 1,
    billingStatus: 'normal',
  },
  {
    id: 'sn-kimi-k3-1-pro',
    name: 'Kimi-K3.1-Pro',
    description: '适合复杂办公任务、代码开发、调试和图像识别等任务',
    visible: true,
    contextWindow: 1_000_000,
    maxTokens: 100_000,
    multimodal: true,
    tags: ['general', 'office', 'code', 'vision', 'debug', 'analysis', 'html', 'reasoning'],
    thinking: {
      supported: true,
      canDisable: false,
      defaultLevel: 'level_1',
      levels: THREE_LEVELS_135,
    },
    billingMultiplier: 1,
    billingEffectiveMultiplier: 1,
    billingStatus: 'normal',
  },
  {
    id: 'sn-glm-5-3-flash',
    name: 'GLM-5.3-Flash',
    description: '适合通用对话、轻量代码和内容处理等任务',
    visible: true,
    contextWindow: 1_000_000,
    maxTokens: 100_000,
    multimodal: true,
    tags: ['general', 'chat', 'rewrite', 'summary', 'fast', 'vision', 'auto'],
    thinking: {
      supported: true,
      canDisable: false,
      defaultLevel: 'level_1',
      levels: THREE_LEVELS_135,
    },
    billingMultiplier: 0.2,
    billingEffectiveMultiplier: 0.2,
    billingStatus: 'normal',
  },
  {
    id: 'sn-deepseek-v4-1-flash-1017',
    name: 'DeepSeek-V4.1-Flash-1017',
    description: '适合通用对话、代码开发、复杂分析和推理任务',
    visible: true,
    contextWindow: 1_000_000,
    maxTokens: 100_000,
    multimodal: true,
    tags: ['general', 'code', 'html', 'analysis', 'reasoning', 'auto', 'vision'],
    thinking: {
      supported: true,
      canDisable: true,
      defaultLevel: 'off',
      levels: THREE_LEVELS_135,
    },
    billingMultiplier: 0.5,
    billingEffectiveMultiplier: 0.25,
    billingStatus: 'discount',
  },
  {
    id: 'sn-deepseek-v4-1-flash-1214',
    name: 'DeepSeek-V4.1-Flash-1214',
    description: '适合通用对话、代码开发、复杂分析和推理任务',
    visible: true,
    contextWindow: 1_000_000,
    maxTokens: 100_000,
    multimodal: true,
    tags: ['general', 'code', 'html', 'analysis', 'reasoning', 'auto', 'vision'],
    thinking: {
      supported: true,
      canDisable: true,
      defaultLevel: 'off',
      levels: THREE_LEVELS_135,
    },
    billingMultiplier: 0.5,
    billingEffectiveMultiplier: 0.45,
    billingStatus: 'discount',
  },
]

export function isRaccoonThinkingLevel(value: unknown): value is RaccoonThinkingLevel {
  return typeof value === 'string' && (RACCOON_THINKING_LEVELS as readonly string[]).includes(value)
}

export function xiaohuanxiongInputModalities(
  info: XiaohuanxiongModelInfo,
  imageInputOverride?: boolean,
): ('text' | 'image')[] {
  const enableImage = imageInputOverride !== undefined ? imageInputOverride : info.multimodal
  return enableImage ? ['text', 'image'] : ['text']
}

export interface EffectiveBillingSnapshot {
  multiplier: number
  effectiveMultiplier: number
  status: string
  note?: string
  isFree: boolean
}

function isDiscountActiveAt(discount: XiaohuanxiongBillingDiscount, nowMs: number): boolean {
  if (!discount.active) return false
  if (discount.startAt !== undefined) {
    const start = Date.parse(discount.startAt)
    if (Number.isFinite(start) && nowMs < start) return false
  }
  if (discount.endAt !== undefined) {
    const end = Date.parse(discount.endAt)
    if (Number.isFinite(end) && nowMs > end) return false
  }
  return true
}

/**
 * Evaluate a model's live billing multiplier and promo status at `nowMs`.
 * When all time-bounded discounts have expired, reverts cleanly to base `billingMultiplier`.
 */
export function effectiveBillingOf(
  info: XiaohuanxiongModelInfo,
  nowMs = Date.now(),
): EffectiveBillingSnapshot {
  const base = Number.isFinite(info.billingMultiplier) ? info.billingMultiplier : 1
  const discounts = info.billingDiscounts
  if (discounts !== undefined && discounts.length > 0) {
    const activeDiscounts = discounts.filter(d => isDiscountActiveAt(d, nowMs))
    if (activeDiscounts.length === 0) {
      return {
        multiplier: base,
        effectiveMultiplier: base,
        status: 'normal',
        isFree: base === 0,
      }
    }
    const best = activeDiscounts.reduce((acc, cur) =>
      cur.multiplier < acc.multiplier ? cur : acc,
    )
    const effective =
      Number.isFinite(info.billingEffectiveMultiplier) && info.billingEffectiveMultiplier <= base
        ? info.billingEffectiveMultiplier
        : Number((base * best.multiplier).toFixed(4))
    const status = effective === 0 ? 'limited_free' : info.billingStatus || 'discount'
    const note = best.name || info.billingStatusNote
    return {
      multiplier: base,
      effectiveMultiplier: effective,
      status,
      ...(note === undefined ? {} : { note }),
      isFree: effective === 0 || status === 'limited_free',
    }
  }

  const effective = Number.isFinite(info.billingEffectiveMultiplier)
    ? info.billingEffectiveMultiplier
    : base
  const status = info.billingStatus || 'normal'
  return {
    multiplier: base,
    effectiveMultiplier: effective,
    status,
    ...(info.billingStatusNote === undefined ? {} : { note: info.billingStatusNote }),
    isFree: effective === 0 || status === 'limited_free',
  }
}

/**
 * Return `true` only when the catalog explicitly prices the model at 0x or `limited_free`.
 * Missing multipliers never count as free.
 */
export function isFreeModel(info: XiaohuanxiongModelInfo, nowMs = Date.now()): boolean {
  return effectiveBillingOf(info, nowMs).isFree
}

export function xiaohuanxiongDisplayName(info: XiaohuanxiongModelInfo): string {
  const mult = Number.isFinite(info.billingEffectiveMultiplier)
    ? info.billingEffectiveMultiplier
    : info.billingMultiplier
  if (!Number.isFinite(mult)) return info.name
  return `${info.name} · x${mult.toFixed(2)}`
}

/**
 * Map a DSH reasoning effort (`off` | `minimal` | `low` | `medium` | `high` | `xhigh` | `max`),
 * boolean thinking flag, or raw `raccoon_thinking_level` to a valid `raccoon_thinking_level`,
 * enforcing `'level_1'` minimum whenever the model has `canDisable: false`.
 */
export function mapEffortToRaccoonThinkingLevel(
  input: unknown,
  model?: XiaohuanxiongModelInfo,
): RaccoonThinkingLevel {
  const canDisable = model?.thinking.canDisable ?? true
  const fallbackDefault = model?.thinking.defaultLevel ?? (canDisable ? 'off' : 'level_1')

  let target: RaccoonThinkingLevel
  if (input === undefined || input === null || input === '') {
    target = fallbackDefault
  } else if (input === false) {
    target = 'off'
  } else if (input === true) {
    target = fallbackDefault === 'off' ? 'level_3' : fallbackDefault
  } else if (isRaccoonThinkingLevel(input)) {
    target = input
  } else if (typeof input === 'string') {
    const normalized = input.trim().toLowerCase()
    switch (normalized) {
      case 'none':
      case 'disabled':
      case 'disable':
      case 'off':
        target = 'off'
        break
      case 'minimal':
      case 'fast':
      case '1':
        target = 'level_1'
        break
      case 'low':
      case '2':
        target = 'level_2'
        break
      case 'medium':
      case 'med':
      case 'normal':
      case 'default':
      case '3':
        target = 'level_3'
        break
      case 'high':
      case '4':
        target = 'level_4'
        break
      case 'xhigh':
      case 'max':
      case '5':
        target = 'level_5'
        break
      default:
        target = fallbackDefault
        break
    }
  } else if (typeof input === 'object') {
    // Handle `{ type: 'disabled' }` or `{ type: 'enabled', budget_tokens?: number }`
    const obj = input as Record<string, unknown>
    if (obj['type'] === 'disabled' || obj['enabled'] === false) {
      target = 'off'
    } else if (isRaccoonThinkingLevel(obj['level'])) {
      target = obj['level']
    } else {
      target = fallbackDefault === 'off' ? 'level_3' : fallbackDefault
    }
  } else {
    target = fallbackDefault
  }

  if (target === 'off' && !canDisable) {
    return 'level_1'
  }
  return target
}

/**
 * Convert a model's `RaccoonThinkingLevel` capabilities into DSH / `pi-ai` effort names.
 *
 * The Raccoon gateway honors all 5 thinking tiers (`level_1`..`level_5`) on every
 * thinking-capable model (`display_levels` in `model_catalog` is only the Raccoon UI's
 * preset subset), while `canDisable` strictly governs whether `off` is permitted.
 * Offering all 6 active DSH tiers (`minimal`..`max`) prevents `UNSUPPORTED_REASONING_EFFORT`
 * when a DSH session switches models with `low` or `high` selected.
 */
export function supportedDshEffortsOf(info: XiaohuanxiongModelInfo): DshThinkingEffort[] {
  if (!info.thinking.supported) return ['off']
  const out: DshThinkingEffort[] = []
  if (info.thinking.canDisable) out.push('off')
  out.push('minimal', 'low', 'medium', 'high', 'xhigh', 'max')
  return out
}

export function defaultDshEffortOf(info: XiaohuanxiongModelInfo): DshThinkingEffort {
  switch (info.thinking.defaultLevel) {
    case 'off':
      return info.thinking.canDisable ? 'off' : 'minimal'
    case 'level_1':
      return 'minimal'
    case 'level_2':
      return 'low'
    case 'level_3':
      return 'medium'
    case 'level_4':
      return 'high'
    case 'level_5':
      return 'max'
  }
}

function parseOneCatalogModel(raw: unknown): XiaohuanxiongModelInfo | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const row = raw as Record<string, unknown>
  const protocol = typeof row['api_protocol'] === 'string' ? row['api_protocol'] : 'chat'
  if (protocol !== 'chat') return undefined

  const idRaw =
    typeof row['model_name'] === 'string' && row['model_name'].trim() !== ''
      ? row['model_name'].trim()
      : typeof row['name'] === 'string'
        ? row['name'].trim()
        : ''
  if (idRaw === '') return undefined

  const fallback = FALLBACK_XIAOHUANXIONG_MODELS.find(m => m.id === idRaw)
  const name =
    typeof row['description'] === 'string' && row['description'].trim() !== ''
      ? row['description'].trim()
      : fallback?.name ?? idRaw
  const description =
    typeof row['display_description'] === 'string' && row['display_description'].trim() !== ''
      ? row['display_description'].trim()
      : fallback?.description ?? ''
  const visible = typeof row['visible'] === 'boolean' ? row['visible'] : (fallback?.visible ?? true)

  const tags = Array.isArray(row['tags'])
    ? [...new Set(row['tags'].filter((t): t is string => typeof t === 'string'))]
    : [...(fallback?.tags ?? [])]

  const params =
    typeof row['params'] === 'object' && row['params'] !== null
      ? (row['params'] as Record<string, unknown>)
      : {}

  const contextWindow =
    typeof params['context_window'] === 'number' && params['context_window'] > 0
      ? Math.floor(params['context_window'])
      : fallback?.contextWindow ?? 1_000_000

  const maxTokens =
    typeof params['max_tokens'] === 'number' && params['max_tokens'] > 0
      ? Math.floor(params['max_tokens'])
      : fallback?.maxTokens ?? 100_000

  const rt =
    typeof params['raccoon_thinking'] === 'object' && params['raccoon_thinking'] !== null
      ? (params['raccoon_thinking'] as Record<string, unknown>)
      : undefined

  let thinking: XiaohuanxiongThinkingSpec
  if (rt !== undefined) {
    const supported = rt['supported'] !== false
    const canDisable = rt['can_disable'] === true
    const parsedLevels: RaccoonThinkingLevel[] = []
    if (Array.isArray(rt['display_levels'])) {
      for (const entry of rt['display_levels']) {
        const val =
          typeof entry === 'object' && entry !== null
            ? (entry as Record<string, unknown>)['value']
            : undefined
        if (isRaccoonThinkingLevel(val) && val !== 'off' && !parsedLevels.includes(val)) {
          parsedLevels.push(val)
        }
      }
    }
    const levels = parsedLevels.length > 0 ? parsedLevels : (fallback?.thinking.levels ?? ALL_FIVE_LEVELS)
    const rawDefault = rt['default_level']
    let defaultLevel: RaccoonThinkingLevel = isRaccoonThinkingLevel(rawDefault)
      ? rawDefault
      : canDisable
        ? 'off'
        : 'level_1'
    if (defaultLevel === 'off' && !canDisable) defaultLevel = 'level_1'
    thinking = { supported, canDisable, defaultLevel, levels }
  } else {
    thinking = fallback?.thinking ?? {
      supported: true,
      canDisable: true,
      defaultLevel: 'off',
      levels: ALL_FIVE_LEVELS,
    }
  }

  const multimodal = tags.includes('vision') || (fallback?.multimodal ?? false)
  const billingMultiplier =
    typeof row['billing_multiplier'] === 'number' && Number.isFinite(row['billing_multiplier'])
      ? row['billing_multiplier']
      : fallback?.billingMultiplier ?? 1
  const billingEffectiveMultiplier =
    typeof row['billing_effective_multiplier'] === 'number' &&
    Number.isFinite(row['billing_effective_multiplier'])
      ? row['billing_effective_multiplier']
      : billingMultiplier
  const billingStatus =
    typeof row['billing_status'] === 'string' && row['billing_status'] !== ''
      ? row['billing_status']
      : 'normal'
  const billingStatusNote =
    typeof row['billing_status_note'] === 'string' && row['billing_status_note'].trim() !== ''
      ? row['billing_status_note'].trim()
      : undefined
  const billingDiscounts: XiaohuanxiongBillingDiscount[] = []
  if (Array.isArray(row['billing_discounts'])) {
    for (const d of row['billing_discounts']) {
      if (typeof d !== 'object' || d === null) continue
      const item = d as Record<string, unknown>
      const dName = typeof item['name'] === 'string' ? item['name'].trim() : ''
      const dMult =
        typeof item['multiplier'] === 'number' && Number.isFinite(item['multiplier'])
          ? item['multiplier']
          : undefined
      if (dMult === undefined) continue
      billingDiscounts.push({
        name: dName,
        multiplier: dMult,
        ...(typeof item['start_at'] === 'string' ? { startAt: item['start_at'] } : {}),
        ...(typeof item['end_at'] === 'string' ? { endAt: item['end_at'] } : {}),
        active: item['active'] !== false,
      })
    }
  }

  return {
    id: idRaw,
    name,
    description,
    visible,
    contextWindow,
    maxTokens,
    multimodal,
    tags,
    thinking,
    billingMultiplier,
    billingEffectiveMultiplier,
    billingStatus,
    ...(billingStatusNote === undefined ? {} : { billingStatusNote }),
    ...(billingDiscounts.length === 0 ? {} : { billingDiscounts }),
  }
}

/**
 * Parse the JSON envelope returned by `GET https://xiaohuanxiong.com/api/web/llm/v2/model_catalog`.
 */
export function parseModelCatalogResponse(payload: unknown): ParsedModelCatalog {
  if (typeof payload !== 'object' || payload === null) {
    throw new Error('Invalid model_catalog response: expected JSON object')
  }
  const root = payload as Record<string, unknown>
  if (typeof root['code'] === 'number' && root['code'] !== 0) {
    const msg = typeof root['message'] === 'string' ? root['message'] : `code ${root['code']}`
    throw new Error(`model_catalog returned error ${root['code']}: ${msg}`)
  }

  const data =
    typeof root['data'] === 'object' && root['data'] !== null
      ? (root['data'] as Record<string, unknown>)
      : root

  const categories = Array.isArray(data['categories']) ? data['categories'] : []
  let defaultModelId = DEFAULT_XIAOHUANXIONG_MODEL
  const models: XiaohuanxiongModelInfo[] = []
  const seen = new Set<string>()

  for (const cat of categories) {
    if (typeof cat !== 'object' || cat === null) continue
    const catObj = cat as Record<string, unknown>
    if (typeof catObj['type'] === 'string' && catObj['type'] !== 'chat') continue
    if (typeof catObj['default_model'] === 'string' && catObj['default_model'].trim() !== '') {
      defaultModelId = catObj['default_model'].trim()
    }
    const list = Array.isArray(catObj['models']) ? catObj['models'] : []
    for (const item of list) {
      const parsed = parseOneCatalogModel(item)
      if (parsed !== undefined && !seen.has(parsed.id)) {
        seen.add(parsed.id)
        models.push(parsed)
      }
    }
  }

  // Direct `models` array fallback if someone passes a flattened catalog object
  if (models.length === 0 && Array.isArray(data['models'])) {
    for (const item of data['models']) {
      const parsed = parseOneCatalogModel(item)
      if (parsed !== undefined && !seen.has(parsed.id)) {
        seen.add(parsed.id)
        models.push(parsed)
      }
    }
  }

  if (models.length === 0) {
    throw new Error('model_catalog contained zero chat models')
  }

  // Place `defaultModelId` first so DSH offers it at the top of the model list
  models.sort((a, b) => {
    if (a.id === defaultModelId && b.id !== defaultModelId) return -1
    if (b.id === defaultModelId && a.id !== defaultModelId) return 1
    return 0
  })

  return { defaultModelId, models }
}

export interface CatalogFilterOptions {
  enabledModelIds?: readonly string[] | undefined
  includeHiddenModels?: boolean | undefined
  defaultModelId?: string | undefined
}

/**
 * Compute the active model list offered to DSH from a full catalog:
 * - If the user explicitly saved a non-empty `enabledModelIds`, honor those IDs.
 * - Otherwise, offer `defaultModelId` (`raccoon-090dd3`) plus every `visible` model
 *   (or all 12 models when `includeHiddenModels === true`).
 */
export function selectActiveModels(
  allModels: readonly XiaohuanxiongModelInfo[],
  options: CatalogFilterOptions = {},
): XiaohuanxiongModelInfo[] {
  const defaultId = options.defaultModelId ?? DEFAULT_XIAOHUANXIONG_MODEL
  const explicit = (options.enabledModelIds ?? []).filter(id => typeof id === 'string' && id !== '')
  if (explicit.length > 0) {
    const picked = new Set(explicit)
    const filtered = allModels.filter(m => picked.has(m.id))
    if (filtered.length > 0) return filtered
  }
  if (options.includeHiddenModels === true) return [...allModels]
  return allModels.filter(m => m.visible || m.id === defaultId)
}

export function toWebModel(
  info: XiaohuanxiongModelInfo,
  enabled: boolean,
  imageInputOverride?: boolean,
): XiaohuanxiongWebModel {
  const imageInputEnabled = imageInputOverride !== undefined ? imageInputOverride : info.multimodal
  return {
    id: info.id,
    name: info.name,
    description: info.description,
    visible: info.visible,
    enabled,
    contextWindow: info.contextWindow,
    maxTokens: info.maxTokens,
    multimodal: info.multimodal,
    imageInputEnabled,
    ...(imageInputOverride === undefined ? {} : { imageInputOverride }),
    canDisableThinking: info.thinking.canDisable,
    defaultThinkingLevel: info.thinking.defaultLevel,
    thinkingLevels: info.thinking.levels,
    billingMultiplier: info.billingMultiplier,
    billingEffectiveMultiplier: info.billingEffectiveMultiplier,
    billingStatus: info.billingStatus,
    ...(info.billingStatusNote === undefined ? {} : { billingStatusNote: info.billingStatusNote }),
    ...(info.billingDiscounts === undefined ? {} : { billingDiscounts: info.billingDiscounts }),
  }
}

export class XiaohuanxiongCatalog {
  private allModels: XiaohuanxiongModelInfo[]
  private activeModels: XiaohuanxiongModelInfo[]
  private defaultId: string = DEFAULT_XIAOHUANXIONG_MODEL
  private catalogSource: 'upstream' | 'saved' | 'fallback' = 'fallback'
  private filter: CatalogFilterOptions = {}

  constructor(
    initialModels: readonly XiaohuanxiongModelInfo[] = FALLBACK_XIAOHUANXIONG_MODELS,
    source: 'upstream' | 'saved' | 'fallback' = 'fallback',
    filter: CatalogFilterOptions = {},
  ) {
    this.allModels = initialModels.length > 0 ? [...initialModels] : [...FALLBACK_XIAOHUANXIONG_MODELS]
    this.catalogSource = source
    this.filter = filter
    this.activeModels = selectActiveModels(this.allModels, {
      ...this.filter,
      defaultModelId: this.defaultId,
    })
  }

  /** Active models exposed to DSH's model picker. */
  current(): readonly XiaohuanxiongModelInfo[] {
    return this.activeModels
  }

  /** Every known model (including hidden/unselected models). */
  all(): readonly XiaohuanxiongModelInfo[] {
    return this.allModels
  }

  defaultModelId(): string {
    return this.defaultId
  }

  source(): 'upstream' | 'saved' | 'fallback' {
    return this.catalogSource
  }

  find(modelId: string): XiaohuanxiongModelInfo | undefined {
    return (
      this.allModels.find(m => m.id === modelId) ??
      FALLBACK_XIAOHUANXIONG_MODELS.find(m => m.id === modelId)
    )
  }

  setCatalog(
    models: readonly XiaohuanxiongModelInfo[],
    source: 'upstream' | 'saved' | 'fallback',
    defaultModelId?: string,
  ): void {
    if (defaultModelId !== undefined && defaultModelId !== '') {
      this.defaultId = defaultModelId
    }
    this.allModels = models.length > 0 ? [...models] : [...FALLBACK_XIAOHUANXIONG_MODELS]
    this.catalogSource = source
    this.activeModels = selectActiveModels(this.allModels, {
      ...this.filter,
      defaultModelId: this.defaultId,
    })
  }

  setFilter(filter: CatalogFilterOptions): void {
    this.filter = filter
    this.activeModels = selectActiveModels(this.allModels, {
      ...this.filter,
      defaultModelId: this.defaultId,
    })
  }
}
