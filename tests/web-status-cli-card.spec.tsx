// @vitest-environment jsdom
import { createServer, type Server } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement as h } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { XiaohuanxiongAuthManager } from '../src/auth.ts'
import { runCli } from '../src/bin.ts'
import { XiaohuanxiongCatalog } from '../src/catalog.ts'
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
})
