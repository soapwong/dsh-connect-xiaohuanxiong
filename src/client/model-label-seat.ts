/**
 * Hybrid `keyed` / `single` seat planner for `conversation.input.model.label`.
 *
 * Reads the running host's slot declaration via `ctx.slots.spec(key)?.kind`:
 * - `keyed`: registers one seat per owned provider id (`options.key = providerId`)
 *   so co-installed connectors (`dsh-connect-workbuddy`, `qoder`, etc.) never collide.
 * - `single` (or unknown/legacy host): registers one unkeyed seat at
 *   `XIAOHUANXIONG_MODEL_LABEL_PRIORITY` (`-109`) while faithfully preserving
 *   `model.name` and `model.badge` for foreign provider rows.
 * - `list` / `chain`: returns empty list (unsupported contract for this planner).
 */

export type ModelLabelSeatKind = 'single' | 'list' | 'keyed' | 'chain'

export interface ModelLabelSeat {
  name: string
  priority: number
  key?: string
}

export function declaredSlotKind(slots: unknown, key: string): ModelLabelSeatKind | undefined {
  const face = slots as { spec?: (slotKey: string) => { kind?: unknown } | undefined } | undefined
  if (face === undefined || typeof face.spec !== 'function') return undefined
  let spec: { kind?: unknown } | undefined
  try {
    spec = face.spec(key)
  } catch {
    return undefined
  }
  const kind = spec?.kind
  if (kind === 'single' || kind === 'list' || kind === 'keyed' || kind === 'chain') {
    return kind
  }
  return undefined
}

export function modelLabelSeats(params: {
  name: string
  kind: ModelLabelSeatKind | undefined
  providerIds: readonly string[]
  priority: number
}): ModelLabelSeat[] {
  const { name, kind, providerIds, priority } = params
  if (kind === 'list' || kind === 'chain') return []
  if (kind === 'keyed' && providerIds.length > 0) {
    return providerIds.map(id => ({ name, key: id, priority }))
  }
  return [{ name, priority }]
}

/**
 * Claim every planned seat atomically; rolls back already-claimed seats if any
 * registration throws, and returns one combined disposer.
 */
export function registerModelLabelSeats(
  seats: readonly ModelLabelSeat[],
  register: (seat: ModelLabelSeat) => () => void,
): () => void {
  const claimed: Array<() => void> = []
  try {
    for (const seat of seats) {
      claimed.push(register(seat))
    }
  } catch (error: unknown) {
    for (const dispose of [...claimed].reverse()) {
      try {
        dispose()
      } catch {
        // already disposed
      }
    }
    throw error
  }
  return () => {
    for (const dispose of [...claimed].reverse()) {
      try {
        dispose()
      } catch {
        // already disposed
      }
    }
  }
}
