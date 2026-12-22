/**
 * Composer points pill & anchored account-switcher popover for Xiaohuanxiong.
 *
 * - Renders `小浣熊 · <points>` (or `XHX · <points>`) as a quiet inline button.
 * - Clicking opens an anchored popover that fetches `/points?all=1` on open,
 *   showing every vaulted account & balance, one-click switching via
 *   `POST /accounts?action=select`, manual refresh, and a plain link to
 *   `https://xiaohuanxiong.com` (never automates CAPTCHA-gated check-in).
 */

import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import { createPortal } from 'react-dom'
import {
  withRouteAction,
  XIAOHUANXIONG_ACCOUNTS_PATH,
  XIAOHUANXIONG_POINTS_PATH,
  XIAOHUANXIONG_PROVIDER,
  XIAOHUANXIONG_STATUS_PATH,
  type XiaohuanxiongCreditPosition,
  type XiaohuanxiongPointsBalance,
  type XiaohuanxiongPoolExclusionReason,
  type XiaohuanxiongPoolProbeView,
  type XiaohuanxiongWebPointsSnapshot,
  type XiaohuanxiongWebStatus,
} from '../status-paths.ts'
import type { XiaohuanxiongSettingsKey } from './locales.ts'
import { useAnchoredPosition, useDismissOnOutsidePointer } from './popover.ts'
import { resolveRequestUrl } from './request-url.ts'
import { isScopeWritable, writeSettingField, type SettingsScopeLike } from './settings-scope.ts'
import { injectPluginStyle, XIAOHUANXIONG_COMPOSER_CSS } from './styles.ts'

injectPluginStyle('dsh-connect-xiaohuanxiong/composer-points.css', XIAOHUANXIONG_COMPOSER_CSS)

export const COMPOSER_POINTS_REFRESH_INTERVAL_MS = 300_000
export const COMPOSER_POINTS_FOCUS_THROTTLE_MS = 15_000
export const IAM_EXPIRING_THRESHOLD_MS = 72 * 3600 * 1000
export const XIAOHUANXIONG_WEB_HOME_URL = 'https://xiaohuanxiong.com'

const pointsNumberFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })

export function formatPointsCount(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '—'
  return pointsNumberFormat.format(value)
}

export function formatCountdown(retryAtMs: number | undefined, nowMs = Date.now()): string | undefined {
  if (retryAtMs === undefined || !Number.isFinite(retryAtMs)) return undefined
  const diffMs = retryAtMs - nowMs
  if (diffMs <= 0) return undefined
  const totalSecs = Math.ceil(diffMs / 1000)
  if (totalSecs >= 3600) {
    const hours = Math.floor(totalSecs / 3600)
    const mins = Math.ceil((totalSecs % 3600) / 60)
    return mins > 0 ? `${hours}h${mins}m` : `${hours}h`
  }
  if (totalSecs >= 60) {
    const mins = Math.floor(totalSecs / 60)
    const secs = totalSecs % 60
    return secs > 0 ? `${mins}m${secs}s` : `${mins}m`
  }
  return `${totalSecs}s`
}

function formatClock(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  } catch {
    return new Date(ms).toISOString().slice(11, 16)
  }
}

export interface ComposerPointsProps {
  t: (key: XiaohuanxiongSettingsKey, params?: Record<string, unknown>) => string
  provider?: string
  position?: XiaohuanxiongCreditPosition
  settingsScope?: SettingsScopeLike | undefined
}

interface PopoverAccountRow {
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

export function ComposerPoints(props: ComposerPointsProps): JSX.Element | null {
  const { t, provider, position, settingsScope } = props
  const [status, setStatus] = useState<XiaohuanxiongWebStatus | undefined>(undefined)
  const [pointsSnapshot, setPointsSnapshot] = useState<XiaohuanxiongWebPointsSnapshot | undefined>(
    undefined,
  )
  const [open, setOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [switchingId, setSwitchingId] = useState<string | undefined>(undefined)
  const [enablingPool, setEnablingPool] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | undefined>(undefined)
  const [lastUpdatedMs, setLastUpdatedMs] = useState<number | undefined>(undefined)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const mountedRef = useRef(true)
  const lastStatusFetchMsRef = useRef(0)
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const anchoredPos = useAnchoredPosition({
    open,
    anchorRef: rootRef,
    panelRef,
    side: 'top',
    align: 'end',
    gap: 8,
    margin: 12,
  })
  useDismissOnOutsidePointer(rootRef, open, setOpen, panelRef)

  const fetchStatus = useCallback(async (signal?: AbortSignal): Promise<void> => {
    lastStatusFetchMsRef.current = Date.now()
    try {
      const res = await fetch(resolveRequestUrl(XIAOHUANXIONG_STATUS_PATH), {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
        ...(signal === undefined ? {} : { signal }),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = (await res.json()) as XiaohuanxiongWebStatus
      if (!mountedRef.current || signal?.aborted) return
      setStatus(data)
      setLastUpdatedMs(data.points?.fetchedAtMs ?? Date.now())
      setErrorMsg(undefined)
    } catch {
      if (mountedRef.current && signal?.aborted !== true) {
        setErrorMsg(t('composer.refreshFailed'))
      }
    }
  }, [t])

  const fetchAllPoints = useCallback(async (signal?: AbortSignal): Promise<void> => {
    if (mountedRef.current) {
      setRefreshing(true)
      setErrorMsg(undefined)
    }
    try {
      const res = await fetch(resolveRequestUrl(`${XIAOHUANXIONG_POINTS_PATH}?all=1`), {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
        ...(signal === undefined ? {} : { signal }),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const snap = (await res.json()) as XiaohuanxiongWebPointsSnapshot
      if (!mountedRef.current || signal?.aborted) return
      setPointsSnapshot(snap)
      setLastUpdatedMs(snap.fetchedAtMs || Date.now())
    } catch {
      if (mountedRef.current && signal?.aborted !== true) {
        setErrorMsg(t('composer.refreshFailed'))
      }
    } finally {
      if (mountedRef.current) setRefreshing(false)
    }
  }, [t])

  const hostHidden = status?.features?.showCreditsInMainUi === false
  const hostPositionMismatch =
    position !== undefined &&
    status?.features?.creditPosition !== undefined &&
    status.features.creditPosition !== position

  // Periodic background refresh for the active pill readout
  useEffect(() => {
    if (provider !== XIAOHUANXIONG_PROVIDER || hostHidden || hostPositionMismatch) return undefined
    let cancelled = false
    let timer: ReturnType<typeof setInterval> | undefined
    const controller = new AbortController()
    void fetchStatus(controller.signal).finally(() => {
      if (cancelled) return
      timer = setInterval(() => {
        void fetchStatus(controller.signal)
      }, COMPOSER_POINTS_REFRESH_INTERVAL_MS)
      const handle = timer as unknown as { unref?: () => void }
      handle.unref?.()
    })
    return () => {
      cancelled = true
      if (timer !== undefined) clearInterval(timer)
      controller.abort()
    }
  }, [provider, hostHidden, hostPositionMismatch, fetchStatus])

  // Lightweight focus / visibility refresh (throttled to at most once per 15s)
  useEffect(() => {
    if (provider !== XIAOHUANXIONG_PROVIDER || hostHidden || hostPositionMismatch) return undefined
    if (typeof window === 'undefined' || typeof document === 'undefined') return undefined
    const controller = new AbortController()
    const onFocusOrVisible = (): void => {
      if (document.visibilityState === 'hidden') return
      const now = Date.now()
      if (now - lastStatusFetchMsRef.current < COMPOSER_POINTS_FOCUS_THROTTLE_MS) return
      lastStatusFetchMsRef.current = now
      void fetchStatus(controller.signal)
    }
    window.addEventListener('focus', onFocusOrVisible)
    document.addEventListener('visibilitychange', onFocusOrVisible)
    return () => {
      window.removeEventListener('focus', onFocusOrVisible)
      document.removeEventListener('visibilitychange', onFocusOrVisible)
      controller.abort()
    }
  }, [provider, hostHidden, hostPositionMismatch, fetchStatus])

  // Fetch all vaulted accounts' balances ONLY when the popover opens
  useEffect(() => {
    if (!open || provider !== XIAOHUANXIONG_PROVIDER) return undefined
    const controller = new AbortController()
    void fetchAllPoints(controller.signal)
    return () => {
      controller.abort()
    }
  }, [open, provider, fetchAllPoints])

  // Dismiss on Escape
  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const poolById = new Map((status?.pool?.accounts ?? []).map(m => [m.accountId, m]))
  const rows: readonly PopoverAccountRow[] =
    pointsSnapshot?.accounts !== undefined && pointsSnapshot.accounts.length > 0
      ? pointsSnapshot.accounts
      : (status?.accounts ?? []).map(acc => {
          const member = poolById.get(acc.accountId)
          const probe = member?.probe ?? acc.probe
          const retryAtMs = member?.retryAtMs ?? probe?.retryAtMs
          return {
            accountId: acc.accountId,
            ...(acc.userName === undefined ? {} : { userName: acc.userName }),
            officeIdentity: acc.officeIdentity,
            ...(acc.orgName === undefined ? {} : { orgName: acc.orgName }),
            isActive: acc.isActive,
            ...(acc.points === undefined ? {} : { points: acc.points }),
            ...(probe === undefined ? {} : { probe }),
            ...(member?.eligible === undefined ? {} : { eligible: member.eligible }),
            ...(member?.exclusion === undefined ? {} : { exclusion: member.exclusion }),
            ...(retryAtMs === undefined ? {} : { retryAtMs }),
            ...(acc.expiresAtMs === undefined ? {} : { expiresAtMs: acc.expiresAtMs }),
            isIamToken: acc.isIamToken,
          }
        })

  const hasActiveCooldown = rows.some(r => {
    const retry = r.retryAtMs ?? r.probe?.retryAtMs
    return retry !== undefined && retry > nowMs
  })

  // Lightweight 1s countdown tick ONLY while a cooldown is active or popover is open
  useEffect(() => {
    if (!open && !hasActiveCooldown) return undefined
    setNowMs(Date.now())
    const timer = setInterval(() => {
      setNowMs(Date.now())
    }, 1000)
    const handle = timer as unknown as { unref?: () => void }
    handle.unref?.()
    return () => {
      clearInterval(timer)
    }
  }, [open, hasActiveCooldown])

  if (provider !== XIAOHUANXIONG_PROVIDER) return null
  if (hostHidden || hostPositionMismatch) return null

  const activePoints = pointsSnapshot?.points ?? status?.points
  const activeAccountId =
    pointsSnapshot?.activeAccountId ??
    status?.activeAccountId ??
    rows.find(r => r.isActive)?.accountId
  const activeRow = rows.find(r => r.accountId === activeAccountId || r.isActive)
  const activeRetryAtMs = activeRow?.retryAtMs ?? activeRow?.probe?.retryAtMs
  const activeCooldownText = formatCountdown(activeRetryAtMs, nowMs)
  const activeIsRateLimited =
    activeCooldownText !== undefined &&
    (activeRow?.exclusion === 'rate-limited' ||
      activeRow?.probe?.outcome === 'rate-limited' ||
      activeRetryAtMs !== undefined)
  const activeExpiresAtMs = activeRow?.expiresAtMs ?? status?.account.expiresAtMs
  const activeIsIam = activeRow?.isIamToken ?? status?.account.isIamToken ?? false
  const activeIamExpiring =
    activeIsIam &&
    activeExpiresAtMs !== undefined &&
    activeExpiresAtMs - nowMs <= IAM_EXPIRING_THRESHOLD_MS

  const accountMode = pointsSnapshot?.accountMode ?? status?.pool?.mode
  const healthyFallbackRow = rows.find(r => {
    if (r.accountId === activeAccountId || r.isActive) return false
    const retry = r.retryAtMs ?? r.probe?.retryAtMs
    if (retry !== undefined && retry > nowMs) return false
    return r.eligible !== false
  })
  const canQuickSwitch =
    accountMode === 'manual' && activeIsRateLimited && healthyFallbackRow !== undefined
  const scopeWritable = isScopeWritable(settingsScope)

  const pillText = activeIsRateLimited && activeCooldownText !== undefined
    ? `${t('composer.pillLabel')} · ${t('composer.rateLimitedPill', { time: activeCooldownText })}`
    : `${t('composer.pillLabel')} · ${formatPointsCount(activePoints?.availablePoints)}`
  const pillTitle =
    activePoints === undefined
      ? t('composer.panelTitle')
      : `${t('points.available')}: ${formatPointsCount(activePoints.availablePoints)} · ${t('points.daily')}: ${formatPointsCount(activePoints.dailyPoints)} · ${t('points.reward')}: ${formatPointsCount(activePoints.rewardPoints)}`

  const handleSelectAccount = async (accountId: string): Promise<void> => {
    if (switchingId !== undefined || enablingPool || accountId === activeAccountId) return
    setSwitchingId(accountId)
    setErrorMsg(undefined)
    try {
      const res = await fetch(
        resolveRequestUrl(withRouteAction(XIAOHUANXIONG_ACCOUNTS_PATH, 'select')),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ accountId }),
        },
      )
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        error?: string
        status?: XiaohuanxiongWebStatus
      }
      if (!res.ok || body.ok === false) {
        throw new Error(body.error ?? `HTTP ${res.status}`)
      }
      if (!mountedRef.current) return
      if (body.status !== undefined) {
        setStatus(body.status)
      } else {
        await fetchStatus()
      }
      await fetchAllPoints()
    } catch {
      if (mountedRef.current) setErrorMsg(t('composer.switchFailed'))
    } finally {
      if (mountedRef.current) setSwitchingId(undefined)
    }
  }

  const handleEnablePool = async (): Promise<void> => {
    if (enablingPool || switchingId !== undefined || !scopeWritable) return
    setEnablingPool(true)
    setErrorMsg(undefined)
    try {
      await writeSettingField(settingsScope, 'accountMode', 'pool')
      await Promise.all([fetchStatus(), fetchAllPoints()])
    } catch {
      if (mountedRef.current) setErrorMsg(t('composer.switchFailed'))
    } finally {
      if (mountedRef.current) setEnablingPool(false)
    }
  }

  const handleManualRefresh = async (): Promise<void> => {
    if (refreshing || switchingId !== undefined || enablingPool) return
    await Promise.all([fetchStatus(), fetchAllPoints()])
  }

  const popoverNode =
    open && typeof document !== 'undefined'
      ? createPortal(
          h(
            'div',
            {
              ref: panelRef,
              className: 'dsm-xhx-composer-panel',
              style: anchoredPos ?? { visibility: 'hidden', left: 0, top: 0 },
              role: 'dialog',
              'aria-label': t('composer.panelTitle'),
            },
            h(
              'div',
              { className: 'dsm-xhx-composer-panel-head' },
              h('span', { className: 'dsm-xhx-composer-panel-title' }, t('composer.panelTitle')),
              h(
                'span',
                { className: 'dsm-xhx-composer-panel-actions' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsm-xhx-composer-panel-btn',
                    disabled: refreshing || switchingId !== undefined || enablingPool,
                    onClick: () => void handleManualRefresh(),
                  },
                  refreshing ? t('composer.refreshing') : t('composer.refresh'),
                ),
              ),
            ),
            canQuickSwitch && activeCooldownText !== undefined
              ? h(
                  'div',
                  { className: 'dsm-xhx-composer-warn-box' },
                  h(
                    'div',
                    { style: { fontSize: '11px', fontWeight: 600, color: 'var(--dsw-alias-state-warn-primary, #d97706)' } },
                    t('composer.rateLimitedPill', { time: activeCooldownText }),
                  ),
                  h(
                    'div',
                    { className: 'dsm-xhx-composer-quick-actions' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsm-xhx-composer-btn-primary',
                        disabled: switchingId !== undefined || enablingPool,
                        onClick: () => void handleSelectAccount(healthyFallbackRow.accountId),
                      },
                      `${t('composer.switchToHealthy')} (${healthyFallbackRow.userName || healthyFallbackRow.accountId})`,
                    ),
                    scopeWritable
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: 'dsm-xhx-composer-panel-btn',
                            disabled: switchingId !== undefined || enablingPool,
                            onClick: () => void handleEnablePool(),
                          },
                          t('composer.enablePool'),
                        )
                      : null,
                  ),
                )
              : null,
            status !== undefined && !status.account.signedIn && rows.length === 0
              ? h('p', { className: 'dsm-xhx-composer-empty' }, t('composer.signedOut'))
              : rows.length === 0
                ? h('p', { className: 'dsm-xhx-composer-empty' }, t('composer.noAccounts'))
                : h(
                    'table',
                    { className: 'dsm-xhx-composer-table' },
                    h(
                      'thead',
                      null,
                      h(
                        'tr',
                        null,
                        h('th', { scope: 'col' }, t('composer.account')),
                        h('th', { scope: 'col', className: 'dsm-xhx-composer-num' }, t('composer.points')),
                      ),
                    ),
                    h(
                      'tbody',
                      null,
                      ...rows.map(row => {
                        const isActive = row.accountId === activeAccountId || row.isActive
                        const displayName = row.userName || row.accountId
                        const workspace =
                          row.orgName ||
                          (row.officeIdentity === 'personal'
                            ? t('accounts.personal')
                            : row.officeIdentity)
                        const pts =
                          row.points ?? (isActive ? activePoints : undefined)
                        const rowRetryAtMs = row.retryAtMs ?? row.probe?.retryAtMs
                        const rowCooldown = formatCountdown(rowRetryAtMs, nowMs)
                        const rowIamExpiring =
                          row.isIamToken === true &&
                          row.expiresAtMs !== undefined &&
                          row.expiresAtMs - nowMs <= IAM_EXPIRING_THRESHOLD_MS
                        const isFatal =
                          row.exclusion === 'auth-failed' ||
                          row.exclusion === 'out-of-credit' ||
                          row.exclusion === 'expired-iam' ||
                          row.probe?.outcome === 'auth-failed' ||
                          row.probe?.outcome === 'out-of-credit'
                        const isWarn =
                          rowCooldown !== undefined ||
                          row.exclusion !== undefined ||
                          (row.probe !== undefined && row.probe.outcome !== 'ok')
                        const dotClass = isFatal
                          ? 'dsm-xhx-composer-dot dsm-xhx-composer-dot-err'
                          : isWarn
                            ? 'dsm-xhx-composer-dot dsm-xhx-composer-dot-warn'
                            : isActive
                              ? 'dsm-xhx-composer-dot dsm-xhx-composer-dot-active'
                              : 'dsm-xhx-composer-dot'
                        const healthLabel = row.exclusion !== undefined
                          ? t(`pool.exclusion.${row.exclusion}` as XiaohuanxiongSettingsKey)
                          : row.probe !== undefined && row.probe.outcome !== 'ok'
                            ? t(`pool.outcome.${row.probe.outcome}` as XiaohuanxiongSettingsKey)
                            : undefined
                        const titleHint =
                          pts === undefined
                            ? displayName
                            : `${displayName} · ${t('points.daily')}: ${formatPointsCount(pts.dailyPoints)}, ${t('points.reward')}: ${formatPointsCount(pts.rewardPoints)}`
                        return h(
                          'tr',
                          {
                            key: row.accountId,
                            className: isActive ? 'dsm-xhx-composer-row-active' : undefined,
                            title: titleHint,
                          },
                          h(
                            'th',
                            { scope: 'row' },
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'dsm-xhx-composer-switch',
                                disabled: isActive || switchingId !== undefined || enablingPool,
                                onClick: () => void handleSelectAccount(row.accountId),
                              },
                              h('span', {
                                className: dotClass,
                                'aria-hidden': true,
                              }),
                              h(
                                'span',
                                { className: 'dsm-xhx-composer-who' },
                                h('span', { className: 'dsm-xhx-composer-name' }, displayName),
                                h(
                                  'span',
                                  { className: 'dsm-xhx-composer-sub' },
                                  isActive
                                    ? h(
                                        'span',
                                        { className: 'dsm-xhx-composer-active-tag' },
                                        `${t('composer.current')} · `,
                                      )
                                    : null,
                                  workspace,
                                ),
                                healthLabel !== undefined || rowCooldown !== undefined || rowIamExpiring
                                  ? h(
                                      'span',
                                      { className: 'dsm-xhx-composer-health-row' },
                                      healthLabel !== undefined || rowCooldown !== undefined
                                        ? h(
                                            'span',
                                            {
                                              className: `dsm-xhx-composer-health ${isFatal ? 'dsm-xhx-composer-health-err' : 'dsm-xhx-composer-health-warn'}`,
                                            },
                                            [healthLabel, rowCooldown !== undefined ? `⏳ ${rowCooldown}` : undefined]
                                              .filter(Boolean)
                                              .join(' '),
                                          )
                                        : null,
                                      rowIamExpiring
                                        ? h(
                                            'span',
                                            {
                                              className: 'dsm-xhx-composer-health dsm-xhx-composer-health-warn',
                                              title: t('accounts.iamExpiringHint'),
                                            },
                                            t('composer.tokenExpiring'),
                                          )
                                        : null,
                                    )
                                  : null,
                              ),
                            ),
                          ),
                          h(
                            'td',
                            { className: 'dsm-xhx-composer-num' },
                            formatPointsCount(pts?.availablePoints),
                            pts !== undefined
                              ? h(
                                  'span',
                                  { className: 'dsm-xhx-composer-pts-sub' },
                                  `${t('points.daily')} ${formatPointsCount(pts.dailyPoints)} · ${t('points.reward')} ${formatPointsCount(pts.rewardPoints)}`,
                                )
                              : null,
                          ),
                        )
                      }),
                    ),
                  ),
            errorMsg !== undefined
              ? h('p', { className: 'dsm-xhx-composer-error', role: 'status' }, errorMsg)
              : null,
            h(
              'div',
              { className: 'dsm-xhx-composer-foot' },
              h(
                'span',
                null,
                `${t('composer.lastRefresh')} ${lastUpdatedMs === undefined ? '—' : formatClock(lastUpdatedMs)}`,
              ),
              h(
                'a',
                {
                  href: XIAOHUANXIONG_WEB_HOME_URL,
                  target: '_blank',
                  rel: 'noreferrer',
                  style:
                    activePoints?.dailyPoints === 0
                      ? { fontWeight: 600, color: 'var(--dsw-alias-state-warn-primary, #d97706)' }
                      : undefined,
                },
                activePoints?.dailyPoints === 0
                  ? `${t('points.dailyClaimable')} · ${t('composer.openWeb')}`
                  : t('composer.openWeb'),
              ),
            ),
          ),
          document.body,
        )
      : null

  return h(
    'span',
    { ref: rootRef, className: 'dsm-xhx-composer-points' },
    h(
      'button',
      {
        type: 'button',
        className: activeIsRateLimited
          ? 'dsm-xhx-composer-trigger dsm-xhx-composer-trigger-warn'
          : 'dsm-xhx-composer-trigger',
        title: activeIamExpiring ? `${pillTitle} · ${t('accounts.iamExpiringHint')}` : pillTitle,
        'aria-haspopup': 'dialog',
        'aria-expanded': open,
        onClick: () => setOpen(prev => !prev),
      },
      pillText,
      activeIamExpiring
        ? h('span', { className: 'dsm-xhx-composer-trigger-expiring' }, t('composer.tokenExpiring'))
        : null,
    ),
    popoverNode,
  )
}
