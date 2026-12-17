/**
 * Shared narrow interface for DSH's `configForms.get(ns)` scope.
 *
 * Supports both live snapshot reading/subscription (for composer gates and
 * reactive settings) and writing fields (`set` / `save`).
 */

import { unwrapVolatileDeep } from '../status-paths.ts'

export interface SettingsScopeLike {
  getSnapshot?: () => { value?: unknown; writable?: boolean }
  subscribe?: (listener: () => void) => () => void
  set?: (key: string, value: unknown) => Promise<unknown> | unknown
  save?: (patch: Record<string, unknown>) => Promise<unknown> | unknown
}

export function readScopeObject(scope: SettingsScopeLike | undefined): Record<string, unknown> {
  if (scope === undefined || typeof scope.getSnapshot !== 'function') return {}
  try {
    const snap = scope.getSnapshot()
    const raw = unwrapVolatileDeep(snap?.value)
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
      return raw as Record<string, unknown>
    }
  } catch {
    // Unbound or stale scope snapshot
  }
  return {}
}

export function isScopeWritable(scope: SettingsScopeLike | undefined): boolean {
  if (scope === undefined) return false
  if (typeof scope.getSnapshot === 'function') {
    try {
      const snap = scope.getSnapshot()
      if (snap?.writable === false) return false
    } catch {
      // Fall through to method check
    }
  }
  return typeof scope.set === 'function' || typeof scope.save === 'function'
}

export async function writeSettingField(
  scope: SettingsScopeLike | undefined,
  key: string,
  value: unknown,
): Promise<boolean> {
  if (scope === undefined) return false
  try {
    if (typeof scope.set === 'function') {
      await scope.set(key, value)
      return true
    }
    if (typeof scope.save === 'function') {
      await scope.save({ [key]: value })
      return true
    }
  } catch {
    return false
  }
  return false
}
