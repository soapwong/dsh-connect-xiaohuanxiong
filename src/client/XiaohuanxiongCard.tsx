import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties, JSX } from 'react'
import {
  LOGIN_POLL_INTERVAL_MS,
  withLoginAction,
  XIAOHUANXIONG_GITHUB_URL,
  XIAOHUANXIONG_LOGOUT_PATH,
  XIAOHUANXIONG_MODELS_REFRESH_PATH,
  XIAOHUANXIONG_PROBE_PATH,
  XIAOHUANXIONG_STATUS_PATH,
  type XiaohuanxiongLoginPollResponse,
  type XiaohuanxiongLoginStartResponse,
  type XiaohuanxiongProbeResponse,
  type XiaohuanxiongWebModel,
  type XiaohuanxiongWebStatus,
} from '../status-paths.ts'
import { PluginIcon } from './icon.ts'
import type { XiaohuanxiongSettingsKey } from './locales.ts'
import { resolveRequestUrl } from './request-url.ts'

export interface SettingsScopeLike {
  set?: (key: string, value: unknown) => Promise<unknown> | unknown
  save?: (patch: Record<string, unknown>) => Promise<unknown> | unknown
}

export interface XiaohuanxiongCardInjected {
  t: (key: XiaohuanxiongSettingsKey) => string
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

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`
  if (n >= 1024) return `${Math.round(n / 1024)}K`
  return String(n)
}

const STYLES: Readonly<Record<string, CSSProperties>> = {
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: '16px',
    fontSize: '13px',
    lineHeight: 1.5,
    color: 'var(--dsh-fg, inherit)',
  },
  card: {
    border: '1px solid var(--dsh-border, rgba(148, 163, 184, 0.25))',
    borderRadius: '10px',
    padding: '14px 16px',
    background: 'var(--dsh-surface, rgba(15, 23, 42, 0.03))',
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
    color: '#10b981',
  },
  badgeWarn: {
    display: 'inline-flex',
    alignItems: 'center',
    padding: '2px 8px',
    borderRadius: '999px',
    fontSize: '11px',
    fontWeight: 600,
    background: 'rgba(245, 158, 11, 0.16)',
    color: '#d97706',
  },
  badgeInfo: {
    display: 'inline-flex',
    alignItems: 'center',
    padding: '2px 8px',
    borderRadius: '999px',
    fontSize: '11px',
    fontWeight: 500,
    background: 'rgba(59, 130, 246, 0.14)',
    color: '#3b82f6',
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
    border: '1px solid var(--dsh-border, rgba(148, 163, 184, 0.35))',
    background: 'transparent',
    color: 'inherit',
    fontSize: '12px',
    cursor: 'pointer',
  },
  input: {
    width: '100%',
    boxSizing: 'border-box',
    padding: '7px 10px',
    borderRadius: '7px',
    border: '1px solid var(--dsh-border, rgba(148, 163, 184, 0.35))',
    background: 'transparent',
    color: 'inherit',
    fontSize: '12px',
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
    borderBottom: '1px solid var(--dsh-border, rgba(148, 163, 184, 0.25))',
    opacity: 0.78,
    fontWeight: 600,
  },
  td: {
    padding: '7px 8px',
    borderBottom: '1px solid var(--dsh-border, rgba(148, 163, 184, 0.14))',
    verticalAlign: 'middle',
  },
}

async function writeSettingField(
  scope: SettingsScopeLike | undefined,
  key: string,
  value: unknown,
): Promise<boolean> {
  if (scope === undefined) return false
  try {
    if (typeof scope.set === 'function') {
      await scope.set(key, value)
      return true
    }
    if (typeof scope.save === 'function') {
      await scope.save({ [key]: value })
      return true
    }
  } catch {
    return false
  }
  return false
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
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadStatus = useCallback(async () => {
    try {
      const res = await fetch(resolveRequestUrl(XIAOHUANXIONG_STATUS_PATH), {
        headers: { accept: 'application/json' },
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
    void loadStatus()
  }, [loadStatus])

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
            setNotice({ tone: 'ok', text: `${t('status.signedIn')} (${poll.account?.userId ?? 'OK'})` })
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
  }, [loginFlow.kind, loginFlow.kind === 'qr' || loginFlow.kind === 'browser' ? loginFlow.loginId : '', loadStatus, t])

  const handleImportDesktop = async (): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      const res = await fetch(resolveRequestUrl(withLoginAction('import')), {
        method: 'POST',
        headers: { accept: 'application/json' },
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

  const handleToggleBooleanPref = async (
    field: 'enabled' | 'autoImportDesktop' | 'includeHiddenModels',
    nextVal: boolean,
  ): Promise<void> => {
    await writeSettingField(settingsScope, field, nextVal)
    await loadStatus()
  }

  const handleToggleModel = async (model: XiaohuanxiongWebModel): Promise<void> => {
    if (!status || !settingsScope) return
    const currentActive = status.models.filter(m => m.enabled).map(m => m.id)
    const nextIds = model.enabled
      ? currentActive.filter(id => id !== model.id)
      : [...currentActive, model.id]
    if (nextIds.length === 0) return
    await writeSettingField(settingsScope, 'enabledModelIds', nextIds)
    await loadStatus()
  }

  if (status === null) {
    return h('div', { className: 'dsm-xiaohuanxiong-root', style: STYLES['root'] }, t('status.loading'))
  }

  const sourceKey = `status.source.${status.account.source}` as XiaohuanxiongSettingsKey

  return h(
    'div',
    { className: 'dsm-xiaohuanxiong-root', style: STYLES['root'] },
    // 1. Header & Account Card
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
          { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          h(
            'span',
            { style: status.account.signedIn ? STYLES['badgeOk'] : STYLES['badgeWarn'] },
            status.account.signedIn ? t('status.signedIn') : t('status.signedOut'),
          ),
          h('span', { style: STYLES['badgeInfo'] }, `v${status.pluginVersion}`),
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
      // Desktop detection pill
      h(
        'div',
        { style: { marginTop: '10px', fontSize: '12px', opacity: 0.88 } },
        status.desktopDetected ? `✓ ${t('status.desktopReady')}` : `• ${t('status.desktopMissing')}`,
      ),
      // Signed-in account metadata
      status.account.signedIn
        ? h(
            'div',
            {
              style: {
                marginTop: '10px',
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                gap: '8px',
                fontSize: '12px',
              },
            },
            h('div', null, `${t('status.signedIn')}: `, h('b', null, t(sourceKey))),
            status.account.userId
              ? h('div', null, `${t('account.userId')}: `, h('code', null, status.account.userId))
              : null,
            status.account.userName
              ? h('div', null, `${t('account.userName')}: `, h('b', null, status.account.userName))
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
      // Auth action buttons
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
                border: '1px solid var(--dsh-border, rgba(148, 163, 184, 0.3))',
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
                border: '1px solid var(--dsh-border, rgba(148, 163, 184, 0.3))',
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

    // 2. Preferences & Connectivity Probe
    h(
      'section',
      { style: STYLES['card'] },
      h('div', { style: { fontWeight: 700, marginBottom: '8px' } }, t('prefs.title')),
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px' } },
        h(
          'label',
          { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          h('input', {
            type: 'checkbox',
            checked: status.providerEnabled,
            disabled: settingsScope === undefined,
            onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
              void handleToggleBooleanPref('enabled', e.target.checked),
          }),
          t('prefs.providerEnabled'),
        ),
        h(
          'label',
          { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          h('input', {
            type: 'checkbox',
            checked: status.autoImportDesktop,
            disabled: settingsScope === undefined,
            onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
              void handleToggleBooleanPref('autoImportDesktop', e.target.checked),
          }),
          t('prefs.autoImportDesktop'),
        ),
        h(
          'label',
          { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          h('input', {
            type: 'checkbox',
            checked: status.includeHiddenModels,
            disabled: settingsScope === undefined,
            onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
              void handleToggleBooleanPref('includeHiddenModels', e.target.checked),
          }),
          t('prefs.includeHidden'),
        ),
      ),
      // Probe toolbar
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

    // 3. Model Catalog Table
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
          settingsScope !== undefined
            ? h(
                'button',
                {
                  type: 'button',
                  disabled: busy,
                  style: STYLES['btnSecondary'],
                  onClick: () => {
                    void writeSettingField(settingsScope, 'enabledModelIds', []).then(() =>
                      loadStatus(),
                    )
                  },
                },
                t('models.resetDefault'),
              )
            : null,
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
            h('th', { style: STYLES['th'] }, t('models.col.multiplier')),
          ),
        ),
        h(
          'tbody',
          null,
          ...status.models.map(model =>
            h(
              'tr',
              { key: model.id },
              h(
                'td',
                { style: STYLES['td'] },
                h('input', {
                  type: 'checkbox',
                  checked: model.enabled,
                  disabled: settingsScope === undefined,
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
                  model.multimodal ? h('span', { style: STYLES['badgeInfo'] }, 'Vision') : null,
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
                  'span',
                  {
                    style:
                      model.billingEffectiveMultiplier === 0
                        ? STYLES['badgeOk']
                        : STYLES['badgeInfo'],
                  },
                  `x${model.billingEffectiveMultiplier.toFixed(2)}${model.billingStatusNote ? ` (${model.billingStatusNote})` : ''}`,
                ),
              ),
            ),
          ),
        ),
      ),
    ),

    // 4. Searched Desktop Paths summary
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
  )
}
