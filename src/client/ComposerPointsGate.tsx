/**
 * Provider-scoped gate for the composer points readout.
 *
 * Reads the host's `modelSelection` projection (`next ?? lastUsed`, stripping
 * exactly one trailing `-vision` suffix for Vision Router twins) and renders
 * `ComposerPoints` ONLY when:
 * 1. The selected provider is `xiaohuanxiong`,
 * 2. Provider & `showCreditsInMainUi` are enabled, and
 * 3. `creditPosition` matches this slot's seat (`composer` vs `stats`).
 */

import { createElement as h, useEffect, useState } from 'react'
import type { JSX } from 'react'
import {
  XIAOHUANXIONG_PROVIDER,
  type XiaohuanxiongCreditPosition,
} from '../status-paths.ts'
import { ComposerPoints } from './ComposerPoints.tsx'
import type { XiaohuanxiongSettingsKey } from './locales.ts'
import { readScopeObject, type SettingsScopeLike } from './settings-scope.ts'

export interface ModelSelectionProjectionLike {
  lastUsed?: { provider?: unknown } | null
  next?: { provider?: unknown } | null
}

export function selectedProviderOf(
  projection: ModelSelectionProjectionLike | undefined,
): string | undefined {
  const candidate = projection?.next ?? projection?.lastUsed
  const provider = candidate?.provider
  if (typeof provider !== 'string' || provider === '') return undefined
  const VISION_SUFFIX = '-vision'
  return provider.endsWith(VISION_SUFFIX)
    ? provider.slice(0, -VISION_SUFFIX.length)
    : provider
}

export function shouldRenderComposerPoints(params: {
  projection: ModelSelectionProjectionLike | undefined
  settingsScope?: SettingsScopeLike | undefined
  position?: XiaohuanxiongCreditPosition | undefined
}): boolean {
  const provider = selectedProviderOf(params.projection)
  if (provider !== XIAOHUANXIONG_PROVIDER) return false
  const raw = readScopeObject(params.settingsScope)
  if (raw['enabled'] === false) return false
  if (raw['showCreditsInMainUi'] === false) return false
  const desiredPosition: XiaohuanxiongCreditPosition =
    raw['creditPosition'] === 'stats' ? 'stats' : 'composer'
  return desiredPosition === (params.position ?? 'composer')
}

export interface ComposerPointsGateProps {
  t: (key: XiaohuanxiongSettingsKey, params?: Record<string, unknown>) => string
  position?: XiaohuanxiongCreditPosition
  settingsScope?: SettingsScopeLike | undefined
  useProjection?: (key: 'modelSelection') => unknown
}

export function ComposerPointsGate(props: ComposerPointsGateProps): JSX.Element | null {
  const { t, position, settingsScope, useProjection } = props
  const [, setRevision] = useState(0)

  useEffect(() => {
    if (settingsScope === undefined || typeof settingsScope.subscribe !== 'function') {
      return undefined
    }
    return settingsScope.subscribe(() => {
      setRevision(v => v + 1)
    })
  }, [settingsScope])

  const projection =
    useProjection === undefined
      ? undefined
      : (useProjection('modelSelection') as ModelSelectionProjectionLike | undefined)

  if (!shouldRenderComposerPoints({ projection, settingsScope, position })) {
    return null
  }

  return h(ComposerPoints, {
    t,
    provider: XIAOHUANXIONG_PROVIDER,
    position: position ?? 'composer',
    settingsScope,
  })
}
