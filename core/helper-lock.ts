import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { homedir } from "node:os"
import { ADVISOR_AGENT_ID } from "./advisor-agent.js"
import { LIBRARIAN_AGENT_ID } from "./learn-librarian.js"
import { decide, ruleLabel, type GuardConfigShape, type GuardEffect } from "./guard.js"

interface LockEvent {
  readonly agent?: string
  readonly action: string
  readonly resources: readonly string[]
  effect: GuardEffect
  message?: string
}

/**
 * The built-in lock of the two hidden agents, for when the guard is NOT enforcing (`modules.guard: false`, or
 * `guard.mode: "report"`, which records and touches nothing).
 *
 * WHY. OpenCode appends the person's global rules to every agent AFTER the plugin's own (config/plugin/agent.ts:70-71) and
 * evaluates with findLast (permission/policy.ts, matchLast), so a global `shell: allow` beats the `deny *` that
 * advisorPermissions/librarianPermissions put first; the hook then receives `effect: "allow"` (permission.ts, evaluateInput:
 * the hook is triggered with the rules' effect, allow included). With the guard enforcing, its built-in `deny` lowers that
 * (decide, origin "default"). Without it nothing did: the advisor or librarian would have run with the person's whole
 * permission set. This hook applies the same built-in rules and the person's own `guard.agents` for those two agents, and
 * only ever lowers to `deny`.
 */
export function registerHelperLock(ctx: Plugin.Context, config: GuardConfigShape): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const projectDir = ctx.location?.directory ?? process.cwd()
    const home = homedir()
    const locked: GuardConfigShape = {
      mode: "enforce",
      fallback: "keep",
      keep: 1,
      agents: Object.fromEntries([ADVISOR_AGENT_ID, LIBRARIAN_AGENT_ID].map((agent) => [agent, config.agents[agent] ?? []])),
    }
    yield* Effect.logInfo(`[apex.guard] guard not enforcing: advisor and librarian locked by their built-in rules`)
    yield* ctx.permission.hook("evaluate", (event) =>
      Effect.sync(() => {
        try {
          const e = event as unknown as LockEvent
          if (e.effect === "deny" || (e.agent !== ADVISOR_AGENT_ID && e.agent !== LIBRARIAN_AGENT_ID)) return
          const verdict = decide(locked, { agent: e.agent, action: e.action, resources: e.resources, incoming: e.effect, opaque: false }, { projectDir, home })
          if (verdict.effect !== "deny") return
          e.effect = "deny"
          e.message = `⛔ apex.guard: ${verdict.reason ?? "forbidden by apex meta-permissions"}${verdict.rule ? ` [${ruleLabel(verdict.rule)}]` : ""}`
        } catch (error) {
          console.error(`[apex.guard] helper lock failed, left as it was: ${String(error)}`)
        }
      }),
    )
  })
}

