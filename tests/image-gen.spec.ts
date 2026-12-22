import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  generateXiaohuanxiongImage,
  parseImageDataUrl,
  sniffImageMime,
  XiaohuanxiongImageError,
} from '../src/image-gen.ts'
import {
  createXiaohuanxiongImageTool,
  pruneTempDir,
  XIAOHUANXIONG_IMAGE_TOOL_NAME,
} from '../src/image-tool.ts'
import { XiaohuanxiongPoolStore } from '../src/account-pool-store.ts'
import type { XiaohuanxiongCredential } from '../src/store.ts'

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])
const WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.from([0x56, 0x50, 0x38, 0x20]),
])

function makeCred(token = 'tok-img-1', officeIdentity = 'personal'): XiaohuanxiongCredential {
  return {
    accountId: `100000000001:${officeIdentity}`,
    accessToken: token,
    refreshToken: 'rt-img',
    officeIdentity,
    userId: '100000000001',
    isIamToken: false,
    expiresAtSec: Math.floor(Date.now() / 1000) + 7200,
    source: 'vault',
    updatedAtMs: Date.now(),
  }
}

describe('Xiaohuanxiong image generation/edits, MIME sniffing, 30s failure cooldown & temp pruning', () => {
  const dirs: string[] = []

  afterEach(async () => {
    vi.useRealTimers()
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true })
    }
  })

  it('sniffs PNG, JPEG, WebP magic bytes and parses base64 image data URLs', () => {
    expect(sniffImageMime(PNG_BYTES)).toEqual({ mime: 'image/png', ext: 'png' })
    expect(sniffImageMime(JPEG_BYTES)).toEqual({ mime: 'image/jpeg', ext: 'jpg' })
    expect(sniffImageMime(WEBP_BYTES)).toEqual({ mime: 'image/webp', ext: 'webp' })
    expect(sniffImageMime(Buffer.from('unknown-bytes'))).toEqual({ mime: 'image/png', ext: 'png' })

    const parsed = parseImageDataUrl(`data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`)
    expect(parsed?.mime).toBe('image/jpeg')
    expect(parsed?.bytes.equals(JPEG_BYTES)).toBe(true)
    expect(parseImageDataUrl('https://example.com/not-data-url.png')).toBeUndefined()
  })

  it('calls /images/gen with JSON for text-to-image (b64_json) and /images/edits with multipart FormData for image-to-image (URL download)', async () => {
    const cred = makeCred('tok-draw', 'org_art')
    const seenUrls: string[] = []

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input)
      seenUrls.push(url)

      if (url.endsWith('/api/web/llm/v2/images/gen')) {
        const hdrs = new Headers(init?.headers)
        expect(hdrs.get('content-type')).toBe('application/json')
        expect(hdrs.get('authorization')).toBe('Bearer tok-draw')
        expect(hdrs.get('x-org-code')).toBe('org_art')
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        expect(body).toEqual({ prompt: 'a red raccoon coding', size: '1024x1024' })

        return new Response(
          JSON.stringify({
            code: 0,
            data: [
              {
                b64_json: PNG_BYTES.toString('base64'),
                revised_prompt: 'a cute red raccoon coding on a laptop',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }

      if (url.endsWith('/api/web/llm/v2/images/edits')) {
        expect(init?.body).toBeInstanceOf(FormData)
        const form = init?.body as FormData
        expect(form.get('prompt')).toBe('turn into watercolor')
        expect(form.get('size')).toBe('1280x720')
        const imgEntry = form.get('image')
        expect(imgEntry).toBeInstanceOf(Blob)

        return new Response(
          JSON.stringify({
            data: [{ url: 'https://cdn.example.com/edited-result.bin' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }

      if (url === 'https://cdn.example.com/edited-result.bin') {
        return new Response(WEBP_BYTES, { status: 200 })
      }

      throw new Error(`Unexpected URL: ${url}`)
    }

    const generated = await generateXiaohuanxiongImage(
      cred,
      { prompt: 'a red raccoon coding', size: '1024x1024' },
      { fetcher: mockFetch },
    )
    expect(generated.mime).toBe('image/png')
    expect(generated.ext).toBe('png')
    expect(generated.bytes.equals(PNG_BYTES)).toBe(true)
    expect(generated.revisedPrompt).toBe('a cute red raccoon coding on a laptop')

    const edited = await generateXiaohuanxiongImage(
      cred,
      {
        prompt: 'turn into watercolor',
        size: '1280x720',
        inputImage: { bytes: JPEG_BYTES, mime: 'image/jpeg', filename: 'photo.jpg' },
      },
      { fetcher: mockFetch },
    )
    expect(edited.mime).toBe('image/webp')
    expect(edited.ext).toBe('webp')
    expect(edited.bytes.equals(WEBP_BYTES)).toBe(true)
    expect(seenUrls).toEqual([
      'https://xiaohuanxiong.com/api/web/llm/v2/images/gen',
      'https://xiaohuanxiong.com/api/web/llm/v2/images/edits',
      'https://cdn.example.com/edited-result.bin',
    ])
  })

  it('createXiaohuanxiongImageTool enforces 30s failure cooldown, retries 401 via refreshToken, and saves output files', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-17T10:00:00Z'))

    const scratch = await mkdtemp(join(tmpdir(), 'xhx-img-tool-'))
    dirs.push(scratch)
    const outDir = join(scratch, 'out')

    let fetchCalls = 0
    let behavior: 'fail-500' | 'fail-401-once' | 'ok' = 'fail-500'
    let refreshCalls = 0

    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      fetchCalls += 1
      const auth = new Headers(init?.headers).get('authorization')

      if (behavior === 'fail-500') {
        return new Response(JSON.stringify({ message: 'upstream overloaded' }), { status: 500 })
      }
      if (behavior === 'fail-401-once' && auth === 'Bearer tok-stale') {
        return new Response(JSON.stringify({ message: 'expired' }), { status: 401 })
      }
      return new Response(
        JSON.stringify({
          data: [{ b64_json: JPEG_BYTES.toString('base64'), revised_prompt: 'refined prompt' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const tool = createXiaohuanxiongImageTool({
      resolveCredential: async () => makeCred('tok-stale'),
      refreshToken: async () => {
        refreshCalls += 1
        return makeCred('tok-fresh')
      },
      fetcher: mockFetch,
      outputDir: outDir,
    })

    expect(tool.name).toBe(XIAOHUANXIONG_IMAGE_TOOL_NAME)

    // 1. Upstream 500 triggers 30s cooldown
    await expect(tool.execute({ prompt: 'sunrise' }, {})).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      status: 500,
    })
    expect(fetchCalls).toBe(1)

    // 2. Immediate retry during 30s cooldown fails fast with COOLDOWN without touching upstream
    await expect(tool.execute({ prompt: 'sunrise again' }, {})).rejects.toMatchObject({
      code: 'COOLDOWN',
    })
    expect(fetchCalls).toBe(1)

    // 3. Advance past 30s cooldown -> 401 triggers refreshToken and succeeds
    vi.advanceTimersByTime(30_001)
    behavior = 'fail-401-once'
    const result = await tool.execute({ prompt: 'mountain lake' }, {})
    expect(refreshCalls).toBe(1)
    expect(fetchCalls).toBe(3)
    expect(result['mime']).toBe('image/jpeg')
    expect(result['bytes']).toBe(JPEG_BYTES.length)
    expect(result['revisedPrompt']).toBe('refined prompt')

    const savedBytes = await readFile(String(result['filePath']))
    expect(savedBytes.equals(JPEG_BYTES)).toBe(true)

    const rendered = tool.output.render({}, result)
    expect(rendered[0]?.text).toContain('image/jpeg')
    expect(rendered[0]?.text).toContain(String(result['filePath']))

    // Validation error on empty prompt
    await expect(tool.execute({ prompt: '   ' }, {})).rejects.toThrow(XiaohuanxiongImageError)
  })

  it('pruneTempDir keeps only the N most recently modified files', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'xhx-prune-'))
    dirs.push(scratch)

    const baseSec = 1_700_000_000
    for (let i = 1; i <= 6; i += 1) {
      const p = join(scratch, `img-${i}.png`)
      await writeFile(p, PNG_BYTES)
      await utimes(p, baseSec + i * 10, baseSec + i * 10)
    }

    await pruneTempDir(scratch, 3)
    const remaining = (await readdir(scratch)).sort()
    expect(remaining).toEqual(['img-4.png', 'img-5.png', 'img-6.png'])
  })

  it('handles HTTP 200 biz code 200109 pool failover and isolates per-account cooldowns in image-tool', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'xhx-img-pool-'))
    dirs.push(scratch)
    const outDir = join(scratch, 'out')
    const poolStore = new XiaohuanxiongPoolStore({ dshHome: join(scratch, 'dsh') })

    const cred1: XiaohuanxiongCredential = {
      ...makeCred('tok-img-a'),
      accountId: '100000000011:personal',
      userId: '100000000011',
    }
    const cred2: XiaohuanxiongCredential = {
      ...makeCred('tok-img-b'),
      accountId: '100000000012:personal',
      userId: '100000000012',
    }

    const seenAuths: string[] = []
    let candidateList: XiaohuanxiongCredential[] = [cred1, cred2]

    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      const auth = new Headers(init?.headers).get('authorization') ?? ''
      seenAuths.push(auth)
      if (auth === 'Bearer tok-img-a') {
        return new Response(
          JSON.stringify({ code: 200109, message: '请求过于频繁，请稍后再试' }),
          {
            status: 200,
            headers: { 'content-type': 'application/json', 'retry-after': '30' },
          },
        )
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: [{ b64_json: PNG_BYTES.toString('base64') }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const tool = createXiaohuanxiongImageTool({
      resolveCredential: async () => cred1,
      resolveCandidates: async () => candidateList,
      poolStore,
      fetcher: mockFetch,
      outputDir: outDir,
    })

    // 1. Account 1 returns HTTP 200 biz code 200109 -> records rate-limited on cred1 and fails over to cred2
    const first = await tool.execute({ prompt: 'raccoon painting' }, {})
    expect(first['mime']).toBe('image/png')
    expect(seenAuths).toEqual(['Bearer tok-img-a', 'Bearer tok-img-b'])
    const state = await poolStore.read()
    expect(state.probes['100000000011:personal']?.outcome).toBe('rate-limited')

    // 2. Per-account cooldown isolation: cred1 is cooling, but cred2 is NOT blocked
    candidateList = [cred1, cred2]
    const second = await tool.execute({ prompt: 'second painting' }, {})
    expect(second['mime']).toBe('image/png')
    // cred1 was skipped locally due to per-account cooldown; only cred2 hit upstream
    expect(seenAuths).toEqual(['Bearer tok-img-a', 'Bearer tok-img-b', 'Bearer tok-img-b'])

    // 3. When only cooling cred1 is available -> fails fast with COOLDOWN without touching upstream
    candidateList = [cred1]
    await expect(tool.execute({ prompt: 'blocked on cred1' }, {})).rejects.toMatchObject({
      code: 'COOLDOWN',
      status: 429,
    })
    expect(seenAuths).toHaveLength(3)
  })
})
