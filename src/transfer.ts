/**
 * Batch account export / preview / import for `dsh-connect-xiaohuanxiong`.
 *
 * Keeps token-free preview strictly separated from raw token material so
 * browser UI previews never receive `access_token` or `refresh_token`.
 */

import type {
  XiaohuanxiongTransferPreview,
  XiaohuanxiongTransferPreviewEntry,
  XiaohuanxiongTransferRecord,
} from './status-paths.ts'
import {
  decodeJwtClaims,
  xiaohuanxiongAccountId,
  type XiaohuanxiongCredential,
} from './store.ts'

function describeShape(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return `array(${value.length})`
  if (typeof value !== 'object') return typeof value
  const keys = Object.keys(value as Record<string, unknown>)
  return `object{${keys.slice(0, 6).join(', ')}}`
}

function stripRedundantRaw(record: Record<string, unknown>): XiaohuanxiongTransferRecord {
  const kept: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (key.endsWith('_raw')) continue
    kept[key] = value
  }
  return kept as unknown as XiaohuanxiongTransferRecord
}

function recordsOf(parsed: unknown, depth = 0): unknown[] | undefined {
  if (Array.isArray(parsed)) return parsed
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const root = parsed as Record<string, unknown>
  for (const key of ['accounts', 'data', 'records']) {
    const value = root[key]
    if (Array.isArray(value)) return value
  }
  if (depth >= 1) return undefined
  for (const key of ['data', 'result']) {
    const value = root[key]
    if (typeof value !== 'object' || value === null) continue
    const inner = recordsOf(value, depth + 1)
    if (inner !== undefined) return inner
  }
  return undefined
}

export function transferRecordOf(cred: XiaohuanxiongCredential): XiaohuanxiongTransferRecord {
  const accountId = cred.accountId ?? xiaohuanxiongAccountId(cred)
  return {
    account_id: accountId,
    access_token: cred.accessToken,
    ...(cred.refreshToken === undefined ? {} : { refresh_token: cred.refreshToken }),
    office_identity: cred.officeIdentity || 'personal',
    ...(cred.orgName === undefined ? {} : { org_name: cred.orgName }),
    ...(cred.userId === undefined ? {} : { user_id: cred.userId }),
    ...(cred.userUuid === undefined ? {} : { user_uuid: cred.userUuid }),
    ...(cred.userName === undefined ? {} : { user_name: cred.userName }),
    ...(cred.expiresAtSec === undefined ? {} : { expires_at_ms: cred.expiresAtSec * 1000 }),
    updated_at_ms: cred.updatedAtMs,
  }
}

export function parseTransferFile(text: string): XiaohuanxiongTransferRecord[] {
  if (text.trim() === '') throw new Error('transfer file is empty')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error: unknown) {
    throw new Error(
      `transfer file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const records = recordsOf(parsed)
  if (records === undefined) {
    throw new Error(
      `transfer file must be a JSON array of account records; found ${describeShape(parsed)}. ` +
        'Accepted wrappers: {"accounts": [...]}, {"data": [...]}, {"records": [...]}.',
    )
  }
  for (const [index, item] of records.entries()) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error(`transfer file item ${index + 1} is not an account object`)
    }
  }
  return records.map(item => stripRedundantRaw(item as Record<string, unknown>))
}

export function credentialOfTransferRecord(
  record: XiaohuanxiongTransferRecord,
  nowMs = Date.now(),
): XiaohuanxiongCredential {
  const accessToken =
    typeof record.access_token === 'string' ? record.access_token.trim() : ''
  if (accessToken === '') {
    throw new Error('transfer record is missing access_token')
  }
  const claims = decodeJwtClaims(accessToken)
  const officeIdentity =
    typeof record.office_identity === 'string' && record.office_identity.trim() !== ''
      ? record.office_identity.trim()
      : 'personal'
  const userId =
    typeof record.user_id === 'string' && record.user_id.trim() !== ''
      ? record.user_id.trim()
      : claims.id ?? claims.uid ?? claims.sub
  const userUuid =
    typeof record.user_uuid === 'string' && record.user_uuid.trim() !== ''
      ? record.user_uuid.trim()
      : undefined
  const userName =
    typeof record.user_name === 'string' && record.user_name.trim() !== ''
      ? record.user_name.trim()
      : claims.name
  const refreshToken =
    typeof record.refresh_token === 'string' && record.refresh_token.trim() !== ''
      ? record.refresh_token.trim()
      : undefined
  const expiresAtSec =
    typeof record.expires_at_ms === 'number' && Number.isFinite(record.expires_at_ms)
      ? Math.floor(record.expires_at_ms / 1000)
      : claims.exp
  const accountId =
    typeof record.account_id === 'string' && record.account_id.trim() !== ''
      ? record.account_id.trim()
      : xiaohuanxiongAccountId({
          accessToken,
          officeIdentity,
          ...(userId === undefined ? {} : { userId }),
          ...(userUuid === undefined ? {} : { userUuid }),
        })

  return {
    accountId,
    accessToken,
    ...(refreshToken === undefined ? {} : { refreshToken }),
    officeIdentity,
    ...(typeof record.org_name === 'string' && record.org_name.trim() !== ''
      ? { orgName: record.org_name.trim() }
      : {}),
    ...(userId === undefined ? {} : { userId }),
    ...(userUuid === undefined ? {} : { userUuid }),
    ...(userName === undefined ? {} : { userName }),
    isIamToken: claims.isIamToken,
    ...(claims.iat === undefined ? {} : { issuedAtSec: claims.iat }),
    ...(expiresAtSec === undefined ? {} : { expiresAtSec }),
    source: 'vault',
    updatedAtMs:
      typeof record.updated_at_ms === 'number' && Number.isFinite(record.updated_at_ms)
        ? record.updated_at_ms
        : nowMs,
  }
}

export function previewTransferFile(
  records: readonly XiaohuanxiongTransferRecord[],
  existingAccountIds: ReadonlySet<string>,
): XiaohuanxiongTransferPreview {
  const entries: XiaohuanxiongTransferPreviewEntry[] = []
  let validCount = 0
  let duplicateCount = 0
  let invalidCount = 0

  records.forEach((record, index) => {
    const hasToken =
      typeof record.access_token === 'string' && record.access_token.trim() !== ''
    if (!hasToken) {
      invalidCount += 1
      entries.push({
        index,
        accountId: typeof record.account_id === 'string' ? record.account_id : `item-${index + 1}`,
        officeIdentity:
          typeof record.office_identity === 'string' && record.office_identity.trim() !== ''
            ? record.office_identity.trim()
            : 'personal',
        hasToken: false,
        duplicate: false,
        valid: false,
        error: 'missing access_token',
      })
      return
    }
    const cred = credentialOfTransferRecord(record)
    const accountId = cred.accountId ?? xiaohuanxiongAccountId(cred)
    const duplicate = existingAccountIds.has(accountId)
    validCount += 1
    if (duplicate) duplicateCount += 1
    entries.push({
      index,
      accountId,
      ...(cred.userId === undefined ? {} : { userId: cred.userId }),
      ...(cred.userName === undefined ? {} : { userName: cred.userName }),
      officeIdentity: cred.officeIdentity,
      ...(cred.orgName === undefined ? {} : { orgName: cred.orgName }),
      hasToken: true,
      duplicate,
      valid: true,
      ...(cred.expiresAtSec === undefined ? {} : { expiresAtMs: cred.expiresAtSec * 1000 }),
    })
  })

  return {
    total: records.length,
    validCount,
    duplicateCount,
    invalidCount,
    entries,
  }
}
