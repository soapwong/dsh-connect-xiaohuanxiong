import { describe, expect, it } from 'vitest'
import {
  CATALOG_HOUR_MS,
  catalogRefreshIntervalMs,
  clampCatalogRefreshHours,
  DEFAULT_CATALOG_REFRESH_HOURS,
  DEFAULT_RATE_LIMIT_BACKOFF_MS,
  initialCatalogScheduleState,
  MAX_CATALOG_REFRESH_HOURS,
  MAX_RATE_LIMIT_BACKOFF_MS,
  MIN_CATALOG_REFRESH_HOURS,
  nextCatalogRefreshDelayMs,
  recordCatalogRefreshFailure,
  recordCatalogRefreshSuccess,
  TRANSIENT_ERROR_RETRY_MS,
} from '../src/catalog-schedule.ts'

describe('periodic catalog refresh schedule & rate-limit backoff', () => {
  it('clampCatalogRefreshHours defaults to 6h, supports 0 to disable, and clamps positive values to [1, 24]', () => {
    expect(clampCatalogRefreshHours(undefined)).toBe(DEFAULT_CATALOG_REFRESH_HOURS)
    expect(clampCatalogRefreshHours(Number.NaN)).toBe(DEFAULT_CATALOG_REFRESH_HOURS)
    expect(clampCatalogRefreshHours(0)).toBe(0)
    expect(clampCatalogRefreshHours(-5)).toBe(0)
    expect(clampCatalogRefreshHours(0.2)).toBe(MIN_CATALOG_REFRESH_HOURS)
    expect(clampCatalogRefreshHours(1)).toBe(1)
    expect(clampCatalogRefreshHours(6)).toBe(6)
    expect(clampCatalogRefreshHours(24)).toBe(MAX_CATALOG_REFRESH_HOURS)
    expect(clampCatalogRefreshHours(48)).toBe(MAX_CATALOG_REFRESH_HOURS)

    expect(catalogRefreshIntervalMs(0)).toBeUndefined()
    expect(catalogRefreshIntervalMs(6)).toBe(6 * CATALOG_HOUR_MS)
  })

  it('nextCatalogRefreshDelayMs schedules based on lastSuccessAtMs and disables when interval is 0', () => {
    const t0 = 1_700_000_000_000
    const init = initialCatalogScheduleState()

    expect(nextCatalogRefreshDelayMs(init, 0, t0)).toBeUndefined()
    expect(nextCatalogRefreshDelayMs(init, 6, t0)).toBe(6 * CATALOG_HOUR_MS)

    const afterOk = recordCatalogRefreshSuccess(init, t0)
    expect(afterOk).toEqual({ lastSuccessAtMs: t0, consecutiveFailures: 0 })

    // 2 hours elapsed -> 4 hours remaining
    expect(nextCatalogRefreshDelayMs(afterOk, 6, t0 + 2 * CATALOG_HOUR_MS)).toBe(4 * CATALOG_HOUR_MS)
    // Past due -> 0ms
    expect(nextCatalogRefreshDelayMs(afterOk, 6, t0 + 7 * CATALOG_HOUR_MS)).toBe(0)
  })

  it('backs off exponentially on 429 rate limits, honors retryAfterMs, and clears on success', () => {
    const t0 = 1_700_000_000_000
    const staleSuccess = recordCatalogRefreshSuccess(initialCatalogScheduleState(), t0 - 10 * CATALOG_HOUR_MS)

    // First 429: 15m backoff
    const fail1 = recordCatalogRefreshFailure(staleSuccess, { httpStatus: 429 }, t0)
    expect(fail1.consecutiveFailures).toBe(1)
    expect(fail1.pausedUntilMs).toBe(t0 + DEFAULT_RATE_LIMIT_BACKOFF_MS)
    expect(nextCatalogRefreshDelayMs(fail1, 6, t0)).toBe(DEFAULT_RATE_LIMIT_BACKOFF_MS)

    // Second 429: 30m backoff
    const fail2 = recordCatalogRefreshFailure(fail1, { httpStatus: 429 }, t0)
    expect(fail2.consecutiveFailures).toBe(2)
    expect(fail2.pausedUntilMs).toBe(t0 + DEFAULT_RATE_LIMIT_BACKOFF_MS * 2)

    // Respects larger retryAfterMs, capped at MAX_RATE_LIMIT_BACKOFF_MS
    const failRetryAfter = recordCatalogRefreshFailure(
      fail1,
      { httpStatus: 429, retryAfterMs: 2 * CATALOG_HOUR_MS },
      t0,
    )
    expect(failRetryAfter.pausedUntilMs).toBe(t0 + 2 * CATALOG_HOUR_MS)

    const failCapped = recordCatalogRefreshFailure(
      fail1,
      { httpStatus: 429, retryAfterMs: 99 * CATALOG_HOUR_MS },
      t0,
    )
    expect(failCapped.pausedUntilMs).toBe(t0 + MAX_RATE_LIMIT_BACKOFF_MS)

    // Non-429 transient error uses shorter backoff
    const transient = recordCatalogRefreshFailure(staleSuccess, { httpStatus: 503 }, t0)
    expect(transient.pausedUntilMs).toBe(t0 + TRANSIENT_ERROR_RETRY_MS)

    // Success clears backoff and resets consecutiveFailures
    const recovered = recordCatalogRefreshSuccess(fail2, t0 + 60_000)
    expect(recovered.consecutiveFailures).toBe(0)
    expect(recovered.pausedUntilMs).toBeUndefined()
    expect(nextCatalogRefreshDelayMs(recovered, 6, t0 + 60_000)).toBe(6 * CATALOG_HOUR_MS)
  })
})
