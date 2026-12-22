/**
 * Multi-account pool & auto-failover settings section.
 *
 * Controls:
 * - Routing mode (`manual` vs `pool`) -> `accountMode`
 * - Member inclusion checkboxes -> `poolExcludedAccountIds`
 * - Points safety floor -> `poolCreditFloor`
 * - Probe model selector (auto free model vs explicit model) -> `poolTargetModelId`
 * - Batch test (`POST /pool?action=test-all`) — honestly disabled if no free
 *   model exists and no explicit model is selected (never silently bills paid models)
 * - Reset probe history (`POST /pool?action=reset-probes`)
 */

import { createElement as h, useEffect, useRef, useState } from 'react'
import type { CSSProperties, JSX } from 'react'
import {
  withRouteAction,
  XIAOHUANXIONG_POOL_PATH,
  type XiaohuanxiongAccountMode,
  type XiaohuanxiongPoolExclusionReason,
  type XiaohuanxiongPoolProbeView,
  type XiaohuanxiongPoolStrategy,
  type XiaohuanxiongWebModel,
  type XiaohuanxiongWebPool,
  type XiaohuanxiongWebStatus,
} from '../status-paths.ts'
import { formatCountdown, formatPointsCount } from './ComposerPoints.tsx'
import type { XiaohuanxiongSettingsKey } from './locales.ts'
import { resolveRequestUrl } from './request-url.ts'
import { isScopeWritable, writeSettingField, type SettingsScopeLike } from './settings-scope.ts'
import { formatMultiplier, resolveLiveModelBilling } from './XiaohuanxiongModelLabel.tsx'

export interface AccountPoolSectionProps {
  t: (key: XiaohuanxiongSettingsKey, params?: Record<string, unknown>) => string
  pool: XiaohuanxiongWebPool
  models: readonly XiaohuanxiongWebModel[]
  settingsScope?: SettingsScopeLike | undefined
  busy?: boolean
  onStatusUpdate: (next?: XiaohuanxiongWebStatus) => Promise<void> | void
}

const STYLES: Readonly<Record<string, CSSProperties>> = {
  card: {
    border: '1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.25))',
    borderRadius: '10px',
    padding: '14px 16px',
    background: 'var(--dsw-alias-bg-layer-2, rgba(15, 23, 42, 0.03))',
  },
  headerRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '10px',
    flexWrap: 'wrap',
    marginBottom: '10px',
  },
  controlRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    flexWrap: 'wrap',
    marginBottom: '10px',
    fontSize: '12px',
  },
  select: {
    padding: '5px 8px',
    borderRadius: '7px',
    border: '1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.35))',
    background: 'transparent',
    color: 'inherit',
    fontSize: '12px',
  },
  numberInput: {
    width: '92px',
    padding: '5px 8px',
    borderRadius: '7px',
    border: '1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.35))',
    background: 'transparent',
    color: 'inherit',
    fontSize: '12px',
    fontVariantNumeric: 'tabular-nums',
  },
  btnPrimary: {
    padding: '6px 12px',
    borderRadius: '7px',
    border: '1px solid rgba(234, 134, 63, 0.55)',
    background: 'rgba(234, 134, 63, 0.16)',
    color: 'inherit',
    fontWeight: 600,
    fontSize: '12px',
    cursor: 'pointer',
  },
  btnSecondary: {
    padding: '6px 12px',
    borderRadius: '7px',
    border: '1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.35))',
    background: 'transparent',
    color: 'inherit',
    fontSize: '12px',
    cursor: 'pointer',
  },
  warnBanner: {
    padding: '7px 10px',
    borderRadius: '7px',
    fontSize: '12px',
    marginBottom: '10px',
    background: 'rgba(245, 158, 11, 0.14)',
    color: 'var(--dsw-alias-state-warn-primary, #d97706)',
  },
  table: {
    width: '100%',
    borderCollapse: 'collapse',
    fontSize: '12px',
  },
  th: {
    textAlign: 'left',
    padding: '6px 8px',
    borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.25))',
    opacity: 0.78,
    fontWeight: 600,
  },
  td: {
    padding: '7px 8px',
    borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(148, 163, 184, 0.14))',
    verticalAlign: 'middle',
  },
  badgeOk: {
    display: 'inline-flex',
    alignItems: 'center',
    padding: '2px 7px',
    borderRadius: '999px',
    fontSize: '11px',
    fontWeight: 600,
    background: 'rgba(16, 185, 129, 0.16)',
    color: 'var(--dsw-alias-state-success-primary, #10b981)',
  },
  badgeWarn: {
    display: 'inline-flex',
    alignItems: 'center',
    padding: '2px 7px',
    borderRadius: '999px',
    fontSize: '11px',
    fontWeight: 600,
    background: 'rgba(245, 158, 11, 0.16)',
    color: 'var(--dsw-alias-state-warn-primary, #d97706)',
  },
  badgeErr: {
    display: 'inline-flex',
    alignItems: 'center',
    padding: '2px 7px',
    borderRadius: '999px',
    fontSize: '11px',
    fontWeight: 600,
    background: 'rgba(239, 68, 68, 0.16)',
    color: 'var(--dsw-alias-state-error-primary, #ef4444)',
  },
  badgeInfo: {
    display: 'inline-flex',
    alignItems: 'center',
    padding: '2px 7px',
    borderRadius: '999px',
    fontSize: '11px',
    fontWeight: 500,
    background: 'rgba(59, 130, 246, 0.14)',
    color: 'var(--dsw-alias-state-business-primary, #3b82f6)',
  },
}

function exclusionLabel(
  t: AccountPoolSectionProps['t'],
  reason: XiaohuanxiongPoolExclusionReason,
): string {
  const key = `pool.exclusion.${reason}` as XiaohuanxiongSettingsKey
  return t(key)
}

function probeSummaryText(
  t: AccountPoolSectionProps['t'],
  probe: XiaohuanxiongPoolProbeView | undefined,
  retryAtMs: number | undefined,
  nowMs: number,
): string {
  if (probe === undefined) return t('pool.untested')
  const outcomeKey = `pool.outcome.${probe.outcome}` as XiaohuanxiongSettingsKey
  const outcomeText =
    probe.outcome === 'rate-limited' &&
    probe.consecutiveRateLimits !== undefined &&
    probe.consecutiveRateLimits > 1
      ? `${t(outcomeKey)} ×${probe.consecutiveRateLimits}`
      : t(outcomeKey)
  const parts: string[] = [outcomeText]
  if (probe.latencyMs !== undefined && Number.isFinite(probe.latencyMs)) {
    parts.push(`${Math.round(probe.latencyMs)}ms`)
  }
  if (probe.tps !== undefined && Number.isFinite(probe.tps) && probe.tps > 0) {
    parts.push(`${probe.tps.toFixed(1)} tok/s`)
  }
  const cooldown = formatCountdown(retryAtMs ?? probe.retryAtMs, nowMs)
  if (cooldown !== undefined) {
    parts.push(`⏳ ${cooldown}`)
  }
  return parts.join(' · ')
}

export function AccountPoolSection(props: AccountPoolSectionProps): JSX.Element {
  const { t, pool, models, settingsScope, busy = false, onStatusUpdate } = props
  const writable = isScopeWritable(settingsScope)
  const [floorDraft, setFloorDraft] = useState<string>(() => String(pool.creditFloor ?? 0))
  const [selectedProbeModel, setSelectedProbeModel] = useState<string>(
    () => pool.targetModelId ?? '',
  )
  const [testing, setTesting] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [probingId, setProbingId] = useState<string | undefined>(undefined)
  const [clearingId, setClearingId] = useState<string | undefined>(undefined)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setFloorDraft(String(pool.creditFloor ?? 0))
  }, [pool.creditFloor])

  useEffect(() => {
    setSelectedProbeModel(pool.targetModelId ?? '')
  }, [pool.targetModelId])

  const hasAnyActiveCooldown =
    (pool.earliestRetryAtMs !== undefined && pool.earliestRetryAtMs > nowMs) ||
    pool.accounts.some(m => {
      const retry = m.retryAtMs ?? m.probe?.retryAtMs
      return retry !== undefined && retry > nowMs
    })

  useEffect(() => {
    if (!hasAnyActiveCooldown) return undefined
    setNowMs(Date.now())
    const timer = setInterval(() => {
      setNowMs(Date.now())
    }, 1000)
    const handle = timer as unknown as { unref?: () => void }
    handle.unref?.()
    return () => {
      clearInterval(timer)
    }
  }, [hasAnyActiveCooldown])

  const inPoolMembers = pool.accounts.filter(m => m.inPool)
  const eligibleCount = inPoolMembers.filter(m => m.eligible).length
  const computedEarliestRetryAtMs =
    pool.earliestRetryAtMs ??
    inPoolMembers
      .map(m => m.retryAtMs ?? m.probe?.retryAtMs)
      .filter((v): v is number => v !== undefined && v > nowMs)
      .sort((a, b) => a - b)[0]
  const earliestRetryText = formatCountdown(computedEarliestRetryAtMs, nowMs)
  const allCooling = inPoolMembers.length > 0 && eligibleCount === 0 && earliestRetryText !== undefined

  const hasExplicitModel = selectedProbeModel.trim() !== ''
  const hasAutoFreeModel =
    pool.resolvedProbeModelId !== undefined &&
    pool.resolvedProbeModelId !== '' &&
    pool.probeModelIsFree === true
  const canRunBatchTest = hasExplicitModel || hasAutoFreeModel

  const strategy: XiaohuanxiongPoolStrategy = pool.strategy ?? 'daily-first'

  const handleModeChange = async (mode: XiaohuanxiongAccountMode): Promise<void> => {
    if (!writable) return
    setNotice(null)
    await writeSettingField(settingsScope, 'accountMode', mode)
    await onStatusUpdate()
  }

  const handleStrategyChange = async (next: XiaohuanxiongPoolStrategy): Promise<void> => {
    if (!writable) return
    setNotice(null)
    await writeSettingField(settingsScope, 'poolStrategy', next)
    await onStatusUpdate()
  }

  const handleFloorCommit = async (): Promise<void> => {
    if (!writable) return
    const parsed = Number(floorDraft)
    const clean = Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0
    setFloorDraft(String(clean))
    if (clean === pool.creditFloor) return
    await writeSettingField(settingsScope, 'poolCreditFloor', clean)
    await onStatusUpdate()
  }

  const handleProbeModelChange = async (value: string): Promise<void> => {
    setSelectedProbeModel(value)
    setNotice(null)
    if (writable) {
      await writeSettingField(settingsScope, 'poolTargetModelId', value)
      await onStatusUpdate()
    }
  }

  const handleToggleMember = async (accountId: string, nextInPool: boolean): Promise<void> => {
    if (!writable) return
    const currentExcluded = new Set(
      pool.accounts.filter(a => !a.inPool).map(a => a.accountId),
    )
    if (nextInPool) {
      currentExcluded.delete(accountId)
    } else {
      currentExcluded.add(accountId)
    }
    await writeSettingField(settingsScope, 'poolExcludedAccountIds', [...currentExcluded])
    await onStatusUpdate()
  }

  const handleTestAll = async (): Promise<void> => {
    if (testing || busy || !canRunBatchTest) return
    setTesting(true)
    setNotice(null)
    try {
      const payload = hasExplicitModel ? { model: selectedProbeModel.trim() } : {}
      const res = await fetch(
        resolveRequestUrl(withRouteAction(XIAOHUANXIONG_POOL_PATH, 'test-all')),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(payload),
        },
      )
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        modelId?: string
        results?: readonly { accountId: string; probe: XiaohuanxiongPoolProbeView }[]
        error?: string
        status?: XiaohuanxiongWebStatus
      }
      if (!mountedRef.current) return
      if (!res.ok || body.ok === false) {
        throw new Error(body.error ?? `HTTP ${res.status}`)
      }
      const total = body.results?.length ?? pool.accounts.length
      const okCount = body.results?.filter(r => r.probe.outcome === 'ok').length ?? 0
      setNotice({
        tone: 'ok',
        text: `${t('pool.testAll')}: ${okCount}/${total} OK (${body.modelId ?? selectedProbeModel})`,
      })
      await onStatusUpdate(body.status)
    } catch (err: unknown) {
      if (mountedRef.current) {
        setNotice({
          tone: 'err',
          text: err instanceof Error ? err.message : String(err),
        })
      }
    } finally {
      if (mountedRef.current) setTesting(false)
    }
  }

  const handleResetProbes = async (): Promise<void> => {
    if (resetting || testing || busy) return
    setResetting(true)
    setNotice(null)
    try {
      const res = await fetch(
        resolveRequestUrl(withRouteAction(XIAOHUANXIONG_POOL_PATH, 'reset-probes')),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({}),
        },
      )
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        error?: string
        status?: XiaohuanxiongWebStatus
      }
      if (!mountedRef.current) return
      if (!res.ok || body.ok === false) {
        throw new Error(body.error ?? `HTTP ${res.status}`)
      }
      setNotice({ tone: 'ok', text: t('pool.resetProbes') })
      await onStatusUpdate(body.status)
    } catch (err: unknown) {
      if (mountedRef.current) {
        setNotice({
          tone: 'err',
          text: err instanceof Error ? err.message : String(err),
        })
      }
    } finally {
      if (mountedRef.current) setResetting(false)
    }
  }

  const handleProbeOne = async (accountId: string): Promise<void> => {
    if (testing || resetting || busy || probingId !== undefined || clearingId !== undefined || !canRunBatchTest) return
    setProbingId(accountId)
    setNotice(null)
    try {
      const payload = {
        accountId,
        ...(hasExplicitModel ? { model: selectedProbeModel.trim() } : {}),
      }
      const res = await fetch(
        resolveRequestUrl(withRouteAction(XIAOHUANXIONG_POOL_PATH, 'probe-one')),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(payload),
        },
      )
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        probe?: XiaohuanxiongPoolProbeView
        error?: string
        status?: XiaohuanxiongWebStatus
      }
      if (!mountedRef.current) return
      if (!res.ok || body.ok === false) {
        throw new Error(body.error ?? `HTTP ${res.status}`)
      }
      const outcomeText =
        body.probe !== undefined
          ? t(`pool.outcome.${body.probe.outcome}` as XiaohuanxiongSettingsKey)
          : 'OK'
      setNotice({
        tone: body.probe?.outcome === 'ok' ? 'ok' : 'err',
        text: `${t('pool.probeOne')} (${accountId}): ${outcomeText}`,
      })
      await onStatusUpdate(body.status)
    } catch (err: unknown) {
      if (mountedRef.current) {
        setNotice({
          tone: 'err',
          text: err instanceof Error ? err.message : String(err),
        })
      }
    } finally {
      if (mountedRef.current) setProbingId(undefined)
    }
  }

  const handleClearProbe = async (accountId: string): Promise<void> => {
    if (testing || resetting || busy || probingId !== undefined || clearingId !== undefined) return
    setClearingId(accountId)
    setNotice(null)
    try {
      const res = await fetch(
        resolveRequestUrl(withRouteAction(XIAOHUANXIONG_POOL_PATH, 'clear-probe')),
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
      if (!mountedRef.current) return
      if (!res.ok || body.ok === false) {
        throw new Error(body.error ?? `HTTP ${res.status}`)
      }
      setNotice({ tone: 'ok', text: `${t('pool.clearProbe')}: ${accountId}` })
      await onStatusUpdate(body.status)
    } catch (err: unknown) {
      if (mountedRef.current) {
        setNotice({
          tone: 'err',
          text: err instanceof Error ? err.message : String(err),
        })
      }
    } finally {
      if (mountedRef.current) setClearingId(undefined)
    }
  }

  const autoLabel = hasAutoFreeModel
    ? `${t('pool.probeAutoFree')} (${pool.resolvedProbeModelId})`
    : `${t('pool.probeAutoFree')} (—)`

  return h(
    'section',
    { style: STYLES['card'], 'aria-label': t('pool.title') },
    h(
      'div',
      { style: STYLES['headerRow'] },
      h('span', { style: { fontWeight: 700 } }, t('pool.title')),
      h(
        'span',
        { style: pool.mode === 'pool' ? STYLES['badgeOk'] : STYLES['badgeInfo'] },
        pool.mode === 'pool' ? 'POOL' : 'MANUAL',
      ),
    ),
    // Mode switch (`manual` vs `pool`)
    h(
      'div',
      { style: STYLES['controlRow'] },
      h('span', { style: { fontWeight: 600 } }, `${t('pool.modeLabel')}:`),
      h(
        'label',
        { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: writable ? 'pointer' : 'default' } },
        h('input', {
          type: 'radio',
          name: 'dsm-xhx-account-mode',
          value: 'manual',
          checked: pool.mode === 'manual',
          disabled: !writable || busy,
          onChange: () => void handleModeChange('manual'),
        }),
        t('pool.modeManual'),
      ),
      h(
        'label',
        { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: writable ? 'pointer' : 'default' } },
        h('input', {
          type: 'radio',
          name: 'dsm-xhx-account-mode',
          value: 'pool',
          checked: pool.mode === 'pool',
          disabled: !writable || busy,
          onChange: () => void handleModeChange('pool'),
        }),
        t('pool.modePool'),
      ),
    ),
    // Pool strategy selector (`daily-first` vs `sticky-balance`)
    h(
      'div',
      { style: { ...STYLES['controlRow'], marginBottom: '4px' } },
      h('span', { style: { fontWeight: 600 } }, `${t('pool.strategyLabel')}:`),
      h(
        'label',
        { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: writable ? 'pointer' : 'default' } },
        h('input', {
          type: 'radio',
          name: 'dsm-xhx-pool-strategy',
          value: 'daily-first',
          checked: strategy === 'daily-first',
          disabled: !writable || busy,
          onChange: () => void handleStrategyChange('daily-first'),
        }),
        t('pool.strategyDailyFirst'),
      ),
      h(
        'label',
        { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: writable ? 'pointer' : 'default' } },
        h('input', {
          type: 'radio',
          name: 'dsm-xhx-pool-strategy',
          value: 'sticky-balance',
          checked: strategy === 'sticky-balance',
          disabled: !writable || busy,
          onChange: () => void handleStrategyChange('sticky-balance'),
        }),
        t('pool.strategyStickyBalance'),
      ),
    ),
    h(
      'div',
      { style: { fontSize: '11px', opacity: 0.74, marginBottom: '10px' } },
      t('pool.strategyHint'),
    ),
    // Credit floor & probe model controls
    h(
      'div',
      { style: STYLES['controlRow'] },
      h(
        'label',
        { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
        h('span', null, `${t('pool.creditFloor')}:`),
        h('input', {
          type: 'number',
          min: 0,
          step: 1,
          value: floorDraft,
          disabled: !writable || busy,
          style: STYLES['numberInput'],
          onChange: (e: React.ChangeEvent<HTMLInputElement>) => setFloorDraft(e.target.value),
          onBlur: () => void handleFloorCommit(),
          onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => {
            if (e.key === 'Enter') void handleFloorCommit()
          },
        }),
      ),
    ),
    h(
      'div',
      { style: STYLES['controlRow'] },
      h(
        'label',
        { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
        h('span', null, `${t('pool.probeModel')}:`),
        h(
          'select',
          {
            value: selectedProbeModel,
            disabled: testing || busy,
            style: { ...STYLES['select'], minWidth: '220px' },
            onChange: (e: React.ChangeEvent<HTMLSelectElement>) =>
              void handleProbeModelChange(e.target.value),
          },
          h('option', { value: '' }, autoLabel),
          ...models.map(m => {
            const billing = resolveLiveModelBilling(m)
            return h(
              'option',
              { key: m.id, value: m.id },
              `${m.name} (${formatMultiplier(billing.effectiveMultiplier)})`,
            )
          }),
        ),
      ),
      h(
        'button',
        {
          type: 'button',
          disabled: testing || resetting || busy || pool.accounts.length === 0 || !canRunBatchTest,
          style: STYLES['btnPrimary'],
          onClick: () => void handleTestAll(),
        },
        testing ? t('pool.testing') : t('pool.testAll'),
      ),
      h(
        'button',
        {
          type: 'button',
          disabled: testing || resetting || busy || pool.accounts.length === 0,
          style: STYLES['btnSecondary'],
          onClick: () => void handleResetProbes(),
        },
        t('pool.resetProbes'),
      ),
    ),
    // All-cooling summary banner
    allCooling
      ? h(
          'div',
          { style: STYLES['warnBanner'], role: 'status' },
          `⏳ ${t('pool.allCoolingBanner', { time: earliestRetryText })}`,
        )
      : null,
    // Honest warning when auto-free resolves to nothing
    !canRunBatchTest
      ? h('div', { style: STYLES['warnBanner'] }, t('pool.probeNoFreeHint'))
      : null,
    notice !== null
      ? h(
          'div',
          {
            role: 'status',
            style: {
              marginBottom: '10px',
              padding: '6px 10px',
              borderRadius: '6px',
              fontSize: '12px',
              background:
                notice.tone === 'ok' ? 'rgba(16, 185, 129, 0.14)' : 'rgba(239, 68, 68, 0.14)',
              color: notice.tone === 'ok' ? '#10b981' : '#ef4444',
            },
          },
          notice.text,
        )
      : null,
    // Members table
    pool.accounts.length === 0
      ? null
      : h(
          'table',
          { style: STYLES['table'] },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              h('th', { style: STYLES['th'] }, t('pool.col.inPool')),
              h('th', { style: STYLES['th'] }, t('pool.col.account')),
              h('th', { style: STYLES['th'] }, t('pool.col.points')),
              h('th', { style: STYLES['th'] }, t('pool.col.probe')),
              h('th', { style: STYLES['th'] }, t('pool.col.eligibility')),
              h('th', { style: STYLES['th'] }, t('pool.col.actions')),
            ),
          ),
          h(
            'tbody',
            null,
            ...pool.accounts.map(member => {
              const displayName = member.userName || member.accountId
              const workspace =
                member.orgName ||
                (member.officeIdentity === 'personal'
                  ? t('accounts.personal')
                  : member.officeIdentity)
              const memberRetryAtMs = member.retryAtMs ?? member.probe?.retryAtMs
              const memberCooling = memberRetryAtMs !== undefined && memberRetryAtMs > nowMs
              const showClearProbe =
                (member.probe !== undefined && member.probe.outcome !== 'ok') || memberCooling
              const probeBadgeStyle =
                member.probe === undefined
                  ? STYLES['badgeInfo']
                  : member.probe.outcome === 'ok'
                    ? STYLES['badgeOk']
                    : member.probe.outcome === 'auth-failed' ||
                        member.probe.outcome === 'out-of-credit'
                      ? STYLES['badgeErr']
                      : STYLES['badgeWarn']

              return h(
                'tr',
                { key: member.accountId },
                h(
                  'td',
                  { style: STYLES['td'] },
                  h('input', {
                    type: 'checkbox',
                    checked: member.inPool,
                    disabled: !writable || busy,
                    onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
                      void handleToggleMember(member.accountId, e.target.checked),
                  }),
                ),
                h(
                  'td',
                  { style: STYLES['td'] },
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                    h('span', { style: { fontWeight: 600 } }, displayName),
                    member.accountId === pool.lastRoutedAccountId
                      ? h('span', { style: STYLES['badgeInfo'] }, t('pool.routedLast'))
                      : null,
                  ),
                  h('div', { style: { opacity: 0.7, fontSize: '11px' } }, workspace),
                ),
                h(
                  'td',
                  {
                    style: { ...STYLES['td'], fontVariantNumeric: 'tabular-nums' },
                    title:
                      member.points === undefined
                        ? undefined
                        : `${t('points.daily')}: ${formatPointsCount(member.points.dailyPoints)} · ${t('points.reward')}: ${formatPointsCount(member.points.rewardPoints)}`,
                  },
                  h('div', null, formatPointsCount(member.points?.availablePoints)),
                  member.points !== undefined
                    ? h(
                        'div',
                        { style: { opacity: 0.72, fontSize: '11px' } },
                        `${t('points.daily')}: ${formatPointsCount(member.points.dailyPoints)}`,
                      )
                    : null,
                ),
                h(
                  'td',
                  { style: STYLES['td'], title: member.probe?.message },
                  h(
                    'span',
                    { style: probeBadgeStyle },
                    probeSummaryText(t, member.probe, member.retryAtMs, nowMs),
                  ),
                ),
                h(
                  'td',
                  { style: STYLES['td'] },
                  member.eligible
                    ? h('span', { style: STYLES['badgeOk'] }, t('pool.eligible'))
                    : h(
                        'span',
                        { style: STYLES['badgeWarn'] },
                        member.exclusion !== undefined
                          ? exclusionLabel(t, member.exclusion)
                          : '—',
                      ),
                ),
                h(
                  'td',
                  { style: STYLES['td'] },
                  h(
                    'div',
                    { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
                    h(
                      'button',
                      {
                        type: 'button',
                        disabled:
                          testing ||
                          resetting ||
                          busy ||
                          probingId !== undefined ||
                          clearingId !== undefined ||
                          !canRunBatchTest,
                        style: { ...STYLES['btnSecondary'], padding: '3px 8px', fontSize: '11px' },
                        onClick: () => void handleProbeOne(member.accountId),
                      },
                      probingId === member.accountId ? t('pool.probingOne') : t('pool.probeOne'),
                    ),
                    showClearProbe
                      ? h(
                          'button',
                          {
                            type: 'button',
                            disabled:
                              testing ||
                              resetting ||
                              busy ||
                              probingId !== undefined ||
                              clearingId !== undefined,
                            style: { ...STYLES['btnSecondary'], padding: '3px 8px', fontSize: '11px' },
                            onClick: () => void handleClearProbe(member.accountId),
                          },
                          clearingId === member.accountId ? t('pool.clearingProbe') : t('pool.clearProbe'),
                        )
                      : null,
                  ),
                ),
              )
            }),
          ),
        ),
  )
}
