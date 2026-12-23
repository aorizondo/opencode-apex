/**
 * What every apex module may ask about fan-out children (2.4.13): process-wide, like core/registry.ts, so a plugin instance for
 * another directory and the plan tracking see the same answer, and a hot reload of the plugin keeps it.
 *
 * A fan-out child is a child session that apex_agent or apex_worker started (core/fanout.ts). It reports to its script, not to
 * the orchestrator's inbox, so the modules that wait for a native subagent's report must not wait for it.
 */

const CELL = Symbol.for("apex.fanout.registry.v1")

interface Cell {
  /** Child session IDs (agents and workers) started in this process. */
  children: Set<string>
  /** Children whose answer reached the script: they finished their job even if the run was cut short afterwards. */
  answered: Set<string>
}

function cell(): Cell {
  const bag = globalThis as Record<symbol, Cell | undefined>
  bag[CELL] ??= { children: new Set(), answered: new Set() }
  return bag[CELL]!
}

/** A long-lived server starts many children: the oldest are forgotten past this many (a Set keeps insertion order). */
const MAX_KNOWN = 2000

export function markFanoutChild(sessionID: string): void {
  const children = cell().children
  children.add(sessionID)
  for (const old of children) {
    if (children.size <= MAX_KNOWN) break
    children.delete(old)
    cell().answered.delete(old)
  }
}
export const isFanoutChild = (sessionID: string): boolean => cell().children.has(sessionID)
export const markFanoutAnswered = (sessionID: string): void => void cell().answered.add(sessionID)
export const wasFanoutAnswered = (sessionID: string): boolean => cell().answered.has(sessionID)

/** The metadata key a fan-out child carries (durable: the stuck watcher reads it from the session list, even after a restart). */
export const FANOUT_METADATA_KEY = "apexFanout"
