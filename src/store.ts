/**
 * Atomic Credential Vault (`~/.dsh/xiaohuanxiong-vault/credentials.json`),
 * cross-platform SenseTime Xiaohuanxiong Desktop `auth.json` discovery,
 * environment fallback, JWT claim inspection, and zero-leak secret redaction.
 *
 * Directory mode: `0o700`. File mode: `0o600`.
 * Never writes raw tokens to `ctx.settings`, browser responses, or logs.
 */

import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { resolveDshHome, withFileLock, writeFileAtomic } from './host-peers.ts'
import type {
  XiaohuanxiongAuthSource,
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

export interface XiaohuanxiongCredential {
  accessToken: string
  refreshToken?: string
  officeIdentity: string
  orgName?: string
  orgRole?: string
  userId?: string
  userUuid?: string
  userName?: string
  isIamToken: boolean
  issuedAtSec?: number
  expiresAtSec?: number
  source: Exclude<XiaohuanxiongAuthSource, 'none'>
  updatedAtMs: number
}

interface VaultDocument {
  version: 1
  loggedOut?: boolean
  credential?: Omit<XiaohuanxiongCredential, 'source'> & {
    origin?: 'manual' | 'qr' | 'browser' | 'desktop-import' | 'desktop-auto'
  }
  updatedAtMs: number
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
  return {
    signedIn: true,
    source: credential.source,
    ...(safeUserId === undefined ? {} : { userId: safeUserId }),
    ...(credential.userName === undefined ? {} : { userName: credential.userName }),
    officeIdentity: credential.officeIdentity || 'personal',
    ...(credential.orgName === undefined ? {} : { orgName: credential.orgName }),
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

  private async readVaultDoc(): Promise<VaultDocument | undefined> {
    try {
      const raw = await readFile(this.vaultFile(), 'utf8')
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (typeof parsed !== 'object' || parsed === null || parsed['version'] !== 1) return undefined
      const loggedOut = parsed['loggedOut'] === true
      const updatedAtMs = typeof parsed['updatedAtMs'] === 'number' ? parsed['updatedAtMs'] : 0
      const credObj = parsed['credential']
      if (typeof credObj !== 'object' || credObj === null) {
        return { version: 1, loggedOut, updatedAtMs }
      }
      const c = credObj as Record<string, unknown>
      const accessToken = typeof c['accessToken'] === 'string' ? c['accessToken'].trim() : ''
      if (accessToken === '') {
        return { version: 1, loggedOut, updatedAtMs }
      }
      const claims = decodeJwtClaims(accessToken)
      return {
        version: 1,
        loggedOut,
        updatedAtMs,
        credential: {
          accessToken,
          ...(typeof c['refreshToken'] === 'string' && c['refreshToken'].trim() !== ''
            ? { refreshToken: c['refreshToken'].trim() }
            : {}),
          officeIdentity:
            typeof c['officeIdentity'] === 'string' && c['officeIdentity'].trim() !== ''
              ? c['officeIdentity'].trim()
              : 'personal',
          ...(typeof c['orgName'] === 'string' ? { orgName: c['orgName'] } : {}),
          ...(typeof c['orgRole'] === 'string' ? { orgRole: c['orgRole'] } : {}),
          ...(typeof c['userId'] === 'string'
            ? { userId: c['userId'] }
            : claims.id !== undefined
              ? { userId: claims.id }
              : {}),
          ...(typeof c['userUuid'] === 'string' ? { userUuid: c['userUuid'] } : {}),
          ...(typeof c['userName'] === 'string' ? { userName: c['userName'] } : {}),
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
          updatedAtMs: typeof c['updatedAtMs'] === 'number' ? c['updatedAtMs'] : updatedAtMs,
          ...(c['origin'] === 'manual' ||
          c['origin'] === 'qr' ||
          c['origin'] === 'browser' ||
          c['origin'] === 'desktop-import' ||
          c['origin'] === 'desktop-auto'
            ? { origin: c['origin'] }
            : {}),
        },
      }
    } catch {
      return undefined
    }
  }

  private async writeVaultDoc(doc: VaultDocument): Promise<void> {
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

  async saveCredential(
    input: {
      accessToken: string
      refreshToken?: string | undefined
      officeIdentity?: string | undefined
      orgName?: string | undefined
      orgRole?: string | undefined
      userId?: string | undefined
      userUuid?: string | undefined
      userName?: string | undefined
    },
    origin: 'manual' | 'qr' | 'browser' | 'desktop-import' | 'desktop-auto' = 'manual',
  ): Promise<XiaohuanxiongCredential> {
    const accessToken = input.accessToken.trim()
    if (accessToken === '') throw new Error('accessToken must not be empty')
    const claims = decodeJwtClaims(accessToken)
    const nowMs = Date.now()
    const officeIdentity = input.officeIdentity?.trim() || 'personal'
    const userId = input.userId ?? claims.id ?? claims.uid ?? claims.sub
    const userName = input.userName ?? claims.name
    const refreshToken = input.refreshToken?.trim() || undefined

    const stored: NonNullable<VaultDocument['credential']> = {
      accessToken,
      ...(refreshToken === undefined ? {} : { refreshToken }),
      officeIdentity,
      ...(input.orgName === undefined ? {} : { orgName: input.orgName }),
      ...(input.orgRole === undefined ? {} : { orgRole: input.orgRole }),
      ...(userId === undefined ? {} : { userId }),
      ...(input.userUuid === undefined ? {} : { userUuid: input.userUuid }),
      ...(userName === undefined ? {} : { userName }),
      isIamToken: claims.isIamToken,
      ...(claims.iat === undefined ? {} : { issuedAtSec: claims.iat }),
      ...(claims.exp === undefined ? {} : { expiresAtSec: claims.exp }),
      updatedAtMs: nowMs,
      origin,
    }

    await this.writeVaultDoc({
      version: 1,
      loggedOut: false,
      credential: stored,
      updatedAtMs: nowMs,
    })

    return {
      ...stored,
      source: 'vault',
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
    const saved = await this.saveCredential(
      {
        accessToken: hit.credential.accessToken,
        refreshToken: hit.credential.refreshToken,
        officeIdentity: hit.credential.officeIdentity,
        orgName: hit.credential.orgName,
        orgRole: hit.credential.orgRole,
        userId: hit.credential.userId,
        userName: hit.credential.userName,
      },
      'desktop-import',
    )
    return { credential: saved, label: hit.label, path: hit.path }
  }

  /**
   * Remove the plugin-owned vault credential and mark `loggedOut: true` so silent
   * desktop auto-import stays suppressed until the user signs in or clicks Import.
   * Never touches the Desktop app's own `auth.json`.
   */
  async logout(): Promise<void> {
    await this.writeVaultDoc({
      version: 1,
      loggedOut: true,
      updatedAtMs: Date.now(),
    })
  }

  /**
   * Resolve the active credential:
   * 1. Vault credential (unless expired AND desktop `auth.json` has a newer token).
   * 2. Silent read & import from local SenseTime Xiaohuanxiong Desktop `auth.json`
   *    when vault has no saved credential yet (unless `loggedOut: true` or `autoImportDesktop === false`).
   * 3. Environment variable fallback (`BOX_AGENT_AUTH_TOKEN`, `OFFICEV3_AUTH_TOKEN`,
   *    `RACCOON_ACCESS_TOKEN`, `RACCOON_TOKEN`), unless `loggedOut: true`.
   */
  async resolve(options: { persistSilentImport?: boolean } = {}): Promise<XiaohuanxiongCredential | undefined> {
    const vault = await this.readVaultDoc()
    if (vault?.loggedOut === true) {
      return undefined
    }

    if (vault?.credential !== undefined) {
      const vaultCred: XiaohuanxiongCredential = {
        ...vault.credential,
        source: 'vault',
      }
      // If a desktop-sourced vault token expired and auto-import is on, check if Desktop has a fresher token
      if (
        isCredentialExpired(vaultCred) &&
        !vaultCred.refreshToken &&
        this.autoImportEnabled()
      ) {
        const desktop = (await this.inspectDesktopCandidates()).find(
          c => c.credential !== undefined && !isCredentialExpired(c.credential),
        )
        if (desktop?.credential !== undefined) {
          if (options.persistSilentImport !== false) {
            return this.saveCredential(desktop.credential, 'desktop-auto')
          }
          return desktop.credential
        }
      }
      return vaultCred
    }

    // No saved credential in vault yet -> silent desktop read/import if enabled
    if (this.autoImportEnabled()) {
      const desktop = (await this.inspectDesktopCandidates()).find(c => c.credential !== undefined)
      if (desktop?.credential !== undefined) {
        if (options.persistSilentImport === true) {
          await this.saveCredential(desktop.credential, 'desktop-auto')
        }
        return desktop.credential
      }
    }

    // Environment fallback
    const envHit = resolveEnvCredential(this.options.env ?? process.env)
    return envHit?.credential
  }

  async isExplicitlyLoggedOut(): Promise<boolean> {
    const doc = await this.readVaultDoc()
    return doc?.loggedOut === true
  }
}
