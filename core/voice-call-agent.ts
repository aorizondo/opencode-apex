/** The hidden agent of the call's brain (core/voice-call-brain.ts): a prompt and no tools at all. */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { registerHiddenSpec } from "./hidden-agent.js"
import { BRAIN_AGENT_ID, brainPrompt } from "./voice/brain.js"

const NOTHING = [{ action: "*", resource: "*", effect: "deny" as const }]

export function ensureCallAgent(ctx: Plugin.Context): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    yield* ctx.agent.transform((editor) => {
      editor.update(BRAIN_AGENT_ID, (agent) => {
        agent.name = BRAIN_AGENT_ID as never
        agent.description = "apex voice call: decides what to do with what the person says"
        agent.mode = "subagent"
        agent.hidden = true
        agent.system = brainPrompt()
        agent.permissions = NOTHING as never
      })
    })
    registerHiddenSpec({ agentID: BRAIN_AGENT_ID, allow: [], rules: () => NOTHING, recordPrompt: () => undefined })
  })
}
