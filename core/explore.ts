/**
 * Low-risk exploration (METRICS.md §7, F4). Off by default (`swarm.explore.enabled`). For a linked
 * child of a `low` risk step, a draw sends a small share of attempts to the next candidate of its
 * role and records the `propensity` of that assignment, so inverse-weighting stays possible.
 * Everything else is descriptive: the panel shows exploration in its own rows.
 *
 * `decideExplore` is pure (the draw is injected). The link hook is how plan.ts (which links the
 * child) reaches swarm.ts (which knows the candidates): swarm.register sets it, plan.ts runs it.
 */

import type { AttemptRef } from "./metrics-attempts.js"

export interface ExploreConfig {
  /** Off unless the person turns it on. */
  readonly enabled?: boolean
  /** Share of eligible attempts sent to an alternative candidate (0..1). */
  readonly rate?: number
}

export interface ExploreDecision {
  explored: boolean
  /** Model to assign: the next candidate of the role when explored, else the requested one. */
  model?: string
  /** Probability of this assignment under the draw: `rate` when explored, else 1 − `rate`. */
  propensity: number
}

/**
 * One draw in [0, 1). Explored when `roll < rate`: the child gets the next candidate after the
 * requested one (cyclic, in the role's order). Undefined when not eligible: rate 0, risk not `low`,
 * or fewer than two distinct candidates.
 */
export function decideExplore(input: {
  rate: number
  roll: number
  risk?: string
  requested?: string
  candidates: readonly string[]
}): ExploreDecision | undefined {
  if (!(input.rate > 0) || input.risk !== "low") return undefined
  const candidates = [...new Set(input.candidates)]
  if (candidates.length < 2) return undefined
  if (input.roll < input.rate) {
    const at = input.requested ? candidates.indexOf(input.requested) : -1
    const next = candidates[(at + 1) % candidates.length]!
    return { explored: true, model: next, propensity: input.rate }
  }
  return { explored: false, ...(input.requested ? { model: input.requested } : {}), propensity: 1 - input.rate }
}

/** Link hook: runs after a child is linked to its attempt. Set by swarm.ts when exploration is on. */
export interface LinkInfo {
  ref: AttemptRef
  childSessionID: string
  /** The model the child started with (`provider/model#variant`). */
  requested?: string
}
export type LinkHook = (link: LinkInfo) => Promise<void>

const HOOK = Symbol.for("apex.metrics.link-hook.v1")

/** Sets (or clears, with no argument) the link hook. One per process, survives hot reloads. */
export function setLinkHook(hook?: LinkHook): void {
  ;(globalThis as Record<symbol, LinkHook | undefined>)[HOOK] = hook
}

/** Runs the hook; a failure is logged and the delegation goes on. */
export async function runLinkHook(link: LinkInfo): Promise<void> {
  const hook = (globalThis as Record<symbol, LinkHook | undefined>)[HOOK]
  if (!hook) return
  try {
    await hook(link)
  } catch (error) {
    console.error(`[apex.metrics] link hook failed, ignored: ${String(error)}`)
  }
}
