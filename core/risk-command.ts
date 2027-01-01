/** `/apex-risk [class]`: what the risk classes saw, for the person only (sayHidden): no model call and no tool schema. */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { commandArgument } from "./command-args.js"
import { sayHidden } from "./hidden-messages.js"
import { commandText, speaking } from "./language.js"
import { riskReport } from "./risk-report.js"
import type { RiskModes } from "./risk-classes.js"

export function registerRiskCommand(ctx: Plugin.Context, modes: RiskModes): Effect.Effect<void, never, Scope.Scope> {
  return ctx.command.transform((editor) => {
    editor.add({
      name: "apex-risk",
      description: commandText(ctx, "apex-risk"),
      execute: (input) =>
        Effect.promise(async () => {
          try {
            const { sessionID, prompt } = input as { sessionID?: unknown; prompt?: unknown }
            const id = String(sessionID ?? "")
            await sayHidden(ctx, id, await speaking(ctx, id, () => riskReport(commandArgument(prompt, "apex-risk"), modes)))
          } catch (error) {
            console.error(`[apex.risk] /apex-risk failed: ${String(error)}`)
          }
        }),
    })
  }) as Effect.Effect<void, never, Scope.Scope>
}
