/**
 * Carry settled per-turn Xiaohuanxiong points from the loopback shim back to its
 * owning model stream via AsyncLocalStorage.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'

export const XIAOHUANXIONG_POINTS_HEADER = 'x-dsh-xiaohuanxiong-points-request'

interface Capture {
  readonly id: string
  points?: number
}

const current = new AsyncLocalStorage<Capture>()
const pending = new Map<string, Capture>()

export function xiaohuanxiongPointsRequestId(): string | undefined {
  return current.getStore()?.id
}

export function recordXiaohuanxiongPoints(
  id: string | string[] | undefined,
  points: number,
): void {
  const capture = typeof id === 'string' ? pending.get(id) : undefined
  if (capture === undefined || !Number.isFinite(points) || points < 0) return
  const total = (capture.points ?? 0) + points
  if (Number.isFinite(total)) capture.points = total
}

export async function* captureXiaohuanxiongPoints(
  stream: () => AsyncIterable<StreamChunk>,
): AsyncIterable<StreamChunk> {
  const capture: Capture = { id: randomUUID() }
  const iterator = current.run(capture, () => stream()[Symbol.asyncIterator]())
  pending.set(capture.id, capture)
  let done = false
  let usage: Extract<StreamChunk, { type: 'usage' }> | undefined
  try {
    for (;;) {
      const result = await current.run(capture, () => iterator.next())
      done = result.done === true
      if (done || result.value.type === 'finish') {
        if (usage !== undefined) {
          const accountedUsage = {
            ...usage.usage,
            xiaohuanxiongPoints: capture.points ?? null,
          }
          yield { ...usage, usage: accountedUsage }
          usage = undefined
        }
        if (done) break
      }
      if (result.value.type === 'usage') usage = result.value
      else yield result.value
    }
  } finally {
    pending.delete(capture.id)
    if (!done) await current.run(capture, () => iterator.return?.())
  }
}
