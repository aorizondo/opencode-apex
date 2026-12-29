/**
 * `apex_call_heard` (2.4.42): in a voice call with no butler (mode direct), the session that already works can say that a word of the transcript was
 * mangled ("said" → "meant"). The call remembers the pair and adds the term to its vocabulary. No skill and no extra model call: the
 * session is already answering. The tool exists only while a call runs (a tool transform that reads the call and is reloaded when a call
 * starts or ends), so it costs nothing in a session that is not on a call.
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"

export const HEARD_TOOL = "apex_call_heard"

export interface HeardPort {
  /** A call of mode direct is running. */
  active(): boolean
  /** Hands the pair to the call. False: no call. */
  learn(said: string, meant: string): Promise<boolean>
}

export function registerHeardTool(ctx: Plugin.Context, port: HeardPort): Effect.Effect<() => void, never, Scope.Scope> {
  return Effect.gen(function* () {
    // A host without tool transforms (or a test double): no tool, and the reload does nothing.
    if (typeof ctx.tool?.transform !== "function") return () => undefined
    yield* ctx.tool.transform((editor) => {
      if (!port.active()) return
      editor.add({
        name: HEARD_TOOL,
        description: "On a voice call: the speech-to-text mangled a word. said: what was heard; meant: the term meant (a name, a technical term). Only when sure.",
        input: { type: "object", properties: { said: { type: "string" }, meant: { type: "string" } }, required: ["said", "meant"], additionalProperties: false },
        output: { type: "object", properties: { learned: { type: "boolean" } }, required: ["learned"] },
        execute: (raw: unknown) =>
          Effect.promise(async () => {
            const input = (raw ?? {}) as { said?: unknown; meant?: unknown }
            const learned = typeof input.said === "string" && typeof input.meant === "string" ? await port.learn(input.said, input.meant) : false
            return { output: { learned } }
          }),
      })
    })
    return () => void (typeof ctx.tool.reload === "function" ? Effect.runPromise(ctx.tool.reload()).catch(() => undefined) : undefined)
  })
}
