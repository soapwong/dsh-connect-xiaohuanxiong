/**
 * Streaming output tokens-per-second calculation.
 */

export interface TpsSample {
  outputTokens: number
  startedAtMs: number
  firstTokenAtMs?: number | undefined
  finishedAtMs: number
}

export function measureTps(sample: TpsSample): number | undefined {
  if (!Number.isFinite(sample.outputTokens) || sample.outputTokens <= 0) return undefined
  const anchor = sample.firstTokenAtMs ?? sample.startedAtMs
  const elapsedMs = sample.finishedAtMs - anchor
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return undefined
  const tps = (sample.outputTokens * 1000) / elapsedMs
  return Number.isFinite(tps) ? Number(tps.toFixed(1)) : undefined
}
