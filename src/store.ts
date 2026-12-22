/**
 * Atomic Credential Vault (`~/.dsh/xiaohuanxiong-vault/credentials.json`),
 * cross-platform SenseTime Xiaohuanxiong Desktop `auth.json` discovery,
 * environment fallback, JWT claim inspection, and zero-leak secret redaction.
 *
 * Directory mode: `0o700`. File mode: `0o600`.
 * Never writes raw tokens to `ctx.settings`, browser responses, or logs.
 */

import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { chmod, mkdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { resolveDshHome, withFileLock, writeFileAtomic } from './host-peers.ts'
import type {
  XiaohuanxiongAuthSource,
  XiaohuanxiongOrgInfo,
  XiaohuanxiongWebAccount,
  XiaohuanxiongWebDesktopCandidate,
} from './status-paths.ts'

export const XIAOHUANXIONG_VAULT_DIRNAME = 'xiaohuanxiong-vault'
export const XIAOHUANXIONG_VAULT_FILENAME = 'credentials.json'
export const XIAOHUANXIONG_AUTH_FILE_ENV = 'XIAOHUANXIONG_AUTH_FILE'

export const ENV_TOKEN_KEYS = [
  'BOX_AGENT_AUTH_TOKEN',
  'OFFICEV3_AUTH_TOKEN',
  'RACCOON_ACCESS_TOKEN',
  'RACCOON_TOKEN',
] as const

export interface JwtClaims {
  iss?: string
  sub?: string
  id?: string
  uid?: string
  name?: string
  iat?: number
  exp?: number
  isIamToken: boolean
}

export type VaultCredentialOrigin =
  | 'manual'
  | 'qr'
  | 'browser'
  | 'desktop-import'
  | 'desktop-auto'
  | 'transfer-import'

export interface XiaohuanxiongCredential {
  accountId?: string
  accessToken: string
  refreshToken?: string
  officeIdentity: string
  orgName?: string
  orgRole?: string
  orgs?: readonly XiaohuanxiongOrgInfo[]
  userId?: string
  userUuid?: string
  userName?: string
  isIamToken: boolean
  issuedAtSec?: number
  expiresAtSec?: number
  source: Exclude<XiaohuanxiongAuthSource, 'none'>
  updatedAtMs: number
}

export interface StoredVaultAccount extends Omit<XiaohuanxiongCredential, 'source'> {
  accountId: string
  origin?: VaultCredentialOrigin
}

interface VaultDocumentV2 {
  version: 2
  activeAccountId?: string
  loggedOut?: boolean
  accounts: Record<string, StoredVaultAccount>
  updatedAtMs: number
}

export interface XiaohuanxiongAccountIdentity {
  accountId?: string | undefined
  userId?: string | undefined
  userUuid?: string | undefined
  accessToken: string
  officeIdentity?: string | undefined
}

function accountIdentityTokens(cred: XiaohuanxiongAccountIdentity): Set<string> {
  const out = new Set<string>()
  const add = (value: string | undefined): void => {
    const trimmed = value?.trim()
    if (trimmed) out.add(trimmed)
  }
  add(cred.userId)
  add(cred.userUuid)
  const claims = decodeJwtClaims(cred.accessToken)
  add(claims.id)
  add(claims.uid)
  add(claims.sub)
  return out
}

/**
 * Determine whether two Xiaohuanxiong credentials represent the same user + workspace
 * (`officeIdentity`), even when one is an unverified Desktop IAM JWT (`sub: pu-...`)
 * and the other has been enriched via `/api/web/auth/v1/user_info` (`userId` / `userUuid`).
 */
export function isSameXiaohuanxiongAccount(
  a: XiaohuanxiongAccountIdentity,
  b: XiaohuanxiongAccountIdentity,
): boolean {
  const officeA = a.officeIdentity?.trim() || 'personal'
  const officeB = b.officeIdentity?.trim() || 'personal'
  if (officeA !== officeB) return false

  const idA = a.accountId?.trim() || xiaohuanxiongAccountId(a)
  const idB = b.accountId?.trim() || xiaohuanxiongAccountId(b)
  if (idA === idB) return true

  const tokA = a.accessToken.trim()
  const tokB = b.accessToken.trim()
  if (tokA !== '' && tokA === tokB) return true

  const claimsA = accountIdentityTokens(a)
  const claimsB = accountIdentityTokens(b)
  for (const key of claimsA) {
    if (claimsB.has(key)) return true
  }
  return false
}

/**
 * Derive a stable account identifier `${userKey}:${officeIdentity}` so one user
 * can hold separate personal and enterprise org entries in the same vault.
 */
export function xiaohuanxiongAccountId(cred: XiaohuanxiongAccountIdentity): string {
  const office = cred.officeIdentity?.trim() || 'personal'
  const claims = decodeJwtClaims(cred.accessToken)
  const userKey =
    cred.userId?.trim() ||
    cred.userUuid?.trim() ||
    claims.id ||
    claims.uid ||
    claims.sub ||
    createHash('sha256').update(cred.accessToken.trim()).digest('hex').slice(0, 12)
  return `${userKey}:${office}`
}

export function canonicalAccountId(
  cred: XiaohuanxiongAccountIdentity & { accountId?: string },
): string {
  return cred.accountId?.trim() || xiaohuanxiongAccountId(cred)
}

export interface DesktopAuthCandidate {
  /** Generic privacy-safe label suitable for Web UI display (never leaks OS username). */
  label: string
  /** Resolved path on this machine (only used in host/CLI, never sent to browser). */
  path: string
}

export interface InspectedDesktopCandidate {
  label: string
  path: string
  found: boolean
  hasToken: boolean
  officeIdentity?: string
  credential?: XiaohuanxiongCredential
}

export interface XiaohuanxiongStoreOptions {
  dshHome?: string
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  homeDir?: string
  authFile?: () => string | undefined
  autoImportDesktop?: () => boolean
}

/**
 * Redact JWTs, Bearer tokens, and authorization codes from any error/log string.
 */
export function redactSecrets(input: unknown): string {
  const raw = input instanceof Error ? input.message : String(input)
  return raw
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]{3,}\b/gu, '[redacted-jwt]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu, '$1[redacted-token]')
    .replace(
      /(\b(?:access_token|refresh_token|auth_token|authorization_code|token|code)\s*[:=]\s*["']?)[^"'\s&,;}{]+/giu,
      '$1[redacted]',
    )
    .slice(0, 500)
}

/**
 * Decode JWT payload claims without throwing on opaque tokens.
 */
export function decodeJwtClaims(token: string): JwtClaims {
  const parts = token.trim().split('.')
  if (parts.length !== 3 || !parts[1]) {
    return { isIamToken: false }
  }
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8')
    const parsed = JSON.parse(json) as Record<string, unknown>
    const iss = typeof parsed['iss'] === 'string' ? parsed['iss'] : undefined
    const sub = typeof parsed['sub'] === 'string' ? parsed['sub'] : undefined
    const id =
      typeof parsed['id'] === 'string'
        ? parsed['id']
        : typeof parsed['id'] === 'number'
          ? String(parsed['id'])
          : typeof parsed['user_id'] === 'string'
            ? parsed['user_id']
            : typeof parsed['user_id'] === 'number'
              ? String(parsed['user_id'])
              : undefined
    const uid = typeof parsed['uid'] === 'string' ? parsed['uid'] : undefined
    const name =
      typeof parsed['name'] === 'string'
        ? parsed['name']
        : typeof parsed['username'] === 'string'
          ? parsed['username']
          : undefined
    const iat = typeof parsed['iat'] === 'number' && Number.isFinite(parsed['iat']) ? parsed['iat'] : undefined
    const exp = typeof parsed['exp'] === 'number' && Number.isFinite(parsed['exp']) ? parsed['exp'] : undefined
    const isIamToken = typeof iss === 'string' && iss.endsWith('/iam')
    return {
      ...(iss === undefined ? {} : { iss }),
      ...(sub === undefined ? {} : { sub }),
      ...(id === undefined ? {} : { id }),
      ...(uid === undefined ? {} : { uid }),
      ...(name === undefined ? {} : { name }),
      ...(iat === undefined ? {} : { iat }),
      ...(exp === undefined ? {} : { exp }),
      isIamToken,
    }
  } catch {
    return { isIamToken: false }
  }
}

export function isCredentialExpired(cred: XiaohuanxiongCredential, nowMs = Date.now(), skewSec = 0): boolean {
  if (cred.expiresAtSec === undefined) return false
  return Math.floor(nowMs / 1000) + skewSec >= cred.expiresAtSec
}

/**
 * Parse a desktop `auth.json` file body (`access_token` | `token` | `auth_token`,
 * optional `refresh_token`, `office_identity`, `office_org_name`, `office_org_role`).
 */
export function parseDesktopAuthJson(
  rawText: string,
  source: Exclude<XiaohuanxiongAuthSource, 'none'> = 'desktop',
  nowMs = Date.now(),
): XiaohuanxiongCredential | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const obj = parsed as Record<string, unknown>
  const tokenCandidate = [obj['access_token'], obj['token'], obj['auth_token']].find(
    (v): v is string => typeof v === 'string' && v.trim() !== '',
  )
  if (tokenCandidate === undefined) return undefined
  const accessToken = tokenCandidate.trim()
  const refreshToken =
    typeof obj['refresh_token'] === 'string' && obj['refresh_token'].trim() !== ''
      ? obj['refresh_token'].trim()
      : undefined
  const officeIdentity =
    typeof obj['office_identity'] === 'string' && obj['office_identity'].trim() !== ''
      ? obj['office_identity'].trim()
      : 'personal'
  const orgName =
    typeof obj['office_org_name'] === 'string' && obj['office_org_name'].trim() !== ''
      ? obj['office_org_name'].trim()
      : undefined
  const orgRole =
    typeof obj['office_org_role'] === 'string' && obj['office_org_role'].trim() !== ''
      ? obj['office_org_role'].trim()
      : undefined

  const claims = decodeJwtClaims(accessToken)
  const userId = claims.id ?? claims.uid ?? claims.sub
  const userName =
    typeof obj['user_name'] === 'string' && obj['user_name'].trim() !== ''
      ? obj['user_name'].trim()
      : claims.name

  return {
    accessToken,
    ...(refreshToken === undefined ? {} : { refreshToken }),
    officeIdentity,
    ...(orgName === undefined ? {} : { orgName }),
    ...(orgRole === undefined ? {} : { orgRole }),
    ...(userId === undefined ? {} : { userId }),
    ...(userName === undefined ? {} : { userName }),
    isIamToken: claims.isIamToken,
    ...(claims.iat === undefined ? {} : { issuedAtSec: claims.iat }),
    ...(claims.exp === undefined ? {} : { expiresAtSec: claims.exp }),
    source,
    updatedAtMs: nowMs,
  }
}

/**
 * Cross-platform SenseTime Xiaohuanxiong Desktop (`@raccoon/office-desktop` / `box-agent`)
 * `auth.json` candidate locations.
 */
export function discoverDesktopAuthCandidates(options: {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  homeDir?: string
  explicitAuthFile?: string | undefined
} = {}): DesktopAuthCandidate[] {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const home =
    options.homeDir ??
    (platform === 'win32'
      ? env['USERPROFILE'] && env['USERPROFILE'].trim() !== ''
        ? env['USERPROFILE'].trim()
        : homedir()
      : env['HOME'] && env['HOME'].trim() !== ''
        ? env['HOME'].trim()
        : homedir())

  const candidates: DesktopAuthCandidate[] = []
  const seen = new Set<string>()
  const push = (label: string, fullPath: string): void => {
    const resolved = resolve(fullPath)
    const key = platform === 'win32' ? resolved.toLowerCase() : resolved
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ label, path: resolved })
  }

  const explicit = options.explicitAuthFile?.trim() || env[XIAOHUANXIONG_AUTH_FILE_ENV]?.trim()
  if (explicit) {
    push('Configured authFile', explicit)
  }

  const boxConfigDir = env['BOX_AGENT_CONFIG_DIR']?.trim()
  if (boxConfigDir) {
    push('$BOX_AGENT_CONFIG_DIR/auth.json', join(boxConfigDir, 'auth.json'))
  }

  if (platform === 'win32') {
    push(
      '%USERPROFILE%\\.office-raccoon\\agent\\config\\auth.json',
      join(home, '.office-raccoon', 'agent', 'config', 'auth.json'),
    )
    push(
      '%USERPROFILE%\\.office-raccoon\\config\\auth.json',
      join(home, '.office-raccoon', 'config', 'auth.json'),
    )
    const appData = env['APPDATA']?.trim() || join(home, 'AppData', 'Roaming')
    push(
      '%APPDATA%\\office-raccoon\\agent\\config\\auth.json',
      join(appData, 'office-raccoon', 'agent', 'config', 'auth.json'),
    )
    push(
      '%APPDATA%\\office-raccoon\\config\\auth.json',
      join(appData, 'office-raccoon', 'config', 'auth.json'),
    )
    push(
      '%USERPROFILE%\\.box-agent\\config\\auth.json',
      join(home, '.box-agent', 'config', 'auth.json'),
    )
    push('%USERPROFILE%\\.box-agent\\auth.json', join(home, '.box-agent', 'auth.json'))
  } else if (platform === 'darwin') {
    push(
      '~/Library/Application Support/office-raccoon/agent/config/auth.json',
      join(home, 'Library', 'Application Support', 'office-raccoon', 'agent', 'config', 'auth.json'),
    )
    push(
      '~/Library/Application Support/office-raccoon/config/auth.json',
      join(home, 'Library', 'Application Support', 'office-raccoon', 'config', 'auth.json'),
    )
    push(
      '~/.office-raccoon/agent/config/auth.json',
      join(home, '.office-raccoon', 'agent', 'config', 'auth.json'),
    )
    push('~/.box-agent/config/auth.json', join(home, '.box-agent', 'config', 'auth.json'))
    push('~/.box-agent/auth.json', join(home, '.box-agent', 'auth.json'))
  } else {
    const xdg = env['XDG_CONFIG_HOME']?.trim() || join(home, '.config')
    push(
      '${XDG_CONFIG_HOME:-~/.config}/office-raccoon/agent/config/auth.json',
      join(xdg, 'office-raccoon', 'agent', 'config', 'auth.json'),
    )
    push(
      '${XDG_CONFIG_HOME:-~/.config}/office-raccoon/config/auth.json',
      join(xdg, 'office-raccoon', 'config', 'auth.json'),
    )
    push(
      '~/.office-raccoon/agent/config/auth.json',
      join(home, '.office-raccoon', 'agent', 'config', 'auth.json'),
    )
    push('~/.box-agent/config/auth.json', join(home, '.box-agent', 'config', 'auth.json'))
    push('~/.box-agent/auth.json', join(home, '.box-agent', 'auth.json'))
  }

  return candidates
}

export function resolveEnvCredential(
  env: NodeJS.ProcessEnv = process.env,
  nowMs = Date.now(),
): { envKey: string; credential: XiaohuanxiongCredential } | undefined {
  for (const key of ENV_TOKEN_KEYS) {
    const raw = env[key]?.trim()
    if (raw) {
      const claims = decodeJwtClaims(raw)
      const userId = claims.id ?? claims.uid ?? claims.sub
      return {
        envKey: key,
        credential: {
          accessToken: raw,
          officeIdentity: env['XIAOHUANXIONG_OFFICE_IDENTITY']?.trim() || 'personal',
          ...(userId === undefined ? {} : { userId }),
          ...(claims.name === undefined ? {} : { userName: claims.name }),
          isIamToken: claims.isIamToken,
          ...(claims.iat === undefined ? {} : { issuedAtSec: claims.iat }),
          ...(claims.exp === undefined ? {} : { expiresAtSec: claims.exp }),
          source: 'env',
          updatedAtMs: nowMs,
        },
      }
    }
  }
  return undefined
}

export function xiaohuanxiongVaultDir(dshHome?: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDshHome(dshHome, env), XIAOHUANXIONG_VAULT_DIRNAME)
}

export function xiaohuanxiongVaultFile(dshHome?: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(xiaohuanxiongVaultDir(dshHome, env), XIAOHUANXIONG_VAULT_FILENAME)
}

function maskIdentifier(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined
  return value
}

export function toWebAccount(
  credential: XiaohuanxiongCredential | undefined,
  loggedOutExplicitly = false,
): XiaohuanxiongWebAccount {
  if (credential === undefined) {
    return {
      signedIn: false,
      source: 'none',
      officeIdentity: 'personal',
      ...(loggedOutExplicitly ? { loggedOutExplicitly: true } : {}),
    }
  }
  const safeUserId = maskIdentifier(credential.userId)
  const accountId = canonicalAccountId(credential)
  return {
    signedIn: true,
    source: credential.source,
    accountId,
    ...(safeUserId === undefined ? {} : { userId: safeUserId }),
    ...(credential.userName === undefined ? {} : { userName: credential.userName }),
    officeIdentity: credential.officeIdentity || 'personal',
    ...(credential.orgName === undefined ? {} : { orgName: credential.orgName }),
    ...(credential.orgs !== undefined && credential.orgs.length > 0 ? { orgs: credential.orgs } : {}),
    isIamToken: credential.isIamToken,
    ...(credential.expiresAtSec === undefined ? {} : { expiresAtMs: credential.expiresAtSec * 1000 }),
    hasRefreshToken: Boolean(credential.refreshToken),
  }
}

export class XiaohuanxiongCredentialStore {
  private readonly options: XiaohuanxiongStoreOptions

  constructor(options: XiaohuanxiongStoreOptions = {}) {
    this.options = options
  }

  vaultDir(): string {
    return xiaohuanxiongVaultDir(this.options.dshHome, this.options.env ?? process.env)
  }

  vaultFile(): string {
    return xiaohuanxiongVaultFile(this.options.dshHome, this.options.env ?? process.env)
  }

  private autoImportEnabled(): boolean {
    return this.options.autoImportDesktop?.() !== false
  }

  desktopCandidates(): DesktopAuthCandidate[] {
    return discoverDesktopAuthCandidates({
      ...(this.options.platform === undefined ? {} : { platform: this.options.platform }),
      env: this.options.env ?? process.env,
      ...(this.options.homeDir === undefined ? {} : { homeDir: this.options.homeDir }),
      explicitAuthFile: this.options.authFile?.(),
    })
  }

  async inspectDesktopCandidates(): Promise<InspectedDesktopCandidate[]> {
    const list = this.desktopCandidates()
    const out: InspectedDesktopCandidate[] = []
    for (const item of list) {
      if (!existsSync(item.path)) {
        out.push({ label: item.label, path: item.path, found: false, hasToken: false })
        continue
      }
      try {
        const raw = await readFile(item.path, 'utf8')
        const cred = parseDesktopAuthJson(raw, 'desktop')
        out.push({
          label: item.label,
          path: item.path,
          found: true,
          hasToken: cred !== undefined,
          ...(cred?.officeIdentity === undefined ? {} : { officeIdentity: cred.officeIdentity }),
          ...(cred === undefined ? {} : { credential: cred }),
        })
      } catch {
        out.push({ label: item.label, path: item.path, found: true, hasToken: false })
      }
    }
    return out
  }

  async webDesktopCandidates(): Promise<XiaohuanxiongWebDesktopCandidate[]> {
    const inspected = await this.inspectDesktopCandidates()
    return inspected.map(item => ({
      label: item.label,
      found: item.found,
      hasToken: item.hasToken,
      ...(item.officeIdentity === undefined ? {} : { officeIdentity: item.officeIdentity }),
    }))
  }

  private parseStoredAccount(
    raw: unknown,
    fallbackUpdatedAtMs: number,
  ): StoredVaultAccount | undefined {
    if (typeof raw !== 'object' || raw === null) return undefined
    const c = raw as Record<string, unknown>
    const accessToken = typeof c['accessToken'] === 'string' ? c['accessToken'].trim() : ''
    if (accessToken === '') return undefined
    const claims = decodeJwtClaims(accessToken)
    const officeIdentity =
      typeof c['officeIdentity'] === 'string' && c['officeIdentity'].trim() !== ''
        ? c['officeIdentity'].trim()
        : 'personal'
    const userId =
      typeof c['userId'] === 'string' && c['userId'].trim() !== ''
        ? c['userId'].trim()
        : claims.id ?? claims.uid ?? claims.sub
    const userUuid =
      typeof c['userUuid'] === 'string' && c['userUuid'].trim() !== '' ? c['userUuid'].trim() : undefined
    const userName =
      typeof c['userName'] === 'string' && c['userName'].trim() !== ''
        ? c['userName'].trim()
        : claims.name
    const orgs: XiaohuanxiongOrgInfo[] = []
    if (Array.isArray(c['orgs'])) {
      for (const item of c['orgs']) {
        if (typeof item !== 'object' || item === null) continue
        const o = item as Record<string, unknown>
        const orgCode = typeof o['orgCode'] === 'string' ? o['orgCode'].trim() : ''
        const orgName = typeof o['orgName'] === 'string' ? o['orgName'].trim() : ''
        if (orgCode === '') continue
        orgs.push({
          orgCode,
          orgName: orgName || orgCode,
          ...(typeof o['role'] === 'string' ? { role: o['role'] } : {}),
        })
      }
    }
    const origin =
      c['origin'] === 'manual' ||
      c['origin'] === 'qr' ||
      c['origin'] === 'browser' ||
      c['origin'] === 'desktop-import' ||
      c['origin'] === 'desktop-auto' ||
      c['origin'] === 'transfer-import'
        ? c['origin']
        : undefined
    const accountId =
      typeof c['accountId'] === 'string' && c['accountId'].trim() !== ''
        ? c['accountId'].trim()
        : xiaohuanxiongAccountId({
            accessToken,
            officeIdentity,
            ...(userId === undefined ? {} : { userId }),
            ...(userUuid === undefined ? {} : { userUuid }),
          })
    return {
      accountId,
      accessToken,
      ...(typeof c['refreshToken'] === 'string' && c['refreshToken'].trim() !== ''
        ? { refreshToken: c['refreshToken'].trim() }
        : {}),
      officeIdentity,
      ...(typeof c['orgName'] === 'string' ? { orgName: c['orgName'] } : {}),
      ...(typeof c['orgRole'] === 'string' ? { orgRole: c['orgRole'] } : {}),
      ...(orgs.length > 0 ? { orgs } : {}),
      ...(userId === undefined ? {} : { userId }),
      ...(userUuid === undefined ? {} : { userUuid }),
      ...(userName === undefined ? {} : { userName }),
      isIamToken: typeof c['isIamToken'] === 'boolean' ? c['isIamToken'] : claims.isIamToken,
      ...(typeof c['issuedAtSec'] === 'number'
        ? { issuedAtSec: c['issuedAtSec'] }
        : claims.iat !== undefined
          ? { issuedAtSec: claims.iat }
          : {}),
      ...(typeof c['expiresAtSec'] === 'number'
        ? { expiresAtSec: c['expiresAtSec'] }
        : claims.exp !== undefined
          ? { expiresAtSec: claims.exp }
          : {}),
      updatedAtMs: typeof c['updatedAtMs'] === 'number' ? c['updatedAtMs'] : fallbackUpdatedAtMs,
      ...(origin === undefined ? {} : { origin }),
    }
  }

  private async readVaultDoc(): Promise<VaultDocumentV2 | undefined> {
    try {
      const raw = await readFile(this.vaultFile(), 'utf8')
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (typeof parsed !== 'object' || parsed === null) return undefined
      const loggedOut = parsed['loggedOut'] === true
      const updatedAtMs = typeof parsed['updatedAtMs'] === 'number' ? parsed['updatedAtMs'] : 0

      if (parsed['version'] === 1) {
        const accounts: Record<string, StoredVaultAccount> = {}
        const migrated = this.parseStoredAccount(parsed['credential'], updatedAtMs)
        let activeAccountId: string | undefined
        if (migrated !== undefined) {
          accounts[migrated.accountId] = migrated
          activeAccountId = migrated.accountId
        }
        return {
          version: 2,
          ...(activeAccountId === undefined ? {} : { activeAccountId }),
          loggedOut,
          accounts,
          updatedAtMs,
        }
      }

      if (parsed['version'] !== 2) return undefined
      const accounts: Record<string, StoredVaultAccount> = {}
      const rawAccounts = parsed['accounts']
      if (typeof rawAccounts === 'object' && rawAccounts !== null && !Array.isArray(rawAccounts)) {
        for (const [key, entry] of Object.entries(rawAccounts as Record<string, unknown>)) {
          const parsedEntry = this.parseStoredAccount(entry, updatedAtMs)
          if (parsedEntry !== undefined) {
            accounts[parsedEntry.accountId || key] = parsedEntry
          }
        }
      }
      const rawActive =
        typeof parsed['activeAccountId'] === 'string' && parsed['activeAccountId'].trim() !== ''
          ? parsed['activeAccountId'].trim()
          : undefined
      const activeAccountId =
        rawActive !== undefined && accounts[rawActive] !== undefined
          ? rawActive
          : Object.keys(accounts)[0]

      return {
        version: 2,
        ...(activeAccountId === undefined ? {} : { activeAccountId }),
        loggedOut,
        accounts,
        updatedAtMs,
      }
    } catch {
      return undefined
    }
  }

  private async writeVaultDoc(doc: VaultDocumentV2): Promise<void> {
    const file = this.vaultFile()
    const dir = dirname(file)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    try {
      await chmod(dir, 0o700)
    } catch {
      // Best-effort POSIX permission hardening (no-op on Windows)
    }
    const payload = `${JSON.stringify(doc, null, 2)}\n`
    await withFileLock(file, async () => {
      await writeFileAtomic(file, payload, { mode: 0o600, dirMode: 0o700 })
      try {
        await chmod(file, 0o600)
      } catch {
        // Best-effort POSIX permission hardening
      }
    })
  }

  private toCredential(stored: StoredVaultAccount): XiaohuanxiongCredential {
    const { origin: _origin, ...rest } = stored
    return {
      ...rest,
      source: 'vault',
    }
  }

  /**
   * Upsert one account into Vault v2 without overwriting other stored accounts.
   */
  async upsertAccount(
    input: {
      accessToken: string
      refreshToken?: string | undefined
      officeIdentity?: string | undefined
      orgName?: string | undefined
      orgRole?: string | undefined
      orgs?: readonly XiaohuanxiongOrgInfo[] | undefined
      userId?: string | undefined
      userUuid?: string | undefined
      userName?: string | undefined
      issuedAtSec?: number | undefined
      expiresAtSec?: number | undefined
    },
    options: {
      origin?: VaultCredentialOrigin
      setActive?: boolean
    } = {},
  ): Promise<XiaohuanxiongCredential> {
    const accessToken = input.accessToken.trim()
    if (accessToken === '') throw new Error('accessToken must not be empty')
    const claims = decodeJwtClaims(accessToken)
    const nowMs = Date.now()
    const officeIdentity = input.officeIdentity?.trim() || 'personal'
    const refreshToken = input.refreshToken?.trim() || undefined
    const existing = await this.readVaultDoc()
    const accounts: Record<string, StoredVaultAccount> = { ...(existing?.accounts ?? {}) }

    const incomingIdentity: XiaohuanxiongAccountIdentity = {
      accessToken,
      officeIdentity,
      ...(input.userId === undefined ? {} : { userId: input.userId }),
      ...(input.userUuid === undefined ? {} : { userUuid: input.userUuid }),
    }
    const matchedEntries = Object.entries(accounts).filter(([, entry]) =>
      isSameXiaohuanxiongAccount(entry, incomingIdentity),
    )
    // Prefer an existing verified record (whose userId is richer than the raw IAM `sub`)
    const prevEntry =
      matchedEntries.find(
        ([, entry]) => entry.userId !== undefined && entry.userId !== claims.sub,
      ) ?? matchedEntries[0]
    const prev = prevEntry?.[1]

    const trimmedInputUserId = input.userId?.trim() || undefined
    const incomingIsFallbackSub =
      trimmedInputUserId === undefined ||
      (claims.sub !== undefined && trimmedInputUserId === claims.sub)
    const userId = !incomingIsFallbackSub
      ? trimmedInputUserId
      : prev?.userId !== undefined && prev.userId !== claims.sub
        ? prev.userId
        : trimmedInputUserId ?? claims.id ?? claims.uid ?? claims.sub
    const userUuid = input.userUuid?.trim() || prev?.userUuid
    const userName = input.userName ?? claims.name

    const accountId = xiaohuanxiongAccountId({
      accessToken,
      officeIdentity,
      ...(userId === undefined ? {} : { userId }),
      ...(userUuid === undefined ? {} : { userUuid }),
    })

    // Collapse any stale pre-`user_info` alias keys (e.g. `pu-...:personal`) into `accountId`
    let migratedActiveFromStale = false
    for (const [matchedKey] of matchedEntries) {
      if (matchedKey !== accountId) {
        if (existing?.activeAccountId === matchedKey) {
          migratedActiveFromStale = true
        }
        delete accounts[matchedKey]
      }
    }

    const orgs =
      input.orgs !== undefined && input.orgs.length > 0
        ? [...input.orgs]
        : prev?.orgs !== undefined
          ? [...prev.orgs]
          : undefined

    const stored: StoredVaultAccount = {
      accountId,
      accessToken,
      ...(refreshToken !== undefined
        ? { refreshToken }
        : prev?.refreshToken !== undefined
          ? { refreshToken: prev.refreshToken }
          : {}),
      officeIdentity,
      ...(input.orgName !== undefined
        ? { orgName: input.orgName }
        : prev?.orgName !== undefined
          ? { orgName: prev.orgName }
          : {}),
      ...(input.orgRole !== undefined
        ? { orgRole: input.orgRole }
        : prev?.orgRole !== undefined
          ? { orgRole: prev.orgRole }
          : {}),
      ...(orgs !== undefined && orgs.length > 0 ? { orgs } : {}),
      ...(userId === undefined ? {} : { userId }),
      ...(userUuid === undefined ? {} : { userUuid }),
      ...(userName !== undefined
        ? { userName }
        : prev?.userName !== undefined
          ? { userName: prev.userName }
          : {}),
      isIamToken: claims.isIamToken,
      ...(input.issuedAtSec !== undefined
        ? { issuedAtSec: input.issuedAtSec }
        : claims.iat !== undefined
          ? { issuedAtSec: claims.iat }
          : {}),
      ...(input.expiresAtSec !== undefined
        ? { expiresAtSec: input.expiresAtSec }
        : claims.exp !== undefined
          ? { expiresAtSec: claims.exp }
          : {}),
      updatedAtMs: nowMs,
      origin: options.origin ?? prev?.origin ?? 'manual',
    }

    accounts[accountId] = stored
    const shouldActivate =
      options.setActive !== false ||
      migratedActiveFromStale ||
      existing?.activeAccountId === undefined ||
      accounts[existing.activeAccountId] === undefined
    const activeAccountId = shouldActivate ? accountId : existing.activeAccountId

    await this.writeVaultDoc({
      version: 2,
      ...(activeAccountId === undefined ? {} : { activeAccountId }),
      loggedOut: false,
      accounts,
      updatedAtMs: nowMs,
    })

    return this.toCredential(stored)
  }

  async saveCredential(
    input: {
      accessToken: string
      refreshToken?: string | undefined
      officeIdentity?: string | undefined
      orgName?: string | undefined
      orgRole?: string | undefined
      orgs?: readonly XiaohuanxiongOrgInfo[] | undefined
      userId?: string | undefined
      userUuid?: string | undefined
      userName?: string | undefined
    },
    origin: VaultCredentialOrigin = 'manual',
  ): Promise<XiaohuanxiongCredential> {
    return this.upsertAccount(input, { origin, setActive: true })
  }

  async listAccounts(options: { includeDesktop?: boolean } = {}): Promise<{
    activeAccountId?: string
    loggedOut: boolean
    accounts: XiaohuanxiongCredential[]
  }> {
    const doc = await this.readVaultDoc()
    const loggedOut = doc?.loggedOut === true
    const byId = new Map<string, XiaohuanxiongCredential>()

    if (doc !== undefined) {
      for (const stored of Object.values(doc.accounts)) {
        byId.set(stored.accountId, this.toCredential(stored))
      }
    }

    const vaultWasEmpty = byId.size === 0
    let resolvedActiveId = doc?.activeAccountId

    if (options.includeDesktop !== false && !loggedOut && this.autoImportEnabled()) {
      const desktop = (await this.inspectDesktopCandidates()).find(c => c.credential !== undefined)
      if (desktop?.credential !== undefined) {
        const dCred = desktop.credential
        const matched = [...byId.entries()].find(([, cred]) =>
          isSameXiaohuanxiongAccount(cred, dCred),
        )
        if (matched === undefined) {
          if (!isCredentialExpired(dCred)) {
            const persisted = await this.upsertAccount(
              {
                accessToken: dCred.accessToken,
                refreshToken: dCred.refreshToken,
                officeIdentity: dCred.officeIdentity,
                orgName: dCred.orgName,
                orgRole: dCred.orgRole,
                userId: dCred.userId,
                userUuid: dCred.userUuid,
                userName: dCred.userName,
                issuedAtSec: dCred.issuedAtSec,
                expiresAtSec: dCred.expiresAtSec,
              },
              { origin: 'desktop-auto', setActive: vaultWasEmpty },
            )
            const persistedId = canonicalAccountId(persisted)
            byId.set(persistedId, { ...persisted, accountId: persistedId })
            if (vaultWasEmpty) {
              resolvedActiveId = persistedId
            }
          }
        } else {
          const [existingKey, existing] = matched
          const isStrictlyFresher =
            !isCredentialExpired(dCred) &&
            dCred.accessToken !== existing.accessToken &&
            (isCredentialExpired(existing) ||
              (dCred.issuedAtSec ?? 0) > (existing.issuedAtSec ?? 0) ||
              (dCred.expiresAtSec !== undefined &&
                existing.expiresAtSec !== undefined &&
                dCred.expiresAtSec > existing.expiresAtSec))
          if (isStrictlyFresher) {
            const persisted = await this.upsertAccount(
              {
                accessToken: dCred.accessToken,
                refreshToken: dCred.refreshToken,
                officeIdentity: existing.officeIdentity,
                orgName: existing.orgName ?? dCred.orgName,
                orgRole: existing.orgRole ?? dCred.orgRole,
                orgs: existing.orgs,
                userId: existing.userId,
                userUuid: existing.userUuid,
                userName: existing.userName ?? dCred.userName,
                issuedAtSec: dCred.issuedAtSec,
                expiresAtSec: dCred.expiresAtSec,
              },
              { origin: 'desktop-auto', setActive: false },
            )
            const persistedId = canonicalAccountId(persisted)
            if (persistedId !== existingKey) {
              byId.delete(existingKey)
              if (resolvedActiveId === existingKey) {
                resolvedActiveId = persistedId
              }
            }
            byId.set(persistedId, { ...persisted, accountId: persistedId })
          }
        }
      }
    }

    const accounts = [...byId.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    const activeAccountId =
      resolvedActiveId !== undefined && byId.has(resolvedActiveId)
        ? resolvedActiveId
        : accounts[0] !== undefined
          ? xiaohuanxiongAccountId(accounts[0])
          : undefined

    return {
      ...(activeAccountId === undefined ? {} : { activeAccountId }),
      loggedOut,
      accounts,
    }
  }

  async getAccount(accountId: string): Promise<XiaohuanxiongCredential | undefined> {
    const listed = await this.listAccounts()
    return listed.accounts.find(a => canonicalAccountId(a) === accountId)
  }

  async selectAccount(accountId: string): Promise<XiaohuanxiongCredential> {
    const listed = await this.listAccounts()
    const target = listed.accounts.find(a => canonicalAccountId(a) === accountId)
    if (target === undefined) {
      throw new Error(`Account ${accountId} not found in vault`)
    }
    return this.upsertAccount(target, {
      origin: target.source === 'desktop' ? 'desktop-auto' : 'manual',
      setActive: true,
    })
  }

  /**
   * Switch or add an enterprise org workspace for an existing account without losing its personal entry.
   */
  async switchAccountOrg(
    accountId: string,
    officeIdentity: string,
    orgName?: string,
  ): Promise<XiaohuanxiongCredential> {
    const target = await this.getAccount(accountId)
    if (target === undefined) {
      throw new Error(`Account ${accountId} not found in vault`)
    }
    const nextOffice = officeIdentity.trim() || 'personal'
    const matchedOrg = target.orgs?.find(o => o.orgCode === nextOffice)
    return this.upsertAccount(
      {
        accessToken: target.accessToken,
        refreshToken: target.refreshToken,
        officeIdentity: nextOffice,
        orgName: nextOffice === 'personal' ? undefined : orgName ?? matchedOrg?.orgName ?? nextOffice,
        orgRole: matchedOrg?.role,
        orgs: target.orgs,
        userId: target.userId,
        userUuid: target.userUuid,
        userName: target.userName,
        issuedAtSec: target.issuedAtSec,
        expiresAtSec: target.expiresAtSec,
      },
      { origin: 'manual', setActive: true },
    )
  }

  async removeAccount(accountId: string): Promise<{ remaining: number; activeAccountId?: string }> {
    const doc = await this.readVaultDoc()
    if (doc === undefined || doc.accounts[accountId] === undefined) {
      const count = doc ? Object.keys(doc.accounts).length : 0
      return {
        remaining: count,
        ...(doc?.activeAccountId === undefined ? {} : { activeAccountId: doc.activeAccountId }),
      }
    }
    const nextAccounts = { ...doc.accounts }
    delete nextAccounts[accountId]
    const remainingIds = Object.keys(nextAccounts)
    const nextActive =
      doc.activeAccountId !== undefined && nextAccounts[doc.activeAccountId] !== undefined
        ? doc.activeAccountId
        : remainingIds[0]

    await this.writeVaultDoc({
      version: 2,
      ...(nextActive === undefined ? {} : { activeAccountId: nextActive }),
      loggedOut: remainingIds.length === 0 ? true : false,
      accounts: nextAccounts,
      updatedAtMs: Date.now(),
    })

    return {
      remaining: remainingIds.length,
      ...(nextActive === undefined ? {} : { activeAccountId: nextActive }),
    }
  }

  /**
   * Explicitly import credentials from the first valid local SenseTime Xiaohuanxiong
   * Desktop `auth.json` into the plugin's own vault (`~/.dsh/xiaohuanxiong-vault/`).
   */
  async importFromDesktop(): Promise<{ credential: XiaohuanxiongCredential; label: string; path: string }> {
    const candidates = await this.inspectDesktopCandidates()
    const hit = candidates.find(c => c.credential !== undefined)
    if (hit === undefined || hit.credential === undefined) {
      throw new Error(
        'No signed-in SenseTime Xiaohuanxiong Desktop auth.json was found on this machine.',
      )
    }
    const saved = await this.upsertAccount(
      {
        accessToken: hit.credential.accessToken,
        refreshToken: hit.credential.refreshToken,
        officeIdentity: hit.credential.officeIdentity,
        orgName: hit.credential.orgName,
        orgRole: hit.credential.orgRole,
        userId: hit.credential.userId,
        userName: hit.credential.userName,
      },
      { origin: 'desktop-import', setActive: true },
    )
    return { credential: saved, label: hit.label, path: hit.path }
  }

  /**
   * Remove all plugin-owned vault credentials and mark `loggedOut: true` so silent
   * desktop auto-import stays suppressed until the user signs in or clicks Import.
   * Never touches the Desktop app's own `auth.json`.
   */
  async logout(): Promise<void> {
    await this.writeVaultDoc({
      version: 2,
      loggedOut: true,
      accounts: {},
      updatedAtMs: Date.now(),
    })
  }

  /**
   * Resolve the active (or explicitly requested) credential:
   * 1. Vault active account (or `options.accountId`), refreshing from desktop `auth.json` if expired & non-refreshable.
   * 2. Silent read & import from local SenseTime Xiaohuanxiong Desktop `auth.json`
   *    when vault has no saved credential yet (unless `loggedOut: true` or `autoImportDesktop === false`).
   * 3. Environment variable fallback, unless `loggedOut: true`.
   */
  async resolve(
    options: { persistSilentImport?: boolean; accountId?: string } = {},
  ): Promise<XiaohuanxiongCredential | undefined> {
    const vault = await this.readVaultDoc()
    if (vault?.loggedOut === true) {
      return undefined
    }

    const vaultKeys = vault ? Object.keys(vault.accounts) : []
    if (vault !== undefined && vaultKeys.length > 0) {
      const targetKey =
        options.accountId && vault.accounts[options.accountId] !== undefined
          ? options.accountId
          : vault.activeAccountId && vault.accounts[vault.activeAccountId] !== undefined
            ? vault.activeAccountId
            : vaultKeys[0]!
      const target = vault.accounts[targetKey]
      if (target !== undefined) {
        const vaultCred = this.toCredential(target)
        if (
          isCredentialExpired(vaultCred) &&
          !vaultCred.refreshToken &&
          this.autoImportEnabled()
        ) {
          const desktop = (await this.inspectDesktopCandidates()).find(
            c =>
              c.credential !== undefined &&
              !isCredentialExpired(c.credential) &&
              isSameXiaohuanxiongAccount(c.credential, vaultCred),
          )
          if (desktop?.credential !== undefined) {
            const dCred = desktop.credential
            if (options.persistSilentImport !== false) {
              return this.upsertAccount(
                {
                  accessToken: dCred.accessToken,
                  refreshToken: dCred.refreshToken,
                  officeIdentity: vaultCred.officeIdentity,
                  orgName: vaultCred.orgName ?? dCred.orgName,
                  orgRole: vaultCred.orgRole ?? dCred.orgRole,
                  orgs: vaultCred.orgs,
                  userId: vaultCred.userId,
                  userUuid: vaultCred.userUuid,
                  userName: vaultCred.userName ?? dCred.userName,
                  issuedAtSec: dCred.issuedAtSec,
                  expiresAtSec: dCred.expiresAtSec,
                },
                {
                  origin: 'desktop-auto',
                  setActive: vaultCred.accountId === vault.activeAccountId,
                },
              )
            }
            return {
              ...vaultCred,
              accessToken: dCred.accessToken,
              ...(dCred.refreshToken !== undefined ? { refreshToken: dCred.refreshToken } : {}),
              ...(dCred.issuedAtSec !== undefined ? { issuedAtSec: dCred.issuedAtSec } : {}),
              ...(dCred.expiresAtSec !== undefined ? { expiresAtSec: dCred.expiresAtSec } : {}),
              updatedAtMs: dCred.updatedAtMs,
              accountId: canonicalAccountId(vaultCred),
            }
          }
        }
        return vaultCred
      }
    }

    // No saved credential in vault yet -> silent desktop read/import if enabled
    if (this.autoImportEnabled()) {
      const desktop = (await this.inspectDesktopCandidates()).find(c => c.credential !== undefined)
      if (desktop?.credential !== undefined) {
        const accountId = xiaohuanxiongAccountId(desktop.credential)
        if (options.persistSilentImport === true) {
          await this.upsertAccount(desktop.credential, { origin: 'desktop-auto', setActive: true })
        }
        return { ...desktop.credential, accountId }
      }
    }

    // Environment fallback
    const envHit = resolveEnvCredential(this.options.env ?? process.env)
    if (envHit !== undefined) {
      return {
        ...envHit.credential,
        accountId: xiaohuanxiongAccountId(envHit.credential),
      }
    }
    return undefined
  }

  async isExplicitlyLoggedOut(): Promise<boolean> {
    const doc = await this.readVaultDoc()
    return doc?.loggedOut === true
  }
}
