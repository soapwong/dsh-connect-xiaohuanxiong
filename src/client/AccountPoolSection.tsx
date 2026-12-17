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
import { formatPointsCount } from './ComposerPoints.tsx'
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

function formatCooldownRemaining(retryAtMs: number | undefined): string | undefined {
  if (retryAtMs === undefined) return undefined
  const diffMs = retryAtMs - Date.now()
  if (diffMs <= 0) return undefined
  const mins = Math.ceil(diffMs / 60_000)
  if (mins >= 60) {
    const hours = Math.ceil(mins / 60)
    return `${hours}h`
  }
  return `${mins}m`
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
): string {
  if (probe === undefined) return t('pool.untested')
  const outcomeKey = `pool.outcome.${probe.outcome}` as XiaohuanxiongSettingsKey
  const parts: string[] = [t(outcomeKey)]
  if (probe.latencyMs !== undefined && Number.isFinite(probe.latencyMs)) {
    parts.push(`${Math.round(probe.latencyMs)}ms`)
  }
  if (probe.tps !== undefined && Number.isFinite(probe.tps) && probe.tps > 0) {
    parts.push(`${probe.tps.toFixed(1)} tok/s`)
  }
  const cooldown = formatCooldownRemaining(probe.retryAtMs)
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
                  h('span', { style: probeBadgeStyle }, probeSummaryText(t, member.probe)),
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
              )
            }),
          ),
        ),
  )
}
