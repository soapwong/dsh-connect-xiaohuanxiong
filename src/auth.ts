/**
 * SenseTime Xiaohuanxiong (`https://xiaohuanxiong.com`) authentication flows:
 * 1. `/api/web/auth/v1/user_info` verification + IAM `200901` `/api/web/auth/v1/iam/confirm`
 * 2. Non-IAM token refresh (`/api/web/auth/v1/refresh` at `exp - 300s` or `401`/`200003`)
 * 3. Browser Loopback OAuth (`127.0.0.1:<port>/auth/callback` -> `/api/web/auth/v1/login_with_authorization_code`)
 * 4. QR Code login (`/login/mp` + 2s polling `/api/web/auth/v1/login_with_qrcode_code`)
 * 5. Manual token & one-click Desktop `auth.json` import verification
 */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { release as osRelease } from 'node:os'
import { renderQrSvg } from './qr.ts'
import type {
  XiaohuanxiongAccountMode,
  XiaohuanxiongLoginPollResponse,
  XiaohuanxiongLoginStartResponse,
  XiaohuanxiongOrgInfo,
  XiaohuanxiongPoolStrategy,
} from './status-paths.ts'
import { rankPool, type PoolMemberInput } from './account-pool.ts'
import type { XiaohuanxiongPoolStore } from './account-pool-store.ts'
import {
  canonicalAccountId,
  decodeJwtClaims,
  isCredentialExpired,
  isSameXiaohuanxiongAccount,
  redactSecrets,
  toWebAccount,
  type XiaohuanxiongCredential,
  type XiaohuanxiongCredentialStore,
} from './store.ts'

export const XIAOHUANXIONG_DEFAULT_ORIGIN = 'https://xiaohuanxiong.com'
export const XIAOHUANXIONG_CLIENT_VERSION = '1.3.3'
export const AUTH_REFRESH_WINDOW_SEC = 300
export const AUTH_REJECT_CODES = new Set([200003, 200009])
export const IAM_CONFIRM_REQUIRED_CODE = 200901
export const OAUTH_CODE_EXPIRED_CODE = 200035
export const LOGIN_SESSION_TTL_MS = 5 * 60_000

export type FetchLike = typeof globalThis.fetch

export class XiaohuanxiongAuthError extends Error {
  readonly code: 'AUTH_REQUIRED' | 'AUTH_EXPIRED' | 'OAUTH_CODE_EXPIRED' | 'AUTH_FAILED'
  readonly httpStatus?: number
  readonly bizCode?: number

  constructor(
    code: 'AUTH_REQUIRED' | 'AUTH_EXPIRED' | 'OAUTH_CODE_EXPIRED' | 'AUTH_FAILED',
    message: string,
    details?: { httpStatus?: number; bizCode?: number },
  ) {
    super(redactSecrets(message))
    this.name = 'XiaohuanxiongAuthError'
    this.code = code
    if (details?.httpStatus !== undefined) this.httpStatus = details.httpStatus
    if (details?.bizCode !== undefined) this.bizCode = details.bizCode
  }
}

export function isXiaohuanxiongAuthError(error: unknown): error is XiaohuanxiongAuthError {
  return error instanceof XiaohuanxiongAuthError
}

export class XiaohuanxiongPoolRoutingError extends Error {
  readonly code: 'POOL_ALL_COOLING' | 'POOL_NO_HEALTHY'
  readonly httpStatus: number
  readonly retryAfterMs?: number
  readonly earliestRetryAtMs?: number
  readonly reason?: string

  constructor(
    code: 'POOL_ALL_COOLING' | 'POOL_NO_HEALTHY',
    message: string,
    details: {
      httpStatus: number
      retryAfterMs?: number
      earliestRetryAtMs?: number
      reason?: string
    },
  ) {
    super(redactSecrets(message))
    this.name = 'XiaohuanxiongPoolRoutingError'
    this.code = code
    this.httpStatus = details.httpStatus
    if (details.retryAfterMs !== undefined) this.retryAfterMs = details.retryAfterMs
    if (details.earliestRetryAtMs !== undefined) this.earliestRetryAtMs = details.earliestRetryAtMs
    if (details.reason !== undefined) this.reason = details.reason
  }
}

export function isXiaohuanxiongPoolRoutingError(
  error: unknown,
): error is XiaohuanxiongPoolRoutingError {
  return error instanceof XiaohuanxiongPoolRoutingError
}

export type XiaohuanxiongRoutingResult =
  | {
      kind: 'candidates'
      credentials: XiaohuanxiongCredential[]
    }
  | {
      kind: 'all-cooling'
      earliestRetryAtMs: number
      earliestAccountId: string
      earliestCredential: XiaohuanxiongCredential
      coolingCount: number
      totalInPool: number
    }
  | {
      kind: 'no-healthy'
      reason: string
    }

export function clientPlatformTag(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  const osName = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'linux'
  const archName = arch === 'arm64' ? 'arm64' : arch === 'ia32' ? 'x86' : 'x64'
  return `desktop-${osName}-${archName}`
}

export function buildClientMetadataHeaders(officeIdentity?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'x-client-name': 'raccoon-work',
    'x-client-platform': clientPlatformTag(),
    'x-client-version': XIAOHUANXIONG_CLIENT_VERSION,
    'x-client-os-version': osRelease(),
    'x-client-channel': 'official',
  }
  if (officeIdentity !== undefined && officeIdentity !== '' && officeIdentity !== 'personal') {
    headers['X-Org-Code'] = officeIdentity
  }
  return headers
}

export interface UserInfoResult {
  userId: string
  userUuid?: string
  userName?: string
  officeIdentity: string
  orgName?: string
  orgs?: XiaohuanxiongOrgInfo[]
}

export interface AuthHttpOptions {
  origin?: string
  fetch?: FetchLike
  signal?: AbortSignal
}

function originOf(options?: AuthHttpOptions): string {
  return (options?.origin ?? XIAOHUANXIONG_DEFAULT_ORIGIN).replace(/\/+$/u, '')
}

function fetchOf(options?: AuthHttpOptions): FetchLike {
  return options?.fetch ?? globalThis.fetch
}

async function parseJsonEnvelope(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text()
  try {
    const parsed = JSON.parse(text) as unknown
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // handled below
  }
  throw new XiaohuanxiongAuthError(
    res.status === 401 ? 'AUTH_EXPIRED' : 'AUTH_FAILED',
    `Xiaohuanxiong auth endpoint returned non-JSON response (HTTP ${res.status})`,
    { httpStatus: res.status },
  )
}

/**
 * Verify an `access_token` against `GET /api/web/auth/v1/user_info`.
 * Automatically handles IAM `200901` by calling `POST /api/web/auth/v1/iam/confirm`
 * and retrying `user_info`.
 */
export async function fetchUserInfo(
  accessToken: string,
  officeIdentityHint = 'personal',
  options?: AuthHttpOptions,
): Promise<UserInfoResult> {
  const base = originOf(options)
  const doFetch = fetchOf(options)
  const claims = decodeJwtClaims(accessToken)

  const getOnce = async (): Promise<{ res: Response; body: Record<string, unknown> }> => {
    const res = await doFetch(`${base}/api/web/auth/v1/user_info`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        ...buildClientMetadataHeaders(officeIdentityHint),
      },
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
    })
    const body = await parseJsonEnvelope(res)
    return { res, body }
  }

  let { res, body } = await getOnce()
  let code = typeof body['code'] === 'number' ? body['code'] : undefined

  // IAM first-login confirmation flow (`200901`)
  if (code === IAM_CONFIRM_REQUIRED_CODE && claims.isIamToken) {
    const confirmRes = await doFetch(`${base}/api/web/auth/v1/iam/confirm`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...buildClientMetadataHeaders(officeIdentityHint),
      },
      body: '{}',
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
    })
    await confirmRes.text().catch(() => '')
    ;({ res, body } = await getOnce())
    code = typeof body['code'] === 'number' ? body['code'] : undefined
  }

  if (res.status === 401 || (code !== undefined && AUTH_REJECT_CODES.has(code))) {
    const msg = typeof body['message'] === 'string' ? body['message'] : 'Token rejected or expired'
    throw new XiaohuanxiongAuthError('AUTH_EXPIRED', msg, {
      httpStatus: res.status,
      ...(code === undefined ? {} : { bizCode: code }),
    })
  }

  if (!res.ok || (code !== undefined && code !== 0)) {
    const msg =
      typeof body['message'] === 'string' ? body['message'] : `user_info failed (HTTP ${res.status})`
    throw new XiaohuanxiongAuthError('AUTH_FAILED', msg, {
      httpStatus: res.status,
      ...(code === undefined ? {} : { bizCode: code }),
    })
  }

  const data =
    typeof body['data'] === 'object' && body['data'] !== null
      ? (body['data'] as Record<string, unknown>)
      : {}

  const userId =
    typeof data['id'] === 'string' && data['id'] !== ''
      ? data['id']
      : typeof data['id'] === 'number'
        ? String(data['id'])
        : claims.id ?? claims.uid ?? claims.sub ?? 'unknown'

  const userUuid = typeof data['uuid'] === 'string' && data['uuid'] !== '' ? data['uuid'] : undefined
  const userName =
    typeof data['name'] === 'string' && data['name'].trim() !== ''
      ? data['name'].trim()
      : typeof data['nickname'] === 'string' && data['nickname'].trim() !== ''
        ? data['nickname'].trim()
        : claims.name

  const officeIdentity =
    officeIdentityHint && officeIdentityHint !== 'personal'
      ? officeIdentityHint
      : typeof data['office_identity'] === 'string' && data['office_identity'].trim() !== ''
        ? data['office_identity'].trim()
        : 'personal'

  let orgName: string | undefined
  const orgs: XiaohuanxiongOrgInfo[] = []
  if (Array.isArray(data['orgs'])) {
    for (const org of data['orgs']) {
      if (typeof org === 'object' && org !== null) {
        const o = org as Record<string, unknown>
        const orgCode =
          typeof o['org_code'] === 'string' && o['org_code'].trim() !== ''
            ? o['org_code'].trim()
            : typeof o['code'] === 'string' && o['code'].trim() !== ''
              ? o['code'].trim()
              : ''
        const name =
          typeof o['name'] === 'string' && o['name'].trim() !== ''
            ? o['name'].trim()
            : typeof o['org_name'] === 'string' && o['org_name'].trim() !== ''
              ? o['org_name'].trim()
              : orgCode
        const role =
          typeof o['role'] === 'string' && o['role'].trim() !== '' ? o['role'].trim() : undefined
        if (orgCode !== '') {
          orgs.push({
            orgCode,
            orgName: name,
            ...(role === undefined ? {} : { role }),
          })
          if (officeIdentity !== 'personal' && orgCode === officeIdentity) {
            orgName = name
          }
        }
      }
    }
  }

  return {
    userId,
    ...(userUuid === undefined ? {} : { userUuid }),
    ...(userName === undefined ? {} : { userName }),
    officeIdentity,
    ...(orgName === undefined ? {} : { orgName }),
    ...(orgs.length > 0 ? { orgs } : {}),
  }
}

/**
 * Refresh a legacy non-IAM token via `POST /api/web/auth/v1/refresh`.
 * Note: IAM tokens (`iss.endsWith('/iam')`) have a 30-day lifetime and no refresh grant.
 */
export async function refreshAccessToken(
  refreshToken: string,
  currentAccessToken?: string,
  options?: AuthHttpOptions,
): Promise<{ accessToken: string; refreshToken: string }> {
  const base = originOf(options)
  const doFetch = fetchOf(options)

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...buildClientMetadataHeaders(),
  }
  if (currentAccessToken) {
    headers['Authorization'] = `Bearer ${currentAccessToken}`
  }

  const res = await doFetch(`${base}/api/web/auth/v1/refresh`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ refresh_token: refreshToken }),
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
  })
  const body = await parseJsonEnvelope(res)
  const code = typeof body['code'] === 'number' ? body['code'] : undefined

  if (res.status === 401 || (code !== undefined && AUTH_REJECT_CODES.has(code))) {
    const msg = typeof body['message'] === 'string' ? body['message'] : 'Refresh token expired'
    throw new XiaohuanxiongAuthError('AUTH_EXPIRED', msg, {
      httpStatus: res.status,
      ...(code === undefined ? {} : { bizCode: code }),
    })
  }
  if (!res.ok || (code !== undefined && code !== 0)) {
    const msg =
      typeof body['message'] === 'string' ? body['message'] : `Token refresh failed (HTTP ${res.status})`
    throw new XiaohuanxiongAuthError('AUTH_FAILED', msg, {
      httpStatus: res.status,
      ...(code === undefined ? {} : { bizCode: code }),
    })
  }

  const data =
    typeof body['data'] === 'object' && body['data'] !== null
      ? (body['data'] as Record<string, unknown>)
      : {}
  const nextAccess =
    typeof data['access_token'] === 'string' && data['access_token'].trim() !== ''
      ? data['access_token'].trim()
      : typeof data['token'] === 'string' && data['token'].trim() !== ''
        ? data['token'].trim()
        : ''
  if (nextAccess === '') {
    throw new XiaohuanxiongAuthError('AUTH_FAILED', 'Refresh endpoint returned empty access_token')
  }
  const nextRefresh =
    typeof data['refresh_token'] === 'string' && data['refresh_token'].trim() !== ''
      ? data['refresh_token'].trim()
      : refreshToken
  return { accessToken: nextAccess, refreshToken: nextRefresh }
}

/**
 * Generate a 45-char QR code session token matching `/^\d{13}[a-f0-9]{32}$/`.
 */
export function generateQrCodeToken(nowMs = Date.now()): string {
  return `${String(nowMs).padStart(13, '0')}${randomBytes(16).toString('hex')}`
}

export function buildQrLoginUrl(qrcodeCode: string, origin = XIAOHUANXIONG_DEFAULT_ORIGIN): string {
  const base = origin.replace(/\/+$/u, '')
  return `${base}/login/mp?code=${encodeURIComponent(qrcodeCode)}&appname=%E5%B0%8F%E6%B5%A3%E7%86%8A%E5%AE%98%E7%BD%91`
}

export interface QrPollStepResult {
  status: 'pending' | 'logging' | 'canceled' | 'expired' | 'success'
  accessToken?: string
  refreshToken?: string
  officeIdentity?: string
  orgName?: string
  orgRole?: string
  expiredAtSec?: number
}

export async function pollQrLoginCode(
  qrcodeCode: string,
  options?: AuthHttpOptions,
): Promise<QrPollStepResult> {
  const base = originOf(options)
  const doFetch = fetchOf(options)
  const res = await doFetch(`${base}/api/web/auth/v1/login_with_qrcode_code`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...buildClientMetadataHeaders(),
    },
    body: JSON.stringify({ qrcode_code: qrcodeCode }),
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
  })
  const body = await parseJsonEnvelope(res)
  const code = typeof body['code'] === 'number' ? body['code'] : undefined
  if (!res.ok || (code !== undefined && code !== 0)) {
    const msg =
      typeof body['message'] === 'string' ? body['message'] : `QR poll failed (HTTP ${res.status})`
    throw new XiaohuanxiongAuthError('AUTH_FAILED', msg, {
      httpStatus: res.status,
      ...(code === undefined ? {} : { bizCode: code }),
    })
  }

  const data =
    typeof body['data'] === 'object' && body['data'] !== null
      ? (body['data'] as Record<string, unknown>)
      : {}
  const rawStatus = typeof data['status'] === 'string' ? data['status'] : 'pending'
  const expiredAtSec =
    typeof data['expired_at'] === 'number' && Number.isFinite(data['expired_at'])
      ? data['expired_at']
      : undefined

  if (expiredAtSec !== undefined && Math.floor(Date.now() / 1000) >= expiredAtSec && rawStatus !== 'success') {
    return { status: 'expired', expiredAtSec }
  }

  if (rawStatus === 'canceled' || rawStatus === 'cancelled') {
    return { status: 'canceled', ...(expiredAtSec === undefined ? {} : { expiredAtSec }) }
  }
  if (rawStatus === 'expired') {
    return { status: 'expired', ...(expiredAtSec === undefined ? {} : { expiredAtSec }) }
  }
  if (rawStatus === 'success') {
    const accessToken =
      typeof data['access_token'] === 'string' && data['access_token'].trim() !== ''
        ? data['access_token'].trim()
        : typeof data['token'] === 'string' && data['token'].trim() !== ''
          ? data['token'].trim()
          : undefined
    if (accessToken === undefined) {
      throw new XiaohuanxiongAuthError('AUTH_FAILED', 'QR login succeeded without access_token')
    }
    const refreshToken =
      typeof data['refresh_token'] === 'string' && data['refresh_token'].trim() !== ''
        ? data['refresh_token'].trim()
        : undefined
    const officeIdentity =
      typeof data['office_identity'] === 'string' && data['office_identity'].trim() !== ''
        ? data['office_identity'].trim()
        : 'personal'
    const orgName =
      typeof data['office_org_name'] === 'string' && data['office_org_name'].trim() !== ''
        ? data['office_org_name'].trim()
        : undefined
    const orgRole =
      typeof data['office_org_role'] === 'string' && data['office_org_role'].trim() !== ''
        ? data['office_org_role'].trim()
        : undefined
    return {
      status: 'success',
      accessToken,
      ...(refreshToken === undefined ? {} : { refreshToken }),
      officeIdentity,
      ...(orgName === undefined ? {} : { orgName }),
      ...(orgRole === undefined ? {} : { orgRole }),
      ...(expiredAtSec === undefined ? {} : { expiredAtSec }),
    }
  }

  return {
    status: rawStatus === 'logging' ? 'logging' : 'pending',
    ...(expiredAtSec === undefined ? {} : { expiredAtSec }),
  }
}

export function buildBrowserAuthorizeUrl(
  port: number,
  state: string,
  origin = XIAOHUANXIONG_DEFAULT_ORIGIN,
): string {
  const base = origin.replace(/\/+$/u, '')
  const redirect = `http://127.0.0.1:${port}/auth/callback`
  return (
    `${base}/authorize?login_source=desktop` +
    `&appname=%E5%8A%9E%E5%85%AC%E5%B0%8F%E6%B5%A3%E7%86%8A%E5%AE%A2%E6%88%B7%E7%AB%AF` +
    `&desktop_callback=loopback` +
    `&redirect=${encodeURIComponent(redirect)}` +
    `&state=${encodeURIComponent(state)}`
  )
}

export async function exchangeAuthorizationCode(
  authorizationCode: string,
  options?: AuthHttpOptions,
): Promise<{
  accessToken: string
  refreshToken?: string
  officeIdentity: string
  orgName?: string
  orgRole?: string
}> {
  const base = originOf(options)
  const doFetch = fetchOf(options)
  const res = await doFetch(`${base}/api/web/auth/v1/login_with_authorization_code`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...buildClientMetadataHeaders(),
    },
    body: JSON.stringify({ authorization_code: authorizationCode }),
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
  })
  const body = await parseJsonEnvelope(res)
  const code = typeof body['code'] === 'number' ? body['code'] : undefined

  if (code === OAUTH_CODE_EXPIRED_CODE) {
    const msg =
      typeof body['message'] === 'string'
        ? body['message']
        : 'Authorization code missing, expired, or already used'
    throw new XiaohuanxiongAuthError('OAUTH_CODE_EXPIRED', msg, {
      httpStatus: res.status,
      bizCode: code,
    })
  }
  if (!res.ok || (code !== undefined && code !== 0)) {
    const msg =
      typeof body['message'] === 'string'
        ? body['message']
        : `Authorization code exchange failed (HTTP ${res.status})`
    throw new XiaohuanxiongAuthError('AUTH_FAILED', msg, {
      httpStatus: res.status,
      ...(code === undefined ? {} : { bizCode: code }),
    })
  }

  const data =
    typeof body['data'] === 'object' && body['data'] !== null
      ? (body['data'] as Record<string, unknown>)
      : {}
  const accessToken =
    typeof data['access_token'] === 'string' && data['access_token'].trim() !== ''
      ? data['access_token'].trim()
      : ''
  if (accessToken === '') {
    throw new XiaohuanxiongAuthError('AUTH_FAILED', 'OAuth exchange returned empty access_token')
  }
  const refreshToken =
    typeof data['refresh_token'] === 'string' && data['refresh_token'].trim() !== ''
      ? data['refresh_token'].trim()
      : undefined
  const officeIdentity =
    typeof data['office_identity'] === 'string' && data['office_identity'].trim() !== ''
      ? data['office_identity'].trim()
      : 'personal'
  const orgName =
    typeof data['office_org_name'] === 'string' && data['office_org_name'].trim() !== ''
      ? data['office_org_name'].trim()
      : undefined
  const orgRole =
    typeof data['office_org_role'] === 'string' && data['office_org_role'].trim() !== ''
      ? data['office_org_role'].trim()
      : undefined

  return {
    accessToken,
    ...(refreshToken === undefined ? {} : { refreshToken }),
    officeIdentity,
    ...(orgName === undefined ? {} : { orgName }),
    ...(orgRole === undefined ? {} : { orgRole }),
  }
}

function timingSafeHexEquals(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(actual, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function renderCallbackHtml(ok: boolean, detail: string): string {
  const title = ok ? '商汤小浣熊授权成功' : '商汤小浣熊授权失败'
  const accent = ok ? '#10b981' : '#ef4444'
  const safeDetail = detail
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<title>${title}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 32px 36px; max-width: 440px; text-align: center; box-shadow: 0 16px 40px rgba(0,0,0,0.35); }
  .dot { width: 12px; height: 12px; border-radius: 999px; background: ${accent}; display: inline-block; margin-right: 8px; }
  h1 { font-size: 20px; margin: 0 0 12px; display: flex; align-items: center; justify-content: center; }
  p { font-size: 14px; color: #94a3b8; line-height: 1.6; margin: 0; }
</style>
</head>
<body>
  <div class="card">
    <h1><span class="dot"></span>${title}</h1>
    <p>${safeDetail}</p>
  </div>
</body>
</html>`
}

export async function verifyAndSaveToken(
  store: XiaohuanxiongCredentialStore,
  input: {
    accessToken: string
    refreshToken?: string | undefined
    officeIdentity?: string | undefined
    orgName?: string | undefined
    orgRole?: string | undefined
  },
  origin: 'manual' | 'qr' | 'browser' | 'desktop-import',
  httpOptions?: AuthHttpOptions,
): Promise<XiaohuanxiongCredential> {
  const token = input.accessToken.trim()
  if (token === '') {
    throw new XiaohuanxiongAuthError('AUTH_REQUIRED', 'Access token is empty')
  }
  const identityHint = input.officeIdentity?.trim() || 'personal'
  const userInfo = await fetchUserInfo(token, identityHint, httpOptions)
  return store.upsertAccount(
    {
      accessToken: token,
      refreshToken: input.refreshToken,
      officeIdentity: userInfo.officeIdentity,
      orgName: input.orgName ?? userInfo.orgName,
      orgRole: input.orgRole,
      orgs: userInfo.orgs,
      userId: userInfo.userId,
      userUuid: userInfo.userUuid,
      userName: userInfo.userName,
    },
    { origin, setActive: true },
  )
}

interface QrSessionState {
  kind: 'qr'
  loginId: string
  qrcodeCode: string
  url: string
  qrSvg: string
  expiresAtMs: number
  settled?: XiaohuanxiongLoginPollResponse
  polling?: Promise<XiaohuanxiongLoginPollResponse>
}

interface BrowserSessionState {
  kind: 'browser'
  loginId: string
  state: string
  url: string
  port: number
  server: Server
  expiresAtMs: number
  timer: ReturnType<typeof setTimeout>
  settled?: XiaohuanxiongLoginPollResponse
  completion: Promise<XiaohuanxiongCredential>
}

/**
 * Coordinates active QR / Browser Loopback OAuth sessions, Desktop imports,
 * manual token verification, and synchronized non-IAM token refreshes.
 */
export class XiaohuanxiongAuthManager {
  private readonly store: XiaohuanxiongCredentialStore
  private readonly httpOptions: AuthHttpOptions
  private readonly sessions = new Map<string, QrSessionState | BrowserSessionState>()
  private readonly refreshInFlightByAccount = new Map<string, Promise<XiaohuanxiongCredential>>()
  private readonly onAuthenticated: (() => void) | undefined

  constructor(
    store: XiaohuanxiongCredentialStore,
    options: AuthHttpOptions & { onAuthenticated?: () => void } = {},
  ) {
    this.store = store
    this.httpOptions = options
    this.onAuthenticated = options.onAuthenticated
  }

  /**
   * Acquire a valid credential for an upstream request, refreshing non-IAM tokens
   * when `now + 300s >= exp` (or when `forceRefresh: true` after a `401`/`200003`).
   */
  async acquireValidCredential(options: {
    accountId?: string
    forceRefresh?: boolean
    rejectedToken?: string
    signal?: AbortSignal
  } = {}): Promise<XiaohuanxiongCredential> {
    const current = await this.store.resolve({
      persistSilentImport: true,
      ...(options.accountId === undefined ? {} : { accountId: options.accountId }),
    })
    if (current === undefined) {
      throw new XiaohuanxiongAuthError(
        'AUTH_REQUIRED',
        'Not signed in to SenseTime Xiaohuanxiong. Open DSH Settings -> Xiaohuanxiong or run `dsh plugin exec dsh-connect-xiaohuanxiong login`.',
      )
    }

    return this.ensureFreshCredential(current, options)
  }

  async ensureFreshCredential(
    current: XiaohuanxiongCredential,
    options: {
      forceRefresh?: boolean
      rejectedToken?: string
      signal?: AbortSignal
    } = {},
  ): Promise<XiaohuanxiongCredential> {
    // If another request already refreshed past `rejectedToken`, return the fresh credential immediately
    if (
      options.forceRefresh === true &&
      options.rejectedToken !== undefined &&
      current.accessToken !== options.rejectedToken &&
      !isCredentialExpired(current, Date.now(), AUTH_REFRESH_WINDOW_SEC)
    ) {
      return current
    }

    const needsRefresh =
      options.forceRefresh === true ||
      isCredentialExpired(current) ||
      (!current.isIamToken &&
        Boolean(current.refreshToken) &&
        isCredentialExpired(current, Date.now(), AUTH_REFRESH_WINDOW_SEC))

    if (!needsRefresh) {
      return current
    }

    const accountId = canonicalAccountId(current)

    // IAM tokens have no refresh endpoint; check if local Desktop `auth.json` has a newer token for this account
    if (current.isIamToken || !current.refreshToken) {
      const desktopCandidates = await this.store.inspectDesktopCandidates()
      const fresher = desktopCandidates.find(
        c =>
          c.credential !== undefined &&
          c.credential.accessToken !== current.accessToken &&
          !isCredentialExpired(c.credential) &&
          isSameXiaohuanxiongAccount(c.credential, current),
      )
      if (fresher?.credential !== undefined && !(await this.store.isExplicitlyLoggedOut())) {
        return this.store.upsertAccount(
          {
            accessToken: fresher.credential.accessToken,
            refreshToken: fresher.credential.refreshToken,
            officeIdentity: current.officeIdentity,
            orgName: current.orgName ?? fresher.credential.orgName,
            orgRole: current.orgRole ?? fresher.credential.orgRole,
            orgs: current.orgs,
            userId: current.userId,
            userUuid: current.userUuid,
            userName: current.userName ?? fresher.credential.userName,
            issuedAtSec: fresher.credential.issuedAtSec,
            expiresAtSec: fresher.credential.expiresAtSec,
          },
          {
            origin: 'desktop-auto',
            setActive: false,
          },
        )
      }
      throw new XiaohuanxiongAuthError(
        'AUTH_EXPIRED',
        'SenseTime Xiaohuanxiong session expired or was rejected. Please re-import or sign in again.',
      )
    }

    const refreshToken = current.refreshToken
    let inflight = this.refreshInFlightByAccount.get(accountId)
    if (inflight === undefined) {
      inflight = (async () => {
        try {
          const refreshed = await refreshAccessToken(refreshToken, current.accessToken, {
            ...this.httpOptions,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          })
          return await this.store.upsertAccount(
            {
              accessToken: refreshed.accessToken,
              refreshToken: refreshed.refreshToken,
              officeIdentity: current.officeIdentity,
              orgName: current.orgName,
              orgRole: current.orgRole,
              orgs: current.orgs,
              userId: current.userId,
              userUuid: current.userUuid,
              userName: current.userName,
            },
            { origin: 'manual', setActive: false },
          )
        } finally {
          this.refreshInFlightByAccount.delete(accountId)
        }
      })()
      this.refreshInFlightByAccount.set(accountId, inflight)
    }

    return inflight
  }

  /**
   * Resolve structured routing result for an upstream request:
   * - In `'manual'` mode: returns only Vault's active account (never fails over silently).
   * - In `'pool'` mode: returns eligible pool accounts ordered by `rankPool`, or structured
   *   `all-cooling` / `no-healthy` status without silently bypassing hard exclusions.
   */
  async resolveRoutingResult(options: {
    modelId?: string
    accountMode?: XiaohuanxiongAccountMode
    poolStrategy?: XiaohuanxiongPoolStrategy
    poolExcludedAccountIds?: readonly string[]
    poolCreditFloor?: number
    poolStore?: XiaohuanxiongPoolStore
    inFlightByAccount?: ReadonlyMap<string, number>
    nowMs?: number
  } = {}): Promise<XiaohuanxiongRoutingResult> {
    const mode = options.accountMode ?? 'manual'
    if (mode === 'manual') {
      const cred = await this.acquireValidCredential()
      return { kind: 'candidates', credentials: [cred] }
    }

    const listed = await this.store.listAccounts()
    if (listed.loggedOut || listed.accounts.length === 0) {
      throw new XiaohuanxiongAuthError(
        'AUTH_REQUIRED',
        'Not signed in to SenseTime Xiaohuanxiong. Open DSH Settings -> Xiaohuanxiong or run `dsh plugin exec dsh-connect-xiaohuanxiong login`.',
      )
    }

    const nowMs = options.nowMs ?? Date.now()
    const poolState = options.poolStore ? await options.poolStore.read() : undefined
    const excludedSet = new Set(options.poolExcludedAccountIds ?? [])
    const memberInputs: PoolMemberInput[] = listed.accounts.map(cred => {
      const accountId = canonicalAccountId(cred)
      const inFlight = options.inFlightByAccount?.get(accountId)
      return {
        accountId,
        credential: { ...cred, accountId },
        inPool: !excludedSet.has(accountId),
        points: poolState?.points[accountId],
        probe: poolState?.probes[accountId],
        ...(inFlight === undefined ? {} : { inFlight }),
      }
    })

    const ranked = rankPool(memberInputs, {
      modelId: options.modelId,
      strategy: options.poolStrategy ?? 'daily-first',
      creditFloor: options.poolCreditFloor ?? 0,
      lastRoutedAccountId: poolState?.lastRoutedAccountId ?? listed.activeAccountId,
      nowMs,
    })

    const eligible = ranked.filter(item => item.eligible)
    if (eligible.length > 0) {
      return {
        kind: 'candidates',
        credentials: eligible.map(item => item.credential),
      }
    }

    const inPoolMembers = ranked.filter(item => item.inPool)
    const cooling = inPoolMembers
      .filter(
        item =>
          (item.exclusion === 'rate-limited' ||
            item.exclusion === 'transport-cooldown' ||
            item.exclusion === 'model-unavailable') &&
          item.retryAtMs !== undefined,
      )
      .sort((a, b) => (a.retryAtMs ?? Number.POSITIVE_INFINITY) - (b.retryAtMs ?? Number.POSITIVE_INFINITY))

    if (cooling.length > 0) {
      const earliest = cooling[0]!
      return {
        kind: 'all-cooling',
        earliestRetryAtMs: earliest.retryAtMs!,
        earliestAccountId: earliest.accountId,
        earliestCredential: earliest.credential,
        coolingCount: cooling.length,
        totalInPool: inPoolMembers.length,
      }
    }

    const reason =
      inPoolMembers.length === 0
        ? 'excluded-by-user'
        : (inPoolMembers[0]?.exclusion ?? 'no-healthy')
    return { kind: 'no-healthy', reason }
  }

  /**
   * Resolve ordered candidate credentials for an upstream chat request:
   * - In `'manual'` mode: returns only Vault's active account (never fails over silently).
   * - In `'pool'` mode: returns all eligible pool accounts ordered by `rankPool`.
   *   Never silently falls back to an excluded/unhealthy account when none are eligible.
   */
  async resolveRoutingCandidates(options: {
    modelId?: string
    accountMode?: XiaohuanxiongAccountMode
    poolStrategy?: XiaohuanxiongPoolStrategy
    poolExcludedAccountIds?: readonly string[]
    poolCreditFloor?: number
    poolStore?: XiaohuanxiongPoolStore
    inFlightByAccount?: ReadonlyMap<string, number>
    nowMs?: number
  } = {}): Promise<XiaohuanxiongCredential[]> {
    const result = await this.resolveRoutingResult(options)
    if (result.kind === 'candidates') {
      return result.credentials
    }
    if (result.kind === 'all-cooling') {
      const nowMs = options.nowMs ?? Date.now()
      const remainingMs = Math.max(1_000, result.earliestRetryAtMs - nowMs)
      const waitSec = Math.max(1, Math.ceil(remainingMs / 1000))
      throw new XiaohuanxiongPoolRoutingError(
        'POOL_ALL_COOLING',
        `All ${result.coolingCount}/${result.totalInPool} pool accounts are cooling down (earliest recovery in ${waitSec}s). Wait before retrying, add more accounts, or clear cooldown in Settings.`,
        {
          httpStatus: 429,
          retryAfterMs: remainingMs,
          earliestRetryAtMs: result.earliestRetryAtMs,
          reason: 'rate-limited',
        },
      )
    }
    const httpStatus =
      result.reason === 'auth-failed' || result.reason === 'expired-iam'
        ? 401
        : result.reason === 'out-of-credit' || result.reason === 'below-credit-floor'
          ? 429
          : 503
    throw new XiaohuanxiongPoolRoutingError(
      'POOL_NO_HEALTHY',
      `No eligible account available in Xiaohuanxiong pool (reason: ${result.reason}). Check account status or credit floor in Settings.`,
      {
        httpStatus,
        reason: result.reason,
      },
    )
  }

  private pruneExpiredSessions(): void {
    const now = Date.now()
    for (const [id, session] of this.sessions.entries()) {
      if (now >= session.expiresAtMs + 60_000) {
        if (session.kind === 'browser') {
          clearTimeout(session.timer)
          try {
            session.server.close()
          } catch {
            // ignore
          }
        }
        this.sessions.delete(id)
      }
    }
  }

  startQrSession(): XiaohuanxiongLoginStartResponse {
    this.pruneExpiredSessions()
    const now = Date.now()
    const loginId = randomUUID()
    const qrcodeCode = generateQrCodeToken(now)
    const url = buildQrLoginUrl(qrcodeCode, originOf(this.httpOptions))
    const qrSvg = renderQrSvg(url)
    const expiresAtMs = now + LOGIN_SESSION_TTL_MS
    this.sessions.set(loginId, {
      kind: 'qr',
      loginId,
      qrcodeCode,
      url,
      qrSvg,
      expiresAtMs,
    })
    return {
      ok: true,
      mode: 'qr',
      loginId,
      url,
      qrSvg,
      expiresAtMs,
    }
  }

  async pollQrSession(loginId: string, signal?: AbortSignal): Promise<XiaohuanxiongLoginPollResponse> {
    const session = this.sessions.get(loginId)
    if (session === undefined || session.kind !== 'qr') {
      return { done: true, status: 'expired', error: 'QR login session expired or not found' }
    }
    if (session.settled !== undefined) return session.settled
    if (Date.now() >= session.expiresAtMs) {
      session.settled = { done: true, status: 'expired', error: 'QR code expired' }
      return session.settled
    }
    if (session.polling !== undefined) return session.polling

    session.polling = (async (): Promise<XiaohuanxiongLoginPollResponse> => {
      try {
        const step = await pollQrLoginCode(session.qrcodeCode, {
          ...this.httpOptions,
          ...(signal === undefined ? {} : { signal }),
        })
        if (step.status === 'pending' || step.status === 'logging') {
          return { done: false, status: step.status }
        }
        if (step.status === 'canceled' || step.status === 'expired') {
          session.settled = {
            done: true,
            status: step.status,
            error: step.status === 'canceled' ? 'QR sign-in canceled' : 'QR code expired',
          }
          return session.settled
        }
        const saved = await verifyAndSaveToken(
          this.store,
          {
            accessToken: step.accessToken!,
            refreshToken: step.refreshToken,
            officeIdentity: step.officeIdentity,
            orgName: step.orgName,
            orgRole: step.orgRole,
          },
          'qr',
          this.httpOptions,
        )
        this.onAuthenticated?.()
        session.settled = {
          done: true,
          status: 'success',
          account: toWebAccount(saved),
        }
        return session.settled
      } catch (error: unknown) {
        session.settled = {
          done: true,
          status: 'error',
          error: redactSecrets(error),
        }
        return session.settled
      } finally {
        delete session.polling
      }
    })()

    return session.polling
  }

  async startBrowserOAuthSession(): Promise<{
    start: XiaohuanxiongLoginStartResponse
    waitForCompletion: () => Promise<XiaohuanxiongCredential>
  }> {
    this.pruneExpiredSessions()
    const loginId = randomUUID()
    const state = randomBytes(32).toString('hex')
    const expiresAtMs = Date.now() + LOGIN_SESSION_TTL_MS

    let resolveCompletion!: (cred: XiaohuanxiongCredential) => void
    let rejectCompletion!: (err: Error) => void
    const completion = new Promise<XiaohuanxiongCredential>((resolve, reject) => {
      resolveCompletion = resolve
      rejectCompletion = reject
    })
    // Prevent unhandled rejection when caller only polls via HTTP
    completion.catch(() => {})

    const server = createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (req.method !== 'GET' || reqUrl.pathname !== '/auth/callback') {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end('Not Found')
          return
        }

        const returnedState = reqUrl.searchParams.get('state') ?? ''
        const code = reqUrl.searchParams.get('code') ?? ''
        if (!timingSafeHexEquals(state, returnedState)) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(renderCallbackHtml(false, 'State 校验不匹配，请关闭此页面并重新发起登录。'))
          return
        }
        if (code.trim() === '') {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(renderCallbackHtml(false, '未收到授权码（code），请重新发起登录。'))
          return
        }

        const session = this.sessions.get(loginId)
        try {
          const exchanged = await exchangeAuthorizationCode(code.trim(), this.httpOptions)
          const saved = await verifyAndSaveToken(
            this.store,
            {
              accessToken: exchanged.accessToken,
              refreshToken: exchanged.refreshToken,
              officeIdentity: exchanged.officeIdentity,
              orgName: exchanged.orgName,
              orgRole: exchanged.orgRole,
            },
            'browser',
            this.httpOptions,
          )
          this.onAuthenticated?.()
          if (session && session.kind === 'browser') {
            session.settled = {
              done: true,
              status: 'success',
              account: toWebAccount(saved),
            }
            clearTimeout(session.timer)
          }
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(renderCallbackHtml(true, '已完成登录并写入本地保险库，现在可以关闭此浏览器标签页返回 DeepSeek Harness。'))
          resolveCompletion(saved)
        } catch (error: unknown) {
          const safe = redactSecrets(error)
          if (session && session.kind === 'browser') {
            session.settled = { done: true, status: 'error', error: safe }
            clearTimeout(session.timer)
          }
          res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(renderCallbackHtml(false, `授权交换失败：${safe}`))
          rejectCompletion(error instanceof Error ? error : new Error(safe))
        } finally {
          setTimeout(() => {
            try {
              server.close()
            } catch {
              // ignore
            }
          }, 250).unref?.()
        }
      } catch (error: unknown) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Internal Error')
        rejectCompletion(error instanceof Error ? error : new Error(redactSecrets(error)))
      }
    })

    const port = await new Promise<number>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        if (addr === null || typeof addr === 'string') {
          reject(new Error('Failed to bind 127.0.0.1 loopback OAuth callback server'))
          return
        }
        resolve(addr.port)
      })
    })

    const url = buildBrowserAuthorizeUrl(port, state, originOf(this.httpOptions))
    const timer = setTimeout(() => {
      const session = this.sessions.get(loginId)
      if (session && session.kind === 'browser' && session.settled === undefined) {
        session.settled = { done: true, status: 'expired', error: 'Browser OAuth callback timed out' }
        rejectCompletion(new XiaohuanxiongAuthError('AUTH_FAILED', 'Browser OAuth callback timed out'))
      }
      try {
        server.close()
      } catch {
        // ignore
      }
    }, LOGIN_SESSION_TTL_MS)
    timer.unref?.()

    this.sessions.set(loginId, {
      kind: 'browser',
      loginId,
      state,
      url,
      port,
      server,
      expiresAtMs,
      timer,
      completion,
    })

    return {
      start: {
        ok: true,
        mode: 'browser',
        loginId,
        url,
        expiresAtMs,
      },
      waitForCompletion: () => completion,
    }
  }

  pollBrowserSession(loginId: string): XiaohuanxiongLoginPollResponse {
    const session = this.sessions.get(loginId)
    if (session === undefined || session.kind !== 'browser') {
      return { done: true, status: 'expired', error: 'Browser OAuth session expired or not found' }
    }
    if (session.settled !== undefined) return session.settled
    if (Date.now() >= session.expiresAtMs) {
      session.settled = { done: true, status: 'expired', error: 'Browser OAuth session timed out' }
      try {
        session.server.close()
      } catch {
        // ignore
      }
      return session.settled
    }
    return { done: false, status: 'pending' }
  }

  async importDesktopAndVerify(options?: { verifyOnline?: boolean }): Promise<XiaohuanxiongCredential> {
    const { credential } = await this.store.importFromDesktop()
    if (options?.verifyOnline === false) {
      this.onAuthenticated?.()
      return credential
    }
    try {
      const info = await fetchUserInfo(
        credential.accessToken,
        credential.officeIdentity,
        this.httpOptions,
      )
      const enriched = await this.store.upsertAccount(
        {
          accessToken: credential.accessToken,
          refreshToken: credential.refreshToken,
          officeIdentity: info.officeIdentity,
          orgName: credential.orgName ?? info.orgName,
          orgRole: credential.orgRole,
          orgs: info.orgs,
          userId: info.userId,
          userUuid: info.userUuid,
          userName: info.userName,
        },
        { origin: 'desktop-import', setActive: true },
      )
      this.onAuthenticated?.()
      return enriched
    } catch (error: unknown) {
      if (isXiaohuanxiongAuthError(error) && error.code === 'AUTH_EXPIRED') {
        throw error
      }
      // Offline network during local desktop import: keep imported credential
      this.onAuthenticated?.()
      return credential
    }
  }

  async loginWithManualToken(input: {
    accessToken: string
    refreshToken?: string | undefined
    officeIdentity?: string | undefined
  }): Promise<XiaohuanxiongCredential> {
    const saved = await verifyAndSaveToken(this.store, input, 'manual', this.httpOptions)
    this.onAuthenticated?.()
    return saved
  }

  dispose(): void {
    for (const session of this.sessions.values()) {
      if (session.kind === 'browser') {
        clearTimeout(session.timer)
        try {
          session.server.close()
        } catch {
          // ignore
        }
      }
    }
    this.sessions.clear()
  }
}
