/**
 * `xiaohuanxiong_draw_image`: DSH agent tool exposing Xiaohuanxiong `/images/gen`
 * and `/images/edits` with zero new peer dependencies.
 */

import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { XiaohuanxiongPoolStore } from './account-pool-store.ts'
import { isXiaohuanxiongPoolRoutingError, type FetchLike } from './auth.ts'
import {
  generateXiaohuanxiongImage,
  MAX_INPUT_IMAGE_BYTES,
  parseImageDataUrl,
  sniffImageMime,
  XiaohuanxiongImageError,
} from './image-gen.ts'
import { outcomeOfFailure } from './probe.ts'
import { canonicalAccountId, type XiaohuanxiongCredential } from './store.ts'

export const XIAOHUANXIONG_IMAGE_TOOL_NAME = 'xiaohuanxiong_draw_image'
const IMAGE_TOOL_TIMEOUT_MS = 180_000
const FAILURE_COOLDOWN_MS = 30_000
const TEMP_MEDIA_KEEP = 20

export interface ImageToolContentBlock {
  readonly type: 'text'
  readonly text: string
}

export interface ImageToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: {
    readonly schema: Record<string, unknown>
    render(args: unknown, value: unknown): ImageToolContentBlock[]
  }
  readonly timeoutMs: number
  execute(args: unknown, exec: { readonly signal?: AbortSignal }): Promise<Record<string, unknown>>
}

export interface XiaohuanxiongImageToolDeps {
  resolveCredential(): Promise<XiaohuanxiongCredential>
  resolveCandidates?(): Promise<XiaohuanxiongCredential[]>
  refreshToken?(credential: XiaohuanxiongCredential): Promise<XiaohuanxiongCredential>
  poolStore?: XiaohuanxiongPoolStore
  rateLimitShield?: () => boolean
  origin?: () => string | undefined
  fetcher?: FetchLike | undefined
  outputDir?: string | undefined
}

export async function pruneTempDir(dir: string, keep = TEMP_MEDIA_KEEP): Promise<void> {
  try {
    const entries = await readdir(dir)
    if (entries.length <= keep) return
    const stats = await Promise.all(
      entries.map(async name => {
        const p = join(dir, name)
        const s = await stat(p)
        return { p, mtimeMs: s.mtimeMs }
      }),
    )
    stats.sort((a, b) => b.mtimeMs - a.mtimeMs)
    await Promise.all(stats.slice(keep).map(item => rm(item.p, { force: true })))
  } catch {
    // ignore cleanup errors
  }
}

export function createXiaohuanxiongImageTool(deps: XiaohuanxiongImageToolDeps): ImageToolDefinition {
  const outputDir = deps.outputDir ?? join(tmpdir(), 'dsh-connect-xiaohuanxiong-images')
  const cooldownUntilByAccount = new Map<string, number>()

  return {
    name: XIAOHUANXIONG_IMAGE_TOOL_NAME,
    description:
      '使用商汤小浣熊（Xiaohuanxiong）图像接口生成图片（文生图）或基于参考图进行图像编辑（图生图）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['prompt'],
      properties: {
        prompt: {
          type: 'string',
          description: '图片生成或编辑的中文/英文提示词。',
        },
        size: {
          type: 'string',
          description: '可选分辨率，例如 1024x1024、1280x720、720x1280。',
        },
        input_image: {
          type: 'string',
          description: '可选参考图：本地图片文件路径或 data:image/*;base64,... URL（传入则走图生图编辑）。',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          filePath: { type: 'string' },
          fileUrl: { type: 'string' },
          mime: { type: 'string' },
          bytes: { type: 'number' },
          revisedPrompt: { type: 'string' },
        },
      },
      render(_args: unknown, value: unknown): ImageToolContentBlock[] {
        const v = (value ?? {}) as Record<string, unknown>
        const filePath = typeof v['filePath'] === 'string' ? v['filePath'] : ''
        const fileUrl = typeof v['fileUrl'] === 'string' ? v['fileUrl'] : ''
        const mime = typeof v['mime'] === 'string' ? v['mime'] : 'image/png'
        const bytes = typeof v['bytes'] === 'number' ? v['bytes'] : 0
        const lines = [
          `已生成图片：${filePath}`,
          fileUrl ? `URL: ${fileUrl}` : '',
          `格式: ${mime} (${bytes} bytes)`,
        ].filter(Boolean)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: IMAGE_TOOL_TIMEOUT_MS,
    async execute(args: unknown, exec: { readonly signal?: AbortSignal }): Promise<Record<string, unknown>> {
      const obj = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>
      const prompt = typeof obj['prompt'] === 'string' ? obj['prompt'].trim() : ''
      if (prompt === '') {
        throw new XiaohuanxiongImageError('prompt must be a non-empty string', 'INVALID_ARGS')
      }
      const size = typeof obj['size'] === 'string' && obj['size'].trim() !== '' ? obj['size'].trim() : undefined
      const inputImageRaw =
        typeof obj['input_image'] === 'string' && obj['input_image'].trim() !== ''
          ? obj['input_image'].trim()
          : undefined

      let inputImage: { bytes: Buffer; mime: string; filename?: string } | undefined
      if (inputImageRaw !== undefined) {
        const parsedDataUrl = parseImageDataUrl(inputImageRaw)
        if (parsedDataUrl) {
          if (parsedDataUrl.bytes.length > MAX_INPUT_IMAGE_BYTES) {
            throw new XiaohuanxiongImageError('input_image exceeds 20 MiB limit', 'INPUT_TOO_LARGE')
          }
          inputImage = { bytes: parsedDataUrl.bytes, mime: parsedDataUrl.mime, filename: 'input.png' }
        } else {
          const bytes = await readFile(inputImageRaw)
          if (bytes.length > MAX_INPUT_IMAGE_BYTES) {
            throw new XiaohuanxiongImageError('input_image exceeds 20 MiB limit', 'INPUT_TOO_LARGE')
          }
          const sniffed = sniffImageMime(bytes)
          inputImage = { bytes, mime: sniffed.mime, filename: `input.${sniffed.ext}` }
        }
      }

      let candidates: XiaohuanxiongCredential[]
      try {
        candidates = deps.resolveCandidates
          ? await deps.resolveCandidates()
          : [await deps.resolveCredential()]
      } catch (err: unknown) {
        if (isXiaohuanxiongPoolRoutingError(err) && err.code === 'POOL_ALL_COOLING') {
          const waitSec = Math.max(1, Math.ceil((err.retryAfterMs ?? 90_000) / 1000))
          throw new XiaohuanxiongImageError(
            `Image tool cooling down: all pool accounts are rate-limited (${waitSec}s remaining). Do not retry immediately.`,
            'COOLDOWN',
            429,
            { ...(err.retryAfterMs === undefined ? {} : { retryAfterMs: err.retryAfterMs }) },
          )
        }
        throw err
      }

      const now = Date.now()
      const readyCandidates: XiaohuanxiongCredential[] = []
      let earliestCooldownMs: number | undefined
      for (const candidate of candidates) {
        const aid = canonicalAccountId(candidate)
        const until = cooldownUntilByAccount.get(aid)
        if (until !== undefined && now < until) {
          earliestCooldownMs = earliestCooldownMs === undefined ? until : Math.min(earliestCooldownMs, until)
          continue
        }
        if (until !== undefined && now >= until) {
          cooldownUntilByAccount.delete(aid)
        }
        readyCandidates.push(candidate)
      }

      if (readyCandidates.length === 0) {
        const remainingMs = Math.max(1_000, (earliestCooldownMs ?? now + FAILURE_COOLDOWN_MS) - now)
        const waitSec = Math.max(1, Math.ceil(remainingMs / 1000))
        throw new XiaohuanxiongImageError(
          `Image tool cooling down after prior error (${waitSec}s remaining). Do not retry until cooldown expires.`,
          'COOLDOWN',
          429,
          { retryAfterMs: remainingMs },
        )
      }

      const maxAttempts = Math.min(5, readyCandidates.length)
      const shieldEnabled = deps.rateLimitShield?.() !== false
      let generated
      let lastError: unknown

      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        let cred = readyCandidates[attempt]!
        const accountId = canonicalAccountId(cred)
        try {
          try {
            generated = await generateXiaohuanxiongImage(
              cred,
              { prompt, size, inputImage },
              {
                origin: deps.origin?.(),
                fetcher: deps.fetcher,
                signal: exec.signal,
              },
            )
          } catch (err: unknown) {
            if (
              err instanceof XiaohuanxiongImageError &&
              (err.code === 'AUTH' || err.status === 401) &&
              deps.refreshToken
            ) {
              cred = await deps.refreshToken(cred)
              generated = await generateXiaohuanxiongImage(
                cred,
                { prompt, size, inputImage },
                {
                  origin: deps.origin?.(),
                  fetcher: deps.fetcher,
                  signal: exec.signal,
                },
              )
            } else {
              throw err
            }
          }

          cooldownUntilByAccount.delete(accountId)
          if (deps.poolStore) {
            const heal =
              typeof deps.poolStore.recordSuccess === 'function'
                ? deps.poolStore.recordSuccess(accountId)
                : deps.poolStore.recordLastRouted(accountId)
            await heal.catch(() => undefined)
          }
          break
        } catch (err: unknown) {
          lastError = err
          const isAbort = exec.signal?.aborted || (err as { name?: unknown } | null)?.name === 'AbortError'
          if (isAbort) throw err

          const retryAfterMs = err instanceof XiaohuanxiongImageError ? err.retryAfterMs : undefined
          const cooldownMs = retryAfterMs ?? FAILURE_COOLDOWN_MS
          cooldownUntilByAccount.set(accountId, Date.now() + cooldownMs)

          if (deps.poolStore && err instanceof XiaohuanxiongImageError) {
            const prevState = await deps.poolStore.read().catch(() => undefined)
            const status =
              err.status ?? (err.code === 'AUTH' ? 401 : err.code === 'RATE_LIMIT' ? 429 : 502)
            const failed = outcomeOfFailure({
              status,
              bizCode: err.bizCode,
              message: err.message,
              retryAfterMs,
              prevProbe: prevState?.probes[accountId],
              progressiveBackoff: shieldEnabled,
            })
            if (failed.outcome !== undefined) {
              await deps.poolStore
                .recordProbe(accountId, {
                  outcome: failed.outcome,
                  atMs: Date.now(),
                  source: 'live-request',
                  ...(failed.retryAtMs === undefined ? {} : { retryAtMs: failed.retryAtMs }),
                  ...(failed.consecutiveRateLimits === undefined
                    ? {}
                    : { consecutiveRateLimits: failed.consecutiveRateLimits }),
                  ...(failed.rateLimitScope === undefined
                    ? {}
                    : { rateLimitScope: failed.rateLimitScope }),
                  message: failed.message,
                })
                .catch(() => undefined)
            }
          }

          const retryableOnAnotherAccount =
            attempt + 1 < maxAttempts &&
            err instanceof XiaohuanxiongImageError &&
            (err.code === 'RATE_LIMIT' ||
              err.code === 'AUTH' ||
              err.status === 429 ||
              err.status === 401 ||
              (err.status !== undefined && err.status >= 500))
          if (!retryableOnAnotherAccount) {
            throw err
          }
        }
      }

      if (generated === undefined) {
        throw lastError ?? new XiaohuanxiongImageError('Image generation failed', 'UPSTREAM_ERROR')
      }

      await mkdir(outputDir, { recursive: true })
      const filename = `xhx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${generated.ext}`
      const filePath = join(outputDir, filename)
      await writeFile(filePath, generated.bytes)
      await pruneTempDir(outputDir, TEMP_MEDIA_KEEP)

      return {
        filePath,
        fileUrl: pathToFileURL(filePath).href,
        mime: generated.mime,
        bytes: generated.bytes.length,
        ...(generated.revisedPrompt === undefined ? {} : { revisedPrompt: generated.revisedPrompt }),
      }
    },
  }
}
