/**
 * SenseTime Xiaohuanxiong image generation (`/api/web/llm/v2/images/gen`) and
 * image-to-image editing (`/api/web/llm/v2/images/edits`).
 */

import { basename } from 'node:path'
import {
  buildClientMetadataHeaders,
  XIAOHUANXIONG_DEFAULT_ORIGIN,
  type FetchLike,
} from './auth.ts'
import { redactSecrets, type XiaohuanxiongCredential } from './store.ts'

export const MAX_INPUT_IMAGE_BYTES = 20 * 1024 * 1024

export class XiaohuanxiongImageError extends Error {
  readonly code: string
  readonly status?: number

  constructor(message: string, code: string, status?: number) {
    super(message)
    this.name = 'XiaohuanxiongImageError'
    this.code = code
    if (status !== undefined) this.status = status
  }
}

export interface XiaohuanxiongImageResult {
  bytes: Buffer
  mime: string
  ext: string
  revisedPrompt?: string
}

export function sniffImageMime(bytes: Buffer): { mime: string; ext: string } {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { mime: 'image/png', ext: 'png' }
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' }
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mime: 'image/webp', ext: 'webp' }
  }
  return { mime: 'image/png', ext: 'png' }
}

export function parseImageDataUrl(value: string): { mime: string; bytes: Buffer } | undefined {
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/u.exec(value.trim())
  if (!m) return undefined
  return {
    mime: m[1]!,
    bytes: Buffer.from(m[2]!.replace(/\s+/gu, ''), 'base64'),
  }
}

export async function generateXiaohuanxiongImage(
  cred: XiaohuanxiongCredential,
  params: {
    prompt: string
    size?: string | undefined
    model?: string | undefined
    inputImage?: { bytes: Buffer; mime: string; filename?: string } | undefined
  },
  options: {
    origin?: string | undefined
    fetcher?: FetchLike | undefined
    timeoutMs?: number | undefined
    signal?: AbortSignal | undefined
  } = {},
): Promise<XiaohuanxiongImageResult> {
  const fetcher = options.fetcher ?? globalThis.fetch
  const origin = (options.origin?.trim() || XIAOHUANXIONG_DEFAULT_ORIGIN).replace(/\/+$/u, '')
  const timeoutMs = options.timeoutMs ?? 120_000
  const signal = options.signal ?? AbortSignal.timeout(timeoutMs)
  const baseHeaders = {
    Authorization: `Bearer ${cred.accessToken}`,
    ...buildClientMetadataHeaders(cred.officeIdentity),
  }

  let res: Response
  if (params.inputImage !== undefined) {
    const form = new FormData()
    const blob = new Blob([new Uint8Array(params.inputImage.bytes)], {
      type: params.inputImage.mime || 'image/png',
    })
    form.append('image', blob, basename(params.inputImage.filename || 'input.png'))
    form.append('prompt', params.prompt)
    if (params.size) form.append('size', params.size)
    if (params.model) form.append('model', params.model)

    res = await fetcher(`${origin}/api/web/llm/v2/images/edits`, {
      method: 'POST',
      headers: baseHeaders,
      body: form,
      signal,
    })
  } else {
    const body: Record<string, unknown> = {
      prompt: params.prompt,
      ...(params.size ? { size: params.size } : {}),
      ...(params.model ? { model: params.model } : {}),
    }
    res = await fetcher(`${origin}/api/web/llm/v2/images/gen`, {
      method: 'POST',
      headers: {
        ...baseHeaders,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal,
    })
  }

  const rawText = await res.text()
  if (!res.ok) {
    throw new XiaohuanxiongImageError(
      `Image API HTTP ${res.status}: ${redactSecrets(rawText).slice(0, 240)}`,
      res.status === 401 ? 'AUTH' : res.status === 429 ? 'RATE_LIMIT' : 'UPSTREAM_ERROR',
      res.status,
    )
  }

  const parsed = JSON.parse(rawText) as Record<string, unknown>
  if (typeof parsed['code'] === 'number' && parsed['code'] !== 0) {
    throw new XiaohuanxiongImageError(
      `Image API error ${parsed['code']}: ${redactSecrets(parsed['message'] ?? '')}`,
      'UPSTREAM_ERROR',
    )
  }

  const dataRoot =
    typeof parsed['data'] === 'object' && parsed['data'] !== null && !Array.isArray(parsed['data'])
      ? (parsed['data'] as Record<string, unknown>)
      : parsed
  const list = Array.isArray(parsed['data'])
    ? parsed['data']
    : Array.isArray(dataRoot['data'])
      ? dataRoot['data']
      : [dataRoot]
  const first =
    typeof list[0] === 'object' && list[0] !== null
      ? (list[0] as Record<string, unknown>)
      : undefined

  const b64 =
    (typeof first?.['b64_json'] === 'string' && first['b64_json']) ||
    (typeof first?.['image_base64'] === 'string' && first['image_base64']) ||
    undefined
  const url = typeof first?.['url'] === 'string' ? first['url'] : undefined
  const revisedPrompt =
    typeof first?.['revised_prompt'] === 'string' ? first['revised_prompt'] : undefined

  if (b64) {
    const parsedUrl = parseImageDataUrl(b64)
    const bytes = parsedUrl ? parsedUrl.bytes : Buffer.from(b64, 'base64')
    const sniffed = sniffImageMime(bytes)
    return {
      bytes,
      mime: sniffed.mime,
      ext: sniffed.ext,
      ...(revisedPrompt === undefined ? {} : { revisedPrompt }),
    }
  }

  if (url) {
    const parsedUrl = parseImageDataUrl(url)
    if (parsedUrl) {
      const sniffed = sniffImageMime(parsedUrl.bytes)
      return {
        bytes: parsedUrl.bytes,
        mime: sniffed.mime,
        ext: sniffed.ext,
        ...(revisedPrompt === undefined ? {} : { revisedPrompt }),
      }
    }
    const imgRes = await fetcher(url, { signal })
    if (!imgRes.ok) {
      throw new XiaohuanxiongImageError(
        `Failed to download generated image (HTTP ${imgRes.status})`,
        'DOWNLOAD_FAILED',
        imgRes.status,
      )
    }
    const bytes = Buffer.from(await imgRes.arrayBuffer())
    const sniffed = sniffImageMime(bytes)
    return {
      bytes,
      mime: sniffed.mime,
      ext: sniffed.ext,
      ...(revisedPrompt === undefined ? {} : { revisedPrompt }),
    }
  }

  throw new XiaohuanxiongImageError('Image API returned neither b64_json nor url', 'EMPTY_IMAGE')
}
