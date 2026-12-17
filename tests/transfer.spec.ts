import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { XiaohuanxiongCredentialStore } from '../src/store.ts'
import {
  credentialOfTransferRecord,
  parseTransferFile,
  previewTransferFile,
  transferRecordOf,
} from '../src/transfer.ts'

function buildTestJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return `${header}.${payload}.supersecret`
}

describe('account batch transfer export/import, wrapper parsing, *_raw stripping & token-free preview', () => {
  const dirs: string[] = []

  afterEach(async () => {
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true })
    }
  })

  it('roundtrips exported vault accounts cleanly into a fresh vault store', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'xhx-transfer-'))
    dirs.push(scratch)

    const sourceStore = new XiaohuanxiongCredentialStore({
      dshHome: join(scratch, 'source-dsh'),
      homeDir: join(scratch, 'empty-home'),
      env: {},
    })
    const targetStore = new XiaohuanxiongCredentialStore({
      dshHome: join(scratch, 'target-dsh'),
      homeDir: join(scratch, 'empty-home'),
      env: {},
    })

    const exp = Math.floor(Date.now() / 1000) + 7200
    const tokenA = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '100000000001', exp })
    const tokenB = buildTestJwt({ iss: 'xiaohuanxiong.com/iam', id: '100000000002', exp })

    await sourceStore.upsertAccount(
      {
        accessToken: tokenA,
        refreshToken: 'rt-alpha',
        officeIdentity: 'personal',
        userId: '100000000001',
        userName: 'Alpha',
      },
      { origin: 'manual', setActive: true },
    )
    await sourceStore.upsertAccount(
      {
        accessToken: tokenB,
        officeIdentity: 'org_beta',
        orgName: 'BetaCorp',
        userId: '100000000002',
        userName: 'Beta',
      },
      { origin: 'browser', setActive: false },
    )

    const exported = (await sourceStore.listAccounts({ includeDesktop: false })).accounts.map(
      transferRecordOf,
    )
    const jsonText = JSON.stringify({ accounts: exported }, null, 2)
    const parsedRecords = parseTransferFile(jsonText)
    expect(parsedRecords).toHaveLength(2)

    for (const rec of parsedRecords) {
      const cred = credentialOfTransferRecord(rec)
      await targetStore.upsertAccount(cred, { origin: 'transfer-import', setActive: false })
    }

    const imported = await targetStore.listAccounts({ includeDesktop: false })
    expect(imported.accounts).toHaveLength(2)
    const a = imported.accounts.find(x => x.accountId === '100000000001:personal')
    const b = imported.accounts.find(x => x.accountId === '100000000002:org_beta')
    expect(a?.accessToken).toBe(tokenA)
    expect(a?.refreshToken).toBe('rt-alpha')
    expect(a?.userName).toBe('Alpha')
    expect(b?.accessToken).toBe(tokenB)
    expect(b?.orgName).toBe('BetaCorp')
    expect(b?.isIamToken).toBe(true)
  })

  it('accepts bare arrays, {accounts}, {data}, {records}, and depth-1 envelopes while stripping *_raw fields', () => {
    const token = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '100000000001', exp: 1_900_000_000 })
    const rawItem = {
      account_id: '100000000001:personal',
      access_token: token,
      access_token_raw: 'raw-duplicate-should-strip',
      user_info_raw: { nested: true },
      office_identity: 'personal',
    }

    const shapes: unknown[] = [
      [rawItem],
      { accounts: [rawItem] },
      { data: [rawItem] },
      { records: [rawItem] },
      { data: { accounts: [rawItem] } },
      { data: { records: [rawItem] } },
      { result: { data: [rawItem] } },
      { result: { accounts: [rawItem] } },
    ]

    for (const shape of shapes) {
      const parsed = parseTransferFile(JSON.stringify(shape))
      expect(parsed).toHaveLength(1)
      const rec = parsed[0] as unknown as Record<string, unknown>
      expect(rec['access_token']).toBe(token)
      expect(rec['access_token_raw']).toBeUndefined()
      expect(rec['user_info_raw']).toBeUndefined()
    }

    // Rejects empty, malformed JSON, depth-2 wrappers, and non-object entries
    expect(() => parseTransferFile('   ')).toThrow(/empty/)
    expect(() => parseTransferFile('{bad json')).toThrow(/not valid JSON/)
    expect(() =>
      parseTransferFile(JSON.stringify({ data: { result: { accounts: [rawItem] } } })),
    ).toThrow(/JSON array/)
    expect(() => parseTransferFile(JSON.stringify({ accounts: ['not-an-object'] }))).toThrow(
      /not an account object/,
    )
  })

  it('previewTransferFile flags hasToken/duplicate/invalid accurately and leaks zero access_token or refresh_token values', () => {
    const exp = Math.floor(Date.now() / 1000) + 3600
    const secretJwtA = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '100000000001', exp })
    const secretJwtB = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '100000000002', exp })
    const secretRefreshA = 'rt-top-secret-alpha'

    const records = parseTransferFile(
      JSON.stringify([
        {
          account_id: '100000000001:personal',
          access_token: secretJwtA,
          refresh_token: secretRefreshA,
          office_identity: 'personal',
          user_id: '100000000001',
          user_name: '账号A',
        },
        {
          access_token: secretJwtB,
          office_identity: 'org_team',
          org_name: 'TeamOrg',
          user_name: '账号B',
        },
        {
          account_id: 'broken-entry',
          access_token: '   ',
          office_identity: 'personal',
        },
      ]),
    )

    const preview = previewTransferFile(records, new Set(['100000000001:personal']))
    expect(preview.total).toBe(3)
    expect(preview.validCount).toBe(2)
    expect(preview.duplicateCount).toBe(1)
    expect(preview.invalidCount).toBe(1)

    expect(preview.entries[0]).toMatchObject({
      index: 0,
      accountId: '100000000001:personal',
      hasToken: true,
      duplicate: true,
      valid: true,
      userName: '账号A',
    })
    expect(preview.entries[1]).toMatchObject({
      index: 1,
      accountId: '100000000002:org_team',
      hasToken: true,
      duplicate: false,
      valid: true,
      orgName: 'TeamOrg',
    })
    expect(preview.entries[2]).toMatchObject({
      index: 2,
      accountId: 'broken-entry',
      hasToken: false,
      duplicate: false,
      valid: false,
      error: 'missing access_token',
    })

    // Strict zero-token-leak assertion across the entire serialized preview payload
    const serialized = JSON.stringify(preview)
    expect(serialized).not.toContain(secretJwtA)
    expect(serialized).not.toContain(secretJwtB)
    expect(serialized).not.toContain('.supersecret')
    expect(serialized).not.toContain(secretRefreshA)
    for (const entry of preview.entries) {
      const keys = Object.keys(entry)
      expect(keys).not.toContain('access_token')
      expect(keys).not.toContain('refresh_token')
      expect(keys).not.toContain('accessToken')
      expect(keys).not.toContain('refreshToken')
    }
  })
})
