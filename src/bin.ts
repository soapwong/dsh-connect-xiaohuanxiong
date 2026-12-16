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
 *   status [--json]
 *   login [--import | --qr | --browser | --token <jwt> [--refresh-token <rt>] [--office-identity <org>]] [--no-open] [--json]
 *   logout [--json]
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  fetchUserInfo,
  XiaohuanxiongAuthManager,
} from './auth.ts'
import { FALLBACK_XIAOHUANXIONG_MODELS } from './catalog.ts'
import {
  isHeartbeatProcessAlive,
  readHostHeartbeat,
  xiaohuanxiongHostHeartbeatPath,
} from './host-heartbeat.ts'
import { hostPeersInfo, resolveDshHome } from './host-peers.ts'
import { piAiRuntimeInfo } from './pi-ai-runtime.ts'
import { renderQrTerminal } from './qr.ts'
import { LOGIN_POLL_INTERVAL_MS, XIAOHUANXIONG_PROVIDER } from './status-paths.ts'
import {
  redactSecrets,
  toWebAccount,
  XiaohuanxiongCredentialStore,
} from './store.ts'
import { XiaohuanxiongUpstreamClient } from './upstream.ts'
import { XIAOHUANXIONG_CONNECT_VERSION } from './version.ts'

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
      'Usage: dsh-connect-xiaohuanxiong <doctor|status|login|logout> [options]',
      '',
      'Commands:',
      '  doctor [--json] [--offline]    Secret-free environment, auth, and live catalog diagnostics',
      '  status [--json]                Sign-in summary, fallback/live model readiness, and host health',
      '  login  [mode] [--json]         Authenticate and persist credentials to ~/.dsh/xiaohuanxiong-vault/',
      '    --import                     Import from local SenseTime Xiaohuanxiong Desktop auth.json',
      '    --qr                         Render terminal QR code and poll every 2s until approved',
      '    --browser [--no-open]        Run loopback OAuth on 127.0.0.1:<port>/auth/callback',
      '    --token <jwt>                Verify manual access_token via /api/web/auth/v1/user_info and save',
      '      [--refresh-token <rt>]     Optional non-IAM refresh_token',
      '      [--office-identity <id>]   Optional enterprise org code (default: personal)',
      '  logout [--json]                Remove plugin-owned vault copy (keeps Desktop app signed in)',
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

async function runDoctor(args: readonly string[], io: CliIo): Promise<number> {
  const json = args.includes('--json')
  const offline = args.includes('--offline')
  const env = io.env ?? process.env
  const store = new XiaohuanxiongCredentialStore({ env })
  const client = new XiaohuanxiongUpstreamClient(
    io.origin === undefined ? {} : { origin: io.origin },
  )

  const [heartbeat, hostPeers, desktopCandidates, credential, loggedOut] = await Promise.all([
    readHostHeartbeat(),
    hostPeersInfo(),
    store.inspectDesktopCandidates(),
    store.resolve({ persistSilentImport: false }),
    store.isExplicitlyLoggedOut(),
  ])

  const hostAlive = heartbeat !== undefined && isHeartbeatProcessAlive(heartbeat)
  const piAi = piAiRuntimeInfo()
  const vaultFile = store.vaultFile()
  const vaultPresent = existsSync(vaultFile)
  const account = toWebAccount(credential, loggedOut)

  let onlineCheck: {
    probed: boolean
    userInfoOk?: boolean
    catalogOk?: boolean
    liveModelCount?: number
    defaultModelId?: string
    error?: string
  } = { probed: false }

  if (!offline && credential !== undefined) {
    try {
      const [userInfo, catalog] = await Promise.all([
        fetchUserInfo(
          credential.accessToken,
          credential.officeIdentity,
          io.origin === undefined ? {} : { origin: io.origin },
        ),
        client.fetchModelCatalog(credential),
      ])
      onlineCheck = {
        probed: true,
        userInfoOk: Boolean(userInfo.userId),
        catalogOk: catalog.models.length > 0,
        liveModelCount: catalog.models.length,
        defaultModelId: catalog.defaultModelId,
      }
    } catch (error: unknown) {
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
    io.stdout(`  Desktop client:  ${report.desktopAuth.detected ? 'detected (token ready)' : 'not detected'}\n`)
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
  const env = io.env ?? process.env
  const store = new XiaohuanxiongCredentialStore({ env })

  const [heartbeat, credential, loggedOut, desktopCandidates] = await Promise.all([
    readHostHeartbeat(),
    store.resolve({ persistSilentImport: false }),
    store.isExplicitlyLoggedOut(),
    store.webDesktopCandidates(),
  ])
  const hostAlive = heartbeat !== undefined && isHeartbeatProcessAlive(heartbeat)
  const account = toWebAccount(credential, loggedOut)

  const doc = {
    schemaVersion: JSON_SCHEMA_VERSION,
    package: 'dsh-connect-xiaohuanxiong',
    version: XIAOHUANXIONG_CONNECT_VERSION,
    provider: XIAOHUANXIONG_PROVIDER,
    hostAlive,
    account,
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
        ...(account.signedIn
          ? [
              `  Office identity:  ${account.officeIdentity}${account.orgName ? ` (${account.orgName})` : ''}`,
              ...(account.userId ? [`  User ID:          ${account.userId}`] : []),
              ...(account.expiresAtMs
                ? [`  Expires at:       ${new Date(account.expiresAtMs).toISOString()}`]
                : []),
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
      else io.stdout(`Signed in via manual token (userId=${account.userId ?? 'unknown'}, identity=${account.officeIdentity}).\n`)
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

    // Default or explicit `--import`: import from local Desktop `auth.json` if present, else fallback to QR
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
