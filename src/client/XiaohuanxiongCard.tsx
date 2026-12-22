import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties, JSX } from 'react'
import {
  LOGIN_POLL_INTERVAL_MS,
  withLoginAction,
  withRouteAction,
  XIAOHUANXIONG_ACCOUNTS_PATH,
  XIAOHUANXIONG_GITHUB_URL,
  XIAOHUANXIONG_LOGOUT_PATH,
  XIAOHUANXIONG_MODELS_REFRESH_PATH,
  XIAOHUANXIONG_PROBE_PATH,
  XIAOHUANXIONG_STATUS_PATH,
  type RaccoonThinkingLevel,
  type XiaohuanxiongCreditPosition,
  type XiaohuanxiongLoginPollResponse,
  type XiaohuanxiongLoginStartResponse,
  type XiaohuanxiongProbeResponse,
  type XiaohuanxiongWebAccountSummary,
  type XiaohuanxiongWebFeatures,
  type XiaohuanxiongWebModel,
  type XiaohuanxiongWebStatus,
} from '../status-paths.ts'
import { AccountPoolSection } from './AccountPoolSection.tsx'
import { AccountTransferSection } from './AccountTransferSection.tsx'
import {
  formatPointsCount,
  IAM_EXPIRING_THRESHOLD_MS,
  XIAOHUANXIONG_WEB_HOME_URL,
} from './ComposerPoints.tsx'
import { PluginIcon } from './icon.ts'
import type { XiaohuanxiongSettingsKey } from './locales.ts'
import { resolveRequestUrl } from './request-url.ts'
import {
  isScopeWritable,
  readScopeObject,
  writeSettingField,
  type SettingsScopeLike,
} from './settings-scope.ts'
import { formatMultiplier, resolveLiveModelBilling } from './XiaohuanxiongModelLabel.tsx'

export type { SettingsScopeLike }

export interface XiaohuanxiongCardInjected {
  t: (key: XiaohuanxiongSettingsKey, params?: Record<string, unknown>) => string
  settingsScope?: SettingsScopeLike | undefined
  surface?: 'settings' | 'standalone'
}

type ActiveLoginFlow =
  | { kind: 'none' }
  | {
      kind: 'qr'
      loginId: string
      url: string
      qrSvg?: string
      expiresAtMs: number
      status: string
    }
  | {
      kind: 'browser'
      loginId: string
      url: string
      expiresAtMs: number
      status: string
    }
  | { kind: 'manual' }

const DEFAULT_FEATURES: XiaohuanxiongWebFeatures = {
  enableWebSearch: false,
  enableImageTool: false,
  showCreditsInMainUi: true,
  creditPosition: 'composer',
  showTurnPoints: true,
  catalogRefreshHours: 6,
  rateLimitShield: true,
}

const THINKING_LEVEL_OPTIONS: readonly ('' | RaccoonThinkingLevel)[] = [
  '',
  'off',
  'level_1',
  'level_2',
  'level_3',
  'level_4',
  'level_5',
]

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`
  if (n >= 1024) return `${Math.round(n / 1024)}K`
  return String(n)
}

function buildImageOverrideMap(models: readonly XiaohuanxiongWebModel[]): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const model of models) {
    if (model.imageInputOverride !== undefined) {
      out[model.id] = model.imageInputOverride
    }
  }
  return out
}

const STYLES: Readonly<Record<string, CSSProperties>> = {
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: '16px',
    fontSize: '13px',
    lineHeight: 1.5,
    color: 'var(--dsw-alias-label-primary, var(--dsh-fg, inherit))',
  },
  card: {
    border: '1px solid var(--dsw-alias-border-l2, var(--dsh-border, rgba(148, 163, 184, 0.25)))',
    borderRadius: '10px',
    padding: '14px 16px',
    background: 'var(--dsw-alias-bg-layer-2, var(--dsh-surface, rgba(15, 23, 42, 0.03)))',
  },
  headerRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '12px',
    flexWrap: 'wrap',
  },
  titleGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
  },
  badgeOk: {
    display: 'inline-flex',
    alignItems: 'center',
    padding: '2px 8px',
    borderRadius: '999px',
    fontSize: '11px',
    fontWeight: 600,
    background: 'rgba(16, 185, 129, 0.16)',
    color: 'var(--dsw-alias-state-success-primary, #10b981)',
  },
  badgeWarn: {
    display: 'inline-flex',
    alignItems: 'center',
    padding: '2px 8px',
    borderRadius: '999px',
    fontSize: '11px',
    fontWeight: 600,
    background: 'rgba(245, 158, 11, 0.16)',
    color: 'var(--dsw-alias-state-warn-primary, #d97706)',
  },
  badgeInfo: {
    display: 'inline-flex',
    alignItems: 'center',
    padding: '2px 8px',
    borderRadius: '999px',
    fontSize: '11px',
    fontWeight: 500,
    background: 'rgba(59, 130, 246, 0.14)',
    color: 'var(--dsw-alias-state-business-primary, #3b82f6)',
  },
  btnRow: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: '8px',
    marginTop: '10px',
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
  btnSmall: {
    padding: '3px 8px',
    borderRadius: '6px',
    border: '1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.35))',
    background: 'transparent',
    color: 'inherit',
    fontSize: '11px',
    cursor: 'pointer',
  },
  input: {
    width: '100%',
    boxSizing: 'border-box',
    padding: '7px 10px',
    borderRadius: '7px',
    border: '1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.35))',
    background: 'transparent',
    color: 'inherit',
    fontSize: '12px',
  },
  selectSmall: {
    padding: '3px 7px',
    borderRadius: '6px',
    border: '1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.35))',
    background: 'transparent',
    color: 'inherit',
    fontSize: '11px',
  },
  table: {
    width: '100%',
    borderCollapse: 'collapse',
    fontSize: '12px',
    marginTop: '8px',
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
  pointsBar: {
    marginTop: '10px',
    padding: '10px 12px',
    borderRadius: '8px',
    border: '1px solid var(--dsw-alias-border-l1, rgba(148, 163, 184, 0.22))',
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
    fontSize: '12px',
  },
  pointsMetrics: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: '12px',
    alignItems: 'center',
    fontVariantNumeric: 'tabular-nums',
  },
}

export function XiaohuanxiongCard(props: XiaohuanxiongCardInjected): JSX.Element {
  const { t, settingsScope } = props
  const [status, setStatus] = useState<XiaohuanxiongWebStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null)
  const [loginFlow, setLoginFlow] = useState<ActiveLoginFlow>({ kind: 'none' })
  const [manualAccess, setManualAccess] = useState('')
  const [manualRefresh, setManualRefresh] = useState('')
  const [manualIdentity, setManualIdentity] = useState('')
  const [probeModelId, setProbeModelId] = useState('raccoon-090dd3')
  const [probeResult, setProbeResult] = useState<XiaohuanxiongProbeResponse | null>(null)
  const [thinkingDraft, setThinkingDraft] = useState<'' | RaccoonThinkingLevel>(() => {
    const raw = readScopeObject(settingsScope)['defaultThinkingLevel']
    return typeof raw === 'string' &&
      (THINKING_LEVEL_OPTIONS as readonly string[]).includes(raw)
      ? (raw as '' | RaccoonThinkingLevel)
      : ''
  })
  const [catalogRefreshDraft, setCatalogRefreshDraft] = useState<string>('6')
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (settingsScope === undefined || typeof settingsScope.subscribe !== 'function') return undefined
    return settingsScope.subscribe(() => {
      const raw = readScopeObject(settingsScope)['defaultThinkingLevel']
      if (
        typeof raw === 'string' &&
        (THINKING_LEVEL_OPTIONS as readonly string[]).includes(raw)
      ) {
        setThinkingDraft(raw as '' | RaccoonThinkingLevel)
      }
    })
  }, [settingsScope])

  const loadStatus = useCallback(async (next?: XiaohuanxiongWebStatus) => {
    if (next !== undefined) {
      if (!mountedRef.current) return
      setStatus(next)
      if (next.defaultModelId) {
        setProbeModelId(prev => (prev === '' ? next.defaultModelId : prev))
      }
      return
    }
    try {
      const res = await fetch(resolveRequestUrl(XIAOHUANXIONG_STATUS_PATH), {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = (await res.json()) as XiaohuanxiongWebStatus
      if (!mountedRef.current) return
      setStatus(data)
      if (data.defaultModelId) {
        setProbeModelId(prev => (prev === '' ? data.defaultModelId : prev))
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return
      setNotice({
        tone: 'err',
        text: err instanceof Error ? err.message : String(err),
      })
    }
  }, [])

  useEffect(() => {
    if (status?.features?.catalogRefreshHours !== undefined) {
      setCatalogRefreshDraft(String(status.features.catalogRefreshHours))
    }
  }, [status?.features?.catalogRefreshHours])

  useEffect(() => {
    void loadStatus()
  }, [loadStatus])

  // Refresh points & status automatically when returning to the DSH window (15s throttled)
  useEffect(() => {
    if (!status?.account.signedIn || typeof window === 'undefined' || typeof document === 'undefined') {
      return undefined
    }
    let lastFocusFetchMs = 0
    const refreshOnReturn = (): void => {
      if (document.visibilityState === 'hidden') return
      const now = Date.now()
      if (now - lastFocusFetchMs < 15_000) return
      lastFocusFetchMs = now
      void loadStatus()
    }
    window.addEventListener('focus', refreshOnReturn)
    document.addEventListener('visibilitychange', refreshOnReturn)
    return () => {
      window.removeEventListener('focus', refreshOnReturn)
      document.removeEventListener('visibilitychange', refreshOnReturn)
    }
  }, [status?.account.signedIn, loadStatus])

  // Poll active QR or Browser OAuth session every 2s
  useEffect(() => {
    if (loginFlow.kind !== 'qr' && loginFlow.kind !== 'browser') return
    const action = loginFlow.kind === 'qr' ? 'qr-poll' : 'browser-poll'
    const loginId = loginFlow.loginId

    const timer = setInterval(() => {
      void (async () => {
        try {
          const res = await fetch(resolveRequestUrl(withLoginAction(action)), {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ loginId }),
          })
          if (!res.ok) return
          const poll = (await res.json()) as XiaohuanxiongLoginPollResponse
          if (!mountedRef.current) return
          if (!poll.done) {
            setLoginFlow(prev =>
              prev.kind === 'qr' || prev.kind === 'browser'
                ? { ...prev, status: poll.status }
                : prev,
            )
            return
          }
          if (poll.status === 'success') {
            setLoginFlow({ kind: 'none' })
            setNotice({
              tone: 'ok',
              text: `${t('status.signedIn')} (${poll.account?.userName ?? poll.account?.userId ?? 'OK'})`,
            })
            await loadStatus()
          } else {
            setLoginFlow({ kind: 'none' })
            setNotice({ tone: 'err', text: poll.error ?? `Login ended: ${poll.status}` })
          }
        } catch {
          // ignore transient poll hiccup
        }
      })()
    }, LOGIN_POLL_INTERVAL_MS)

    return () => clearInterval(timer)
  }, [
    loginFlow.kind,
    loginFlow.kind === 'qr' || loginFlow.kind === 'browser' ? loginFlow.loginId : '',
    loadStatus,
    t,
  ])

  const postAccountAction = async (
    action: 'select' | 'remove' | 'switch-org' | 'refresh-points',
    payload: Record<string, unknown>,
    successLabel: string,
  ): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      const res = await fetch(
        resolveRequestUrl(withRouteAction(XIAOHUANXIONG_ACCOUNTS_PATH, action)),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(payload),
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
      setNotice({ tone: 'ok', text: successLabel })
      await loadStatus(body.status)
    } catch (err: unknown) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleImportDesktop = async (): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      const res = await fetch(resolveRequestUrl(withLoginAction('import')), {
        method: 'POST',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      const body = (await res.json()) as { ok?: boolean; error?: string }
      if (!res.ok || body.ok === false) {
        throw new Error(body.error ?? `HTTP ${res.status}`)
      }
      setLoginFlow({ kind: 'none' })
      setNotice({ tone: 'ok', text: t('status.signedIn') })
      await loadStatus()
    } catch (err: unknown) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleStartQr = async (): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      const res = await fetch(resolveRequestUrl(withLoginAction('qr-start')), {
        method: 'POST',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      const body = (await res.json()) as XiaohuanxiongLoginStartResponse & { error?: string }
      if (!res.ok || !body.loginId) throw new Error(body.error ?? `HTTP ${res.status}`)
      setLoginFlow({
        kind: 'qr',
        loginId: body.loginId,
        url: body.url,
        ...(body.qrSvg === undefined ? {} : { qrSvg: body.qrSvg }),
        expiresAtMs: body.expiresAtMs,
        status: 'pending',
      })
    } catch (err: unknown) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleStartBrowser = async (): Promise<void> => {
    setBusy(true)
    setNotice(null)
    const popup = typeof window !== 'undefined' ? window.open('about:blank', '_blank') : null
    try {
      const res = await fetch(resolveRequestUrl(withLoginAction('browser-start')), {
        method: 'POST',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      const body = (await res.json()) as XiaohuanxiongLoginStartResponse & { error?: string }
      if (!res.ok || !body.loginId) {
        popup?.close()
        throw new Error(body.error ?? `HTTP ${res.status}`)
      }
      if (popup !== null) {
        popup.location.href = body.url
      }
      setLoginFlow({
        kind: 'browser',
        loginId: body.loginId,
        url: body.url,
        expiresAtMs: body.expiresAtMs,
        status: 'pending',
      })
    } catch (err: unknown) {
      popup?.close()
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleSaveManualToken = async (): Promise<void> => {
    if (manualAccess.trim() === '') return
    setBusy(true)
    setNotice(null)
    try {
      const res = await fetch(resolveRequestUrl(withLoginAction('token')), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          accessToken: manualAccess.trim(),
          ...(manualRefresh.trim() === '' ? {} : { refreshToken: manualRefresh.trim() }),
          ...(manualIdentity.trim() === '' ? {} : { officeIdentity: manualIdentity.trim() }),
        }),
      })
      const body = (await res.json()) as { ok?: boolean; error?: string }
      if (!res.ok || body.ok === false) throw new Error(body.error ?? `HTTP ${res.status}`)
      setManualAccess('')
      setManualRefresh('')
      setManualIdentity('')
      setLoginFlow({ kind: 'none' })
      setNotice({ tone: 'ok', text: t('status.signedIn') })
      await loadStatus()
    } catch (err: unknown) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleLogout = async (): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      const res = await fetch(resolveRequestUrl(XIAOHUANXIONG_LOGOUT_PATH), {
        method: 'POST',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      setNotice({ tone: 'ok', text: t('status.signedOut') })
      await loadStatus()
    } catch (err: unknown) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleRefreshCatalog = async (): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      const res = await fetch(resolveRequestUrl(XIAOHUANXIONG_MODELS_REFRESH_PATH), {
        method: 'POST',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      const body = (await res.json()) as XiaohuanxiongWebStatus & { error?: string }
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`)
      if (mountedRef.current) {
        setStatus(body)
        setNotice({ tone: 'ok', text: `${t('models.title')}: ${body.models.length} models` })
      }
    } catch (err: unknown) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleProbe = async (): Promise<void> => {
    setBusy(true)
    setProbeResult(null)
    try {
      const res = await fetch(resolveRequestUrl(XIAOHUANXIONG_PROBE_PATH), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ model: probeModelId }),
      })
      const body = (await res.json()) as XiaohuanxiongProbeResponse
      if (mountedRef.current) setProbeResult(body)
    } catch (err: unknown) {
      if (mountedRef.current) {
        setProbeResult({
          ok: false,
          model: probeModelId,
          latencyMs: 0,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleWritePref = async (key: string, value: unknown): Promise<void> => {
    await writeSettingField(settingsScope, key, value)
    await loadStatus()
  }

  const handleCatalogRefreshHoursCommit = async (): Promise<void> => {
    if (!isScopeWritable(settingsScope)) return
    const parsed = Number(catalogRefreshDraft)
    const clean =
      Number.isFinite(parsed) && parsed >= 0 ? Math.min(24, Math.floor(parsed)) : 6
    setCatalogRefreshDraft(String(clean))
    if (status !== null && clean === (status.features?.catalogRefreshHours ?? 6)) return
    await handleWritePref('catalogRefreshHours', clean)
  }

  const handleToggleModel = async (model: XiaohuanxiongWebModel): Promise<void> => {
    if (!status || !isScopeWritable(settingsScope)) return
    const currentActive = status.models.filter(m => m.enabled).map(m => m.id)
    const nextIds = model.enabled
      ? currentActive.filter(id => id !== model.id)
      : [...currentActive, model.id]
    if (nextIds.length === 0) return
    await writeSettingField(settingsScope, 'enabledModelIds', nextIds)
    await loadStatus()
  }

  const handleModelImageInputChange = async (
    model: XiaohuanxiongWebModel,
    choice: 'auto' | 'on' | 'off',
  ): Promise<void> => {
    if (!status || !isScopeWritable(settingsScope)) return
    const nextMap = buildImageOverrideMap(status.models)
    if (choice === 'auto') {
      delete nextMap[model.id]
    } else {
      nextMap[model.id] = choice === 'on'
    }
    await writeSettingField(settingsScope, 'modelImageInput', nextMap)
    await loadStatus()
  }

  const handleSelectAllVisible = async (): Promise<void> => {
    if (!status || !isScopeWritable(settingsScope)) return
    const visibleIds = status.models
      .filter(m => m.visible || m.id === status.defaultModelId)
      .map(m => m.id)
    if (visibleIds.length === 0) return
    await writeSettingField(settingsScope, 'enabledModelIds', visibleIds)
    await loadStatus()
  }

  if (status === null) {
    return h('div', { className: 'dsm-xiaohuanxiong-root', style: STYLES['root'] }, t('status.loading'))
  }

  const writable = isScopeWritable(settingsScope)
  const features = status.features ?? DEFAULT_FEATURES
  const accounts: readonly XiaohuanxiongWebAccountSummary[] = status.accounts ?? []
  const recentBills = status.recentBills ?? []
  const sourceKey = `status.source.${status.account.source}` as XiaohuanxiongSettingsKey
  const nowMs = Date.now()

  return h(
    'div',
    { className: 'dsm-xiaohuanxiong-root', style: STYLES['root'] },

    // 1. Header, Read-Only Points Overview, Multi-Account Table & Add-Account Flows
    h(
      'section',
      { style: STYLES['card'] },
      h(
        'div',
        { style: STYLES['headerRow'] },
        h(
          'div',
          { style: STYLES['titleGroup'] },
          h(PluginIcon, { size: 28, style: { borderRadius: '6px' } }),
          h(
            'div',
            null,
            h('div', { style: { fontWeight: 700, fontSize: '14px' } }, t('card.title')),
            h('div', { style: { fontSize: '12px', opacity: 0.78 } }, t('card.subtitle')),
          ),
        ),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h(
            'span',
            { style: status.account.signedIn ? STYLES['badgeOk'] : STYLES['badgeWarn'] },
            status.account.signedIn ? t('status.signedIn') : t('status.signedOut'),
          ),
          h('span', { style: STYLES['badgeInfo'] }, `v${status.pluginVersion}`),
          h(
            'a',
            {
              href: XIAOHUANXIONG_WEB_HOME_URL,
              target: '_blank',
              rel: 'noreferrer',
              style: { fontSize: '12px', color: 'inherit', opacity: 0.85 },
            },
            t('accounts.openWeb'),
          ),
          h(
            'a',
            {
              href: XIAOHUANXIONG_GITHUB_URL,
              target: '_blank',
              rel: 'noreferrer',
              style: { fontSize: '12px', color: 'inherit', opacity: 0.8 },
            },
            'GitHub',
          ),
        ),
      ),

      // Desktop detection summary
      h(
        'div',
        { style: { marginTop: '10px', fontSize: '12px', opacity: 0.88 } },
        status.desktopDetected ? `✓ ${t('status.desktopReady')}` : `• ${t('status.desktopMissing')}`,
      ),

      // Active account quick metadata
      status.account.signedIn
        ? h(
            'div',
            {
              style: {
                marginTop: '8px',
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))',
                gap: '8px',
                fontSize: '12px',
              },
            },
            h('div', null, `${t('status.signedIn')}: `, h('b', null, t(sourceKey))),
            status.account.userName
              ? h('div', null, `${t('account.userName')}: `, h('b', null, status.account.userName))
              : null,
            status.account.userId
              ? h('div', null, `${t('account.userId')}: `, h('code', null, status.account.userId))
              : null,
            h(
              'div',
              null,
              `${t('account.identity')}: `,
              h(
                'code',
                null,
                status.account.orgName
                  ? `${status.account.officeIdentity} (${status.account.orgName})`
                  : status.account.officeIdentity,
              ),
            ),
            status.account.expiresAtMs
              ? h(
                  'div',
                  null,
                  `${t('account.expiresAt')}: `,
                  h('span', null, new Date(status.account.expiresAtMs).toISOString().slice(0, 10)),
                  status.account.isIamToken
                    ? h('span', { style: { ...STYLES['badgeInfo'], marginLeft: '6px' } }, t('account.iamBadge'))
                    : null,
                )
              : null,
          )
        : null,

      // Read-only points breakdown + plain web link (no CAPTCHA-gated auto check-in button)
      status.account.signedIn
        ? h(
            'div',
            { style: STYLES['pointsBar'] },
            h(
              'div',
              { style: STYLES['headerRow'] },
              h(
                'div',
                { style: STYLES['pointsMetrics'] },
                h(
                  'span',
                  null,
                  `${t('points.available')}: `,
                  h('b', { style: { fontSize: '14px' } }, formatPointsCount(status.points?.availablePoints)),
                ),
                h(
                  'span',
                  { style: { opacity: 0.85 } },
                  `${t('points.daily')}: ${formatPointsCount(status.points?.dailyPoints)}`,
                ),
                h(
                  'span',
                  { style: { opacity: 0.85 } },
                  `${t('points.reward')}: ${formatPointsCount(status.points?.rewardPoints)}`,
                ),
                status.points !== undefined && status.points.monthlyPoints > 0
                  ? h(
                      'span',
                      { style: { opacity: 0.85 } },
                      `${t('points.monthly')}: ${formatPointsCount(status.points.monthlyPoints)}`,
                    )
                  : null,
                status.points !== undefined && status.points.topupPoints > 0
                  ? h(
                      'span',
                      { style: { opacity: 0.85 } },
                      `${t('points.topup')}: ${formatPointsCount(status.points.topupPoints)}`,
                    )
                  : null,
              ),
              h(
                'button',
                {
                  type: 'button',
                  disabled: busy,
                  style: STYLES['btnSmall'],
                  onClick: () =>
                    void postAccountAction(
                      'refresh-points',
                      status.activeAccountId ? { accountId: status.activeAccountId } : {},
                      t('accounts.refreshPoints'),
                    ),
                },
                t('accounts.refreshPoints'),
              ),
            ),
            h(
              'div',
              {
                style: {
                  fontSize: '11px',
                  opacity: 0.85,
                  display: 'flex',
                  gap: '8px',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                },
              },
              status.points !== undefined && status.points.dailyPoints === 0
                ? h('span', { style: STYLES['badgeWarn'] }, t('points.dailyClaimable'))
                : null,
              h('span', { style: { opacity: 0.85 } }, t('points.claimHint')),
              h(
                'a',
                {
                  href: XIAOHUANXIONG_WEB_HOME_URL,
                  target: '_blank',
                  rel: 'noreferrer',
                  style:
                    status.points !== undefined && status.points.dailyPoints === 0
                      ? { ...STYLES['btnPrimary'], textDecoration: 'none', padding: '3px 9px', fontSize: '11px' }
                      : { color: 'inherit' },
                },
                status.points !== undefined && status.points.dailyPoints === 0
                  ? t('points.claimButton')
                  : XIAOHUANXIONG_WEB_HOME_URL,
              ),
            ),
            // Collapsible recent bills
            h(
              'details',
              { style: { marginTop: '4px', fontSize: '12px' } },
              h(
                'summary',
                { style: { cursor: 'pointer', fontWeight: 600 } },
                `${t('bills.title')} (${recentBills.length})`,
              ),
              recentBills.length === 0
                ? h('div', { style: { marginTop: '6px', opacity: 0.75 } }, t('bills.empty'))
                : h(
                    'table',
                    { style: STYLES['table'] },
                    h(
                      'tbody',
                      null,
                      ...recentBills.map(bill =>
                        h(
                          'tr',
                          { key: bill.billId },
                          h(
                            'td',
                            { style: STYLES['td'] },
                            h('div', { style: { fontWeight: 500 } }, bill.eventName || bill.bizType || bill.billId),
                            bill.subtitle
                              ? h('div', { style: { opacity: 0.7, fontSize: '11px' } }, bill.subtitle)
                              : null,
                          ),
                          h(
                            'td',
                            {
                              style: {
                                ...STYLES['td'],
                                textAlign: 'right',
                                fontVariantNumeric: 'tabular-nums',
                                color: bill.points >= 0 ? '#10b981' : 'inherit',
                              },
                            },
                            `${bill.points > 0 ? '+' : ''}${formatPointsCount(bill.points)}`,
                          ),
                          h(
                            'td',
                            { style: { ...STYLES['td'], textAlign: 'right', opacity: 0.72, fontSize: '11px' } },
                            bill.createdAt,
                          ),
                        ),
                      ),
                    ),
                  ),
            ),
          )
        : null,

      // Multi-account table
      h(
        'div',
        { style: { marginTop: '14px' } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
          h('span', { style: { fontWeight: 700, fontSize: '13px' } }, `${t('accounts.title')} (${accounts.length})`),
          h('span', { style: { fontSize: '11px', opacity: 0.72 } }, t('accounts.addHint')),
        ),
        accounts.length === 0
          ? h('div', { style: { marginTop: '6px', fontSize: '12px', opacity: 0.75 } }, t('accounts.empty'))
          : h(
              'table',
              { style: STYLES['table'] },
              h(
                'thead',
                null,
                h(
                  'tr',
                  null,
                  h('th', { style: STYLES['th'] }, t('accounts.col.account')),
                  h('th', { style: STYLES['th'] }, t('accounts.col.points')),
                  h('th', { style: STYLES['th'] }, t('accounts.col.status')),
                  h('th', { style: STYLES['th'] }, t('accounts.col.actions')),
                ),
              ),
              h(
                'tbody',
                null,
                ...accounts.map(acc => {
                  const displayName = acc.userName || acc.accountId
                  const hasOrgs = acc.orgs !== undefined && acc.orgs.length > 0
                  const workspace =
                    acc.orgName ||
                    (acc.officeIdentity === 'personal' ? t('accounts.personal') : acc.officeIdentity)
                  const ptsTooltip =
                    acc.points === undefined
                      ? undefined
                      : `${t('points.daily')}: ${formatPointsCount(acc.points.dailyPoints)} · ${t('points.reward')}: ${formatPointsCount(acc.points.rewardPoints)}`

                  return h(
                    'tr',
                    { key: acc.accountId },
                    h(
                      'td',
                      { style: STYLES['td'] },
                      h('div', { style: { fontWeight: 600 } }, displayName),
                      hasOrgs
                        ? h(
                            'div',
                            { style: { marginTop: '4px', display: 'flex', alignItems: 'center', gap: '6px' } },
                            h('span', { style: { fontSize: '11px', opacity: 0.72 } }, `${t('accounts.switchOrg')}:`),
                            h(
                              'select',
                              {
                                value: acc.officeIdentity,
                                disabled: busy,
                                style: STYLES['selectSmall'],
                                onChange: (e: React.ChangeEvent<HTMLSelectElement>) => {
                                  const nextOffice = e.target.value
                                  const org = acc.orgs?.find(o => o.orgCode === nextOffice)
                                  void postAccountAction(
                                    'switch-org',
                                    {
                                      accountId: acc.accountId,
                                      officeIdentity: nextOffice,
                                      ...(org === undefined ? {} : { orgName: org.orgName }),
                                    },
                                    `${t('accounts.switchOrg')}: ${org?.orgName ?? nextOffice}`,
                                  )
                                },
                              },
                              h('option', { value: 'personal' }, t('accounts.personal')),
                              ...(acc.orgs ?? []).map(org =>
                                h(
                                  'option',
                                  { key: org.orgCode, value: org.orgCode },
                                  `${org.orgName} (${org.orgCode})`,
                                ),
                              ),
                            ),
                          )
                        : h('div', { style: { fontSize: '11px', opacity: 0.72 } }, workspace),
                    ),
                    h(
                      'td',
                      {
                        style: { ...STYLES['td'], fontVariantNumeric: 'tabular-nums' },
                        title: ptsTooltip,
                      },
                      formatPointsCount(acc.points?.availablePoints),
                    ),
                    h(
                      'td',
                      { style: STYLES['td'] },
                      h(
                        'div',
                        { style: { display: 'flex', gap: '4px', flexWrap: 'wrap' } },
                        acc.isActive
                          ? h('span', { style: STYLES['badgeOk'] }, t('accounts.active'))
                          : null,
                        acc.probe !== undefined && acc.probe.outcome !== 'ok'
                          ? h(
                              'span',
                              {
                                style:
                                  acc.probe.outcome === 'auth-failed' ||
                                  acc.probe.outcome === 'out-of-credit'
                                    ? {
                                        ...STYLES['badgeWarn'],
                                        background: 'rgba(239, 68, 68, 0.16)',
                                        color: 'var(--dsw-alias-state-error-primary, #ef4444)',
                                      }
                                    : STYLES['badgeWarn'],
                                title: acc.probe.message,
                              },
                              t(`pool.outcome.${acc.probe.outcome}` as XiaohuanxiongSettingsKey),
                            )
                          : null,
                        acc.isIamToken &&
                        acc.expiresAtMs !== undefined &&
                        acc.expiresAtMs - nowMs <= IAM_EXPIRING_THRESHOLD_MS
                          ? h(
                              'span',
                              {
                                style: STYLES['badgeWarn'],
                                title: status.desktopDetected
                                  ? t('accounts.iamExpiringHint')
                                  : t('composer.tokenExpiring'),
                              },
                              t('composer.tokenExpiring'),
                            )
                          : null,
                        acc.expiresAtMs
                          ? h(
                              'span',
                              { style: STYLES['badgeInfo'] },
                              new Date(acc.expiresAtMs).toISOString().slice(0, 10),
                            )
                          : null,
                      ),
                    ),
                    h(
                      'td',
                      { style: STYLES['td'] },
                      h(
                        'div',
                        { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
                        !acc.isActive
                          ? h(
                              'button',
                              {
                                type: 'button',
                                disabled: busy,
                                style: STYLES['btnSmall'],
                                onClick: () =>
                                  void postAccountAction(
                                    'select',
                                    { accountId: acc.accountId },
                                    `${t('accounts.active')}: ${displayName}`,
                                  ),
                              },
                              t('accounts.switch'),
                            )
                          : null,
                        h(
                          'button',
                          {
                            type: 'button',
                            disabled: busy,
                            style: STYLES['btnSmall'],
                            onClick: () =>
                              void postAccountAction(
                                'remove',
                                { accountId: acc.accountId },
                                `${t('accounts.remove')}: ${displayName}`,
                              ),
                          },
                          t('accounts.remove'),
                        ),
                      ),
                    ),
                  )
                }),
              ),
            ),
      ),

      // Add-account & logout toolbar
      h(
        'div',
        { style: STYLES['btnRow'] },
        h(
          'button',
          {
            type: 'button',
            disabled: busy || !status.desktopDetected,
            style: STYLES['btnPrimary'],
            onClick: () => void handleImportDesktop(),
          },
          t('action.importDesktop'),
        ),
        h(
          'button',
          {
            type: 'button',
            disabled: busy,
            style: STYLES['btnSecondary'],
            onClick: () => void handleStartQr(),
          },
          t('action.qrLogin'),
        ),
        h(
          'button',
          {
            type: 'button',
            disabled: busy,
            style: STYLES['btnSecondary'],
            onClick: () => void handleStartBrowser(),
          },
          t('action.browserLogin'),
        ),
        h(
          'button',
          {
            type: 'button',
            disabled: busy,
            style: STYLES['btnSecondary'],
            onClick: () =>
              setLoginFlow(prev => (prev.kind === 'manual' ? { kind: 'none' } : { kind: 'manual' })),
          },
          t('action.manualToken'),
        ),
        status.account.signedIn
          ? h(
              'button',
              {
                type: 'button',
                disabled: busy,
                style: STYLES['btnSecondary'],
                onClick: () => void handleLogout(),
              },
              t('action.logout'),
            )
          : null,
      ),

      // Active QR panel
      loginFlow.kind === 'qr'
        ? h(
            'div',
            {
              style: {
                marginTop: '12px',
                padding: '12px',
                borderRadius: '8px',
                border: '1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.3))',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'flex-start',
                gap: '8px',
              },
            },
            h('div', { style: { fontWeight: 600 } }, `${t('qr.hint')} [${loginFlow.status}]`),
            loginFlow.qrSvg
              ? h('img', {
                  src: `data:image/svg+xml;utf8,${encodeURIComponent(loginFlow.qrSvg)}`,
                  alt: 'Xiaohuanxiong QR Code',
                  width: 184,
                  height: 184,
                  style: { borderRadius: '8px', background: '#ffffff', padding: '6px' },
                })
              : null,
            h(
              'div',
              { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
              h(
                'a',
                { href: loginFlow.url, target: '_blank', rel: 'noreferrer' },
                t('action.openLink'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  style: STYLES['btnSecondary'],
                  onClick: () => setLoginFlow({ kind: 'none' }),
                },
                t('action.cancel'),
              ),
            ),
          )
        : null,

      // Active Browser OAuth panel
      loginFlow.kind === 'browser'
        ? h(
            'div',
            {
              style: {
                marginTop: '12px',
                padding: '12px',
                borderRadius: '8px',
                border: '1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.3))',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              },
            },
            h('div', { style: { fontWeight: 600 } }, `${t('browser.hint')} [${loginFlow.status}]`),
            h(
              'div',
              { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
              h(
                'a',
                { href: loginFlow.url, target: '_blank', rel: 'noreferrer' },
                t('action.openLink'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  style: STYLES['btnSecondary'],
                  onClick: () => setLoginFlow({ kind: 'none' }),
                },
                t('action.cancel'),
              ),
            ),
          )
        : null,

      // Manual Token Form
      loginFlow.kind === 'manual'
        ? h(
            'div',
            {
              style: {
                marginTop: '12px',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              },
            },
            h('input', {
              type: 'password',
              value: manualAccess,
              placeholder: t('token.accessPlaceholder'),
              style: STYLES['input'],
              onChange: (e: React.ChangeEvent<HTMLInputElement>) => setManualAccess(e.target.value),
            }),
            h('input', {
              type: 'password',
              value: manualRefresh,
              placeholder: t('token.refreshPlaceholder'),
              style: STYLES['input'],
              onChange: (e: React.ChangeEvent<HTMLInputElement>) => setManualRefresh(e.target.value),
            }),
            h('input', {
              type: 'text',
              value: manualIdentity,
              placeholder: t('token.identityPlaceholder'),
              style: STYLES['input'],
              onChange: (e: React.ChangeEvent<HTMLInputElement>) => setManualIdentity(e.target.value),
            }),
            h(
              'div',
              { style: { display: 'flex', gap: '8px' } },
              h(
                'button',
                {
                  type: 'button',
                  disabled: busy || manualAccess.trim() === '',
                  style: STYLES['btnPrimary'],
                  onClick: () => void handleSaveManualToken(),
                },
                t('action.saveToken'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  style: STYLES['btnSecondary'],
                  onClick: () => setLoginFlow({ kind: 'none' }),
                },
                t('action.cancel'),
              ),
            ),
          )
        : null,

      // Feedback banner
      notice !== null
        ? h(
            'div',
            {
              role: 'status',
              style: {
                marginTop: '10px',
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
    ),

    // 2. Multi-Account Pool & Auto-Failover
    status.pool !== undefined
      ? h(AccountPoolSection, {
          t,
          pool: status.pool,
          models: status.models,
          settingsScope,
          busy,
          onStatusUpdate: loadStatus,
        })
      : null,

    // 3. Batch Account Export / Import
    h(AccountTransferSection, {
      t,
      accounts,
      busy,
      onStatusUpdate: loadStatus,
    }),

    // 4. Preferences, Capabilities & Connectivity Probe
    h(
      'section',
      { style: STYLES['card'] },
      h('div', { style: { fontWeight: 700, marginBottom: '8px' } }, t('prefs.title')),
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '12px' } },
        h(
          'label',
          { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          h('input', {
            type: 'checkbox',
            checked: status.providerEnabled,
            disabled: !writable,
            onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
              void handleWritePref('enabled', e.target.checked),
          }),
          t('prefs.providerEnabled'),
        ),
        h(
          'label',
          { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          h('input', {
            type: 'checkbox',
            checked: status.autoImportDesktop,
            disabled: !writable,
            onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
              void handleWritePref('autoImportDesktop', e.target.checked),
          }),
          t('prefs.autoImportDesktop'),
        ),
        h(
          'label',
          { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          h('input', {
            type: 'checkbox',
            checked: status.includeHiddenModels,
            disabled: !writable,
            onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
              void handleWritePref('includeHiddenModels', e.target.checked),
          }),
          t('prefs.includeHidden'),
        ),
        h(
          'label',
          { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          h('input', {
            type: 'checkbox',
            checked: features.enableWebSearch,
            disabled: !writable,
            onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
              void handleWritePref('enableWebSearch', e.target.checked),
          }),
          t('prefs.enableWebSearch'),
        ),
        h(
          'label',
          { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          h('input', {
            type: 'checkbox',
            checked: features.enableImageTool,
            disabled: !writable,
            onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
              void handleWritePref('enableImageTool', e.target.checked),
          }),
          t('prefs.enableImageTool'),
        ),
        h(
          'label',
          { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          h('input', {
            type: 'checkbox',
            checked: features.showCreditsInMainUi,
            disabled: !writable,
            onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
              void handleWritePref('showCreditsInMainUi', e.target.checked),
          }),
          t('prefs.showCreditsInMainUi'),
        ),
        h(
          'label',
          { style: { display: 'flex', alignItems: 'center', gap: '8px', paddingLeft: '22px' } },
          h('span', null, `${t('prefs.creditPosition')}:`),
          h(
            'select',
            {
              value: features.creditPosition,
              disabled: !writable || !features.showCreditsInMainUi,
              style: STYLES['selectSmall'],
              onChange: (e: React.ChangeEvent<HTMLSelectElement>) =>
                void handleWritePref('creditPosition', e.target.value as XiaohuanxiongCreditPosition),
            },
            h('option', { value: 'composer' }, t('prefs.creditPosition.composer')),
            h('option', { value: 'stats' }, t('prefs.creditPosition.stats')),
          ),
        ),
        h(
          'label',
          { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          h('input', {
            type: 'checkbox',
            checked: features.showTurnPoints,
            disabled: !writable,
            onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
              void handleWritePref('showTurnPoints', e.target.checked),
          }),
          t('prefs.showTurnPoints'),
        ),
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
          h(
            'label',
            { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
            h('input', {
              type: 'checkbox',
              checked: features.rateLimitShield !== false,
              disabled: !writable,
              onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
                void handleWritePref('rateLimitShield', e.target.checked),
            }),
            t('prefs.rateLimitShield'),
          ),
          h(
            'div',
            { style: { paddingLeft: '22px', fontSize: '11px', opacity: 0.75, lineHeight: 1.45 } },
            t('prefs.rateLimitShieldHint'),
          ),
        ),
        h(
          'label',
          { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          h('span', null, `${t('prefs.defaultThinking')}:`),
          h(
            'select',
            {
              value: thinkingDraft,
              disabled: !writable,
              style: STYLES['selectSmall'],
              onChange: (e: React.ChangeEvent<HTMLSelectElement>) => {
                const next = e.target.value as '' | RaccoonThinkingLevel
                setThinkingDraft(next)
                void handleWritePref('defaultThinkingLevel', next)
              },
            },
            h('option', { value: '' }, t('prefs.thinkingAuto')),
            h('option', { value: 'off' }, t('prefs.thinkingOff')),
            h('option', { value: 'level_1' }, 'level_1'),
            h('option', { value: 'level_2' }, 'level_2'),
            h('option', { value: 'level_3' }, 'level_3'),
            h('option', { value: 'level_4' }, 'level_4'),
            h('option', { value: 'level_5' }, 'level_5'),
          ),
        ),
      ),

      // Single-model connectivity probe toolbar
      h(
        'div',
        { style: { ...STYLES['btnRow'], alignItems: 'center', marginTop: '12px' } },
        h(
          'select',
          {
            value: probeModelId,
            style: { ...STYLES['input'], width: 'auto', minWidth: '210px' },
            onChange: (e: React.ChangeEvent<HTMLSelectElement>) => setProbeModelId(e.target.value),
          },
          ...status.models.map(m =>
            h('option', { key: m.id, value: m.id }, `${m.name} (${m.id})`),
          ),
        ),
        h(
          'button',
          {
            type: 'button',
            disabled: busy || !status.account.signedIn,
            style: STYLES['btnSecondary'],
            onClick: () => void handleProbe(),
          },
          t('action.probeModel'),
        ),
        probeResult !== null
          ? h(
              'span',
              {
                style: probeResult.ok ? STYLES['badgeOk'] : STYLES['badgeWarn'],
              },
              probeResult.ok
                ? `OK (${probeResult.latencyMs}ms): ${probeResult.replyPreview || '200'}`
                : `Error (${probeResult.latencyMs}ms): ${probeResult.error ?? 'failed'}`,
            )
          : null,
      ),
    ),

    // 5. Model Catalog & Per-Model Vision Input Table
    h(
      'section',
      { style: STYLES['card'] },
      h(
        'div',
        { style: STYLES['headerRow'] },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          h('span', { style: { fontWeight: 700 } }, t('models.title')),
          h(
            'span',
            { style: STYLES['badgeInfo'] },
            `${status.models.filter(m => m.enabled).length} / ${status.models.length} (${status.catalogSource})`,
          ),
        ),
        h(
          'div',
          { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          h(
            'button',
            {
              type: 'button',
              disabled: busy || !status.account.signedIn,
              style: STYLES['btnPrimary'],
              onClick: () => void handleRefreshCatalog(),
            },
            t('action.refreshModels'),
          ),
          writable
            ? h(
                'button',
                {
                  type: 'button',
                  disabled: busy,
                  style: STYLES['btnSecondary'],
                  onClick: () => void handleSelectAllVisible(),
                },
                t('models.selectAll'),
              )
            : null,
          writable
            ? h(
                'button',
                {
                  type: 'button',
                  disabled: busy,
                  style: STYLES['btnSecondary'],
                  onClick: () => void handleWritePref('enabledModelIds', []),
                },
                t('models.resetDefault'),
              )
            : null,
        ),
      ),
      h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            flexWrap: 'wrap',
            marginTop: '10px',
            fontSize: '12px',
          },
        },
        h(
          'label',
          { style: { display: 'inline-flex', alignItems: 'center', gap: '8px' } },
          h('span', null, `${t('models.catalogRefreshHours')}:`),
          h('input', {
            type: 'number',
            min: 0,
            max: 24,
            step: 1,
            value: catalogRefreshDraft,
            disabled: !writable || busy,
            style: {
              ...STYLES['selectSmall'],
              width: '68px',
              fontVariantNumeric: 'tabular-nums',
            },
            onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
              setCatalogRefreshDraft(e.target.value),
            onBlur: () => void handleCatalogRefreshHoursCommit(),
            onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => {
              if (e.key === 'Enter') void handleCatalogRefreshHoursCommit()
            },
          }),
          h(
            'span',
            { style: { opacity: 0.72, fontSize: '11px' } },
            Number(catalogRefreshDraft) === 0
              ? t('models.catalogRefreshManual')
              : `${Math.min(24, Math.max(0, Math.floor(Number(catalogRefreshDraft) || 0)))}h`,
          ),
        ),
      ),
      h(
        'table',
        { style: STYLES['table'] },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            h('th', { style: STYLES['th'] }, ''),
            h('th', { style: STYLES['th'] }, t('models.col.model')),
            h('th', { style: STYLES['th'] }, t('models.col.context')),
            h('th', { style: STYLES['th'] }, t('models.col.capabilities')),
            h('th', { style: STYLES['th'] }, t('models.col.imageInput')),
            h('th', { style: STYLES['th'] }, t('models.col.multiplier')),
          ),
        ),
        h(
          'tbody',
          null,
          ...status.models.map(model => {
            const billing = resolveLiveModelBilling(model, nowMs)
            const imageChoice: 'auto' | 'on' | 'off' =
              model.imageInputOverride === undefined
                ? 'auto'
                : model.imageInputOverride
                  ? 'on'
                  : 'off'
            return h(
              'tr',
              { key: model.id },
              h(
                'td',
                { style: STYLES['td'] },
                h('input', {
                  type: 'checkbox',
                  checked: model.enabled,
                  disabled: !writable,
                  onChange: () => void handleToggleModel(model),
                }),
              ),
              h(
                'td',
                { style: STYLES['td'] },
                h('div', { style: { fontWeight: 600 } }, model.name),
                h('div', { style: { opacity: 0.7, fontSize: '11px' } }, model.id),
              ),
              h(
                'td',
                { style: STYLES['td'] },
                `${formatTokens(model.contextWindow)} / ${formatTokens(model.maxTokens)}`,
              ),
              h(
                'td',
                { style: STYLES['td'] },
                h(
                  'div',
                  { style: { display: 'flex', gap: '4px', flexWrap: 'wrap' } },
                  model.imageInputEnabled
                    ? h('span', { style: STYLES['badgeInfo'] }, 'Vision')
                    : null,
                  h(
                    'span',
                    { style: STYLES['badgeInfo'] },
                    model.canDisableThinking
                      ? `Thinking (off | ${model.thinkingLevels.join(',')})`
                      : `Thinking (${model.thinkingLevels.join(',')})`,
                  ),
                ),
              ),
              h(
                'td',
                { style: STYLES['td'] },
                h(
                  'select',
                  {
                    value: imageChoice,
                    disabled: !writable,
                    style: STYLES['selectSmall'],
                    onChange: (e: React.ChangeEvent<HTMLSelectElement>) =>
                      void handleModelImageInputChange(
                        model,
                        e.target.value as 'auto' | 'on' | 'off',
                      ),
                  },
                  h(
                    'option',
                    { value: 'auto' },
                    `${t('models.imageAuto')} (${model.multimodal ? 'ON' : 'OFF'})`,
                  ),
                  h('option', { value: 'on' }, t('models.imageOn')),
                  h('option', { value: 'off' }, t('models.imageOff')),
                ),
              ),
              h(
                'td',
                { style: STYLES['td'] },
                h(
                  'div',
                  { style: { display: 'flex', gap: '4px', alignItems: 'center', flexWrap: 'wrap' } },
                  h(
                    'span',
                    {
                      style: billing.isFree ? STYLES['badgeOk'] : STYLES['badgeInfo'],
                    },
                    formatMultiplier(billing.effectiveMultiplier),
                  ),
                  billing.isFree
                    ? h(
                        'span',
                        { style: STYLES['badgeOk'], title: billing.promoTooltip },
                        billing.promoText ?? t('models.promoFree'),
                      )
                    : billing.isDiscounted
                      ? h(
                          'span',
                          { style: STYLES['badgeWarn'], title: billing.promoTooltip },
                          billing.promoText ?? t('models.promoDiscount'),
                        )
                      : null,
                ),
              ),
            )
          }),
        ),
      ),
    ),

    // 6. Searched Desktop Paths summary
    h(
      'details',
      { style: { ...STYLES['card'], fontSize: '12px' } },
      h('summary', { style: { cursor: 'pointer', fontWeight: 600 } }, t('paths.title')),
      h(
        'ul',
        { style: { margin: '8px 0 0', paddingLeft: '18px' } },
        ...status.desktopCandidates.map(c =>
          h(
            'li',
            { key: c.label },
            h('code', null, c.label),
            ` — ${c.hasToken ? '✓ token found' : c.found ? 'file present (no token)' : 'not present'}`,
          ),
        ),
      ),
    ),

    // 7. Quiet GitHub Star encouragement bar
    h(
      'div',
      {
        style: {
          ...STYLES['card'],
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '10px',
          flexWrap: 'wrap',
          fontSize: '12px',
        },
      },
      h('span', { style: { opacity: 0.82 } }, t('footer.starPrompt')),
      h(
        'a',
        {
          href: XIAOHUANXIONG_GITHUB_URL,
          target: '_blank',
          rel: 'noreferrer',
          style: {
            ...STYLES['btnSecondary'],
            textDecoration: 'none',
            fontWeight: 600,
          },
        },
        t('footer.starButton'),
      ),
    ),
  )
}
