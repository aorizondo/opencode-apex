/**
 * Pure part of the workbench panel (gui/wb-panel.ts): what a `workbench.status` read says. No `@opencode/ui`, no host:
 * Desktop loads gui/ as-is (gui/README.md). Test: test/wb-panel-model.test.ts.
 */

export type SwitchRead = { kind: "on" } | { kind: "off" } | { kind: "failed" }

/**
 * Only an explicit `enabled: true` or `enabled: false` answers the switch. Anything else (no output, a failed call, a
 * reply without the field) is a failed read: it must not turn the panel off.
 */
export function switchReadOf(out: unknown): SwitchRead {
  if (typeof out !== "object" || out === null || Array.isArray(out)) return { kind: "failed" }
  const enabled = (out as Record<string, unknown>).enabled
  if (enabled === true) return { kind: "on" }
  if (enabled === false) return { kind: "off" }
  return { kind: "failed" }
}

/** Failed switch reads in a row before the panel stops retrying (plan-panel's cap); a route change starts over. */
export const SWITCH_RETRY_MAX = 5

/** Seconds before retry number `tries` (1, 2, 4, 8, then 15), the same backoff as gui/plan-panel.ts. */
export function switchRetrySeconds(tries: number): number {
  return Math.min(15, 2 ** Math.max(0, tries - 1))
}
