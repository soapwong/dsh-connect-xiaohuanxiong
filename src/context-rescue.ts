/**
 * Incremental context-overflow rescue using duck-typed host compaction services.
 */

export interface RescueSurfaceNode {
  readonly seq: number
  readonly tokens: number
}

export interface RescueMeasurement {
  readonly totalTokens: number
  readonly nodes: readonly RescueSurfaceNode[]
}

export interface RescueSession {
  readonly id?: unknown
}

export interface RescueAgent {
  readonly session: RescueSession
}

export interface RescueTokenMeter {
  measure(session: RescueSession): RescueMeasurement
}

export interface RescueCompaction {
  compactRegion(
    start: number,
    end: number,
    agent: RescueAgent,
    signal?: AbortSignal,
  ): Promise<unknown>
}

export interface RescueAgents {
  get(id: string): RescueAgent | undefined
}

export interface ContextRescueDeps {
  readonly meter: RescueTokenMeter | undefined
  readonly compaction: RescueCompaction | undefined
  readonly agents: RescueAgents | undefined
  readonly log?: (message: string, error?: unknown) => void
}

export type RescueCause = 'window' | 'body-bytes'

export interface ContextRescue {
  rescue(sessionId: string, window: number, cause?: RescueCause): Promise<boolean>
}

const CHUNK_FRACTION = 0.35
const TARGET_FRACTION = 0.6
const BODY_OVERSIZE_TARGET_FRACTION = 0.55

export function createContextRescue(deps: ContextRescueDeps): ContextRescue {
  return {
    async rescue(sessionId: string, window: number, cause: RescueCause = 'window'): Promise<boolean> {
      if (!deps.meter || !deps.compaction || !deps.agents) return false
      const agent = deps.agents.get(sessionId)
      if (!agent) return false

      let measurement = deps.meter.measure(agent.session)
      if (measurement.nodes.length < 2) return false

      const targetTokens =
        cause === 'body-bytes'
          ? Math.floor(measurement.totalTokens * BODY_OVERSIZE_TARGET_FRACTION)
          : Math.floor(window * TARGET_FRACTION)

      if (measurement.totalTokens <= targetTokens) return false

      let foldedAny = false
      for (let round = 0; round < 6; round++) {
        measurement = deps.meter.measure(agent.session)
        if (measurement.totalTokens <= targetTokens || measurement.nodes.length < 2) break

        const chunkBudget = Math.max(1, Math.floor((window > 0 ? window : measurement.totalTokens) * CHUNK_FRACTION))
        const start = measurement.nodes[0]!.seq
        let acc = 0
        let end = start
        for (let i = 0; i < measurement.nodes.length - 1; i++) {
          const node = measurement.nodes[i]!
          acc += node.tokens
          end = node.seq
          if (acc >= chunkBudget) break
        }
        if (end <= start) break

        try {
          await deps.compaction.compactRegion(start, end, agent)
          foldedAny = true
        } catch (err: unknown) {
          deps.log?.('context rescue compactRegion failed', err)
          break
        }
      }

      return foldedAny
    },
  }
}
