/**
 * Pure scheduler & rate-limit backoff state reducers for periodic background
 * `/api/web/llm/v2/model_catalog` refreshes.
 *
 * Zero timers, filesystem, or network side effects so all intervals, clamping,
 * and 429 backoff transitions are directly unit-testable.
 */

export const DEFAULT_CATALOG_REFRESH_HOURS = 6
export const MIN_CATALOG_REFRESH_HOURS = 1
export const MAX_CATALOG_REFRESH_HOURS = 24
export const CATALOG_HOUR_MS = 60 * 60 * 1000
export const DEFAULT_RATE_LIMIT_BACKOFF_MS = 15 * 60 * 1000
export const MAX_RATE_LIMIT_BACKOFF_MS = 6 * CATALOG_HOUR_MS
export const TRANSIENT_ERROR_RETRY_MS = 10 * 60 * 1000

export interface CatalogScheduleState {
  lastSuccessAtMs?: number | undefined
  pausedUntilMs?: number | undefined
  consecutiveFailures: number
}

export interface CatalogRefreshFailureInfo {
  httpStatus?: number | undefined
  retryAfterMs?: number | undefined
}

/**
 * Clamp `catalogRefreshHours`:
 * - `0` (or negative) explicitly disables periodic refresh.
 * - Non-finite / `undefined` defaults to `6` hours.
 * - Positive values are clamped to `[1, 24]` hours.
 */
export function clampCatalogRefreshHours(hours: number | undefined): number {
  if (hours === undefined || !Number.isFinite(hours)) {
    return DEFAULT_CATALOG_REFRESH_HOURS
  }
  if (hours <= 0) return 0
  return Math.min(MAX_CATALOG_REFRESH_HOURS, Math.max(MIN_CATALOG_REFRESH_HOURS, Math.round(hours)))
}

/**
 * Convert `catalogRefreshHours` to milliseconds, or `undefined` when disabled (`0`).
 */
export function catalogRefreshIntervalMs(hours: number | undefined): number | undefined {
  const clamped = clampCatalogRefreshHours(hours)
  return clamped === 0 ? undefined : clamped * CATALOG_HOUR_MS
}

export function initialCatalogScheduleState(): CatalogScheduleState {
  return { consecutiveFailures: 0 }
}

export function recordCatalogRefreshSuccess(
  _state: CatalogScheduleState,
  nowMs = Date.now(),
): CatalogScheduleState {
  return {
    lastSuccessAtMs: nowMs,
    consecutiveFailures: 0,
  }
}

export function recordCatalogRefreshFailure(
  state: CatalogScheduleState,
  error: CatalogRefreshFailureInfo = {},
  nowMs = Date.now(),
): CatalogScheduleState {
  const consecutiveFailures = state.consecutiveFailures + 1
  let backoffMs: number
  if (error.httpStatus === 429) {
    const expBackoff = Math.min(
      MAX_RATE_LIMIT_BACKOFF_MS,
      DEFAULT_RATE_LIMIT_BACKOFF_MS * Math.pow(2, Math.min(consecutiveFailures - 1, 5)),
    )
    backoffMs =
      error.retryAfterMs !== undefined &&
      Number.isFinite(error.retryAfterMs) &&
      error.retryAfterMs > 0
        ? Math.min(MAX_RATE_LIMIT_BACKOFF_MS, Math.max(expBackoff, error.retryAfterMs))
        : expBackoff
  } else {
    backoffMs = Math.min(
      CATALOG_HOUR_MS,
      TRANSIENT_ERROR_RETRY_MS * Math.pow(2, Math.min(consecutiveFailures - 1, 3)),
    )
  }

  return {
    ...(state.lastSuccessAtMs === undefined ? {} : { lastSuccessAtMs: state.lastSuccessAtMs }),
    pausedUntilMs: nowMs + backoffMs,
    consecutiveFailures,
  }
}

/**
 * Compute milliseconds until the next scheduled catalog refresh, or `undefined`
 * when periodic refresh is disabled (`intervalHours <= 0`).
 */
export function nextCatalogRefreshDelayMs(
  state: CatalogScheduleState,
  intervalHours: number | undefined,
  nowMs = Date.now(),
): number | undefined {
  const intervalMs = catalogRefreshIntervalMs(intervalHours)
  if (intervalMs === undefined) return undefined

  let nextAtMs =
    state.lastSuccessAtMs !== undefined ? state.lastSuccessAtMs + intervalMs : nowMs + intervalMs

  if (state.pausedUntilMs !== undefined && state.pausedUntilMs > nextAtMs) {
    nextAtMs = state.pausedUntilMs
  }

  return Math.max(0, nextAtMs - nowMs)
}
