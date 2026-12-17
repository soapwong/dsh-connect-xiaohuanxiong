#!/usr/bin/env node
/**
 * Peer-free standalone CLI for `dsh-connect-xiaohuanxiong`.
 *
 * Runs cleanly under `dsh plugin exec dsh-connect-xiaohuanxiong <cmd>` where
 * host `peerDependencies` (`@deepseek-ai/*`, `@earendil-works/pi-ai`) are NOT
 * installed. Never add a static peer import to this file or any module it reaches.
 *
 * Commands:
 *   doctor [--json] [--offline]
 *   status [--json] [--offline]
 *   login [--import | --qr | --browser | --token <jwt> [--refresh-token <rt>] [--office-identity <org>]] [--no-open] [--json]
 *   logout [--json]
 *   accounts [--json]
 *   use <accountId> [--json]
 *   remove <accountId> [--json]
 *   points [--all] [--json]
 *   pool test [--model <id>] [--json]
 *   pool reset [--json]
 *   export <file> [--json]
 *   import <file> [--json]
 *   search <query> [--count <n>] [--json]
 */

import { spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveProbeModel } from './account-pool.ts'
import { refreshAllBalances, testAllAccounts } from './account-pool-run.ts'
import { XiaohuanxiongPoolStore } from './account-pool-store.ts'
import { fetchUserInfo, XiaohuanxiongAuthManager } from './auth.ts'
import { FALLBACK_XIAOHUANXIONG_MODELS } from './catalog.ts'
import {
  isHeartbeatProcessAlive,
  readHostHeartbeat,
  xiaohuanxiongHostHeartbeatPath,
} from './host-heartbeat.ts'
import { hostPeersInfo, resolveDshHome } from './host-peers.ts'
import { piAiRuntimeInfo } from './pi-ai-runtime.ts'
import { fetchPointsBalance, fetchPointsBills } from './points.ts'
import { probeModelForAccount } from './probe.ts'
import { renderQrTerminal } from './qr.ts'
import {
  LOGIN_POLL_INTERVAL_MS,
  XIAOHUANXIONG_PROVIDER,
  type XiaohuanxiongPointsBalance,
} from './status-paths.ts'
import {
  redactSecrets,
  toWebAccount,
  xiaohuanxiongAccountId,
  XiaohuanxiongCredentialStore,
  type XiaohuanxiongCredential,
} from './store.ts'
import {
  credentialOfTransferRecord,
  parseTransferFile,
  transferRecordOf,
} from './transfer.ts'
import { XiaohuanxiongUpstreamClient } from './upstream.ts'
import { XIAOHUANXIONG_CONNECT_VERSION } from './version.ts'
import { createXiaohuanxiongSearchProvider } from './web-search.ts'

const JSON_SCHEMA_VERSION = 1

export interface CliIo {
  stdout: (text: string) => void
  stderr: (text: string) => void
  env?: NodeJS.ProcessEnv
  origin?: string
}

function defaultIo(): CliIo {
  return {
    stdout: text => process.stdout.write(text),
    stderr: text => process.stderr.write(text),
  }
}

function openExternalBrowser(url: string): boolean {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
      child.unref()
      return true
    }
    const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open'
    const child = spawn(cmd, [url], {
      detached: true,
      stdio: 'ignore',
    })
    child.unref()
    return true
  } catch {
    return false
  }
}

function printHelp(io: CliIo): void {
  io.stdout(
    [
      'Usage: dsh-connect-xiaohuanxiong <command> [options]',
      '',
      'Commands:',
      '  doctor [--json] [--offline]    Secret-free environment, auth, points, and live catalog diagnostics',
      '  status [--json] [--offline]    Sign-in summary, multi-account count, read-only points, and host health',
      '  login  [mode] [--json]         Authenticate and persist credentials to ~/.dsh/xiaohuanxiong-vault/',
      '    --import                     Import from local SenseTime Xiaohuanxiong Desktop auth.json',
      '    --qr                         Render terminal QR code and poll every 2s until approved',
      '    --browser [--no-open]        Run loopback OAuth on 127.0.0.1:<port>/auth/callback',
      '    --token <jwt>                Verify manual access_token via /api/web/auth/v1/user_info and save',
      '      [--refresh-token <rt>]     Optional non-IAM refresh_token',
      '      [--office-identity <id>]   Optional enterprise org code (default: personal)',
      '  logout [--json]                Remove plugin-owned vault copy (keeps Desktop app signed in)',
      '  accounts [--json]              List all vaulted & detected Xiaohuanxiong accounts',
      '  use <accountId> [--json]       Switch the active account in the vault',
      '  remove <accountId> [--json]    Remove one account from the plugin vault',
      '  points [--all] [--json]        Query read-only points balance & recent bills (daily claim is manual on xiaohuanxiong.com)',
      '  pool test [--model <id>] [--json]  Probe all accounts against a free or explicit model',
      '  pool reset [--json]            Clear cached account pool probe results',
      '  export <file> [--json]         Export vaulted accounts to a local JSON file (0600 permissions)',
      '  import <file> [--json]         Import accounts from a transfer JSON file into the vault',
      '  search <query> [--count <n>] [--json]  Run Xiaohuanxiong hosted MCP web search',
      '',
    ].join('\n'),
  )
}

function parseFlagValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  if (idx === -1) {
    const eq = args.find(a => a.startsWith(`${flag}=`))
    return eq === undefined ? undefined : eq.slice(flag.length + 1)
  }
  const val = args[idx + 1]
  return val !== undefined && !val.startsWith('--') ? val : undefined
}

function positionalArgs(
  args: readonly string[],
  valueFlags: ReadonlySet<string> = new Set(),
): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!
    if (token.startsWith('--')) {
      if (!token.includes('=') && valueFlags.has(token)) {
        i += 1
      }
      continue
    }
    out.push(token)
  }
  return out
}

function idOf(cred: XiaohuanxiongCredential): string {
  return cred.accountId ?? xiaohuanxiongAccountId(cred)
}

async function listEffectiveAccounts(store: XiaohuanxiongCredentialStore): Promise<{
  accounts: XiaohuanxiongCredential[]
  activeAccountId?: string
  activeCred?: XiaohuanxiongCredential
  loggedOut: boolean
}> {
  const [listed, resolved] = await Promise.all([
    store.listAccounts({ includeDesktop: true }),
    store.resolve({ persistSilentImport: false }),
  ])
  const byId = new Map<string, XiaohuanxiongCredential>()
  for (const cred of listed.accounts) {
    const aid = idOf(cred)
    byId.set(aid, { ...cred, accountId: aid })
  }
  if (resolved !== undefined) {
    const aid = idOf(resolved)
    if (!byId.has(aid)) {
      byId.set(aid, { ...resolved, accountId: aid })
    }
  }
  const accounts = [...byId.values()]
  const activeAccountId =
    listed.activeAccountId !== undefined && byId.has(listed.activeAccountId)
      ? listed.activeAccountId
      : resolved !== undefined
        ? idOf(resolved)
        : accounts[0] !== undefined
          ? idOf(accounts[0])
          : undefined
  const activeCred = activeAccountId !== undefined ? byId.get(activeAccountId) ?? resolved : resolved
  return {
    accounts,
    ...(activeAccountId === undefined ? {} : { activeAccountId }),
    ...(activeCred === undefined ? {} : { activeCred }),
    loggedOut: listed.loggedOut,
  }
}

async function runDoctor(args: readonly string[], io: CliIo): Promise<number> {
  const json = args.includes('--json')
  const offline = args.includes('--offline')
  const env = io.env ?? process.env
  const store = new XiaohuanxiongCredentialStore({ env })
  const poolStore = new XiaohuanxiongPoolStore({ env })
  const client = new XiaohuanxiongUpstreamClient(
    io.origin === undefined ? {} : { origin: io.origin },
  )

  const [heartbeat, hostPeers, desktopCandidates, effective, poolState] = await Promise.all([
    readHostHeartbeat(),
    hostPeersInfo(),
    store.inspectDesktopCandidates(),
    listEffectiveAccounts(store),
    poolStore.read(),
  ])

  const credential = effective.activeCred
  const loggedOut = effective.loggedOut
  const activeAccountId = effective.activeAccountId
  const accountCount = effective.accounts.length
  const hostAlive = heartbeat !== undefined && isHeartbeatProcessAlive(heartbeat)
  const piAi = piAiRuntimeInfo()
  const vaultFile = store.vaultFile()
  const vaultPresent = existsSync(vaultFile)
  const account = toWebAccount(credential, loggedOut)

  let points: XiaohuanxiongPointsBalance | undefined =
    activeAccountId !== undefined ? poolState.points[activeAccountId] : undefined

  let onlineCheck: {
    probed: boolean
    userInfoOk?: boolean
    catalogOk?: boolean
    liveModelCount?: number
    defaultModelId?: string
    error?: string
  } = { probed: false }

  if (!offline && credential !== undefined) {
    const pointsPromise = fetchPointsBalance(credential, {
      ...(io.origin === undefined ? {} : { origin: io.origin }),
      timeoutMs: 4_000,
    }).catch(() => undefined)

    try {
      const [userInfo, catalog, livePoints] = await Promise.all([
        fetchUserInfo(
          credential.accessToken,
          credential.officeIdentity,
          io.origin === undefined ? {} : { origin: io.origin },
        ),
        client.fetchModelCatalog(credential),
        pointsPromise,
      ])
      if (livePoints !== undefined) {
        points = livePoints
        if (activeAccountId !== undefined) {
          await poolStore.recordPoints(activeAccountId, livePoints).catch(() => undefined)
        }
      }
      onlineCheck = {
        probed: true,
        userInfoOk: Boolean(userInfo.userId),
        catalogOk: catalog.models.length > 0,
        liveModelCount: catalog.models.length,
        defaultModelId: catalog.defaultModelId,
      }
    } catch (error: unknown) {
      const livePoints = await pointsPromise
      if (livePoints !== undefined) {
        points = livePoints
      }
      onlineCheck = {
        probed: true,
        userInfoOk: false,
        catalogOk: false,
        error: redactSecrets(error),
      }
    }
  }

  const report = {
    schemaVersion: JSON_SCHEMA_VERSION,
    package: 'dsh-connect-xiaohuanxiong',
    version: XIAOHUANXIONG_CONNECT_VERSION,
    provider: XIAOHUANXIONG_PROVIDER,
    dshHome: resolveDshHome(undefined, env),
    hostBundle: {
      state: hostAlive ? 'alive' : heartbeat !== undefined ? 'stale' : 'absent',
      heartbeatPath: xiaohuanxiongHostHeartbeatPath(),
      ...(heartbeat === undefined
        ? {}
        : {
            pid: heartbeat.pid,
            pluginVersion: heartbeat.pluginVersion,
            registeredAt: heartbeat.registeredAt,
          }),
    },
    piAiRuntime: {
      generation: piAi.generation,
      version: piAi.version ?? null,
      resolvedLocally: piAi.resolvedLocally,
    },
    hostPeers,
    vault: {
      directory: store.vaultDir(),
      file: vaultFile,
      present: vaultPresent,
      loggedOutExplicitly: loggedOut,
    },
    account,
    accountCount,
    ...(activeAccountId === undefined ? {} : { activeAccountId }),
    ...(points === undefined ? {} : { points }),
    desktopAuth: {
      detected: desktopCandidates.some(c => c.hasToken),
      candidates: desktopCandidates.map(c => ({
        label: c.label,
        found: c.found,
        hasToken: c.hasToken,
        ...(c.officeIdentity === undefined ? {} : { officeIdentity: c.officeIdentity }),
      })),
    },
    fallbackModelCount: FALLBACK_XIAOHUANXIONG_MODELS.length,
    onlineCheck,
  }

  if (json) {
    io.stdout(`${JSON.stringify(report)}\n`)
  } else {
    io.stdout(`dsh-connect-xiaohuanxiong v${XIAOHUANXIONG_CONNECT_VERSION} doctor\n`)
    io.stdout(`  Provider:        ${XIAOHUANXIONG_PROVIDER}\n`)
    io.stdout(`  Host bundle:     ${report.hostBundle.state}\n`)
    io.stdout(
      `  pi-ai bridge:    ${piAi.generation} (local=${String(piAi.resolvedLocally)}${piAi.version ? `, v${piAi.version}` : ''})\n`,
    )
    io.stdout(`  Atomic write:    ${hostPeers.atomicWrite}\n`)
    io.stdout(`  Vault present:   ${String(vaultPresent)} (${store.vaultDir()})\n`)
    io.stdout(
      `  Signed in:       ${String(account.signedIn)} (source=${account.source}, identity=${account.officeIdentity}${account.userId ? `, userId=${account.userId}` : ''})\n`,
    )
    io.stdout(
      `  Accounts:        ${accountCount}${activeAccountId ? ` (active=${activeAccountId})` : ''}\n`,
    )
    if (points !== undefined) {
      io.stdout(
        `  Points:          ${points.availablePoints} available (daily=${points.dailyPoints}, monthly=${points.monthlyPoints}, reward=${points.rewardPoints}, topup=${points.topupPoints})\n`,
      )
    }
    io.stdout(
      `  Desktop client:  ${report.desktopAuth.detected ? 'detected (token ready)' : 'not detected'}\n`,
    )
    if (onlineCheck.probed) {
      if (onlineCheck.catalogOk) {
        io.stdout(
          `  Live upstream:   OK (user_info=OK, model_catalog=${onlineCheck.liveModelCount} models, default=${onlineCheck.defaultModelId})\n`,
        )
      } else {
        io.stdout(`  Live upstream:   FAILED (${onlineCheck.error ?? 'unknown error'})\n`)
      }
    }
  }

  return account.signedIn ? 0 : 1
}

async function runStatus(args: readonly string[], io: CliIo): Promise<number> {
  const json = args.includes('--json')
  const offline = args.includes('--offline')
  const env = io.env ?? process.env
  const store = new XiaohuanxiongCredentialStore({ env })
  const poolStore = new XiaohuanxiongPoolStore({ env })

  const [heartbeat, effective, desktopCandidates, poolState] = await Promise.all([
    readHostHeartbeat(),
    listEffectiveAccounts(store),
    store.webDesktopCandidates(),
    poolStore.read(),
  ])
  const credential = effective.activeCred
  const loggedOut = effective.loggedOut
  const activeAccountId = effective.activeAccountId
  const accountCount = effective.accounts.length
  const hostAlive = heartbeat !== undefined && isHeartbeatProcessAlive(heartbeat)
  const account = toWebAccount(credential, loggedOut)

  let points: XiaohuanxiongPointsBalance | undefined =
    activeAccountId !== undefined ? poolState.points[activeAccountId] : undefined

  if (!offline && credential !== undefined) {
    const livePoints = await fetchPointsBalance(credential, {
      ...(io.origin === undefined ? {} : { origin: io.origin }),
      timeoutMs: 3_000,
    }).catch(() => undefined)
    if (livePoints !== undefined) {
      points = livePoints
      if (activeAccountId !== undefined) {
        await poolStore.recordPoints(activeAccountId, livePoints).catch(() => undefined)
      }
    }
  }

  const doc = {
    schemaVersion: JSON_SCHEMA_VERSION,
    package: 'dsh-connect-xiaohuanxiong',
    version: XIAOHUANXIONG_CONNECT_VERSION,
    provider: XIAOHUANXIONG_PROVIDER,
    hostAlive,
    account,
    accountCount,
    ...(activeAccountId === undefined ? {} : { activeAccountId }),
    ...(points === undefined ? {} : { points }),
    desktopDetected: desktopCandidates.some(c => c.hasToken),
    fallbackModels: FALLBACK_XIAOHUANXIONG_MODELS.length,
  }

  if (json) {
    io.stdout(`${JSON.stringify(doc)}\n`)
  } else {
    io.stdout(
      [
        `dsh-connect-xiaohuanxiong v${XIAOHUANXIONG_CONNECT_VERSION}`,
        `  Signed in:        ${account.signedIn ? `yes (${account.source})` : 'no'}`,
        `  Accounts:         ${accountCount}${activeAccountId ? ` (active=${activeAccountId})` : ''}`,
        ...(account.signedIn
          ? [
              `  Office identity:  ${account.officeIdentity}${account.orgName ? ` (${account.orgName})` : ''}`,
              ...(account.userId ? [`  User ID:          ${account.userId}`] : []),
              ...(account.expiresAtMs
                ? [`  Expires at:       ${new Date(account.expiresAtMs).toISOString()}`]
                : []),
            ]
          : []),
        ...(points !== undefined
          ? [
              `  Points:           ${points.availablePoints} available (daily=${points.dailyPoints}, reward=${points.rewardPoints})`,
            ]
          : []),
        `  Desktop detected: ${doc.desktopDetected ? 'yes' : 'no'}`,
        `  Host bundle:      ${hostAlive ? 'alive' : 'not running'}`,
        `  Built-in models:  ${FALLBACK_XIAOHUANXIONG_MODELS.length}`,
        '',
      ].join('\n'),
    )
  }
  return 0
}

async function runLogin(args: readonly string[], io: CliIo): Promise<number> {
  const json = args.includes('--json')
  const noOpen = args.includes('--no-open')
  const env = io.env ?? process.env
  const store = new XiaohuanxiongCredentialStore({ env })
  const auth = new XiaohuanxiongAuthManager(
    store,
    io.origin === undefined ? {} : { origin: io.origin },
  )

  try {
    const manualToken = parseFlagValue(args, '--token')
    const wantImport = args.includes('--import')
    const wantQr = args.includes('--qr')
    const wantBrowser = args.includes('--browser')

    if (manualToken !== undefined) {
      const refreshToken = parseFlagValue(args, '--refresh-token')
      const officeIdentity = parseFlagValue(args, '--office-identity')
      const saved = await auth.loginWithManualToken({
        accessToken: manualToken,
        refreshToken,
        officeIdentity,
      })
      const account = toWebAccount(saved, false)
      if (json) io.stdout(`${JSON.stringify({ ok: true, mode: 'token', account })}\n`)
      else {
        io.stdout(
          `Signed in via manual token (userId=${account.userId ?? 'unknown'}, identity=${account.officeIdentity}).\n`,
        )
      }
      return 0
    }

    if (wantQr) {
      const start = auth.startQrSession()
      if (!json) {
        io.stdout('Scan this QR code with WeChat or SenseTime Xiaohuanxiong:\n\n')
        io.stdout(`${renderQrTerminal(start.url)}\n\n`)
        io.stdout(`Login URL: ${start.url}\n`)
        io.stdout('Waiting for confirmation (polling every 2s)...\n')
      }
      for (;;) {
        await new Promise(resolve => setTimeout(resolve, LOGIN_POLL_INTERVAL_MS))
        const poll = await auth.pollQrSession(start.loginId)
        if (!poll.done) continue
        if (poll.status === 'success' && poll.account !== undefined) {
          if (json) io.stdout(`${JSON.stringify({ ok: true, mode: 'qr', account: poll.account })}\n`)
          else io.stdout(`QR sign-in succeeded (userId=${poll.account.userId ?? 'unknown'}).\n`)
          return 0
        }
        const msg = poll.error ?? `QR sign-in ended with status ${poll.status}`
        if (json) io.stdout(`${JSON.stringify({ ok: false, mode: 'qr', error: msg })}\n`)
        else io.stderr(`QR sign-in failed: ${msg}\n`)
        return 1
      }
    }

    if (wantBrowser) {
      const { start, waitForCompletion } = await auth.startBrowserOAuthSession()
      const opened = noOpen ? false : openExternalBrowser(start.url)
      if (!json) {
        io.stdout(
          opened
            ? `Opened browser for Xiaohuanxiong OAuth:\n  ${start.url}\nWaiting for callback...\n`
            : `Open this URL in your browser to sign in:\n  ${start.url}\nWaiting for callback...\n`,
        )
      }
      const saved = await waitForCompletion()
      const account = toWebAccount(saved, false)
      if (json) io.stdout(`${JSON.stringify({ ok: true, mode: 'browser', account })}\n`)
      else io.stdout(`Browser OAuth sign-in succeeded (userId=${account.userId ?? 'unknown'}).\n`)
      return 0
    }

    // Default or explicit `--import`: import from local Desktop `auth.json` if present
    const candidates = await store.inspectDesktopCandidates()
    const hasDesktop = candidates.some(c => c.hasToken)
    if (wantImport || hasDesktop) {
      const saved = await auth.importDesktopAndVerify()
      const account = toWebAccount(saved, false)
      if (json) io.stdout(`${JSON.stringify({ ok: true, mode: 'import', account })}\n`)
      else {
        io.stdout(
          `Imported SenseTime Xiaohuanxiong Desktop credentials into vault (userId=${account.userId ?? 'unknown'}, identity=${account.officeIdentity}).\n`,
        )
      }
      return 0
    }

    const msg =
      'No local SenseTime Xiaohuanxiong Desktop session found. Specify `--qr`, `--browser`, or `--token <jwt>`.'
    if (json) io.stdout(`${JSON.stringify({ ok: false, error: msg })}\n`)
    else io.stderr(`${msg}\n`)
    return 1
  } catch (error: unknown) {
    const safe = redactSecrets(error)
    if (json) io.stdout(`${JSON.stringify({ ok: false, error: safe })}\n`)
    else io.stderr(`Login failed: ${safe}\n`)
    return 1
  } finally {
    auth.dispose()
  }
}

async function runLogout(args: readonly string[], io: CliIo): Promise<number> {
  const json = args.includes('--json')
  const env = io.env ?? process.env
  const store = new XiaohuanxiongCredentialStore({ env })
  await store.logout()
  if (json) {
    io.stdout(`${JSON.stringify({ ok: true, loggedOut: true })}\n`)
  } else {
    io.stdout(
      'Removed plugin-owned Xiaohuanxiong credentials from vault (SenseTime Xiaohuanxiong Desktop sign-in was left untouched).\n',
    )
  }
  return 0
}

async function runAccounts(args: readonly string[], io: CliIo): Promise<number> {
  const json = args.includes('--json')
  const env = io.env ?? process.env
  const store = new XiaohuanxiongCredentialStore({ env })
  const poolStore = new XiaohuanxiongPoolStore({ env })

  const [effective, poolState] = await Promise.all([
    listEffectiveAccounts(store),
    poolStore.read(),
  ])

  const summaries = effective.accounts.map(cred => {
    const aid = idOf(cred)
    const points = poolState.points[aid]
    const probe = poolState.probes[aid]
    return {
      accountId: aid,
      ...(cred.userId === undefined ? {} : { userId: cred.userId }),
      ...(cred.userName === undefined ? {} : { userName: cred.userName }),
      officeIdentity: cred.officeIdentity || 'personal',
      ...(cred.orgName === undefined ? {} : { orgName: cred.orgName }),
      source: cred.source,
      isIamToken: cred.isIamToken,
      ...(cred.expiresAtSec === undefined ? {} : { expiresAtMs: cred.expiresAtSec * 1000 }),
      hasRefreshToken: Boolean(cred.refreshToken),
      isActive: aid === effective.activeAccountId,
      updatedAtMs: cred.updatedAtMs,
      ...(points === undefined ? {} : { points }),
      ...(probe === undefined ? {} : { probe }),
    }
  })

  if (json) {
    io.stdout(
      `${JSON.stringify({
        ok: true,
        poolStrategy: 'daily-first',
        ...(effective.activeAccountId === undefined
          ? {}
          : { activeAccountId: effective.activeAccountId }),
        count: summaries.length,
        accounts: summaries,
      })}\n`,
    )
  } else if (summaries.length === 0) {
    io.stdout('No Xiaohuanxiong accounts found. Run `login` to authenticate.\n')
  } else {
    io.stdout(`Xiaohuanxiong accounts (${summaries.length}, poolStrategy=daily-first):\n`)
    for (const acc of summaries) {
      const marker = acc.isActive ? '*' : ' '
      const org = acc.orgName ? `${acc.officeIdentity} (${acc.orgName})` : acc.officeIdentity
      const pts =
        acc.points !== undefined
          ? `, points=${acc.points.availablePoints} (daily=${acc.points.dailyPoints})`
          : ''
      const probe = acc.probe !== undefined ? `, probe=${acc.probe.outcome}` : ''
      io.stdout(
        `  ${marker} ${acc.accountId}  ${acc.userName ?? acc.userId ?? '-'}  [${org}]  source=${acc.source}${pts}${probe}\n`,
      )
    }
  }
  return 0
}

async function runUse(args: readonly string[], io: CliIo): Promise<number> {
  const json = args.includes('--json')
  const pos = positionalArgs(args)
  const accountId = pos[0]?.trim()
  if (!accountId) {
    const msg = 'Usage: dsh-connect-xiaohuanxiong use <accountId> [--json]'
    if (json) io.stdout(`${JSON.stringify({ ok: false, error: msg })}\n`)
    else io.stderr(`${msg}\n`)
    return 2
  }
  const env = io.env ?? process.env
  const store = new XiaohuanxiongCredentialStore({ env })
  try {
    const selected = await store.selectAccount(accountId)
    const account = toWebAccount(selected, false)
    if (json) {
      io.stdout(`${JSON.stringify({ ok: true, activeAccountId: idOf(selected), account })}\n`)
    } else {
      io.stdout(
        `Switched active Xiaohuanxiong account to ${idOf(selected)} (${account.userName ?? account.officeIdentity}).\n`,
      )
    }
    return 0
  } catch (error: unknown) {
    const safe = redactSecrets(error)
    if (json) io.stdout(`${JSON.stringify({ ok: false, error: safe })}\n`)
    else io.stderr(`Failed to switch account: ${safe}\n`)
    return 1
  }
}

async function runRemove(args: readonly string[], io: CliIo): Promise<number> {
  const json = args.includes('--json')
  const pos = positionalArgs(args)
  const accountId = pos[0]?.trim()
  if (!accountId) {
    const msg = 'Usage: dsh-connect-xiaohuanxiong remove <accountId> [--json]'
    if (json) io.stdout(`${JSON.stringify({ ok: false, error: msg })}\n`)
    else io.stderr(`${msg}\n`)
    return 2
  }
  const env = io.env ?? process.env
  const store = new XiaohuanxiongCredentialStore({ env })
  const result = await store.removeAccount(accountId)
  if (json) {
    io.stdout(`${JSON.stringify({ ok: true, removed: accountId, ...result })}\n`)
  } else {
    io.stdout(
      `Removed account ${accountId} from vault (${result.remaining} remaining${result.activeAccountId ? `, active=${result.activeAccountId}` : ''}).\n`,
    )
  }
  return 0
}

async function runPoints(args: readonly string[], io: CliIo): Promise<number> {
  const json = args.includes('--json')
  const all = args.includes('--all')
  const env = io.env ?? process.env
  const store = new XiaohuanxiongCredentialStore({ env })
  const poolStore = new XiaohuanxiongPoolStore({ env })
  const auth = new XiaohuanxiongAuthManager(
    store,
    io.origin === undefined ? {} : { origin: io.origin },
  )

  try {
    const opts = io.origin === undefined ? {} : { origin: io.origin }
    const effective = await listEffectiveAccounts(store)
    if (effective.accounts.length === 0) {
      const msg = 'Not signed in to SenseTime Xiaohuanxiong.'
      if (json) io.stdout(`${JSON.stringify({ ok: false, error: msg })}\n`)
      else io.stderr(`${msg}\n`)
      return 1
    }

    if (all) {
      const balances = await refreshAllBalances({
        accounts: effective.accounts,
        poolStore,
        fetchBalanceFn: async cred => {
          const fresh = await auth.ensureFreshCredential(cred).catch(() => cred)
          return fetchPointsBalance(fresh, opts)
        },
      })
      const rows = effective.accounts.map(cred => {
        const aid = idOf(cred)
        const points = balances[aid]
        return {
          accountId: aid,
          ...(cred.userName === undefined ? {} : { userName: cred.userName }),
          officeIdentity: cred.officeIdentity || 'personal',
          ...(cred.orgName === undefined ? {} : { orgName: cred.orgName }),
          isActive: aid === effective.activeAccountId,
          ...(points === undefined ? {} : { points }),
        }
      })
      const activePoints =
        effective.activeAccountId !== undefined ? balances[effective.activeAccountId] : undefined
      if (json) {
        io.stdout(
          `${JSON.stringify({
            ok: true,
            ...(effective.activeAccountId === undefined
              ? {}
              : { activeAccountId: effective.activeAccountId }),
            ...(activePoints === undefined ? {} : { points: activePoints }),
            accounts: rows,
            fetchedAtMs: Date.now(),
          })}\n`,
        )
      } else {
        io.stdout(`Xiaohuanxiong points (read-only, ${rows.length} accounts):\n`)
        for (const row of rows) {
          const marker = row.isActive ? '*' : ' '
          if (row.points !== undefined) {
            io.stdout(
              `  ${marker} ${row.accountId} (${row.userName ?? row.officeIdentity}): ${row.points.availablePoints} available (daily=${row.points.dailyPoints}, monthly=${row.points.monthlyPoints}, reward=${row.points.rewardPoints}, topup=${row.points.topupPoints})\n`,
            )
          } else {
            io.stdout(
              `  ${marker} ${row.accountId} (${row.userName ?? row.officeIdentity}): unavailable\n`,
            )
          }
        }
        io.stdout('  Note: Daily points claim is manual at https://xiaohuanxiong.com\n')
      }
      return 0
    }

    const cred = await auth.acquireValidCredential()
    const aid = idOf(cred)
    const [balance, bills] = await Promise.all([
      fetchPointsBalance(cred, opts),
      fetchPointsBills(cred, { limit: 10 }, opts).catch(() => []),
    ])
    await poolStore.recordPoints(aid, balance).catch(() => undefined)

    if (json) {
      io.stdout(
        `${JSON.stringify({
          ok: true,
          activeAccountId: aid,
          points: balance,
          recentBills: bills,
          fetchedAtMs: balance.fetchedAtMs,
        })}\n`,
      )
    } else {
      io.stdout(`Xiaohuanxiong points (${aid}, read-only):\n`)
      io.stdout(`  Available:         ${balance.availablePoints}\n`)
      io.stdout(`  Daily:             ${balance.dailyPoints}\n`)
      io.stdout(`  Monthly:           ${balance.monthlyPoints}\n`)
      io.stdout(`  Reward:            ${balance.rewardPoints}\n`)
      io.stdout(`  Top-up:            ${balance.topupPoints}\n`)
      if (balance.enterpriseTopupPoints > 0) {
        io.stdout(`  Enterprise top-up: ${balance.enterpriseTopupPoints}\n`)
      }
      if (bills.length > 0) {
        io.stdout('  Recent bills:\n')
        for (const b of bills.slice(0, 5)) {
          const sign = b.points >= 0 ? '+' : ''
          io.stdout(`    ${b.createdAt}  ${sign}${b.points}  ${b.eventName}\n`)
        }
      }
      io.stdout('  Note: Daily points claim is manual at https://xiaohuanxiong.com\n')
    }
    return 0
  } catch (error: unknown) {
    const safe = redactSecrets(error)
    if (json) io.stdout(`${JSON.stringify({ ok: false, error: safe })}\n`)
    else io.stderr(`Failed to query points: ${safe}\n`)
    return 1
  } finally {
    auth.dispose()
  }
}

async function runPool(args: readonly string[], io: CliIo): Promise<number> {
  const json = args.includes('--json')
  const [action, ...rest] = args
  if (action !== 'test' && action !== 'reset') {
    const msg = 'Usage: dsh-connect-xiaohuanxiong pool <test [--model <id>] | reset> [--json]'
    if (json) io.stdout(`${JSON.stringify({ ok: false, error: msg })}\n`)
    else io.stderr(`${msg}\n`)
    return 2
  }

  const env = io.env ?? process.env
  const store = new XiaohuanxiongCredentialStore({ env })
  const poolStore = new XiaohuanxiongPoolStore({ env })

  if (action === 'reset') {
    await poolStore.resetProbes()
    if (json) io.stdout(`${JSON.stringify({ ok: true, reset: true })}\n`)
    else io.stdout('Cleared cached Xiaohuanxiong account pool probe results.\n')
    return 0
  }

  const auth = new XiaohuanxiongAuthManager(
    store,
    io.origin === undefined ? {} : { origin: io.origin },
  )
  const client = new XiaohuanxiongUpstreamClient(
    io.origin === undefined ? {} : { origin: io.origin },
  )

  try {
    const effective = await listEffectiveAccounts(store)
    if (effective.accounts.length === 0) {
      const msg = 'No signed-in Xiaohuanxiong accounts found to test.'
      if (json) io.stdout(`${JSON.stringify({ ok: false, error: msg })}\n`)
      else io.stderr(`${msg}\n`)
      return 1
    }

    const explicitModel = parseFlagValue(rest, '--model')
    let models = [...FALLBACK_XIAOHUANXIONG_MODELS]
    if (effective.activeCred !== undefined) {
      try {
        const fresh = await auth.ensureFreshCredential(effective.activeCred).catch(
          () => effective.activeCred!,
        )
        const liveCatalog = await client.fetchModelCatalog(fresh)
        if (liveCatalog.models.length > 0) models = liveCatalog.models
      } catch {
        // fallback to built-in catalog
      }
    }

    const resolved = resolveProbeModel(models, explicitModel)
    if (resolved.modelId === undefined) {
      const msg =
        'No free model is available in the catalog and no explicit `--model <id>` was provided.'
      if (json) io.stdout(`${JSON.stringify({ ok: false, reason: 'no-probe-model', error: msg })}\n`)
      else io.stderr(`${msg}\n`)
      return 1
    }

    const targetModelId = resolved.modelId
    const modelInfo = models.find(m => m.id === targetModelId)
    const results = await testAllAccounts({
      accounts: effective.accounts,
      targetModelId,
      poolStore,
      probeFn: async (cred, modelId) => {
        const fresh = await auth.ensureFreshCredential(cred).catch(() => cred)
        return probeModelForAccount(fresh, modelId, {
          ...(io.origin === undefined ? {} : { origin: io.origin }),
          ...(modelInfo === undefined
            ? {}
            : { canDisableThinking: modelInfo.thinking.canDisable }),
        })
      },
      fetchBalanceFn: async cred => {
        const fresh = await auth.ensureFreshCredential(cred).catch(() => cred)
        return fetchPointsBalance(fresh, io.origin === undefined ? {} : { origin: io.origin })
      },
    })

    if (json) {
      io.stdout(
        `${JSON.stringify({
          ok: true,
          poolStrategy: 'daily-first',
          modelId: targetModelId,
          isFree: resolved.isFree,
          results,
        })}\n`,
      )
    } else {
      io.stdout(
        `Pool test (${targetModelId}${resolved.isFree ? ', free' : ''}, strategy=daily-first) — ${results.length} accounts:\n`,
      )
      for (const r of results) {
        const latency = r.probe.latencyMs !== undefined ? `${r.probe.latencyMs}ms` : '-'
        const tps = r.probe.tps !== undefined ? `, ${r.probe.tps} tok/s` : ''
        const pts =
          r.points !== undefined
            ? `, points=${r.points.availablePoints} (daily=${r.points.dailyPoints})`
            : ''
        const err = r.probe.message ? ` — ${r.probe.message}` : ''
        io.stdout(`  ${r.accountId}: ${r.probe.outcome} (${latency}${tps}${pts})${err}\n`)
      }
    }
    return results.some(r => r.probe.outcome === 'ok') ? 0 : 1
  } catch (error: unknown) {
    const safe = redactSecrets(error)
    if (json) io.stdout(`${JSON.stringify({ ok: false, error: safe })}\n`)
    else io.stderr(`Pool test failed: ${safe}\n`)
    return 1
  } finally {
    auth.dispose()
  }
}

async function runExport(args: readonly string[], io: CliIo): Promise<number> {
  const json = args.includes('--json')
  const pos = positionalArgs(args)
  const filePath = pos[0]?.trim()
  if (!filePath) {
    const msg = 'Usage: dsh-connect-xiaohuanxiong export <file> [--json]'
    if (json) io.stdout(`${JSON.stringify({ ok: false, error: msg })}\n`)
    else io.stderr(`${msg}\n`)
    return 2
  }
  const env = io.env ?? process.env
  const store = new XiaohuanxiongCredentialStore({ env })
  try {
    const effective = await listEffectiveAccounts(store)
    const records = effective.accounts.map(transferRecordOf)
    const payload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      accounts: records,
    }
    await mkdir(dirname(filePath), { recursive: true })
    await writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
    if (json) {
      io.stdout(`${JSON.stringify({ ok: true, file: filePath, count: records.length })}\n`)
    } else {
      io.stdout(`Exported ${records.length} Xiaohuanxiong account(s) to ${filePath}.\n`)
    }
    return 0
  } catch (error: unknown) {
    const safe = redactSecrets(error)
    if (json) io.stdout(`${JSON.stringify({ ok: false, error: safe })}\n`)
    else io.stderr(`Export failed: ${safe}\n`)
    return 1
  }
}

async function runImport(args: readonly string[], io: CliIo): Promise<number> {
  const json = args.includes('--json')
  const pos = positionalArgs(args)
  const filePath = pos[0]?.trim()
  if (!filePath) {
    const msg = 'Usage: dsh-connect-xiaohuanxiong import <file> [--json]'
    if (json) io.stdout(`${JSON.stringify({ ok: false, error: msg })}\n`)
    else io.stderr(`${msg}\n`)
    return 2
  }
  const env = io.env ?? process.env
  const store = new XiaohuanxiongCredentialStore({ env })
  try {
    const raw = await readFile(filePath, 'utf8')
    const records = parseTransferFile(raw)
    const before = await listEffectiveAccounts(store)
    const existingIds = new Set(before.accounts.map(idOf))
    const hadActive = before.activeAccountId !== undefined && before.accounts.length > 0

    let imported = 0
    let updated = 0
    let skipped = 0

    for (const record of records) {
      let cred: XiaohuanxiongCredential
      try {
        cred = credentialOfTransferRecord(record)
      } catch {
        skipped += 1
        continue
      }
      const aid = idOf(cred)
      const isDup = existingIds.has(aid)
      await store.upsertAccount(
        {
          accessToken: cred.accessToken,
          ...(cred.refreshToken === undefined ? {} : { refreshToken: cred.refreshToken }),
          officeIdentity: cred.officeIdentity,
          ...(cred.orgName === undefined ? {} : { orgName: cred.orgName }),
          ...(cred.userId === undefined ? {} : { userId: cred.userId }),
          ...(cred.userUuid === undefined ? {} : { userUuid: cred.userUuid }),
          ...(cred.userName === undefined ? {} : { userName: cred.userName }),
          ...(cred.issuedAtSec === undefined ? {} : { issuedAtSec: cred.issuedAtSec }),
          ...(cred.expiresAtSec === undefined ? {} : { expiresAtSec: cred.expiresAtSec }),
        },
        { origin: 'manual', setActive: !hadActive && imported === 0 },
      )
      existingIds.add(aid)
      imported += 1
      if (isDup) updated += 1
    }

    if (json) {
      io.stdout(
        `${JSON.stringify({
          ok: true,
          file: filePath,
          total: records.length,
          imported,
          updated,
          skipped,
        })}\n`,
      )
    } else {
      io.stdout(
        `Imported ${imported} account(s) from ${filePath} (${updated} updated, ${skipped} skipped).\n`,
      )
    }
    return 0
  } catch (error: unknown) {
    const safe = redactSecrets(error)
    if (json) io.stdout(`${JSON.stringify({ ok: false, error: safe })}\n`)
    else io.stderr(`Import failed: ${safe}\n`)
    return 1
  }
}

async function runSearch(args: readonly string[], io: CliIo): Promise<number> {
  const json = args.includes('--json')
  const countRaw = parseFlagValue(args, '--count')
  const parsedCount = countRaw !== undefined ? Number(countRaw) : 10
  const count =
    Number.isFinite(parsedCount) && parsedCount >= 1
      ? Math.min(50, Math.floor(parsedCount))
      : 10
  const query = positionalArgs(args, new Set(['--count'])).join(' ').trim()
  if (query === '') {
    const msg = 'Usage: dsh-connect-xiaohuanxiong search <query> [--count <n>] [--json]'
    if (json) io.stdout(`${JSON.stringify({ ok: false, error: msg })}\n`)
    else io.stderr(`${msg}\n`)
    return 2
  }

  const env = io.env ?? process.env
  const store = new XiaohuanxiongCredentialStore({ env })
  const auth = new XiaohuanxiongAuthManager(
    store,
    io.origin === undefined ? {} : { origin: io.origin },
  )

  try {
    const provider = createXiaohuanxiongSearchProvider({
      resolveCredential: () => auth.acquireValidCredential(),
      refreshToken: cred =>
        auth.ensureFreshCredential(cred, {
          forceRefresh: true,
          rejectedToken: cred.accessToken,
        }),
      ...(io.origin === undefined ? {} : { origin: () => io.origin }),
    })
    const result = await provider.search({ query, maxResults: count })
    if (json) {
      io.stdout(`${JSON.stringify({ ok: true, query, count, ...result })}\n`)
    } else if (result.sources.length === 0) {
      io.stdout(result.content ? `${result.content}\n` : `No results found for "${query}".\n`)
    } else {
      io.stdout(`Search results for "${query}" (${result.sources.length}):\n`)
      result.sources.forEach((src, i) => {
        io.stdout(`  ${i + 1}. ${src.title ?? src.url}\n`)
        io.stdout(`     ${src.url}\n`)
        if (src.snippet) {
          io.stdout(`     ${src.snippet}\n`)
        }
      })
    }
    return 0
  } catch (error: unknown) {
    const safe = redactSecrets(error)
    if (json) io.stdout(`${JSON.stringify({ ok: false, error: safe })}\n`)
    else io.stderr(`Search failed: ${safe}\n`)
    return 1
  } finally {
    auth.dispose()
  }
}

export async function runCli(argv: readonly string[], io: CliIo = defaultIo()): Promise<number> {
  const [subcommand, ...rest] = argv
  if (
    subcommand === undefined ||
    subcommand === '-h' ||
    subcommand === '--help' ||
    subcommand === 'help'
  ) {
    printHelp(io)
    return 0
  }
  if (subcommand === '-v' || subcommand === '--version') {
    io.stdout(`${XIAOHUANXIONG_CONNECT_VERSION}\n`)
    return 0
  }
  switch (subcommand) {
    case 'doctor':
      return runDoctor(rest, io)
    case 'status':
      return runStatus(rest, io)
    case 'login':
      return runLogin(rest, io)
    case 'logout':
      return runLogout(rest, io)
    case 'accounts':
      return runAccounts(rest, io)
    case 'use':
      return runUse(rest, io)
    case 'remove':
      return runRemove(rest, io)
    case 'points':
      return runPoints(rest, io)
    case 'pool':
      return runPool(rest, io)
    case 'export':
      return runExport(rest, io)
    case 'import':
      return runImport(rest, io)
    case 'search':
      return runSearch(rest, io)
    default:
      io.stderr(`Unknown command "${subcommand}". Run with --help for usage.\n`)
      return 2
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isDirectExecution()) {
  runCli(process.argv.slice(2))
    .then(code => {
      process.exitCode = code
    })
    .catch((error: unknown) => {
      process.stderr.write(`dsh-connect-xiaohuanxiong error: ${redactSecrets(error)}\n`)
      process.exitCode = 1
    })
}
