import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { XiaohuanxiongPoolStore } from '../src/account-pool-store.ts'
import type { XiaohuanxiongCredential } from '../src/store.ts'
import { XIAOHUANXIONG_CONNECT_VERSION } from '../src/version.ts'
import {
  createXiaohuanxiongSearchProvider,
  parseMcpWebSearchResult,
  XIAOHUANXIONG_SEARCH_PROVIDER_ID,
  XiaohuanxiongWebSearchError,
} from '../src/web-search.ts'
import {
  applyProviderSetting,
  clearWebSearchTakeover,
  providerRestoreDecision,
  providerTakeoverDecision,
  readWebSearchTakeover,
  restorePlan,
  takeoverPlan,
  webEntry,
  writeWebSearchTakeover,
  type SettingsPathOp,
  type WebSettingsService,
} from '../src/web-search-provider-setting.ts'

function buildTestJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return `${header}.${payload}.supersecret`
}

function makeCred(token: string, officeIdentity = 'personal'): XiaohuanxiongCredential {
  return {
    accountId: `100000000001:${officeIdentity}`,
    accessToken: token,
    refreshToken: 'rt-search',
    officeIdentity,
    userId: '100000000001',
    isIamToken: false,
    expiresAtSec: Math.floor(Date.now() / 1000) + 7200,
    source: 'vault',
    updatedAtMs: Date.now(),
  }
}

describe('Xiaohuanxiong MCP web search provider & web.searchProvider takeover/restore', () => {
  const dirs: string[] = []

  afterEach(async () => {
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true })
    }
  })

  it('initializes MCP session once, parses both SSE and JSON tools/call results, and enforces maxResults/errors', async () => {
    const token = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '100000000001', exp: 1_900_000_000 })
    const cred = makeCred(token, 'org_search')
    const methodsCalled: string[] = []
    const seenSessionIds: Array<string | null> = []
    let toolCallCount = 0

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      expect(String(input)).toBe('https://xiaohuanxiong.com/api/web/mcp/web_search/v1/mcp')
      const hdrs = new Headers(init?.headers)
      expect(hdrs.get('authorization')).toBe(`Bearer ${token}`)
      expect(hdrs.get('x-org-code')).toBe('org_search')
      seenSessionIds.push(hdrs.get('mcp-session-id'))

      const body = JSON.parse(String(init?.body)) as { method: string; params?: Record<string, unknown> }
      methodsCalled.push(body.method)

      if (body.method === 'initialize') {
        const pkgVersion = JSON.parse(
          readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
        ).version as string
        const clientInfo = body.params?.['clientInfo'] as { version?: string } | undefined
        expect(clientInfo?.version).toBe(XIAOHUANXIONG_CONNECT_VERSION)
        expect(clientInfo?.version).toBe(pkgVersion)
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'mcp-session-id': 'mcp-sid-001',
            },
          },
        )
      }

      toolCallCount += 1
      if (toolCallCount === 1) {
        // SSE response payload
        const inner = JSON.stringify({
          Result: {
            WebResults: [
              {
                Url: 'https://example.com/a',
                Title: 'Alpha Guide',
                Snippet: 'Alpha snippet text',
                PublishTime: '2026-12-15',
              },
              {
                Url: 'https://example.com/b',
                Title: 'Beta Notes',
                Summary: 'Beta fallback summary',
              },
            ],
          },
        })
        const rpc = JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          result: { content: [{ type: 'text', text: inner }] },
        })
        return new Response(`event: message\ndata: ${rpc}\n\n`, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        })
      }

      // JSON response payload with 3 items while maxResults = 2
      const inner = JSON.stringify({
        WebResults: [
          { Url: 'https://example.com/1', Title: 'One', Snippet: 'First' },
          { Url: 'https://example.com/2', Title: 'Two', Snippet: 'Second' },
          { Url: 'https://example.com/3', Title: 'Three', Snippet: 'Third' },
        ],
      })
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          result: { content: [{ type: 'text', text: inner }] },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      )
    }

    const provider = createXiaohuanxiongSearchProvider({
      resolveCredential: async () => cred,
      fetcher: mockFetch,
    })

    expect(provider.id).toBe(XIAOHUANXIONG_SEARCH_PROVIDER_ID)
    expect(provider.available()).toBe(true)

    const first = await provider.search({ query: 'SenseTime Raccoon', maxResults: 5 })
    expect(first.sources).toEqual([
      {
        url: 'https://example.com/a',
        title: 'Alpha Guide',
        snippet: 'Alpha snippet text',
        publishedAt: '2026-12-15',
      },
      {
        url: 'https://example.com/b',
        title: 'Beta Notes',
        snippet: 'Beta fallback summary',
      },
    ])
    expect(first.truncated).toBe(false)
    expect(first.content).toContain('[Alpha Guide](https://example.com/a)')

    // Second search reuses cached session without re-initializing
    const second = await provider.search({ query: 'second query', maxResults: 2 })
    expect(second.sources).toHaveLength(2)
    expect(second.truncated).toBe(true)
    expect(methodsCalled).toEqual(['initialize', 'tools/call', 'tools/call'])
    expect(seenSessionIds).toEqual([null, 'mcp-sid-001', 'mcp-sid-001'])

    // Empty query rejected before network call
    await expect(provider.search({ query: '   ' })).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
      status: 400,
    })

    // Direct parser checks: MCP error & plain-text truncation
    expect(() =>
      parseMcpWebSearchResult({ error: { code: -32000, message: 'upstream search failed' } }),
    ).toThrow(XiaohuanxiongWebSearchError)

    const plain = parseMcpWebSearchResult(
      { result: { content: [{ type: 'text', text: 'abcdefghij' }] } },
      10,
      4,
    )
    expect(plain).toEqual({ content: 'abcd', sources: [], truncated: true })
  })

  it('auto re-initializes on 404 expired MCP session and retries with refreshed token on 401', async () => {
    const oldToken = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '100000000001', exp: 1_900_000_000 })
    const newToken = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '100000000001', exp: 1_900_009_000 })
    const oldCred = makeCred(oldToken)
    const freshCred = makeCred(newToken)

    let initSeq = 0
    let refreshCalls = 0
    let failNextCallWith404 = true
    const trace: string[] = []

    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      const hdrs = new Headers(init?.headers)
      const auth = hdrs.get('authorization') ?? ''
      const sid = hdrs.get('mcp-session-id')
      const body = JSON.parse(String(init?.body)) as { method: string }
      trace.push(`${body.method}:${auth === `Bearer ${newToken}` ? 'new' : 'old'}:${sid ?? 'none'}`)

      if (body.method === 'initialize') {
        initSeq += 1
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': `sid-${initSeq}` },
        })
      }

      // First tools/call fails with 404 (expired MCP session) -> triggers re-init to sid-2
      if (failNextCallWith404 && sid === 'sid-1') {
        failNextCallWith404 = false
        return new Response('session expired', { status: 404 })
      }

      // On sid-2 with old token, fail with 401 -> triggers refreshToken + re-init to sid-3 + retry!
      if (auth === `Bearer ${oldToken}`) {
        return new Response('unauthorized', { status: 401 })
      }

      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  Result: {
                    WebResults: [{ Url: 'https://example.com/ok', Title: 'Recovered', Snippet: 'Works' }],
                  },
                }),
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const provider = createXiaohuanxiongSearchProvider({
      resolveCredential: async () => oldCred,
      refreshToken: async cred => {
        refreshCalls += 1
        expect(cred.accessToken).toBe(oldToken)
        return freshCred
      },
      fetcher: mockFetch,
    })

    const res = await provider.search({ query: 'resilience test' })
    expect(refreshCalls).toBe(1)
    expect(res.sources).toEqual([
      { url: 'https://example.com/ok', title: 'Recovered', snippet: 'Works' },
    ])
    expect(trace).toEqual([
      'initialize:old:none',
      'tools/call:old:sid-1',
      'initialize:old:none',
      'tools/call:old:sid-2',
      'initialize:new:none',
      'tools/call:new:sid-3',
    ])
  })

  it('web-search-provider-setting takes over, guards ownId across restarts, and restores exact previous value on disable/uninstall', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'xhx-web-setting-'))
    dirs.push(scratch)
    const markerFile = join(scratch, 'web-search-takeover.json')
    const ownId = XIAOHUANXIONG_SEARCH_PROVIDER_ID

    // Guard: restorePlan never records ownId as the restore value
    expect(restorePlan({ user: { searchProvider: ownId }, base: { searchProvider: 'tavily' } }, ownId)).toEqual({
      kind: 'set',
      value: 'tavily',
    })
    expect(restorePlan({ user: { searchProvider: ownId }, base: { searchProvider: ownId } }, ownId)).toEqual({
      kind: 'unset',
    })
    expect(restorePlan({ user: {}, base: {} }, ownId)).toEqual({ kind: 'unset' })

    // Stateful fake WebSettingsService starting with user.searchProvider = 'tavily'
    let revision = 1
    const userSection: Record<string, unknown> = { searchProvider: 'tavily' }
    const opsLog: Array<{ ns: string; ops: readonly SettingsPathOp[]; expectedRevision?: number }> = []
    const settings: WebSettingsService = {
      describe: () => [{ ns: 'web', revision, user: { ...userSection }, base: {} }],
      mutate: async (ns, ops, expectedRevision) => {
        opsLog.push({ ns, ops, ...(expectedRevision === undefined ? {} : { expectedRevision }) })
        for (const op of ops) {
          if (op.op === 'set') userSection[op.path[0]!] = op.value
          else delete userSection[op.path[0]!]
        }
        revision += 1
      },
    }

    // 1. Enable takeover: snapshots 'tavily', writes marker, sets ownId
    const entry1 = webEntry(settings)
    const dec1 = providerTakeoverDecision(entry1, ownId)
    expect(dec1).toEqual({ kind: 'takeover', restore: { kind: 'set', value: 'tavily' } })
    if (dec1.kind === 'takeover') {
      await writeWebSearchTakeover(dec1.restore, markerFile)
      await applyProviderSetting(settings, takeoverPlan(ownId), entry1!.revision)
    }
    expect(userSection['searchProvider']).toBe(ownId)
    expect(await readWebSearchTakeover(markerFile)).toEqual({ kind: 'set', value: 'tavily' })

    // 2. Simulated host restart while already taken over: skips takeover and keeps original 'tavily' marker
    const entryRestart = webEntry(settings)
    expect(providerTakeoverDecision(entryRestart, ownId)).toEqual({ kind: 'skip' })
    expect(await readWebSearchTakeover(markerFile)).toEqual({ kind: 'set', value: 'tavily' })

    // 3. If user manually switched to another provider ('serper'), restore skips and respects user choice
    expect(providerRestoreDecision({ kind: 'set', value: 'tavily' }, 'serper', ownId)).toEqual({
      kind: 'skip',
    })

    // 4. Disable / uninstall while still on ownId: restores exact 'tavily' and clears marker
    const marker = await readWebSearchTakeover(markerFile)
    const entryOff = webEntry(settings)
    const restoreDec = providerRestoreDecision(marker, entryOff?.user?.['searchProvider'], ownId)
    expect(restoreDec).toEqual({ kind: 'apply', plan: { kind: 'set', value: 'tavily' } })
    if (restoreDec.kind === 'apply') {
      await applyProviderSetting(settings, restoreDec.plan, entryOff!.revision)
    }
    await clearWebSearchTakeover(markerFile)

    expect(userSection['searchProvider']).toBe('tavily')
    expect(await readWebSearchTakeover(markerFile)).toBeUndefined()

    // 5. Starting from unset -> takeover -> restore issues 'unset' (no dangling ownId left behind)
    delete userSection['searchProvider']
    const entryEmpty = webEntry(settings)
    const decEmpty = providerTakeoverDecision(entryEmpty, ownId)
    expect(decEmpty).toEqual({ kind: 'takeover', restore: { kind: 'unset' } })
    if (decEmpty.kind === 'takeover') {
      await writeWebSearchTakeover(decEmpty.restore, markerFile)
      await applyProviderSetting(settings, takeoverPlan(ownId), entryEmpty!.revision)
    }
    expect(userSection['searchProvider']).toBe(ownId)

    const unsetMarker = await readWebSearchTakeover(markerFile)
    expect(unsetMarker).toEqual({ kind: 'unset' })
    const restoreUnset = providerRestoreDecision(unsetMarker, userSection['searchProvider'], ownId)
    expect(restoreUnset).toEqual({ kind: 'apply', plan: { kind: 'unset' } })
    if (restoreUnset.kind === 'apply') {
      await applyProviderSetting(settings, restoreUnset.plan, webEntry(settings)!.revision)
    }
    expect(userSection['searchProvider']).toBeUndefined()
    expect(opsLog.at(-1)?.ops).toEqual([{ op: 'unset', path: ['searchProvider'] }])
  })

  it('fails over across pool accounts on HTTP 200 biz code 200109 and records rate-limited probe', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'xhx-search-pool-'))
    dirs.push(scratch)
    const poolStore = new XiaohuanxiongPoolStore({ dshHome: join(scratch, 'dsh') })

    const tok1 = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '600000000001', exp: 1_900_000_000 })
    const tok2 = buildTestJwt({ iss: 'xiaohuanxiong.com/web', id: '600000000002', exp: 1_900_000_000 })
    const cred1: XiaohuanxiongCredential = {
      ...makeCred(tok1),
      accountId: '600000000001:personal',
      userId: '600000000001',
    }
    const cred2: XiaohuanxiongCredential = {
      ...makeCred(tok2),
      accountId: '600000000002:personal',
      userId: '600000000002',
    }

    const seenAuths: string[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      const auth = new Headers(init?.headers).get('authorization') ?? ''
      const body = JSON.parse(String(init?.body)) as { method: string }
      seenAuths.push(`${body.method}:${auth === `Bearer ${tok1}` ? 'acct1' : 'acct2'}`)

      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': auth === `Bearer ${tok1}` ? 'sid-a' : 'sid-b' },
        })
      }

      if (auth === `Bearer ${tok1}`) {
        // HTTP 200 envelope with business rate-limit code 200109
        return new Response(
          JSON.stringify({ code: 200109, message: '请求过于频繁，请 60秒后再试' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }

      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  Result: {
                    WebResults: [{ Url: 'https://example.com/failover', Title: 'Pool OK', Snippet: 'Switched' }],
                  },
                }),
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const provider = createXiaohuanxiongSearchProvider({
      resolveCredential: async () => cred1,
      resolveCandidates: async () => [cred1, cred2],
      poolStore,
      fetcher: mockFetch,
    })

    const result = await provider.search({ query: 'failover test' })
    expect(result.sources).toEqual([
      { url: 'https://example.com/failover', title: 'Pool OK', snippet: 'Switched' },
    ])
    expect(seenAuths).toEqual([
      'initialize:acct1',
      'tools/call:acct1',
      'initialize:acct2',
      'tools/call:acct2',
    ])

    const state = await poolStore.read()
    expect(state.probes['600000000001:personal']?.outcome).toBe('rate-limited')
    expect(state.lastRoutedAccountId).toBe('600000000002:personal')
  })
})
