/**
 * Assistant message footer badge (`conversation.chat.assistant-actions`).
 *
 * Displays a subtle points readout ONLY when the assistant turn carries
 * `usage.xiaohuanxiongPoints` (and `showTurnPoints` is not switched off).
 * Degrades to `null` cleanly on older hosts without `useChat`.
 */

import { createElement as h, useEffect, useState } from 'react'
import type { JSX } from 'react'
import type { XiaohuanxiongSettingsKey } from './locales.ts'
import { readScopeObject, type SettingsScopeLike } from './settings-scope.ts'
import { injectPluginStyle, XIAOHUANXIONG_TURN_POINTS_CSS } from './styles.ts'

injectPluginStyle('dsh-connect-xiaohuanxiong/turn-points.css', XIAOHUANXIONG_TURN_POINTS_CSS)

export interface ChatSnapshotLike {
  readonly legacy?: { readonly nodes: readonly unknown[] }
}

export interface TurnPointsSummary {
  amount?: number
  incomplete: boolean
}

const numberFmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 })
const indexes = new WeakMap<readonly unknown[], Map<string, TurnPointsSummary>>()

export function turnPointsForMessage(
  nodes: readonly unknown[],
  messageId: string,
): TurnPointsSummary | undefined {
  let index = indexes.get(nodes)
  if (index === undefined) {
    index = new Map()
    const turns = new Map<number, TurnPointsSummary>()
    for (const value of nodes) {
      if (typeof value !== 'object' || value === null) continue
      const node = value as {
        kind?: unknown
        messageId?: unknown
        turn?: unknown
        usage?: { xiaohuanxiongPoints?: unknown }
        interrupted?: unknown
      }
      if (node.kind !== 'assistant' || typeof node.turn !== 'number') continue
      let summary = turns.get(node.turn)
      if (summary === undefined) {
        summary = { incomplete: false }
        turns.set(node.turn, summary)
      }
      if (typeof node.messageId === 'string') {
        if (index.has(node.messageId)) continue
        index.set(node.messageId, summary)
      }
      const amount = node.usage?.xiaohuanxiongPoints
      if (amount === undefined) continue
      if (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) {
        const total = (summary.amount ?? 0) + amount
        if (Number.isFinite(total)) summary.amount = total
        else summary.incomplete = true
      } else {
        summary.incomplete = true
      }
      if (node.interrupted === true) summary.incomplete = true
    }
    indexes.set(nodes, index)
  }
  return index.get(messageId)
}

export interface XiaohuanxiongTurnPointsProps {
  readonly messageId: string
  readonly t: (key: XiaohuanxiongSettingsKey, params?: Record<string, unknown>) => string
  readonly settingsScope?: SettingsScopeLike | undefined
  readonly useChat?: <Value>(selector: (snapshot: ChatSnapshotLike) => Value) => Value
}

export function XiaohuanxiongTurnPoints(props: XiaohuanxiongTurnPointsProps): JSX.Element | null {
  const { useChat, messageId, t, settingsScope } = props
  if (useChat === undefined) return null
  return h(TurnPointsReading, { messageId, t, useChat, settingsScope })
}

function formatTurnLabel(
  t: XiaohuanxiongTurnPointsProps['t'],
  key: 'turn.points' | 'turn.pointsPartial',
  amount: string,
): string {
  const rendered = t(key, { amount })
  return rendered.includes('{amount}') ? rendered.replace('{amount}', amount) : rendered
}

function TurnPointsReading(
  props: Omit<XiaohuanxiongTurnPointsProps, 'useChat'> & {
    readonly useChat: NonNullable<XiaohuanxiongTurnPointsProps['useChat']>
  },
): JSX.Element | null {
  const { messageId, t, settingsScope, useChat } = props
  const [, setRevision] = useState(0)

  useEffect(() => {
    if (settingsScope === undefined || typeof settingsScope.subscribe !== 'function') {
      return undefined
    }
    return settingsScope.subscribe(() => {
      setRevision(v => v + 1)
    })
  }, [settingsScope])

  const label = useChat(snapshot => {
    const rawSettings = readScopeObject(settingsScope)
    if (rawSettings['showTurnPoints'] === false) return undefined
    const nodes = snapshot.legacy?.nodes
    if (nodes === undefined) return undefined
    const summary = turnPointsForMessage(nodes, messageId)
    if (summary?.amount === undefined) return undefined
    const formatted =
      summary.amount > 0 && summary.amount < 0.001
        ? '<0.001'
        : numberFmt.format(summary.amount)
    return formatTurnLabel(
      t,
      summary.incomplete ? 'turn.pointsPartial' : 'turn.points',
      formatted,
    )
  })

  if (label === undefined) return null
  return h('span', { className: 'dsm-xhx-turn-points' }, label)
}
