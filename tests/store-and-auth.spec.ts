import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  fetchUserInfo,
  generateQrCodeToken,
  XiaohuanxiongAuthManager,
} from '../src/auth.ts'
import {
  decodeJwtClaims,
  discoverDesktopAuthCandidates,
  redactSecrets,
  XiaohuanxiongCredentialStore,
} from '../src/store.ts'

function buildTestJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return `${header}.${payload}.supersecret`
}

describe('vault store, desktop discovery, IAM confirm, refresh, QR & Browser OAuth', () => {
  const dirs: string[] = []
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
  })

  it('discovers cross-platform desktop auth.json paths for win32, darwin, and linux', () => {
    const win = discoverDesktopAuthCandidates({
      platform: 'win32',
      homeDir: 'C:\\Users\\tester',
      env: { USERPROFILE: 'C:\\Users\\tester', APPDATA: 'C:\\Users\\tester\\AppData\\Roaming' },
    })
    expect(win.some(c => c.label.includes('.office-raccoon\\agent\\config\\auth.json'))).toBe(true)
    expect(win.some(c => c.label.includes('%APPDATA%\\office-raccoon'))).toBe(true)
    expect(win.some(c => c.label.includes('.box-agent'))).toBe(true)

    const mac = discoverDesktopAuthCandidates({
      platform: 'darwin',
      homeDir: '/Users/tester',
      env: { HOME: '/Users/tester' },
    })
    expect(
      mac.some(c => c.label.includes('Library/Application Support/office-raccoon/agent/config/auth.json')),
    ).toBe(true)

    const linux = discoverDesktopAuthCandidates({
      platform: 'linux',
      homeDir: '/home/tester',
      env: { HOME: '/home/tester' },
    })
    expect(linux.some(c => c.label.includes('office-raccoon/agent/config/auth.json'))).toBe(true)
  })

  it('silently reads desktop auth.json when vault is empty, suppresses after logout, and falls back to env', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'xhx-store-'))
    dirs.push(scratch)
    const dshHome = join(scratch, 'dsh')
    const fakeHome = join(scratch, 'home')
    const desktopAuthPath = join(fakeHome, '.office-raccoon', 'agent', 'config', 'auth.json')
    await mkdir(join(fakeHome, '.office-raccoon', 'agent', 'config'), { recursive: true })

    const futureExp = Math.floor(Date.now() / 1000) + 86400
    const iamToken = buildTestJwt({
      iss: 'xiaohuanxiong.com/iam',
      id: '100000000001',
      exp: futureExp,
    })
    await writeFile(
      desktopAuthPath,
      JSON.stringify({ access_token: iamToken, office_identity: 'org_acme' }),
      'utf8',
    )

    let autoImport = true
    const store = new XiaohuanxiongCredentialStore({
      dshHome,
      platform: 'win32',
      homeDir: fakeHome,
      env: { USERPROFILE: fakeHome },
      autoImportDesktop: () => autoImport,
    })

    // 1. Silent desktop auto-read works out of the box
    const silent = await store.resolve()
    expect(silent?.accessToken).toBe(iamToken)
    expect(silent?.officeIdentity).toBe('org_acme')
    expect(silent?.isIamToken).toBe(true)
    expect(silent?.source).toBe('desktop')

    // 2. Disabling autoImportDesktop falls back to env token
    autoImport = false
    expect(await store.resolve()).toBeUndefined()

    const envToken = buildTestJwt({ iss: 'xiaohuanxiong.com', id: '100000000002', exp: futureExp })
    const storeWithEnv = new XiaohuanxiongCredentialStore({
      dshHome,
      platform: 'win32',
      homeDir: fakeHome,
      env: { USERPROFILE: fakeHome, BOX_AGENT_AUTH_TOKEN: envToken },
      autoImportDesktop: () => false,
    })
    const fromEnv = await storeWithEnv.resolve()
    expect(fromEnv?.source).toBe('env')
    expect(fromEnv?.accessToken).toBe(envToken)

    // 3. Explicit import saves to vault; logout suppresses silent desktop auto-import
    autoImport = true
    const imported = await store.importFromDesktop()
    expect(imported.credential.source).toBe('vault')
    await store.logout()
    expect(await store.isExplicitlyLoggedOut()).toBe(true)
    expect(await store.resolve()).toBeUndefined()
  })

  it('handles IAM 200901 confirm during user_info verification and redacts secrets', async () => {
    const iamJwt = buildTestJwt({
      iss: 'xiaohuanxiong.com/iam',
      id: '100000000001',
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
    expect(decodeJwtClaims(iamJwt).isIamToken).toBe(true)
    expect(redactSecrets(`Bearer ${iamJwt}`)).not.toContain('.supersecret')

    const calls: string[] = []
    let confirmed = false
    const mockFetch: typeof globalThis.fetch = async (input, _init) => {
      const url = String(input)
      calls.push(url)
      if (url.endsWith('/api/web/auth/v1/user_info') && !confirmed) {
        return new Response(JSON.stringify({ code: 200901, message: 'IAM confirm needed' }), {
          status: 200,
        })
      }
      if (url.endsWith('/api/web/auth/v1/iam/confirm')) {
        confirmed = true
        return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: { id: '100000000001', name: '账号A', office_identity: 'personal' },
        }),
        { status: 200 },
      )
    }

    const info = await fetchUserInfo(iamJwt, 'personal', {
      origin: 'https://xiaohuanxiong.com',
      fetch: mockFetch,
    })
    expect(confirmed).toBe(true)
    expect(calls).toHaveLength(3)
    expect(info.userId).toBe('100000000001')
    expect(info.userName).toBe('账号A')
  })

  it('refreshes near-expiry non-IAM tokens (exp - 300s) and completes QR + Browser Loopback OAuth', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'xhx-auth-'))
    dirs.push(scratch)
    const store = new XiaohuanxiongCredentialStore({
      dshHome: join(scratch, 'dsh'),
      homeDir: join(scratch, 'empty-home'),
      env: {},
    })

    const nearExpiryJwt = buildTestJwt({
      iss: 'xiaohuanxiong.com/web',
      id: '100000000001',
      exp: Math.floor(Date.now() / 1000) + 120, // inside 300s window
    })
    const freshJwt = buildTestJwt({
      iss: 'xiaohuanxiong.com/web',
      id: '100000000001',
      exp: Math.floor(Date.now() / 1000) + 7200,
    })

    await store.saveCredential(
      {
        accessToken: nearExpiryJwt,
        refreshToken: 'rt-initial',
        officeIdentity: 'personal',
      },
      'manual',
    )

    let qrStep = 0
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/web/auth/v1/refresh')) {
        const body = JSON.parse(String(init?.body)) as { refresh_token: string }
        expect(body.refresh_token).toBe('rt-initial')
        return new Response(
          JSON.stringify({
            code: 0,
            data: { access_token: freshJwt, refresh_token: 'rt-rotated' },
          }),
          { status: 200 },
        )
      }
      if (url.endsWith('/api/web/auth/v1/login_with_qrcode_code')) {
        qrStep += 1
        if (qrStep === 1) {
          return new Response(JSON.stringify({ code: 0, data: { status: 'pending' } }), {
            status: 200,
          })
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: { status: 'success', access_token: freshJwt, office_identity: 'personal' },
          }),
          { status: 200 },
        )
      }
      if (url.endsWith('/api/web/auth/v1/login_with_authorization_code')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { access_token: freshJwt, office_identity: 'org_team1', office_org_name: 'TeamOne' },
          }),
          { status: 200 },
        )
      }
      if (url.endsWith('/api/web/auth/v1/user_info')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { id: '100000000001', name: '账号A', office_identity: 'personal' },
          }),
          { status: 200 },
        )
      }
      throw new Error(`Unexpected URL ${url}`)
    }

    const auth = new XiaohuanxiongAuthManager(store, {
      origin: 'https://xiaohuanxiong.com',
      fetch: mockFetch,
    })

    try {
      // 1. Auto-refresh within 300s window
      const refreshed = await auth.acquireValidCredential()
      expect(refreshed.accessToken).toBe(freshJwt)
      expect(refreshed.refreshToken).toBe('rt-rotated')

      // 2. QR login flow
      expect(generateQrCodeToken()).toMatch(/^\d{13}[a-f0-9]{32}$/)
      const qrStart = auth.startQrSession()
      expect(qrStart.url).toContain('https://xiaohuanxiong.com/login/mp?code=')
      const p1 = await auth.pollQrSession(qrStart.loginId)
      expect(p1.done).toBe(false)
      const p2 = await auth.pollQrSession(qrStart.loginId)
      expect(p2.done).toBe(true)
      expect(p2.status).toBe('success')

      // 3. Browser Loopback OAuth flow
      const browser = await auth.startBrowserOAuthSession()
      const authUrl = new URL(browser.start.url)
      const redirect = authUrl.searchParams.get('redirect')!
      const state = authUrl.searchParams.get('state')!
      expect(redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/)

      const cbRes = await fetch(`${redirect}?code=oauth_code_123&state=${state}`)
      expect(cbRes.status).toBe(200)
      const completed = await browser.waitForCompletion()
      expect(completed.officeIdentity).toBe('org_team1')
      expect(auth.pollBrowserSession(browser.start.loginId).status).toBe('success')
    } finally {
      auth.dispose()
    }
  })
})
