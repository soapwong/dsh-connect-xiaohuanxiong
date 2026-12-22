// @vitest-environment jsdom
import { createServer, type Server } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement as h } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { XiaohuanxiongPoolStore } from '../src/account-pool-store.ts'
import { XiaohuanxiongAuthManager } from '../src/auth.ts'
import { runCli } from '../src/bin.ts'
import { XiaohuanxiongCatalog } from '../src/catalog.ts'
import { ComposerPoints, formatCountdown } from '../src/client/ComposerPoints.tsx'
import { zh } from '../src/client/locales.ts'
import { XiaohuanxiongCard } from '../src/client/XiaohuanxiongCard.tsx'
import { XiaohuanxiongCredentialStore } from '../src/store.ts'
import { registerXiaohuanxiongStatusRoutes } from '../src/web-status.ts'

function buildTestJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return `${header}.${payload}.supersecret`
}

describe('web-status routes, standalone CLI, and React Settings Card', () => {
  const dirs: string[] = []
  const servers: Server[] = []

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>(resolve => s.close(() => resolve()))
    }
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true })
    }
  })

  it('serves secret-free /status, /login, /logout, /models/refresh, and /probe routes and renders XiaohuanxiongCard', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'xhx-web-'))
    dirs.push(scratch)

    const fakeHome = join(scratch, 'home')
    await mkdir(join(fakeHome, '.office-raccoon', 'agent', 'config'), { recursive: true })
    const jwt = buildTestJwt({
      iss: 'xiaohuanxiong.com/iam',
      id: '100000000001',
      exp: Math.floor(Date.now() / 1000) + 86400,
    })
    await writeFile(
      join(fakeHome, '.office-raccoon', 'agent', 'config', 'auth.json'),
      JSON.stringify({ access_token: jwt, office_identity: 'personal' }),
      'utf8',
    )

    const store = new XiaohuanxiongCredentialStore({
      dshHome: join(scratch, 'dsh'),
      platform: 'win32',
      homeDir: fakeHome,
      env: { USERPROFILE: fakeHome },
    })
    const catalog = new XiaohuanxiongCatalog()
    const auth = new XiaohuanxiongAuthManager(store, {
      origin: 'https://xiaohuanxiong.com',
      fetch: async () =>
        new Response(
          JSON.stringify({
            code: 0,
            data: { id: '100000000001', name: '账号A', office_identity: 'personal' },
          }),
          { status: 200 },
        ),
    })

    const routes = new Map<string, (req: any, res: any) => Promise<void> | void>()
    const fakeCtx = {
      effect: (fn: () => (() => void) | void) => {
        const cleanup = fn()
        return typeof cleanup === 'function' ? cleanup : () => {}
      },
      webServer: {
        register: (entry: { path: string; handler: (req: any, res: any) => Promise<void> | void }) => {
          routes.set(entry.path, entry.handler)
          return () => routes.delete(entry.path)
        },
      },
    }

    registerXiaohuanxiongStatusRoutes(fakeCtx as never, {
      store,
      auth,
      catalog,
      providerEnabled: () => true,
      autoImportDesktop: () => true,
      includeHiddenModels: () => false,
      enabledModelIds: () => [],
      refreshModels: async () => ({
        defaultModelId: 'raccoon-090dd3',
        models: [...catalog.all()],
      }),
      probeModel: async modelId => ({
        ok: true,
        model: modelId,
        latencyMs: 42,
        replyPreview: 'PONG',
      }),
    })

    const httpServer = createServer(async (req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const handler = routes.get(pathname)
      if (!handler) {
        res.writeHead(404).end()
        return
      }
      await handler(req, res)
    })
    servers.push(httpServer)
    const port = await new Promise<number>(resolve => {
      httpServer.listen(0, '127.0.0.1', () => {
        const addr = httpServer.address()
        resolve(typeof addr === 'object' && addr ? addr.port : 0)
      })
    })
    const base = `http://127.0.0.1:${port}`

    // Verify /status contains ZERO leaked JWT material or real OS home directory
    const statusRes = await fetch(`${base}/plugins/dsh-connect-xiaohuanxiong/status`)
    expect(statusRes.status).toBe(200)
    const statusText = await statusRes.text()
    expect(statusText).not.toContain('.supersecret')
    expect(statusText).not.toContain(fakeHome)
    const statusJson = JSON.parse(statusText) as { account: { signedIn: boolean }; models: unknown[] }
    expect(statusJson.account.signedIn).toBe(true)
    expect(statusJson.models).toHaveLength(12)

    // Verify DNS rebinding Host rejection
    const rebindRes = await fetch(`${base}/plugins/dsh-connect-xiaohuanxiong/probe`, {
      method: 'POST',
      headers: {
        Origin: 'https://attacker.example',
        'Content-Type': 'application/json',
      },
      body: '{}',
    })
    expect(rebindRes.status).toBe(403)

    // Mount React XiaohuanxiongCard in jsdom pointing global fetch at our test server
    const origFetch = globalThis.fetch
    globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const str = String(input)
      if (str.startsWith('/')) return origFetch(`${base}${str}`, init)
      return origFetch(input, init)
    }
    try {
      const container = document.createElement('div')
      document.body.appendChild(container)
      const root = createRoot(container)
      root.render(
        h(XiaohuanxiongCard, {
          t: key => zh[key],
          surface: 'settings',
        }),
      )
      await new Promise(resolve => setTimeout(resolve, 120))
      expect(container.textContent).toContain('商汤小浣熊')
      expect(container.textContent).toContain('Raccoon-Work')
      expect(container.textContent).toContain('DeepSeek-V4.1-Flash-1214')
      root.unmount()
      container.remove()
    } finally {
      globalThis.fetch = origFetch
      auth.dispose()
    }
  })

  it('runs standalone CLI doctor, status, login --token, and logout cleanly with zero token leaks', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'xhx-cli-'))
    dirs.push(scratch)
    const env: NodeJS.ProcessEnv = {
      DSH_HOME: join(scratch, 'dsh'),
      HOME: join(scratch, 'home'),
      USERPROFILE: join(scratch, 'home'),
    }

    const mockOriginServer = createServer((req, res) => {
      if (req.url?.startsWith('/api/web/auth/v1/user_info')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            code: 0,
            data: { id: '100000000001', name: '账号A', office_identity: 'personal' },
          }),
        )
        return
      }
      if (req.url?.startsWith('/api/web/llm/v2/model_catalog')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              categories: [
                {
                  type: 'chat',
                  default_model: 'raccoon-090dd3',
                  models: [
                    {
                      api_protocol: 'chat',
                      model_name: 'raccoon-090dd3',
                      description: 'Raccoon-Work',
                      visible: false,
                      tags: ['vision'],
                      params: { context_window: 1000000, max_tokens: 100000 },
                    },
                  ],
                },
              ],
            },
          }),
        )
        return
      }
      res.writeHead(404).end()
    })
    servers.push(mockOriginServer)
    const port = await new Promise<number>(resolve => {
      mockOriginServer.listen(0, '127.0.0.1', () => {
        const addr = mockOriginServer.address()
        resolve(typeof addr === 'object' && addr ? addr.port : 0)
      })
    })
    const origin = `http://127.0.0.1:${port}`

    const jwt = buildTestJwt({
      iss: 'xiaohuanxiong.com/iam',
      id: '100000000001',
      exp: Math.floor(Date.now() / 1000) + 7200,
    })

    const run = async (argv: string[]) => {
      let out = ''
      let err = ''
      const code = await runCli(argv, {
        stdout: s => {
          out += s
        },
        stderr: s => {
          err += s
        },
        env,
        origin,
      })
      return { code, out, err }
    }

    const loginRes = await run(['login', '--token', jwt, '--json'])
    expect(loginRes.code).toBe(0)
    expect(loginRes.out).not.toContain('.supersecret')
    expect(JSON.parse(loginRes.out).account.signedIn).toBe(true)

    const doctorRes = await run(['doctor', '--json'])
    expect(doctorRes.code).toBe(0)
    expect(doctorRes.out).not.toContain('.supersecret')
    const doctorDoc = JSON.parse(doctorRes.out)
    expect(doctorDoc.onlineCheck.userInfoOk).toBe(true)
    expect(doctorDoc.onlineCheck.catalogOk).toBe(true)

    const statusRes = await run(['status', '--json'])
    expect(statusRes.code).toBe(0)
    expect(JSON.parse(statusRes.out).account.signedIn).toBe(true)

    const logoutRes = await run(['logout', '--json'])
    expect(logoutRes.code).toBe(0)

    const afterLogout = await run(['status', '--json'])
    expect(JSON.parse(afterLogout.out).account.signedIn).toBe(false)
  })

  it('serves POST /pool?action=clear-probe, GET /points health/IAM fields (zero tokens), and GET /status earliestRetryAtMs & features.rateLimitShield', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'xhx-web-v15-'))
    dirs.push(scratch)
    const dshHome = join(scratch, 'dsh')
    const store = new XiaohuanxiongCredentialStore({
      dshHome,
      homeDir: join(scratch, 'home'),
      env: {},
    })
    const poolStore = new XiaohuanxiongPoolStore({ dshHome })
    const nowSec = Math.floor(Date.now() / 1000)

    const jwt1 = buildTestJwt({ iss: 'xiaohuanxiong.com/iam', id: '700000000001', exp: nowSec + 3600 * 24 })
    const jwt2 = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '700000000002', exp: nowSec + 3600 * 24 })

    await store.upsertAccount(
      { accessToken: jwt1, officeIdentity: 'personal', userId: '700000000001', userName: 'IAM-A' },
      { origin: 'manual', setActive: true },
    )
    await store.upsertAccount(
      { accessToken: jwt2, refreshToken: 'rt-secret-7002', officeIdentity: 'personal', userId: '700000000002', userName: 'Web-B' },
      { origin: 'manual', setActive: false },
    )

    const retry1 = Date.now() + 90_000
    const retry2 = Date.now() + 45_000
    await poolStore.recordProbe('700000000001:personal', {
      outcome: 'rate-limited',
      atMs: Date.now() - 1000,
      retryAtMs: retry1,
      consecutiveRateLimits: 2,
      rateLimitScope: 'account',
      source: 'live-request',
    })
    await poolStore.recordProbe('700000000002:personal', {
      outcome: 'rate-limited',
      atMs: Date.now() - 1000,
      retryAtMs: retry2,
      consecutiveRateLimits: 1,
      rateLimitScope: 'account',
      source: 'live-request',
    })

    const mockFetch: typeof globalThis.fetch = async input => {
      const url = String(input)
      if (url.includes('/points/v1/balance')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { available_points: 120, daily_points: 50, reward_points: 70 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ code: 0, data: { list: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const catalog = new XiaohuanxiongCatalog()
    const auth = new XiaohuanxiongAuthManager(store, { fetch: mockFetch })

    const routes = new Map<string, (req: any, res: any) => Promise<void> | void>()
    const fakeCtx = {
      effect: (fn: () => (() => void) | void) => {
        const cleanup = fn()
        return typeof cleanup === 'function' ? cleanup : () => {}
      },
      webServer: {
        register: (entry: { path: string; handler: (req: any, res: any) => Promise<void> | void }) => {
          routes.set(entry.path, entry.handler)
          return () => routes.delete(entry.path)
        },
      },
    }

    registerXiaohuanxiongStatusRoutes(fakeCtx as never, {
      store,
      auth,
      catalog,
      poolStore,
      fetcher: mockFetch,
      providerEnabled: () => true,
      autoImportDesktop: () => true,
      includeHiddenModels: () => false,
      enabledModelIds: () => [],
      accountMode: () => 'pool',
      features: () => ({
        enableWebSearch: false,
        enableImageTool: false,
        showCreditsInMainUi: true,
        creditPosition: 'composer',
        showTurnPoints: true,
        catalogRefreshHours: 6,
        rateLimitShield: true,
      }),
      refreshModels: async () => ({ defaultModelId: 'raccoon-090dd3', models: [...catalog.all()] }),
      probeModel: async modelId => ({ ok: true, model: modelId, latencyMs: 10, replyPreview: 'ok' }),
    })

    const httpServer = createServer(async (req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const handler = routes.get(pathname)
      if (!handler) {
        res.writeHead(404).end()
        return
      }
      await handler(req, res)
    })
    servers.push(httpServer)
    const port = await new Promise<number>(resolve => {
      httpServer.listen(0, '127.0.0.1', () => {
        const addr = httpServer.address()
        resolve(typeof addr === 'object' && addr ? addr.port : 0)
      })
    })
    const base = `http://127.0.0.1:${port}`

    try {
      // 1. GET /status exposes pool.earliestRetryAtMs (min of cooling accounts) & features.rateLimitShield
      const statusRes = await fetch(`${base}/plugins/dsh-connect-xiaohuanxiong/status`)
      expect(statusRes.status).toBe(200)
      const statusJson = (await statusRes.json()) as {
        pool: { earliestRetryAtMs?: number }
        features: { rateLimitShield: boolean }
      }
      expect(statusJson.pool.earliestRetryAtMs).toBe(retry2)
      expect(statusJson.features.rateLimitShield).toBe(true)

      // 2. GET /points exposes health/IAM fields and accountMode with ZERO token leakage
      const pointsRes = await fetch(`${base}/plugins/dsh-connect-xiaohuanxiong/points`)
      expect(pointsRes.status).toBe(200)
      const pointsText = await pointsRes.text()
      expect(pointsText).not.toContain('.supersecret')
      expect(pointsText).not.toContain('rt-secret-7002')
      const pointsJson = JSON.parse(pointsText) as {
        accountMode: string
        accounts: Array<{
          accountId: string
          eligible?: boolean
          exclusion?: string
          retryAtMs?: number
          expiresAtMs?: number
          isIamToken?: boolean
          probe?: { outcome: string }
        }>
      }
      expect(pointsJson.accountMode).toBe('pool')
      const row1 = pointsJson.accounts.find(a => a.accountId === '700000000001:personal')
      expect(row1).toMatchObject({
        eligible: false,
        exclusion: 'rate-limited',
        retryAtMs: retry1,
        isIamToken: true,
        probe: { outcome: 'rate-limited' },
      })
      expect(typeof row1?.expiresAtMs).toBe('number')

      // 3. POST /pool?action=clear-probe clears only the requested account's probe
      const badClear = await fetch(`${base}/plugins/dsh-connect-xiaohuanxiong/pool?action=clear-probe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(badClear.status).toBe(400)

      const clearRes = await fetch(`${base}/plugins/dsh-connect-xiaohuanxiong/pool?action=clear-probe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accountId: '700000000002:personal' }),
      })
      expect(clearRes.status).toBe(200)
      const clearJson = (await clearRes.json()) as {
        ok: boolean
        accountId: string
        status: { pool: { earliestRetryAtMs?: number } }
      }
      expect(clearJson.ok).toBe(true)
      expect(clearJson.accountId).toBe('700000000002:personal')
      // Once account 2 is eligible again, earliestRetryAtMs is cleared
      expect(clearJson.status.pool.earliestRetryAtMs).toBeUndefined()

      const afterClear = await poolStore.read()
      expect(afterClear.probes['700000000002:personal']).toBeUndefined()
      expect(afterClear.probes['700000000001:personal']?.outcome).toBe('rate-limited')
    } finally {
      auth.dispose()
    }
  })

  it('formatCountdown formats remaining durations and ComposerPoints renders amber cooldown pill when active account is cooling', async () => {
    const now = 1_700_000_000_000
    expect(formatCountdown(undefined, now)).toBeUndefined()
    expect(formatCountdown(now, now)).toBeUndefined()
    expect(formatCountdown(now - 5_000, now)).toBeUndefined()
    expect(formatCountdown(now + 45_000, now)).toBe('45s')
    expect(formatCountdown(now + 120_000, now)).toBe('2m')
    expect(formatCountdown(now + 150_000, now)).toBe('2m30s')
    expect(formatCountdown(now + 3_600_000, now)).toBe('1h')
    expect(formatCountdown(now + 3_900_000, now)).toBe('1h5m')

    const retryAtMs = Date.now() + 95_000
    const origFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          pluginVersion: '0.1.5',
          providerId: 'xiaohuanxiong',
          providerEnabled: true,
          autoImportDesktop: true,
          includeHiddenModels: false,
          catalogSource: 'fallback',
          defaultModelId: 'raccoon-090dd3',
          account: { signedIn: true, isIamToken: false, officeIdentity: 'personal' },
          activeAccountId: 'acct-1:personal',
          accounts: [
            {
              accountId: 'acct-1:personal',
              userName: 'Alice',
              officeIdentity: 'personal',
              source: 'vault',
              isIamToken: false,
              hasRefreshToken: true,
              isActive: true,
              inPool: true,
              updatedAtMs: Date.now(),
              probe: { outcome: 'rate-limited', atMs: Date.now(), retryAtMs, source: 'live-request' },
            },
          ],
          pool: {
            mode: 'manual',
            strategy: 'daily-first',
            probeModelIsFree: true,
            creditFloor: 0,
            activeAccountId: 'acct-1:personal',
            accounts: [
              {
                accountId: 'acct-1:personal',
                userName: 'Alice',
                officeIdentity: 'personal',
                inPool: true,
                eligible: false,
                exclusion: 'rate-limited',
                retryAtMs,
                probe: { outcome: 'rate-limited', atMs: Date.now(), retryAtMs, source: 'live-request' },
              },
            ],
          },
          features: {
            enableWebSearch: false,
            enableImageTool: false,
            showCreditsInMainUi: true,
            creditPosition: 'composer',
            showTurnPoints: true,
            catalogRefreshHours: 6,
            rateLimitShield: true,
          },
          desktopDetected: false,
          desktopCandidates: [],
          models: [],
          enabledModelIds: [],
          serverTimeMs: Date.now(),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof globalThis.fetch

    try {
      const container = document.createElement('div')
      document.body.appendChild(container)
      const root = createRoot(container)
      root.render(
        h(ComposerPoints, {
          t: (key, params) => {
            let text: string = zh[key]
            if (params) {
              for (const [k, v] of Object.entries(params)) {
                text = text.replace(`{${k}}`, String(v))
              }
            }
            return text
          },
          provider: 'xiaohuanxiong',
          position: 'composer',
        }),
      )
      await new Promise(resolve => setTimeout(resolve, 120))
      const trigger = container.querySelector('button.dsm-xhx-composer-trigger')
      expect(trigger).not.toBeNull()
      expect(trigger?.className).toContain('dsm-xhx-composer-trigger-warn')
      expect(trigger?.textContent).toMatch(/1m\d+s/u)
      root.unmount()
      container.remove()
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
