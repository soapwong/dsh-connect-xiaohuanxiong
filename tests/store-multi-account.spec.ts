import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { XiaohuanxiongAuthManager } from '../src/auth.ts'
import { XiaohuanxiongCatalog } from '../src/catalog.ts'
import {
  toWebAccount,
  xiaohuanxiongAccountId,
  XiaohuanxiongCredentialStore,
} from '../src/store.ts'
import { buildXiaohuanxiongWebStatus } from '../src/web-status.ts'

function buildTestJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return `${header}.${payload}.supersecret`
}

describe('Vault v2 multi-account store, v1 migration, org switching, desktop isolation & toWebAccount safety', () => {
  const dirs: string[] = []

  afterEach(async () => {
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true })
    }
  })

  it('auto-migrates Vault v1 to Vault v2 on read and preserves migrated entry when upserting a second account', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'xhx-vault-v1-'))
    dirs.push(scratch)
    const dshHome = join(scratch, 'dsh')
    const store = new XiaohuanxiongCredentialStore({
      dshHome,
      homeDir: join(scratch, 'empty-home'),
      env: {},
    })

    const exp = Math.floor(Date.now() / 1000) + 7200
    const tokenA = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '100000000001', exp })
    const tokenB = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '100000000002', exp })

    // Write legacy Vault v1 document directly
    await mkdir(dirname(store.vaultFile()), { recursive: true })
    await writeFile(
      store.vaultFile(),
      JSON.stringify({
        version: 1,
        loggedOut: false,
        credential: {
          accessToken: tokenA,
          refreshToken: 'rt-legacy-v1',
          officeIdentity: 'personal',
          userId: '100000000001',
          userName: '账号A',
          isIamToken: false,
          updatedAtMs: 1_700_000_000_000,
        },
        updatedAtMs: 1_700_000_000_000,
      }),
      'utf8',
    )

    const listedV1 = await store.listAccounts({ includeDesktop: false })
    expect(listedV1.loggedOut).toBe(false)
    expect(listedV1.activeAccountId).toBe('100000000001:personal')
    expect(listedV1.accounts).toHaveLength(1)
    expect(listedV1.accounts[0]?.refreshToken).toBe('rt-legacy-v1')
    expect(listedV1.accounts[0]?.userName).toBe('账号A')

    const resolvedV1 = await store.resolve()
    expect(resolvedV1?.accessToken).toBe(tokenA)
    expect(resolvedV1?.accountId).toBe('100000000001:personal')

    // Adding a second account upgrades the file on disk to version 2 while keeping account A intact
    await store.upsertAccount(
      {
        accessToken: tokenB,
        refreshToken: 'rt-account-b',
        officeIdentity: 'personal',
        userId: '100000000002',
        userName: '账号B',
      },
      { origin: 'manual', setActive: false },
    )

    const rawDoc = JSON.parse(await readFile(store.vaultFile(), 'utf8')) as {
      version: number
      activeAccountId?: string
      accounts: Record<string, unknown>
    }
    expect(rawDoc.version).toBe(2)
    expect(rawDoc.activeAccountId).toBe('100000000001:personal')
    expect(Object.keys(rawDoc.accounts).sort()).toEqual([
      '100000000001:personal',
      '100000000002:personal',
    ])

    // Legacy v1 loggedOut: true stays explicitly logged out
    await writeFile(
      store.vaultFile(),
      JSON.stringify({ version: 1, loggedOut: true, updatedAtMs: 1_700_000_000_001 }),
      'utf8',
    )
    expect(await store.isExplicitlyLoggedOut()).toBe(true)
    expect(await store.resolve()).toBeUndefined()
  })

  it('supports multi-account upsert, select, switchAccountOrg, and removeAccount cleanly', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'xhx-multi-acct-'))
    dirs.push(scratch)
    const store = new XiaohuanxiongCredentialStore({
      dshHome: join(scratch, 'dsh'),
      homeDir: join(scratch, 'empty-home'),
      env: {},
    })

    const exp = Math.floor(Date.now() / 1000) + 7200
    const tokenA = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '100000000001', exp })
    const tokenA2 = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '100000000001', exp: exp + 3600 })
    const tokenB = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '100000000002', exp })

    const acctA = await store.upsertAccount(
      {
        accessToken: tokenA,
        refreshToken: 'rt-a-1',
        officeIdentity: 'personal',
        userId: '100000000001',
        userName: 'Alpha',
        orgs: [
          { orgCode: 'org_acme', orgName: 'Acme Corp', role: 'admin' },
          { orgCode: 'org_labs', orgName: 'Labs Team', role: 'member' },
        ],
      },
      { origin: 'qr', setActive: true },
    )
    expect(acctA.accountId).toBe('100000000001:personal')

    // Upsert B without activating it -> active stays A
    const acctB = await store.upsertAccount(
      {
        accessToken: tokenB,
        officeIdentity: 'personal',
        userId: '100000000002',
        userName: 'Beta',
      },
      { origin: 'manual', setActive: false },
    )
    expect(acctB.accountId).toBe('100000000002:personal')
    expect((await store.resolve())?.accountId).toBe('100000000001:personal')

    // Re-upserting A with a rotated accessToken preserves previous refreshToken, userName, and orgs
    const updatedA = await store.upsertAccount(
      {
        accessToken: tokenA2,
        officeIdentity: 'personal',
        userId: '100000000001',
      },
      { origin: 'manual', setActive: false },
    )
    expect(updatedA.accessToken).toBe(tokenA2)
    expect(updatedA.refreshToken).toBe('rt-a-1')
    expect(updatedA.userName).toBe('Alpha')
    expect(updatedA.orgs).toHaveLength(2)

    // Select B as active
    const selectedB = await store.selectAccount('100000000002:personal')
    expect(selectedB.accountId).toBe('100000000002:personal')
    expect((await store.resolve())?.accountId).toBe('100000000002:personal')
    await expect(store.selectAccount('missing:personal')).rejects.toThrow(/not found/)

    // Switch A to an enterprise org workspace without losing A's personal entry or B
    const orgEntry = await store.switchAccountOrg('100000000001:personal', 'org_acme')
    expect(orgEntry.accountId).toBe('100000000001:org_acme')
    expect(orgEntry.officeIdentity).toBe('org_acme')
    expect(orgEntry.orgName).toBe('Acme Corp')
    expect(orgEntry.orgRole).toBe('admin')
    expect((await store.resolve())?.accountId).toBe('100000000001:org_acme')

    const listedAfterOrg = await store.listAccounts({ includeDesktop: false })
    expect(listedAfterOrg.accounts.map(a => a.accountId).sort()).toEqual([
      '100000000001:org_acme',
      '100000000001:personal',
      '100000000002:personal',
    ])

    // Removing unknown account is a safe no-op
    const noopRemove = await store.removeAccount('does-not-exist')
    expect(noopRemove.remaining).toBe(3)
    expect(noopRemove.activeAccountId).toBe('100000000001:org_acme')

    // Removing active org entry keeps personal A & B and picks a valid remaining active account
    const afterRemoveOrg = await store.removeAccount('100000000001:org_acme')
    expect(afterRemoveOrg.remaining).toBe(2)
    expect(afterRemoveOrg.activeAccountId).toBeDefined()
    expect(afterRemoveOrg.activeAccountId).not.toBe('100000000001:org_acme')
    expect(await store.isExplicitlyLoggedOut()).toBe(false)

    // Removing all remaining accounts flips loggedOut: true
    await store.removeAccount('100000000001:personal')
    const finalRemove = await store.removeAccount('100000000002:personal')
    expect(finalRemove.remaining).toBe(0)
    expect(finalRemove.activeAccountId).toBeUndefined()
    expect(await store.isExplicitlyLoggedOut()).toBe(true)
  })

  it('captures desktop auth.json without clobbering other vaulted accounts', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'xhx-desktop-coexist-'))
    dirs.push(scratch)
    const dshHome = join(scratch, 'dsh')
    const fakeHome = join(scratch, 'home')
    const desktopAuthDir = join(fakeHome, '.office-raccoon', 'agent', 'config')
    await mkdir(desktopAuthDir, { recursive: true })

    const nowSec = Math.floor(Date.now() / 1000)
    const tokenA = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '100000000001', iat: nowSec - 100, exp: nowSec + 7200 })
    const tokenB = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '100000000002', iat: nowSec - 100, exp: nowSec + 7200 })
    const expiredDesktopIam = buildTestJwt({
      iss: 'xiaohuanxiong.com/iam',
      id: '100000000003',
      iat: nowSec - 7200,
      exp: nowSec - 60,
    })
    const freshDesktopIam = buildTestJwt({
      iss: 'xiaohuanxiong.com/iam',
      id: '100000000003',
      iat: nowSec - 10,
      exp: nowSec + 86400,
    })

    const store = new XiaohuanxiongCredentialStore({
      dshHome,
      platform: 'win32',
      homeDir: fakeHome,
      env: { USERPROFILE: fakeHome },
      autoImportDesktop: () => true,
    })

    await store.upsertAccount(
      { accessToken: tokenA, officeIdentity: 'personal', userId: '100000000001', userName: 'Alpha' },
      { origin: 'manual', setActive: true },
    )
    await store.upsertAccount(
      { accessToken: tokenB, officeIdentity: 'personal', userId: '100000000002', userName: 'Beta' },
      { origin: 'manual', setActive: false },
    )

    // Write desktop auth.json for a 3rd account
    await writeFile(
      join(desktopAuthDir, 'auth.json'),
      JSON.stringify({
        access_token: freshDesktopIam,
        office_identity: 'org_desk',
        office_org_name: 'DesktopOrg',
      }),
      'utf8',
    )

    // listAccounts includes the desktop account alongside existing vaulted A & B
    const listedWithDesktop = await store.listAccounts({ includeDesktop: true })
    expect(listedWithDesktop.accounts.map(a => a.accountId).sort()).toEqual([
      '100000000001:personal',
      '100000000002:personal',
      '100000000003:org_desk',
    ])
    expect(listedWithDesktop.activeAccountId).toBe('100000000001:personal')

    // Explicit importFromDesktop saves C into the vault WITHOUT clobbering A or B
    const imported = await store.importFromDesktop()
    expect(imported.credential.accountId).toBe('100000000003:org_desk')
    const listedVaultOnly = await store.listAccounts({ includeDesktop: false })
    expect(listedVaultOnly.accounts.map(a => a.accountId).sort()).toEqual([
      '100000000001:personal',
      '100000000002:personal',
      '100000000003:org_desk',
    ])

    // Overwrite C in vault with an expired IAM token, keep A active, then resolve C -> refreshes C from desktop without clobbering A or B
    await store.upsertAccount(
      { accessToken: expiredDesktopIam, officeIdentity: 'org_desk', userId: '100000000003' },
      { origin: 'desktop-import', setActive: false },
    )
    await store.selectAccount('100000000001:personal')
    const refreshedC = await store.resolve({ accountId: '100000000003:org_desk' })
    expect(refreshedC?.accessToken).toBe(freshDesktopIam)
    expect((await store.resolve())?.accountId).toBe('100000000001:personal')
    expect((await store.listAccounts({ includeDesktop: false })).accounts).toHaveLength(3)
  })

  it('never leaks raw accessToken or refreshToken through toWebAccount', () => {
    const exp = Math.floor(Date.now() / 1000) + 3600
    const jwt = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '100000000001', exp })
    const refreshSecret = 'rt-never-expose-me-999'

    const webAccount = toWebAccount({
      accountId: xiaohuanxiongAccountId({ accessToken: jwt, userId: '100000000001', officeIdentity: 'org_safe' }),
      accessToken: jwt,
      refreshToken: refreshSecret,
      officeIdentity: 'org_safe',
      orgName: 'SafeOrg',
      orgs: [{ orgCode: 'org_safe', orgName: 'SafeOrg', role: 'owner' }],
      userId: '100000000001',
      userName: '账号A',
      isIamToken: false,
      expiresAtSec: exp,
      source: 'vault',
      updatedAtMs: Date.now(),
    })

    const serialized = JSON.stringify(webAccount)
    expect(serialized).not.toContain(jwt)
    expect(serialized).not.toContain('.supersecret')
    expect(serialized).not.toContain(refreshSecret)
    expect(serialized).not.toContain('accessToken')
    expect(serialized).not.toContain('access_token')
    expect(serialized).not.toContain('refreshToken')
    expect(serialized).not.toContain('refresh_token')

    expect(webAccount).toMatchObject({
      signedIn: true,
      source: 'vault',
      accountId: '100000000001:org_safe',
      userId: '100000000001',
      userName: '账号A',
      officeIdentity: 'org_safe',
      orgName: 'SafeOrg',
      isIamToken: false,
      expiresAtMs: exp * 1000,
      hasRefreshToken: true,
    })

    expect(toWebAccount(undefined, true)).toEqual({
      signedIn: false,
      source: 'none',
      officeIdentity: 'personal',
      loggedOutExplicitly: true,
    })
  })

  it('silently captures new or fresher Desktop auth.json into Vault v2 without hijacking activeAccountId or doing redundant writes', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'xhx-desktop-silent-capture-'))
    dirs.push(scratch)
    const dshHome = join(scratch, 'dsh')
    const fakeHome = join(scratch, 'home')
    const desktopAuthDir = join(fakeHome, '.office-raccoon', 'agent', 'config')
    await mkdir(desktopAuthDir, { recursive: true })

    const nowSec = Math.floor(Date.now() / 1000)
    const tokenA = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '100000000001', iat: nowSec - 200, exp: nowSec + 7200 })
    const tokenDesk1 = buildTestJwt({ iss: 'xiaohuanxiong.com/iam', id: '100000000002', iat: nowSec - 100, exp: nowSec + 7200 })
    const tokenDesk2 = buildTestJwt({ iss: 'xiaohuanxiong.com/iam', id: '100000000002', iat: nowSec - 10, exp: nowSec + 14400 })

    const store = new XiaohuanxiongCredentialStore({
      dshHome,
      platform: 'win32',
      homeDir: fakeHome,
      env: { USERPROFILE: fakeHome },
      autoImportDesktop: () => true,
    })

    // Seed vault with account A as active
    await store.upsertAccount(
      { accessToken: tokenA, officeIdentity: 'personal', userId: '100000000001', userName: 'Alpha' },
      { origin: 'manual', setActive: true },
    )

    // Place a different Desktop account B in auth.json
    await writeFile(
      join(desktopAuthDir, 'auth.json'),
      JSON.stringify({ access_token: tokenDesk1, office_identity: 'personal' }),
      'utf8',
    )

    // listAccounts() silently persists B into Vault v2 WITHOUT hijacking activeAccountId (remains A)
    const listed1 = await store.listAccounts({ includeDesktop: true })
    expect(listed1.activeAccountId).toBe('100000000001:personal')
    expect(listed1.accounts.map(a => a.accountId).sort()).toEqual([
      '100000000001:personal',
      '100000000002:personal',
    ])

    // Verify B is actually persisted on disk in Vault v2 with origin 'desktop-auto'
    const rawAfterCapture = JSON.parse(await readFile(store.vaultFile(), 'utf8')) as {
      activeAccountId: string
      accounts: Record<string, { accessToken: string; origin?: string }>
    }
    expect(rawAfterCapture.activeAccountId).toBe('100000000001:personal')
    expect(rawAfterCapture.accounts['100000000002:personal']?.accessToken).toBe(tokenDesk1)
    expect(rawAfterCapture.accounts['100000000002:personal']?.origin).toBe('desktop-auto')

    // Calling listAccounts() again with unchanged Desktop token performs NO redundant write
    const mtimeBefore = (await stat(store.vaultFile())).mtimeMs
    await new Promise(resolve => setTimeout(resolve, 20))
    await store.listAccounts({ includeDesktop: true })
    const mtimeAfter = (await stat(store.vaultFile())).mtimeMs
    expect(mtimeAfter).toBe(mtimeBefore)

    // Updating Desktop auth.json with a strictly fresher token for B silently updates Vault B without changing active A
    await writeFile(
      join(desktopAuthDir, 'auth.json'),
      JSON.stringify({ access_token: tokenDesk2, office_identity: 'personal' }),
      'utf8',
    )
    const listed2 = await store.listAccounts({ includeDesktop: true })
    expect(listed2.activeAccountId).toBe('100000000001:personal')
    const rawAfterRefresh = JSON.parse(await readFile(store.vaultFile(), 'utf8')) as {
      activeAccountId: string
      accounts: Record<string, { accessToken: string }>
    }
    expect(rawAfterRefresh.activeAccountId).toBe('100000000001:personal')
    expect(rawAfterRefresh.accounts['100000000002:personal']?.accessToken).toBe(tokenDesk2)
  })

  it('uses Vault activeAccountId as the sole runtime source of truth in web-status and auth routing', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'xhx-vault-ssot-'))
    dirs.push(scratch)
    const dshHome = join(scratch, 'dsh')
    const store = new XiaohuanxiongCredentialStore({
      dshHome,
      homeDir: join(scratch, 'empty-home'),
      env: {},
    })

    const exp = Math.floor(Date.now() / 1000) + 7200
    const tokenA = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '100000000001', exp })
    const tokenB = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '100000000002', exp })

    await store.upsertAccount(
      { accessToken: tokenA, officeIdentity: 'personal', userId: '100000000001', userName: 'Alpha' },
      { origin: 'manual', setActive: true },
    )
    await store.upsertAccount(
      { accessToken: tokenB, officeIdentity: 'personal', userId: '100000000002', userName: 'Beta' },
      { origin: 'manual', setActive: false },
    )

    // Switch Vault active account to B
    await store.selectAccount('100000000002:personal')

    const auth = new XiaohuanxiongAuthManager(store)
    const catalog = new XiaohuanxiongCatalog()

    // Even when a stale activeAccountId callback returns A, both routing and web-status follow Vault (B)
    const manualCandidates = await auth.resolveRoutingCandidates({
      accountMode: 'manual',
      activeAccountId: '100000000001:personal',
    })
    expect(manualCandidates[0]?.accountId).toBe('100000000002:personal')

    const status = await buildXiaohuanxiongWebStatus({
      store,
      auth,
      catalog,
      providerEnabled: () => true,
      autoImportDesktop: () => false,
      includeHiddenModels: () => false,
      enabledModelIds: () => [],
      activeAccountId: () => '100000000001:personal',
      refreshModels: async () => ({ models: [], defaultModelId: 'raccoon-090dd3' }),
      probeModel: async () => ({ ok: true, model: 'raccoon-090dd3', latencyMs: 1 }),
      fetcher: async () => new Response('offline', { status: 503 }),
    })
    expect(status.activeAccountId).toBe('100000000002:personal')
    expect(status.account.accountId).toBe('100000000002:personal')
    expect(status.pool.activeAccountId).toBe('100000000002:personal')
    expect(status.pool.strategy).toBe('daily-first')
    expect(status.features.catalogRefreshHours).toBe(6)

    auth.dispose()
  })
})
