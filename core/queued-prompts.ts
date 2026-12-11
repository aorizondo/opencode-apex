/**
 * Prompts the person sends while the agent works (advisor only).
 *
 * OpenCode 2.4.5 admits a prompt to the session inbox at once, but the model only sees it at the next step
 * boundary, so `session.context` does not show it yet. The `prompt` hook runs at enqueue, before admission:
 * `Session.prompt` calls `SessionPrompt.prepare` (which triggers the hook) and then `admission.admit`
 * (packages/core/src/session/session.ts:184-191; inbox row at inbox.ts:349-363). So we buffer the person's
 * prompt here, and buildConversationContext shows it as the newest line marked "(queued)" until it appears
 * in `session.context`.
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { isApexOriginPrompt, parseSecretCaptures, replaceValueForms, rewriteText } from "./cred-capture.js"

/** How long a queued prompt stays in the buffer if it never shows in the context. */
export const QUEUED_TTL_MS = 10 * 60_000

interface QueuedPrompt {
  /** The message ID the hook provides; absent on hosts that do not provide one. */
  readonly messageID?: string
  /** The text after secret scrubbing (`name=[secret:name]`, never the value). */
  readonly text: string
  readonly at: number
}

/** Per root session: the newest prompts, at most `queuedLimit` of them. */
const buffers = new Map<string, QueuedPrompt[]>()
/** Set by `registerQueuedPrompts` from `advisor.conversationMessages`. */
let queuedLimit = 4

/**
 * Removes secret values before anything is buffered. A raw `name=[secret:value]` becomes `name=[secret:name]`
 * (same engine as the cred capture hook). Throws on a malformed marker: the caller drops the prompt.
 */
export function scrubQueuedText(text: string): string {
  const captures = parseSecretCaptures(text)
  return replaceValueForms(rewriteText(text, captures), captures).trim()
}

function pruneExpired(now: number): void {
  for (const [sessionID, list] of buffers) {
    const kept = list.filter((entry) => now - entry.at <= QUEUED_TTL_MS)
    if (kept.length > 0) buffers.set(sessionID, kept)
    else buffers.delete(sessionID)
  }
}

/**
 * Buffers a prompt the person sent while the agent works. Apex-origin prompts (apex notes, sayHidden texts,
 * automations; `isApexOriginPrompt`) and empty texts are ignored. Never throws: a failure only drops the prompt.
 */
export function noteQueuedPrompt(
  event: { sessionID?: unknown; messageID?: unknown; prompt?: { text?: unknown }; metadata?: Record<string, unknown> },
  now: number = Date.now(),
): void {
  try {
    if (typeof event.sessionID !== "string" || !event.sessionID) return
    if (isApexOriginPrompt(event)) return
    const raw = typeof event.prompt?.text === "string" ? event.prompt.text : ""
    if (!raw.trim()) return
    const text = scrubQueuedText(raw)
    if (!text) return
    pruneExpired(now)
    const messageID = typeof event.messageID === "string" ? event.messageID : undefined
    const current = buffers.get(event.sessionID) ?? []
    // The hook can fire twice for one message: a messageID that is already buffered is not buffered again.
    if (messageID !== undefined && current.some((entry) => entry.messageID === messageID)) return
    const list = [...current, { messageID, text, at: now }]
    while (list.length > queuedLimit) list.shift()
    buffers.set(event.sessionID, list)
  } catch {
    // Best-effort: a prompt that cannot be buffered is not shown to the advisor; the prompt itself goes on.
  }
}

/**
 * The queued texts of a root that the context does not show yet, oldest first, at most `max` (the newest).
 * An entry leaves the buffer once its message appears in `session.context`: when either its message ID (if the
 * hook gave one) or its text is in the context. Expired entries are dropped too.
 */
export function takePendingQueued(
  rootID: string,
  context: { readonly ids: ReadonlySet<string>; readonly texts: ReadonlySet<string>; readonly hasIDs: boolean },
  max: number,
  now: number = Date.now(),
): string[] {
  const list = buffers.get(rootID) ?? []
  const kept = list.filter((entry) => {
    if (now - entry.at > QUEUED_TTL_MS) return false
    if (entry.messageID !== undefined && context.hasIDs && context.ids.has(entry.messageID)) return false
    return !context.texts.has(entry.text)
  })
  if (kept.length > 0) buffers.set(rootID, kept)
  else buffers.delete(rootID)
  return kept.slice(-max).map((entry) => entry.text)
}

/** Buffers the person's mid-turn prompts for the advisor. Registered only with the advisor's conversation context. */
export function registerQueuedPrompts(ctx: Plugin.Context, maxMessages: number): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    queuedLimit = Math.max(1, maxMessages)
    yield* ctx.session.hook("prompt", (event: unknown) => Effect.sync(() => noteQueuedPrompt(event as never)))
  })
}

/** Test helper: empties every buffer and sets the limit. */
export function resetQueuedPrompts(limit: number = 4): void {
  buffers.clear()
  queuedLimit = limit
}
