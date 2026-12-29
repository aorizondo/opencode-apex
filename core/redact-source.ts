/**
 * Redaction at the source (2.4.14, `redact.source.enabled`, opt-in): secrets are cleaned BEFORE they are stored, so the
 * saved history already has `[SECRET:…]` markers instead of the value. The `context` hook (redact.ts) stays as the last
 * line of defence for everything that reaches the model, and this module only adds to it.
 *
 * What OpenCode's plugin API lets a plugin change before storage (read in packages/core/src, v2.6.6 to 2.6.7):
 *
 *  - tool results: YES. `execute.after` runs before the result is saved (tool.ts `complete`), and what the hook leaves in
 *    `event.result` (output, content, metadata) or `event.error` is what is stored. OpenCode's own env-secret tool
 *    scrubbed results the same way (2.6.x; 2.7.0 removed env secrets). Done here for text content, `output` and `metadata`.
 *  - the person's messages: YES, for text. `session.hook("prompt")` runs in SessionPrompt.prepare, before the item is
 *    admitted; `event.prompt.text` is what is stored. Attachments (files, agents, skills) are not touched.
 *  - synthetic messages: PARTLY. `session.synthetic()` (the API, the shell notices, subagent reports, wake notes) goes
 *    straight to the inbox with no hook at all, so what other callers store cannot be cleaned: those stay on the
 *    `context` hook (cleaned when sent, kept in the clear in the saved history). The one hook that records synthetic
 *    messages is `experimental.step`, whose `messages` are saved as history; this module cleans the ones already in the
 *    list when apex's hook runs (hooks run in registration order, so a plugin registered later adds its messages after).
 *
 * Tool INPUT is not touched: `execute.before` keeps restoring markers (redact.ts registerRestore) exactly as before, and
 * the engine applies the same path rules (2.4.3: a name-like whole path segment is left readable), so a path in a
 * result is as intact as it was in the context. A Code Mode script that reads a result sees markers, not values, and
 * can pass a marker to another tool call, where it is restored.
 *
 * Only in `strict` mode: `warn` never changes text.
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import { Tool, type Plugin } from "@opencode/plugin/effect"
import type { RedactEngine } from "./redact.js"
import { isolate } from "./compat.js"

type Content = Tool.Result["content"]

function redactContent(engine: RedactEngine, content: Content): Content {
  if (typeof content === "string") return engine.redactText(content, "source:result")
  if (content === undefined) return undefined
  let changed = false
  const next = content.map((item) => {
    if (item.type !== "text") return item
    const text = engine.redactText(item.text, "source:result")
    if (text === item.text) return item
    changed = true
    return { ...item, text }
  })
  return changed ? next : content
}

export function registerRedactSource(ctx: Plugin.Context, engine: RedactEngine): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    yield* isolate("redact.source results", ctx.tool.hook("execute.after", (event) =>
      Effect.sync(() => {
        if (event.status === "error") {
          const message = engine.redactText(event.error.message, "source:error")
          const metadata = event.error.metadata === undefined ? undefined : (engine.redactValue(event.error.metadata, "source:error") as Record<string, unknown>)
          if (message !== event.error.message || metadata !== event.error.metadata) {
            // The cause is dropped on purpose: a defect's message or stack can hold the raw value.
            event.error = new Tool.Error({ message, ...(metadata === undefined ? {} : { metadata }) })
          }
          return
        }
        const content = redactContent(engine, event.result.content)
        const output = event.result.output === undefined ? undefined : engine.redactValue(event.result.output, "source:result")
        const metadata = event.result.metadata === undefined ? undefined : (engine.redactValue(event.result.metadata, "source:result") as Tool.Metadata)
        if (content !== event.result.content || output !== event.result.output || metadata !== event.result.metadata) {
          event.result = {
            ...(output === undefined ? {} : { output }),
            content,
            ...(metadata === undefined ? {} : { metadata }),
          } as typeof event.result
        }
      }),
    ))

    yield* isolate("redact.source prompts", ctx.session.hook("prompt", (event) =>
      Effect.sync(() => {
        const text = event.prompt.text
        if (typeof text !== "string" || text === "") return
        event.prompt.text = engine.redactText(text, "source:prompt")
      }),
    ))

    // Messages a plugin records in history before a step. Only those already in the list when this hook runs.
    yield* isolate("redact.source steps", ctx.session.hook("experimental.step", (event) =>
      Effect.sync(() => {
        for (const message of event.messages) {
          message.text = engine.redactText(message.text, "source:step")
          if (message.description !== undefined) message.description = engine.redactText(message.description, "source:step")
        }
      }),
    ))
  })
}
