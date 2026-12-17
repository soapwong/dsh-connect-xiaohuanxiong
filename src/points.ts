/**
 * Read-only SenseTime Xiaohuanxiong points balance, bills, and session points queries.
 *
 * Strictly read-only: never automates `/api/web/points/v2/daily-claim` (which
 * is gated by a human CAPTCHA).
 */

import { buildClientMetadataHeaders, XIAOHUANXIONG_DEFAULT_ORIGIN, type FetchLike } from './auth.ts'
import type { XiaohuanxiongBillItem, XiaohuanxiongPointsBalance } from './status-paths.ts'
import { redactSecrets, type XiaohuanxiongCredential } from './store.ts'

export interface PointsFetchOptions {
  origin?: string | undefined
  fetcher?: FetchLike | undefined
  timeoutMs?: number | undefined
  signal?: AbortSignal | undefined
}

function asFiniteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function buildPointsHeaders(cred: XiaohuanxiongCredential): Record<string, string> {
  return {
    Authorization: `Bearer ${cred.accessToken}`,
    Accept: 'application/json',
    ...buildClientMetadataHeaders(cred.officeIdentity),
  }
}

function resolveOrigin(origin?: string): string {
  const trimmed = origin?.trim()
  return trimmed ? trimmed.replace(/\/+$/u, '') : XIAOHUANXIONG_DEFAULT_ORIGIN
}

export async function fetchPointsBalance(
  cred: XiaohuanxiongCredential,
  options: PointsFetchOptions = {},
): Promise<XiaohuanxiongPointsBalance> {
  const fetcher = options.fetcher ?? globalThis.fetch
  const origin = resolveOrigin(options.origin)
  const res = await fetcher(`${origin}/api/web/points/v1/balance`, {
    method: 'GET',
    headers: buildPointsHeaders(cred),
    signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 8_000),
  })
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`points balance HTTP ${res.status}: ${redactSecrets(text).slice(0, 200)}`)
  }
  const parsed = JSON.parse(text) as Record<string, unknown>
  if (typeof parsed['code'] === 'number' && parsed['code'] !== 0) {
    throw new Error(
      `points balance error ${parsed['code']}: ${redactSecrets(parsed['message'] ?? '')}`,
    )
  }
  const data =
    typeof parsed['data'] === 'object' && parsed['data'] !== null
      ? (parsed['data'] as Record<string, unknown>)
      : {}
  return {
    availablePoints: asFiniteNumber(data['available_points']),
    dailyPoints: asFiniteNumber(data['daily_points']),
    monthlyPoints: asFiniteNumber(data['monthly_points']),
    rewardPoints: asFiniteNumber(data['reward_points']),
    topupPoints: asFiniteNumber(data['topup_points']),
    enterpriseTopupPoints: asFiniteNumber(data['enterprise_topup_points']),
    totalChargeablePoints: asFiniteNumber(
      data['total_chargeable_points'],
      asFiniteNumber(data['available_points']),
    ),
    enterpriseReserved: data['enterprise_reserved'] === true,
    topupFrozen: data['topup_frozen'] === true,
    fetchedAtMs: Date.now(),
  }
}

export async function fetchPointsBills(
  cred: XiaohuanxiongCredential,
  params: { limit?: number; type?: string } = {},
  options: PointsFetchOptions = {},
): Promise<XiaohuanxiongBillItem[]> {
  const fetcher = options.fetcher ?? globalThis.fetch
  const origin = resolveOrigin(options.origin)
  const query = new URLSearchParams({
    'paging.limit': String(params.limit ?? 10),
    type: params.type ?? 'all',
  })
  const res = await fetcher(`${origin}/api/web/points/v2/bills?${query.toString()}`, {
    method: 'GET',
    headers: buildPointsHeaders(cred),
    signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 8_000),
  })
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`points bills HTTP ${res.status}: ${redactSecrets(text).slice(0, 200)}`)
  }
  const parsed = JSON.parse(text) as Record<string, unknown>
  if (typeof parsed['code'] === 'number' && parsed['code'] !== 0) {
    throw new Error(
      `points bills error ${parsed['code']}: ${redactSecrets(parsed['message'] ?? '')}`,
    )
  }
  const data =
    typeof parsed['data'] === 'object' && parsed['data'] !== null
      ? (parsed['data'] as Record<string, unknown>)
      : {}
  const items = Array.isArray(data['items']) ? data['items'] : []
  const out: XiaohuanxiongBillItem[] = []
  for (const raw of items) {
    if (typeof raw !== 'object' || raw === null) continue
    const item = raw as Record<string, unknown>
    const billId = typeof item['bill_id'] === 'string' ? item['bill_id'] : ''
    const eventName = typeof item['event_name'] === 'string' ? item['event_name'] : ''
    const points = asFiniteNumber(item['points'], Number.NaN)
    const createdAt = typeof item['created_at'] === 'string' ? item['created_at'] : ''
    if (billId === '' || !Number.isFinite(points)) continue
    out.push({
      billId,
      eventName,
      points,
      createdAt,
      ...(typeof item['subtitle'] === 'string' ? { subtitle: item['subtitle'] } : {}),
      ...(typeof item['biz_type'] === 'string' ? { bizType: item['biz_type'] } : {}),
    })
  }
  return out
}

export async function fetchSessionPointsConsumed(
  cred: XiaohuanxiongCredential,
  sessionId: string,
  options: PointsFetchOptions = {},
): Promise<number | null> {
  if (!sessionId.trim()) return null
  try {
    const fetcher = options.fetcher ?? globalThis.fetch
    const origin = resolveOrigin(options.origin)
    const res = await fetcher(
      `${origin}/api/web/desktop/v1/sessions/${encodeURIComponent(sessionId)}/points-consumed`,
      {
        method: 'GET',
        headers: buildPointsHeaders(cred),
        signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 2_000),
      },
    )
    if (!res.ok) return null
    const parsed = (await res.json()) as Record<string, unknown>
    if (typeof parsed['code'] === 'number' && parsed['code'] !== 0) return null
    const data =
      typeof parsed['data'] === 'object' && parsed['data'] !== null
        ? (parsed['data'] as Record<string, unknown>)
        : undefined
    const total = data?.['total_points_consumed']
    return typeof total === 'number' && Number.isFinite(total) && total >= 0 ? total : null
  } catch {
    return null
  }
}
