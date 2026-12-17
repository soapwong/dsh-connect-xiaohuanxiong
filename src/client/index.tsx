/**
 * Browser client entry for `dsh-connect-xiaohuanxiong`:
 * - Registers bilingual (`zh`, `en`) copy under `settings.xiaohuanxiong`
 * - Binds `configForms.whileServed(XIAOHUANXIONG_SETTINGS_NAMESPACE_CANDIDATES, ...)`
 *   when present and falls back cleanly to read-only status rendering
 * - Registers Settings panel tab (`settings.section`) and navigation glyph (`settings.section.icon`)
 * - Registers model-picker label (`conversation.input.model.label`) via hybrid
 *   `keyed`/`single` seat detection (`XIAOHUANXIONG_MODEL_LABEL_PRIORITY = -109`)
 * - Registers composer points gate on `conversation.input.right` (`composer`) and
 *   `conversation.composer.dock` (`stats`)
 * - Registers per-turn points footer on `conversation.chat.assistant-actions`
 * - Deliberately never claims/replaces `shell.quota-notice`
 * - Entire `apply(ctx)` body is wrapped in `try/catch` so UI slot changes never affect host LLM calls
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import { createElement as h } from 'react'
import {
  XIAOHUANXIONG_SETTINGS_NAMESPACE_CANDIDATES,
  XIAOHUANXIONG_SETTINGS_NS,
  XIAOHUANXIONG_SETTINGS_SECTION_ID,
  XIAOHUANXIONG_SETTINGS_SECTION_ORDER,
} from '../status-paths.ts'
import { ComposerPointsGate, type ComposerPointsGateProps } from './ComposerPointsGate.tsx'
import { PluginIcon } from './icon.ts'
import { en, zh, type XiaohuanxiongSettingsKey } from './locales.ts'
import { declaredSlotKind, modelLabelSeats, registerModelLabelSeats } from './model-label-seat.ts'
import type { SettingsScopeLike } from './settings-scope.ts'
import {
  XiaohuanxiongCard,
  type XiaohuanxiongCardInjected,
} from './XiaohuanxiongCard.tsx'
import {
  XIAOHUANXIONG_MODEL_LABEL_PRIORITY,
  XIAOHUANXIONG_PROVIDER_IDS,
  XiaohuanxiongModelLabel,
} from './XiaohuanxiongModelLabel.tsx'
import { XiaohuanxiongTurnPoints } from './XiaohuanxiongTurnPoints.tsx'

export type XiaohuanxiongClientContext = Context & {
  slots: Context['slots']
  locale: Context['locale']
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'settings.xiaohuanxiong': XiaohuanxiongSettingsKey
  }
}

export const name = 'dsh-connect-xiaohuanxiong-client'
export const inject = ['slots', 'locale']

export function apply(ctx: XiaohuanxiongClientContext): void {
  try {
    const namespace = 'settings.xiaohuanxiong'
    ctx.effect(
      () => ctx.locale.register(namespace, { zh, en }),
      'dsh-connect-xiaohuanxiong: settings copy',
    )
    const t = ctx.locale.bind(namespace) as XiaohuanxiongCardInjected['t']

    const softGet = (service: string): unknown =>
      (ctx as unknown as { get(name: string): unknown }).get(service)

    let settingsScope: SettingsScopeLike | undefined
    const forms = softGet('configForms') as
      | {
          get(ns: string): SettingsScopeLike
          whileServed?: (
            namespaces: readonly string[],
            register: (served: ReadonlySet<string>) => () => void,
          ) => () => void
        }
      | undefined

    let liveDisposers: Array<() => void> = []

    const clearLiveDisposers = (): void => {
      for (const dispose of liveDisposers) {
        try {
          dispose()
        } catch {
          // already disposed
        }
      }
      liveDisposers = []
    }

    const registerSettingsSection = (): (() => void) | undefined => {
      try {
        return ctx.slots.inject('settings.section' as never, () => {
          const disposers: Array<() => void> = []
          const injected = (): XiaohuanxiongCardInjected & { surface: 'settings' } =>
            settingsScope === undefined
              ? { t, surface: 'settings' as const }
              : { t, settingsScope, surface: 'settings' as const }

          disposers.push(
            (
              ctx.slots as unknown as {
                register(
                  options: {
                    name: string
                    id: string
                    order: number
                    label: () => string
                    locale: string
                    inject: () => XiaohuanxiongCardInjected & { surface: 'settings' }
                  },
                  component: unknown,
                ): () => void
              }
            ).register(
              {
                name: 'settings.section',
                id: XIAOHUANXIONG_SETTINGS_SECTION_ID,
                order: XIAOHUANXIONG_SETTINGS_SECTION_ORDER,
                label: () => t('nav.panel'),
                locale: namespace,
                inject: injected,
              },
              XiaohuanxiongCard,
            ),
          )

          try {
            const iconInject = ctx.slots.inject('settings.section.icon' as never, () => {
              const iconDisposer = (
                ctx.slots as unknown as {
                  register(
                    options: { name: string; id: string; locale: string },
                    component: unknown,
                  ): () => void
                }
              ).register(
                {
                  name: 'settings.section.icon',
                  id: XIAOHUANXIONG_SETTINGS_SECTION_ID,
                  locale: namespace,
                },
                (iconProps: { size?: number; active?: boolean } | undefined) => {
                  const edge = typeof iconProps?.size === 'number' ? iconProps.size : 16
                  return h(PluginIcon, {
                    size: edge,
                    className: 'dsm-xiaohuanxiong-nav-icon',
                    style: {
                      borderRadius: '4px',
                      opacity: iconProps?.active === false ? 0.75 : 1,
                    },
                  })
                },
              )
              disposers.push(iconDisposer)
              return iconDisposer
            })
            if (typeof iconInject === 'function') disposers.push(iconInject)
          } catch (error: unknown) {
            console.error(
              '[dsh-connect-xiaohuanxiong] settings nav icon failed to register (page unaffected):',
              error,
            )
          }

          return () => {
            for (const dispose of disposers) {
              try {
                dispose()
              } catch {
                // already disposed
              }
            }
          }
        })
      } catch (error: unknown) {
        console.error(
          '[dsh-connect-xiaohuanxiong] settings section failed to register (host provider unaffected):',
          error,
        )
        return undefined
      }
    }

    const registerModelLabel = (): (() => void) | undefined => {
      try {
        return ctx.slots.inject('conversation.input.model.label' as never, () => {
          const kind = declaredSlotKind(ctx.slots, 'conversation.input.model.label')
          const seats = modelLabelSeats({
            name: 'conversation.input.model.label',
            kind,
            providerIds: XIAOHUANXIONG_PROVIDER_IDS,
            priority: XIAOHUANXIONG_MODEL_LABEL_PRIORITY,
          })
          if (seats.length === 0) return () => {}
          const registry = ctx.slots as unknown as {
            register(
              options: { name: string; priority: number; key?: string },
              component: unknown,
            ): () => void
          }
          try {
            return registerModelLabelSeats(seats, seat =>
              registry.register(seat, XiaohuanxiongModelLabel),
            )
          } catch (error: unknown) {
            console.error(
              '[dsh-connect-xiaohuanxiong] model label slot failed to register (host provider unaffected):',
              error,
            )
            return () => {}
          }
        })
      } catch (error: unknown) {
        console.error(
          '[dsh-connect-xiaohuanxiong] model label slot injection failed (host provider unaffected):',
          error,
        )
        return undefined
      }
    }

    const registerComposerPoints = (): (() => void) | undefined => {
      try {
        return ctx.slots.inject('conversation.input.right' as never, () =>
          (
            ctx.slots as unknown as {
              register(
                options: {
                  name: string
                  id: string
                  order: number
                  locale: string
                  inject: () => ComposerPointsGateProps
                },
                component: unknown,
              ): () => void
            }
          ).register(
            {
              name: 'conversation.input.right',
              id: 'dsh-connect-xiaohuanxiong-composer-points',
              order: 5,
              locale: namespace,
              inject: () => ({
                t,
                position: 'composer' as const,
                ...(settingsScope === undefined ? {} : { settingsScope }),
              }),
            },
            ComposerPointsGate,
          ),
        )
      } catch (error: unknown) {
        console.error(
          '[dsh-connect-xiaohuanxiong] composer points slot failed to register (host provider unaffected):',
          error,
        )
        return undefined
      }
    }

    const registerStatsPoints = (): (() => void) | undefined => {
      try {
        return ctx.slots.inject('conversation.composer.dock' as never, () =>
          (
            ctx.slots as unknown as {
              register(
                options: {
                  name: string
                  id: string
                  order: number
                  locale: string
                  inject: () => ComposerPointsGateProps
                },
                component: unknown,
              ): () => void
            }
          ).register(
            {
              name: 'conversation.composer.dock',
              id: 'dsh-connect-xiaohuanxiong-stats-points',
              order: 12,
              locale: namespace,
              inject: () => ({
                t,
                position: 'stats' as const,
                ...(settingsScope === undefined ? {} : { settingsScope }),
              }),
            },
            ComposerPointsGate,
          ),
        )
      } catch (error: unknown) {
        console.error(
          '[dsh-connect-xiaohuanxiong] composer dock points slot failed to register (host provider unaffected):',
          error,
        )
        return undefined
      }
    }

    const registerTurnPoints = (): (() => void) | undefined => {
      try {
        return ctx.slots.inject('conversation.chat.assistant-actions' as never, () =>
          (
            ctx.slots as unknown as {
              register(
                options: {
                  name: string
                  id: string
                  order: number
                  locale: string
                  inject: () => {
                    t: XiaohuanxiongCardInjected['t']
                    settingsScope?: SettingsScopeLike
                  }
                },
                component: unknown,
              ): () => void
            }
          ).register(
            {
              name: 'conversation.chat.assistant-actions',
              id: 'dsh-connect-xiaohuanxiong-turn-points',
              order: 36,
              locale: namespace,
              inject: () => ({
                t,
                ...(settingsScope === undefined ? {} : { settingsScope }),
              }),
            },
            XiaohuanxiongTurnPoints,
          ),
        )
      } catch (error: unknown) {
        console.error(
          '[dsh-connect-xiaohuanxiong] turn points slot failed to register (host provider unaffected):',
          error,
        )
        return undefined
      }
    }

    const rebindSlots = (): void => {
      clearLiveDisposers()
      const candidates = [
        registerSettingsSection(),
        registerModelLabel(),
        registerComposerPoints(),
        registerStatsPoints(),
        registerTurnPoints(),
      ]
      liveDisposers = candidates.filter(
        (disposer): disposer is () => void => typeof disposer === 'function',
      )
    }

    ctx.effect(() => () => clearLiveDisposers(), 'dsh-connect-xiaohuanxiong: dispose slots')

    if (forms === undefined || typeof forms.whileServed !== 'function') {
      settingsScope = forms?.get(XIAOHUANXIONG_SETTINGS_NS)
      rebindSlots()
      return
    }

    ctx.effect(
      () =>
        forms.whileServed!(XIAOHUANXIONG_SETTINGS_NAMESPACE_CANDIDATES, served => {
          const ns =
            XIAOHUANXIONG_SETTINGS_NAMESPACE_CANDIDATES.find(candidate => served.has(candidate)) ??
            [...served].find(entry => /xiaohuanxiong/iu.test(entry))
          settingsScope = ns === undefined ? undefined : forms.get(ns)
          rebindSlots()
          return () => clearLiveDisposers()
        }),
      'dsh-connect-xiaohuanxiong: settings namespace binding',
    )

    rebindSlots()
  } catch (error: unknown) {
    console.error(
      '[dsh-connect-xiaohuanxiong] client card failed to load (host provider unaffected):',
      error,
    )
  }
}
