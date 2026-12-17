/**
 * Batch account JSON export & selective token-free preview/import section.
 *
 * - Export: multi-select accounts -> `POST /transfer?action=export` -> `<a download>` JSON file.
 * - Import: file picker -> `POST /transfer?action=preview` (token-free!) ->
 *   selective checkboxes -> `POST /transfer?action=import` -> refreshes card status.
 */

import { createElement as h, useEffect, useRef, useState } from 'react'
import type { CSSProperties, JSX } from 'react'
import {
  withRouteAction,
  XIAOHUANXIONG_TRANSFER_PATH,
  type XiaohuanxiongTransferPreview,
  type XiaohuanxiongWebAccountSummary,
  type XiaohuanxiongWebStatus,
} from '../status-paths.ts'
import type { XiaohuanxiongSettingsKey } from './locales.ts'
import { resolveRequestUrl } from './request-url.ts'

export interface AccountTransferSectionProps {
  t: (key: XiaohuanxiongSettingsKey, params?: Record<string, unknown>) => string
  accounts: readonly XiaohuanxiongWebAccountSummary[]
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
  btnRow: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: '8px',
    marginTop: '8px',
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
  dialog: {
    marginTop: '10px',
    padding: '12px',
    borderRadius: '8px',
    border: '1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.3))',
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    fontSize: '12px',
  },
  list: {
    listStyle: 'none',
    margin: 0,
    padding: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
  },
}

function defaultExportFileName(): string {
  const pad = (v: number): string => String(v).padStart(2, '0')
  const now = new Date()
  return `xiaohuanxiong-accounts-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.json`
}

function triggerJsonDownload(fileName: string, payload: unknown): void {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
}

export function AccountTransferSection(props: AccountTransferSectionProps): JSX.Element {
  const { t, accounts, busy = false, onStatusUpdate } = props
  const [mode, setMode] = useState<'none' | 'export' | 'import'>('none')
  const [exportIds, setExportIds] = useState<ReadonlySet<string>>(new Set())
  const [preview, setPreview] = useState<XiaohuanxiongTransferPreview | undefined>(undefined)
  const [importIndexes, setImportIndexes] = useState<ReadonlySet<number>>(new Set())
  const [working, setWorking] = useState(false)
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null)

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const importTextRef = useRef('')
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const closePanel = (): void => {
    setMode('none')
    setExportIds(new Set())
    setPreview(undefined)
    setImportIndexes(new Set())
  }

  const openExportPanel = (): void => {
    setNotice(null)
    setExportIds(new Set(accounts.map(a => a.accountId)))
    setMode('export')
  }

  const runExport = async (): Promise<void> => {
    if (exportIds.size === 0 || working) return
    setWorking(true)
    setNotice(null)
    try {
      const res = await fetch(
        resolveRequestUrl(withRouteAction(XIAOHUANXIONG_TRANSFER_PATH, 'export')),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ accountIds: [...exportIds] }),
        },
      )
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        version?: number
        exportedAt?: string
        accounts?: unknown
        error?: string
      }
      if (!mountedRef.current) return
      if (!res.ok || body.ok === false || !Array.isArray(body.accounts)) {
        throw new Error(body.error ?? `HTTP ${res.status}`)
      }
      const fileName = defaultExportFileName()
      triggerJsonDownload(fileName, {
        version: body.version ?? 1,
        exportedAt: body.exportedAt ?? new Date().toISOString(),
        accounts: body.accounts,
      })
      closePanel()
      setNotice({
        tone: 'ok',
        text: `${t('transfer.exported')}: ${fileName} (${body.accounts.length})`,
      })
    } catch (err: unknown) {
      if (mountedRef.current) {
        setNotice({
          tone: 'err',
          text: err instanceof Error ? err.message : String(err),
        })
      }
    } finally {
      if (mountedRef.current) setWorking(false)
    }
  }

  const handleFilePicked = async (file: File): Promise<void> => {
    setWorking(true)
    setNotice(null)
    setPreview(undefined)
    setImportIndexes(new Set())
    setMode('import')
    try {
      const text = await file.text()
      importTextRef.current = text
      const res = await fetch(
        resolveRequestUrl(withRouteAction(XIAOHUANXIONG_TRANSFER_PATH, 'preview')),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ text }),
        },
      )
      const body = (await res.json().catch(() => ({}))) as Partial<XiaohuanxiongTransferPreview> & {
        ok?: boolean
        error?: string
      }
      if (!mountedRef.current) return
      if (!res.ok || body.ok === false || !Array.isArray(body.entries)) {
        throw new Error(body.error ?? `HTTP ${res.status}`)
      }
      const normalized: XiaohuanxiongTransferPreview = {
        total: body.total ?? body.entries.length,
        validCount: body.validCount ?? body.entries.filter(e => e.valid).length,
        duplicateCount: body.duplicateCount ?? body.entries.filter(e => e.duplicate).length,
        invalidCount: body.invalidCount ?? body.entries.filter(e => !e.valid).length,
        entries: body.entries,
      }
      setPreview(normalized)
      setImportIndexes(
        new Set(normalized.entries.filter(e => e.valid && e.hasToken).map(e => e.index)),
      )
    } catch (err: unknown) {
      if (mountedRef.current) {
        closePanel()
        setNotice({
          tone: 'err',
          text: err instanceof Error ? err.message : String(err),
        })
      }
    } finally {
      if (mountedRef.current) setWorking(false)
    }
  }

  const runImport = async (): Promise<void> => {
    if (preview === undefined || importIndexes.size === 0 || importTextRef.current === '' || working) {
      return
    }
    setWorking(true)
    setNotice(null)
    try {
      const res = await fetch(
        resolveRequestUrl(withRouteAction(XIAOHUANXIONG_TRANSFER_PATH, 'import')),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({
            text: importTextRef.current,
            indexes: [...importIndexes],
          }),
        },
      )
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        imported?: number
        updated?: number
        skipped?: number
        error?: string
        status?: XiaohuanxiongWebStatus
      }
      if (!mountedRef.current) return
      if (!res.ok || body.ok === false) {
        throw new Error(body.error ?? `HTTP ${res.status}`)
      }
      const importedCount = body.imported ?? 0
      const updatedCount = body.updated ?? 0
      const skippedCount = body.skipped ?? 0
      const details: string[] = []
      if (updatedCount > 0) details.push(`${updatedCount} updated`)
      if (skippedCount > 0) details.push(`${skippedCount} skipped`)
      closePanel()
      importTextRef.current = ''
      setNotice({
        tone: 'ok',
        text: `${t('transfer.imported')}: ${importedCount}${details.length > 0 ? ` (${details.join(', ')})` : ''}`,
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
      if (mountedRef.current) setWorking(false)
    }
  }

  const isDisabled = working || busy

  return h(
    'section',
    { style: STYLES['card'], 'aria-label': t('transfer.title') },
    h('div', { style: { fontWeight: 700 } }, t('transfer.title')),
    h(
      'div',
      { style: STYLES['btnRow'] },
      h(
        'button',
        {
          type: 'button',
          disabled: isDisabled || accounts.length === 0,
          style: STYLES['btnSecondary'],
          onClick: openExportPanel,
        },
        t('transfer.export'),
      ),
      h(
        'button',
        {
          type: 'button',
          disabled: isDisabled,
          style: STYLES['btnSecondary'],
          onClick: () => fileInputRef.current?.click(),
        },
        t('transfer.import'),
      ),
    ),
    h('input', {
      ref: fileInputRef,
      type: 'file',
      accept: 'application/json,.json',
      style: { display: 'none' },
      onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0]
        e.target.value = ''
        if (file !== undefined) {
          void handleFilePicked(file)
        }
      },
    }),
    notice !== null
      ? h(
          'div',
          {
            role: 'status',
            style: {
              marginTop: '8px',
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
    // Export selection dialog
    mode === 'export'
      ? h(
          'div',
          { role: 'dialog', 'aria-label': t('transfer.export'), style: STYLES['dialog'] },
          h('div', { style: { opacity: 0.8 } }, t('transfer.exportHint')),
          h(
            'div',
            { style: { display: 'flex', gap: '8px' } },
            h(
              'button',
              {
                type: 'button',
                style: STYLES['btnSecondary'],
                onClick: () => setExportIds(new Set(accounts.map(a => a.accountId))),
              },
              t('transfer.selectAll'),
            ),
            h(
              'button',
              {
                type: 'button',
                style: STYLES['btnSecondary'],
                onClick: () => setExportIds(new Set()),
              },
              t('transfer.selectNone'),
            ),
          ),
          h(
            'ul',
            { style: STYLES['list'] },
            ...accounts.map(acc => {
              const label = acc.userName || acc.accountId
              const workspace =
                acc.orgName ||
                (acc.officeIdentity === 'personal' ? t('accounts.personal') : acc.officeIdentity)
              return h(
                'li',
                { key: acc.accountId },
                h(
                  'label',
                  { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } },
                  h('input', {
                    type: 'checkbox',
                    checked: exportIds.has(acc.accountId),
                    onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
                      const next = new Set(exportIds)
                      if (e.target.checked) next.add(acc.accountId)
                      else next.delete(acc.accountId)
                      setExportIds(next)
                    },
                  }),
                  h('span', { style: { fontWeight: 600 } }, label),
                  h('span', { style: { opacity: 0.7 } }, `(${workspace})`),
                ),
              )
            }),
          ),
          h(
            'div',
            { style: { display: 'flex', gap: '8px' } },
            h(
              'button',
              {
                type: 'button',
                disabled: isDisabled || exportIds.size === 0,
                style: STYLES['btnPrimary'],
                onClick: () => void runExport(),
              },
              `${t('transfer.exportConfirm')} (${exportIds.size})`,
            ),
            h(
              'button',
              {
                type: 'button',
                disabled: working,
                style: STYLES['btnSecondary'],
                onClick: closePanel,
              },
              t('action.cancel'),
            ),
          ),
        )
      : null,
    // Token-free import preview dialog
    mode === 'import'
      ? h(
          'div',
          { role: 'dialog', 'aria-label': t('transfer.import'), style: STYLES['dialog'] },
          preview === undefined
            ? h('div', null, t('transfer.importPreviewing'))
            : h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                h(
                  'div',
                  { style: { opacity: 0.85 } },
                  `Total: ${preview.total} · Valid: ${preview.validCount} · Duplicate: ${preview.duplicateCount} · Invalid: ${preview.invalidCount}`,
                ),
                h(
                  'ul',
                  { style: STYLES['list'] },
                  ...preview.entries.map(entry => {
                    const label = entry.userName || entry.accountId
                    const workspace =
                      entry.orgName ||
                      (entry.officeIdentity === 'personal'
                        ? t('accounts.personal')
                        : entry.officeIdentity)
                    const selectable = entry.valid && entry.hasToken
                    return h(
                      'li',
                      { key: entry.index },
                      h(
                        'label',
                        {
                          style: {
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '6px',
                            opacity: selectable ? 1 : 0.6,
                            cursor: selectable ? 'pointer' : 'default',
                          },
                        },
                        h('input', {
                          type: 'checkbox',
                          disabled: !selectable || working,
                          checked: importIndexes.has(entry.index),
                          onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
                            const next = new Set(importIndexes)
                            if (e.target.checked) next.add(entry.index)
                            else next.delete(entry.index)
                            setImportIndexes(next)
                          },
                        }),
                        h('span', { style: { fontWeight: 600 } }, label),
                        h('span', { style: { opacity: 0.75 } }, `(${workspace})`),
                        entry.duplicate
                          ? h('span', { style: { color: '#d97706' } }, `· ${t('transfer.duplicate')}`)
                          : null,
                        !selectable
                          ? h(
                              'span',
                              { style: { color: '#ef4444' } },
                              `· ${entry.error ?? t('transfer.noToken')}`,
                            )
                          : null,
                      ),
                    )
                  }),
                ),
                h(
                  'div',
                  { style: { display: 'flex', gap: '8px' } },
                  h(
                    'button',
                    {
                      type: 'button',
                      disabled: isDisabled || importIndexes.size === 0,
                      style: STYLES['btnPrimary'],
                      onClick: () => void runImport(),
                    },
                    `${t('transfer.importConfirm')} (${importIndexes.size})`,
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      disabled: working,
                      style: STYLES['btnSecondary'],
                      onClick: closePanel,
                    },
                    t('action.cancel'),
                  ),
                ),
              ),
        )
      : null,
  )
}
