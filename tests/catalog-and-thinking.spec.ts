import { describe, expect, it } from 'vitest'
import {
  DEFAULT_XIAOHUANXIONG_MODEL,
  FALLBACK_XIAOHUANXIONG_MODELS,
  mapEffortToRaccoonThinkingLevel,
  parseModelCatalogResponse,
  selectActiveModels,
  XiaohuanxiongCatalog,
  xiaohuanxiongInputModalities,
} from '../src/catalog.ts'
import { encodeQrMatrix, renderQrSvg, renderQrTerminal } from '../src/qr.ts'

describe('model catalog & raccoon_thinking_level mapping', () => {
  it('ships complete 12-model offline fallback catalog with exact parameters', () => {
    expect(FALLBACK_XIAOHUANXIONG_MODELS).toHaveLength(12)
    const ids = FALLBACK_XIAOHUANXIONG_MODELS.map(m => m.id)
    expect(ids).toEqual([
      'raccoon-090dd3',
      'raccoon-19b265',
      'raccoon-405a1c',
      'sn-sensenova-6-9-flash',
      'sn-sensenova-6-8-flash-lite',
      'sn-qwen4-max',
      'sn-minimax-m4',
      'sn-glm-5-4',
      'sn-kimi-k3-1-pro',
      'sn-glm-5-3-flash',
      'sn-deepseek-v4-1-flash-1017',
      'sn-deepseek-v4-1-flash-1214',
    ])

    const def = FALLBACK_XIAOHUANXIONG_MODELS.find(m => m.id === DEFAULT_XIAOHUANXIONG_MODEL)!
    expect(def.contextWindow).toBe(1_000_000)
    expect(def.maxTokens).toBe(100_000)
    expect(def.thinking.canDisable).toBe(false)
    expect(xiaohuanxiongInputModalities(def)).toEqual(['text', 'image'])

    const abA = FALLBACK_XIAOHUANXIONG_MODELS.find(m => m.id === 'raccoon-19b265')!
    expect(xiaohuanxiongInputModalities(abA)).toEqual(['text'])

    const lite = FALLBACK_XIAOHUANXIONG_MODELS.find(m => m.id === 'sn-sensenova-6-8-flash-lite')!
    expect(lite.contextWindow).toBe(262_144)
    expect(lite.maxTokens).toBe(65_536)
    expect(lite.thinking.canDisable).toBe(true)

    const minimax = FALLBACK_XIAOHUANXIONG_MODELS.find(m => m.id === 'sn-minimax-m4')!
    expect(minimax.maxTokens).toBe(262_144)
    expect(minimax.thinking.canDisable).toBe(false)
  })

  it('enforces level_1 minimum when model has canDisable: false and allows off when canDisable: true', () => {
    const noDisable = FALLBACK_XIAOHUANXIONG_MODELS.find(m => m.id === 'raccoon-090dd3')!
    const canDisable = FALLBACK_XIAOHUANXIONG_MODELS.find(m => m.id === 'sn-deepseek-v4-1-flash-1214')!

    expect(mapEffortToRaccoonThinkingLevel('off', noDisable)).toBe('level_1')
    expect(mapEffortToRaccoonThinkingLevel(false, noDisable)).toBe('level_1')
    expect(mapEffortToRaccoonThinkingLevel({ type: 'disabled' }, noDisable)).toBe('level_1')
    expect(mapEffortToRaccoonThinkingLevel(undefined, noDisable)).toBe('level_1')

    expect(mapEffortToRaccoonThinkingLevel('off', canDisable)).toBe('off')
    expect(mapEffortToRaccoonThinkingLevel(undefined, canDisable)).toBe('off')
    expect(mapEffortToRaccoonThinkingLevel('minimal', canDisable)).toBe('level_1')
    expect(mapEffortToRaccoonThinkingLevel('low', canDisable)).toBe('level_2')
    expect(mapEffortToRaccoonThinkingLevel('medium', canDisable)).toBe('level_3')
    expect(mapEffortToRaccoonThinkingLevel('high', canDisable)).toBe('level_4')
    expect(mapEffortToRaccoonThinkingLevel('xhigh', canDisable)).toBe('level_5')
    expect(mapEffortToRaccoonThinkingLevel('max', canDisable)).toBe('level_5')
  })

  it('parses live /api/web/llm/v2/model_catalog envelope accurately', () => {
    const parsed = parseModelCatalogResponse({
      biz_code: 'OK',
      code: 0,
      message: 'success',
      data: {
        categories: [
          {
            type: 'chat',
            default_model: 'raccoon-090dd3',
            models: [
              {
                api_protocol: 'chat',
                model_name: 'sn-qwen4-max',
                description: 'Qwen4-Max',
                visible: true,
                tags: ['code', 'vision'],
                params: {
                  context_window: 1000000,
                  max_tokens: 100000,
                  raccoon_thinking: {
                    supported: true,
                    can_disable: true,
                    default_level: 'off',
                    display_levels: [
                      { value: 'level_1', label: 'Minimal' },
                      { value: 'level_3', label: 'Medium' },
                      { value: 'level_5', label: 'Max' },
                    ],
                  },
                },
                billing_multiplier: 0.75,
                billing_effective_multiplier: 0.75,
                billing_status: 'normal',
              },
              {
                api_protocol: 'chat',
                model_name: 'raccoon-090dd3',
                description: 'Raccoon-Work',
                visible: false,
                tags: ['code', 'vision'],
                params: {
                  context_window: 1000000,
                  max_tokens: 100000,
                  raccoon_thinking: {
                    supported: true,
                    can_disable: false,
                    default_level: 'level_1',
                    display_levels: [{ value: 'level_1', label: 'Minimal' }],
                  },
                },
                billing_multiplier: 1,
                billing_effective_multiplier: 1,
              },
            ],
          },
        ],
      },
    })

    expect(parsed.defaultModelId).toBe('raccoon-090dd3')
    expect(parsed.models[0]?.id).toBe('raccoon-090dd3')
    expect(parsed.models[1]?.id).toBe('sn-qwen4-max')

    const catalog = new XiaohuanxiongCatalog()
    // Default selection includes `raccoon-090dd3` + 9 visible `sn-*` models = 10 models
    expect(catalog.current()).toHaveLength(10)
    expect(selectActiveModels(catalog.all(), { includeHiddenModels: true })).toHaveLength(12)
  })

  it('encodes 140-byte Xiaohuanxiong QR login URLs into valid QR matrix, SVG, and terminal text', () => {
    const url =
      'https://xiaohuanxiong.com/login/mp?code=1797422000000aabbccddeeff00112233445566778899&appname=%E5%B0%8F%E6%B5%A3%E7%86%8A%E5%AE%98%E7%BD%91'
    const matrix = encodeQrMatrix(url)
    expect(matrix.length).toBe(45) // Version 7: 45x45
    // Top-left 7x7 finder outer corners are dark
    expect(matrix[0]?.[0]).toBe(true)
    expect(matrix[0]?.[6]).toBe(true)
    expect(matrix[6]?.[0]).toBe(true)
    expect(matrix[3]?.[3]).toBe(true)

    const svg = renderQrSvg(url)
    expect(svg).toContain('<svg')
    expect(svg).toContain('<path')
    expect(renderQrTerminal(url).split('\n').length).toBeGreaterThan(20)
  })
})
