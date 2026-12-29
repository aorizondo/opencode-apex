/** The hidden agent of the call's butler (core/voice-call-butler.ts): a prompt and no tools at all. */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { registerHiddenSpec } from "./hidden-agent.js"
import { BUTLER_AGENT_ID, butlerPrompt } from "./voice/butler.js"

const NOTHING = [{ action: "*", resource: "*", effect: "deny" as const }]

export function ensureCallAgent(ctx: Plugin.Context): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    yield* ctx.agent.transform((editor) => {
      editor.update(BUTLER_AGENT_ID, (agent) => {
        agent.name = BUTLER_AGENT_ID as never
        agent.description = "apex voice call: decides what to do with what the person says"
        agent.mode = "subagent"
        agent.hidden = true
        agent.system = butlerPrompt()
        agent.permissions = NOTHING as never
      })
    })
    registerHiddenSpec({ agentID: BUTLER_AGENT_ID, allow: [], rules: () => NOTHING, recordPrompt: () => undefined })
  })
}
