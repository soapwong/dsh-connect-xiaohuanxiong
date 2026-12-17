/**
 * Host model-picker label slot (`conversation.input.model.label`) for
 * SenseTime Xiaohuanxiong.
 *
 * Coexistence invariants:
 * - Priority `-109` sits explicitly below sibling connectors (`workbuddy` `-105`,
 *   `trae` `-102`, `qoder` `-101`) when a host declares the slot `single`, while
 *   `model-label-seat.ts` claims a provider-keyed seat on `keyed` hosts.
 * - For foreign provider rows on a `single` host, renders `model.name` plus
 *   `props.model.badge` faithfully (zero fetches, zero timers, zero ledger reads).
 * - For `xiaohuanxiong` rows, fetches a brief cached snapshot from `/status`,
 *   re-evaluates time-bounded `billingDiscounts` at render time on a shared
 *   1-minute clock tick, and displays `name`, effective multiplier (`0.2x`,
 *   `0.5x`, `0.75x`, `1x`), and live promo badge (`限免` / `折扣` / discount name).
 */

import { createElement as h, useEffect, useState } from 'react'
import type { JSX } from 'react'
import {
  XIAOHUANXIONG_PROVIDER,
  XIAOHUANXIONG_STATUS_PATH,
  type XiaohuanxiongBillingDiscount,
  type XiaohuanxiongWebModel,
  type XiaohuanxiongWebStatus,
} from '../status-paths.ts'
import { resolveRequestUrl } from './request-url.ts'
import { injectPluginStyle, XIAOHUANXIONG_MODEL_LABEL_CSS } from './styles.ts'

injectPluginStyle('dsh-connect-xiaohuanxiong/model-label.css', XIAOHUANXIONG_MODEL_LABEL_CSS)

export const XIAOHUANXIONG_MODEL_LABEL_PRIORITY = -109
export const XIAOHUANXIONG_PROVIDER_IDS: readonly string[] = [XIAOHUANXIONG_PROVIDER]

const CACHE_MS = 60_000
const TICK_MS = 60_000

export interface HostModelBadge {
  text: string | Record<string, string>
  tone: 'neutral' | 'info' | 'success' | 'warning'
}

export interface XiaohuanxiongModelLabelProps {
  provider: { id: string; name: string }
  model: {
    id: string
    name: string
    badge?: HostModelBadge
  }
  placement: 'trigger' | 'menu' | 'option'
  selected: boolean
}

function uiLanguage(): 'zh' | 'en' {
  if (typeof document !== 'undefined') {
    const lang = document.documentElement.lang?.toLowerCase() ?? ''
    if (lang.startsWith('en')) return 'en'
    if (lang.startsWith('zh')) return 'zh'
  }
  if (typeof navigator !== 'undefined') {
    const navLang = navigator.language?.toLowerCase() ?? ''
    if (navLang.startsWith('en')) return 'en'
  }
  return 'zh'
}

function resolveHostBadgeText(text: HostModelBadge['text']): string | undefined {
  if (typeof text === 'string') return text.trim() === '' ? undefined : text
  if (text === null || typeof text !== 'object') return undefined
  const lang = uiLanguage().toLowerCase()
  const base = lang.split('-')[0] ?? ''
  const picked = text[lang] ?? (base === '' ? undefined : text[base]) ?? text['en']
  if (typeof picked !== 'string' || picked.trim() === '') return undefined
  return picked
}

const HOST_BADGE_TONES: Record<HostModelBadge['tone'], { color: string; background: string }> = {
  neutral: {
    color: 'var(--dsw-alias-label-secondary, #9aa0a8)',
    background: 'var(--dsw-alias-bg-module-platform, rgba(148, 163, 184, 0.14))',
  },
  info: {
    color: 'var(--dsw-alias-state-business-primary, #3b82f6)',
    background:
      'color-mix(in srgb, var(--dsw-alias-state-business-primary, #3b82f6) 10%, transparent)',
  },
  success: {
    color: 'var(--dsw-alias-state-success-primary, #10b981)',
    background:
      'color-mix(in srgb, var(--dsw-alias-state-success-primary, #10b981) 10%, transparent)',
  },
  warning: {
    color: 'var(--dsw-alias-state-warn-primary, #f59e0b)',
    background:
      'color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 12%, transparent)',
  },
}

function hasDrawableBadge(badge: HostModelBadge | undefined): badge is HostModelBadge {
  const candidate = badge as HostModelBadge | null | undefined
  if (candidate === null || typeof candidate !== 'object') return false
  return resolveHostBadgeText(candidate.text) !== undefined
}

function HostBadgeChip(props: { badge: HostModelBadge }): JSX.Element | null {
  const badge = props.badge as HostModelBadge | null | undefined
  if (badge === null || typeof badge !== 'object') return null
  const label = resolveHostBadgeText(badge.text)
  if (label === undefined) return null
  const tone = Object.hasOwn(HOST_BADGE_TONES, badge.tone)
    ? HOST_BADGE_TONES[badge.tone]
    : HOST_BADGE_TONES.neutral
  return h(
    'span',
    {
      className: 'dsm-xhx-model-label-host-badge',
      title: label,
      style: { color: tone.color, background: tone.background },
    },
    label,
  )
}

interface ModelCatalogSnapshot {
  byId: ReadonlyMap<string, XiaohuanxiongWebModel>
}

let cachedSnapshot: { snapshot: ModelCatalogSnapshot; at: number } | undefined
let inflightFetch: Promise<ModelCatalogSnapshot | undefined> | undefined

async function fetchModelsSnapshot(): Promise<ModelCatalogSnapshot | undefined> {
  if (cachedSnapshot !== undefined && Date.now() - cachedSnapshot.at < CACHE_MS) {
    return cachedSnapshot.snapshot
  }
  if (inflightFetch !== undefined) {
    return inflightFetch
  }
  inflightFetch = (async () => {
    try {
      const response = await fetch(resolveRequestUrl(XIAOHUANXIONG_STATUS_PATH), {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      if (!response.ok) return undefined
      const body = (await response.json()) as Partial<XiaohuanxiongWebStatus>
      if (!Array.isArray(body.models)) return undefined
      const byId = new Map<string, XiaohuanxiongWebModel>()
      for (const model of body.models) {
        if (typeof model?.id === 'string' && model.id !== '') {
          byId.set(model.id, model)
        }
      }
      const snapshot: ModelCatalogSnapshot = { byId }
      cachedSnapshot = { snapshot, at: Date.now() }
      return snapshot
    } catch {
      return undefined
    } finally {
      inflightFetch = undefined
    }
  })()
  return inflightFetch
}

export function resetModelLabelCache(): void {
  cachedSnapshot = undefined
  inflightFetch = undefined
}

const minuteTicker: {
  timer: ReturnType<typeof setInterval> | undefined
  listeners: Set<() => void>
} = {
  timer: undefined,
  listeners: new Set(),
}

function subscribeMinute(listener: () => void): () => void {
  minuteTicker.listeners.add(listener)
  if (minuteTicker.timer === undefined) {
    minuteTicker.timer = setInterval(() => {
      for (const each of [...minuteTicker.listeners]) {
        try {
          each()
        } catch {
          // ignore listener failure
        }
      }
    }, TICK_MS)
    const handle = minuteTicker.timer as unknown as { unref?: () => void }
    handle.unref?.()
  }
  return () => {
    minuteTicker.listeners.delete(listener)
    if (minuteTicker.listeners.size === 0 && minuteTicker.timer !== undefined) {
      clearInterval(minuteTicker.timer)
      minuteTicker.timer = undefined
    }
  }
}

export function formatMultiplier(value: number): string {
  if (!Number.isFinite(value)) return '1x'
  const rounded = Number(value.toFixed(2))
  return `${rounded}x`
}

export function stripCatalogRateSuffix(name: string): { base: string; rateFromName?: number } {
  const match = /\s*·\s*(?:x(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)x)$/u.exec(name)
  if (match === null) return { base: name }
  const numStr = match[1] ?? match[2]
  const parsed = numStr === undefined ? Number.NaN : Number(numStr)
  return {
    base: name.slice(0, match.index),
    ...(Number.isFinite(parsed) ? { rateFromName: parsed } : {}),
  }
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

export interface LiveModelBillingView {
  baseMultiplier: number
  effectiveMultiplier: number
  isFree: boolean
  isDiscounted: boolean
  promoText?: string
  promoTooltip?: string
}

export function resolveLiveModelBilling(
  model: XiaohuanxiongWebModel,
  nowMs = Date.now(),
  lang: 'zh' | 'en' = uiLanguage(),
): LiveModelBillingView {
  const base = Number.isFinite(model.billingMultiplier) ? model.billingMultiplier : 1
  const discounts = model.billingDiscounts

  if (discounts !== undefined && discounts.length > 0) {
    const activeDiscounts = discounts.filter(d => isDiscountActiveAt(d, nowMs))
    if (activeDiscounts.length === 0) {
      return {
        baseMultiplier: base,
        effectiveMultiplier: base,
        isFree: base === 0,
        isDiscounted: false,
      }
    }
    const best = activeDiscounts.reduce((acc, cur) =>
      cur.multiplier < acc.multiplier ? cur : acc,
    )
    const effective =
      Number.isFinite(model.billingEffectiveMultiplier) && model.billingEffectiveMultiplier <= base
        ? model.billingEffectiveMultiplier
        : Number((base * best.multiplier).toFixed(4))
    const isFree = effective === 0 || model.billingStatus === 'limited_free'
    const isDiscounted = !isFree && (effective < base || model.billingStatus === 'discount')
    const promoText = isFree
      ? best.name || (lang === 'zh' ? '限免' : 'Free')
      : isDiscounted
        ? best.name || model.billingStatusNote || (lang === 'zh' ? '折扣' : 'Discount')
        : undefined
    const tooltipParts = [best.name || model.billingStatusNote]
    if (best.endAt) {
      tooltipParts.push(lang === 'zh' ? `截止 ${best.endAt}` : `Ends ${best.endAt}`)
    }
    const promoTooltip = tooltipParts.filter(Boolean).join(' · ') || undefined
    return {
      baseMultiplier: base,
      effectiveMultiplier: effective,
      isFree,
      isDiscounted,
      ...(promoText === undefined ? {} : { promoText }),
      ...(promoTooltip === undefined ? {} : { promoTooltip }),
    }
  }

  const effective = Number.isFinite(model.billingEffectiveMultiplier)
    ? model.billingEffectiveMultiplier
    : base
  const isFree = effective === 0 || model.billingStatus === 'limited_free'
  const isDiscounted = !isFree && (model.billingStatus === 'discount' || effective < base)
  const promoText = isFree
    ? model.billingStatusNote || (lang === 'zh' ? '限免' : 'Free')
    : isDiscounted
      ? model.billingStatusNote || (lang === 'zh' ? '折扣' : 'Discount')
      : undefined
  return {
    baseMultiplier: base,
    effectiveMultiplier: effective,
    isFree,
    isDiscounted,
    ...(promoText === undefined ? {} : { promoText }),
    ...(model.billingStatusNote === undefined ? {} : { promoTooltip: model.billingStatusNote }),
  }
}

export function XiaohuanxiongModelLabel(props: XiaohuanxiongModelLabelProps): JSX.Element {
  const { provider, model, placement } = props
  if (provider.id !== XIAOHUANXIONG_PROVIDER) {
    if (!hasDrawableBadge(model.badge)) {
      return h('span', null, model.name)
    }
    return h(
      'span',
      { className: 'dsm-xhx-model-label' },
      h('span', { className: 'dsm-xhx-model-label-name' }, model.name),
      h(HostBadgeChip, { badge: model.badge }),
    )
  }

  return h(XiaohuanxiongModelLabelInner, {
    modelId: model.id,
    name: model.name,
    compact: placement !== 'trigger',
  })
}

function XiaohuanxiongModelLabelInner(props: {
  modelId: string
  name: string
  compact: boolean
}): JSX.Element {
  const { modelId, name, compact } = props
  const [snapshot, setSnapshot] = useState<ModelCatalogSnapshot | undefined>(
    () => cachedSnapshot?.snapshot,
  )
  const [, setTick] = useState(0)

  useEffect(() => {
    let live = true
    void fetchModelsSnapshot().then(next => {
      if (!live || next === undefined) return
      setSnapshot(next)
    })
    return () => {
      live = false
    }
  }, [modelId])

  useEffect(() => subscribeMinute(() => setTick(count => count + 1)), [])

  const webModel = snapshot?.byId.get(modelId)
  const stripped = stripCatalogRateSuffix(name)
  const lang = uiLanguage()

  if (webModel === undefined) {
    return h(
      'span',
      { className: 'dsm-xhx-model-label' },
      h('span', { className: 'dsm-xhx-model-label-name' }, stripped.base),
      stripped.rateFromName === undefined
        ? null
        : h('span', { className: 'dsm-xhx-model-label-rate' }, formatMultiplier(stripped.rateFromName)),
    )
  }

  const billing = resolveLiveModelBilling(webModel, Date.now(), lang)
  const rateText = formatMultiplier(billing.effectiveMultiplier)
  const badgeText =
    billing.promoText === undefined
      ? undefined
      : compact && billing.promoText.length > 8
        ? billing.isFree
          ? lang === 'zh'
            ? '限免'
            : 'Free'
          : lang === 'zh'
            ? '折扣'
            : 'Sale'
        : billing.promoText

  return h(
    'span',
    { className: 'dsm-xhx-model-label' },
    h('span', { className: 'dsm-xhx-model-label-name' }, stripped.base),
    h('span', { className: 'dsm-xhx-model-label-rate' }, rateText),
    badgeText !== undefined && (billing.isFree || billing.isDiscounted)
      ? h(
          'span',
          {
            className: `dsm-xhx-model-label-promo ${
              billing.isFree
                ? 'dsm-xhx-model-label-promo-free'
                : 'dsm-xhx-model-label-promo-discount'
            }`,
            ...(billing.promoTooltip === undefined ? {} : { title: billing.promoTooltip }),
          },
          badgeText,
        )
      : null,
  )
}
