/**
 * Same-origin HTTP routes mounted on DSH's optional `webServer` service under
 * `/plugins/dsh-connect-xiaohuanxiong/{status,login,logout,models/refresh,probe}`.
 *
 * Security invariants:
 * - Every route checks `hostMatchesListener` and `originIsLoopback`.
 * - Zero raw tokens or OS user paths are ever returned to the browser.
 * - Each route is registered in its own `ctx.effect` so hot-reload disposal is atomic.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { XiaohuanxiongAuthManager } from './auth.ts'
import {
  DEFAULT_XIAOHUANXIONG_MODEL,
  selectActiveModels,
  toWebModel,
  type ParsedModelCatalog,
  type XiaohuanxiongCatalog,
} from './catalog.ts'
import { hostMatchesListener, originIsLoopback, type TrustedHosts } from './loopback.ts'
import {
  loginActionOf,
  XIAOHUANXIONG_LOGIN_PATH,
  XIAOHUANXIONG_LOGOUT_PATH,
  XIAOHUANXIONG_MODELS_REFRESH_PATH,
  XIAOHUANXIONG_PROBE_PATH,
  XIAOHUANXIONG_PROVIDER,
  XIAOHUANXIONG_STATUS_PATH,
  type XiaohuanxiongProbeResponse,
  type XiaohuanxiongWebStatus,
} from './status-paths.ts'
import {
  redactSecrets,
  toWebAccount,
  type XiaohuanxiongCredentialStore,
} from './store.ts'
import { XIAOHUANXIONG_CONNECT_VERSION } from './version.ts'

export interface XiaohuanxiongStatusRouteDeps {
  store: XiaohuanxiongCredentialStore
  auth: XiaohuanxiongAuthManager
  catalog: XiaohuanxiongCatalog
  providerEnabled: () => boolean
  autoImportDesktop: () => boolean
  includeHiddenModels: () => boolean
  enabledModelIds: () => readonly string[]
  trustedHosts?: TrustedHosts
  refreshModels: (signal?: AbortSignal) => Promise<ParsedModelCatalog>
  probeModel: (modelId: string, signal?: AbortSignal) => Promise<XiaohuanxiongProbeResponse>
}

const MAX_WEB_JSON_BODY = 64 * 1024

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const text = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(Buffer.byteLength(text)),
  })
  res.end(text)
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += buf.length
    if (total > MAX_WEB_JSON_BODY) {
      throw new Error('Request body exceeds 64 KiB')
    }
    chunks.push(buf)
  }
  if (total === 0) return {}
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Expected JSON object body')
  }
  return parsed as Record<string, unknown>
}

function requireSameListenerLoopback(
  req: IncomingMessage,
  res: ServerResponse,
  trustedHosts?: TrustedHosts,
): boolean {
  const localAddress = req.socket?.localAddress
  if (!hostMatchesListener(req.headers.host, localAddress, trustedHosts)) {
    sendJson(res, 403, { reason: 'host-not-trusted', error: 'Host header is not trusted' })
    return false
  }
  if (!originIsLoopback(req.headers.origin, localAddress, trustedHosts)) {
    sendJson(res, 403, { reason: 'origin-not-trusted', error: 'Origin header is not trusted' })
    return false
  }
  return true
}

export async function buildXiaohuanxiongWebStatus(
  deps: XiaohuanxiongStatusRouteDeps,
): Promise<XiaohuanxiongWebStatus> {
  const [credential, loggedOut, desktopCandidates] = await Promise.all([
    deps.store.resolve({ persistSilentImport: false }),
    deps.store.isExplicitlyLoggedOut(),
    deps.store.webDesktopCandidates(),
  ])

  const allModels = deps.catalog.all()
  const activeIds = new Set(
    selectActiveModels(allModels, {
      enabledModelIds: deps.enabledModelIds(),
      includeHiddenModels: deps.includeHiddenModels(),
      defaultModelId: deps.catalog.defaultModelId(),
    }).map(m => m.id),
  )

  return {
    pluginVersion: XIAOHUANXIONG_CONNECT_VERSION,
    providerId: XIAOHUANXIONG_PROVIDER,
    providerEnabled: deps.providerEnabled(),
    autoImportDesktop: deps.autoImportDesktop(),
    includeHiddenModels: deps.includeHiddenModels(),
    catalogSource: deps.catalog.source(),
    defaultModelId: deps.catalog.defaultModelId(),
    account: toWebAccount(credential, loggedOut),
    desktopDetected: desktopCandidates.some(c => c.hasToken),
    desktopCandidates,
    models: allModels.map(m => toWebModel(m, activeIds.has(m.id))),
    enabledModelIds: [...deps.enabledModelIds()],
    serverTimeMs: Date.now(),
  }
}

export function registerXiaohuanxiongStatusRoutes(
  ctx: Context,
  deps: XiaohuanxiongStatusRouteDeps,
): void {
  ctx.effect(() => {
    const disposers: Array<() => void> = []

    const mount = (spec: {
      path: string
      method: 'GET' | 'POST'
      auth?: 'anonymous'
      handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
    }): void => {
      const entry = {
        kind: 'exact' as const,
        path: spec.path,
        ...(spec.auth === undefined ? {} : { auth: spec.auth }),
        handler: async (req: IncomingMessage, res: ServerResponse) => {
          if (!requireSameListenerLoopback(req, res, deps.trustedHosts)) return
          if (req.method !== spec.method) {
            sendJson(res, 405, { error: 'method not allowed' })
            return
          }
          try {
            await spec.handler(req, res)
          } catch (error: unknown) {
            sendJson(res, 500, { error: redactSecrets(error) })
          }
        },
      }
      disposers.push(
        ctx.effect(() =>
          ctx.webServer.register(entry as Parameters<typeof ctx.webServer.register>[0]),
        ),
      )
    }

    // 1. Read-only status snapshot (`auth: 'anonymous'` for DSH 0.2.3+/0.3.x in-process reads)
    mount({
      path: XIAOHUANXIONG_STATUS_PATH,
      method: 'GET',
      auth: 'anonymous',
      handler: async (_req, res) => {
        sendJson(res, 200, await buildXiaohuanxiongWebStatus(deps))
      },
    })

    // 2. Unified login route (`?action=import|qr-start|qr-poll|browser-start|browser-poll|token`)
    mount({
      path: XIAOHUANXIONG_LOGIN_PATH,
      method: 'POST',
      handler: async (req, res) => {
        const action = loginActionOf(req.url ?? '')
        if (action === undefined) {
          sendJson(res, 400, {
            error: "Missing or invalid ?action= (expected 'import', 'qr-start', 'qr-poll', 'browser-start', 'browser-poll', or 'token')",
          })
          return
        }

        if (action === 'import') {
          try {
            const cred = await deps.auth.importDesktopAndVerify()
            sendJson(res, 200, {
              ok: true,
              account: toWebAccount(cred, false),
            })
          } catch (error: unknown) {
            sendJson(res, 400, { ok: false, error: redactSecrets(error) })
          }
          return
        }

        if (action === 'qr-start') {
          sendJson(res, 200, deps.auth.startQrSession())
          return
        }

        if (action === 'qr-poll') {
          let body: Record<string, unknown>
          try {
            body = await readJsonBody(req)
          } catch (error: unknown) {
            sendJson(res, 400, { error: redactSecrets(error) })
            return
          }
          const loginId = typeof body['loginId'] === 'string' ? body['loginId'].trim() : ''
          if (loginId === '') {
            sendJson(res, 400, { error: 'loginId is required' })
            return
          }
          sendJson(res, 200, await deps.auth.pollQrSession(loginId))
          return
        }

        if (action === 'browser-start') {
          const { start } = await deps.auth.startBrowserOAuthSession()
          sendJson(res, 200, start)
          return
        }

        if (action === 'browser-poll') {
          let body: Record<string, unknown>
          try {
            body = await readJsonBody(req)
          } catch (error: unknown) {
            sendJson(res, 400, { error: redactSecrets(error) })
            return
          }
          const loginId = typeof body['loginId'] === 'string' ? body['loginId'].trim() : ''
          if (loginId === '') {
            sendJson(res, 400, { error: 'loginId is required' })
            return
          }
          sendJson(res, 200, deps.auth.pollBrowserSession(loginId))
          return
        }

        // `action === 'token'`
        let body: Record<string, unknown>
        try {
          body = await readJsonBody(req)
        } catch (error: unknown) {
          sendJson(res, 400, { error: redactSecrets(error) })
          return
        }
        const accessToken =
          typeof body['accessToken'] === 'string' ? body['accessToken'].trim() : ''
        if (accessToken === '') {
          sendJson(res, 400, { error: 'accessToken is required' })
          return
        }
        const refreshToken =
          typeof body['refreshToken'] === 'string' && body['refreshToken'].trim() !== ''
            ? body['refreshToken'].trim()
            : undefined
        const officeIdentity =
          typeof body['officeIdentity'] === 'string' && body['officeIdentity'].trim() !== ''
            ? body['officeIdentity'].trim()
            : undefined

        try {
          const saved = await deps.auth.loginWithManualToken({
            accessToken,
            refreshToken,
            officeIdentity,
          })
          sendJson(res, 200, { ok: true, account: toWebAccount(saved, false) })
        } catch (error: unknown) {
          sendJson(res, 400, { ok: false, error: redactSecrets(error) })
        }
      },
    })

    // 3. Logout (clears plugin vault copy only; never revokes Desktop app sign-in)
    mount({
      path: XIAOHUANXIONG_LOGOUT_PATH,
      method: 'POST',
      handler: async (_req, res) => {
        await deps.store.logout()
        sendJson(res, 200, {
          ok: true,
          account: toWebAccount(undefined, true),
        })
      },
    })

    // 4. Live model catalog refresh
    mount({
      path: XIAOHUANXIONG_MODELS_REFRESH_PATH,
      method: 'POST',
      handler: async (_req, res) => {
        try {
          await deps.refreshModels()
          sendJson(res, 200, await buildXiaohuanxiongWebStatus(deps))
        } catch (error: unknown) {
          sendJson(res, 400, { ok: false, error: redactSecrets(error) })
        }
      },
    })

    // 5. Minimal live chat completion probe
    mount({
      path: XIAOHUANXIONG_PROBE_PATH,
      method: 'POST',
      handler: async (req, res) => {
        let body: Record<string, unknown>
        try {
          body = await readJsonBody(req)
        } catch (error: unknown) {
          sendJson(res, 400, { error: redactSecrets(error) })
          return
        }
        const model =
          typeof body['model'] === 'string' && body['model'].trim() !== ''
            ? body['model'].trim()
            : deps.catalog.defaultModelId() || DEFAULT_XIAOHUANXIONG_MODEL
        const result = await deps.probeModel(model)
        sendJson(res, 200, result)
      },
    })

    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          // already disposed
        }
      }
    }
  }, 'dsh-connect-xiaohuanxiong: web status routes')
}
