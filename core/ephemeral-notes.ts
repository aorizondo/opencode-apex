/**
 * Ephemeral wake notes (`notes.ephemeral`, default true). When an apex note wakes an idle session
 * (core/notes.ts, `idle` mode or the wake suffix), the agent answers it in its own turn. Once that turn is
 * over, the note and the turn leave the model context: the work it triggered (memory saved) is already
 * persisted, so the context stops growing with apex chatter. The person still sees everything.
 *
 * Non-destructive: the filter runs in the `context` hook and only edits the request copy, like
 * core/hidden-messages.ts. Registered after redact, so redaction covers the full history first.
 *
 * A turn is the note plus the messages after it, up to the next user message. It is left out only if:
 *  - it is not the in-flight turn: a later user message exists, and the note is not the last one;
 *  - it ended: its last message is an assistant text answer with no open tool call (a failed or
 *    interrupted turn with no answer stays, as do turns cut mid-way by a steered person message);
 *  - it did no work outside memory: every tool it called matches `learn.memoryTools`;
 *  - no later message refers to a tool call ID of the turn (then the turn stays, so the reference resolves).
 *
 * Run: bun test/ephemeral-notes.test.ts
 */

import { Effect, type Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { APEX_EPHEMERAL_META, APEX_RECITE_META } from "./apex-prompts.js"
import { isMemoryTool } from "./memory-track.js"

interface Part {
  readonly type?: unknown
  readonly id?: unknown
  readonly name?: unknown
}

interface Msg {
  readonly role?: unknown
  readonly content?: unknown
  readonly metadata?: Record<string, unknown>
}

function partsOf(message: Msg): Part[] {
  if (!Array.isArray(message.content)) return []
  return message.content.filter((part): part is Part => typeof part === "object" && part !== null)
}

function callsOf(message: Msg): Part[] {
  return partsOf(message).filter((part) => part.type === "tool-call")
}

function idsOf(message: Msg): string[] {
  return partsOf(message)
    .filter((part) => (part.type === "tool-call" || part.type === "tool-result") && typeof part.id === "string")
    .map((part) => part.id as string)
}

/** The note apex sent to wake the agent (core/notes.ts marks it with APEX_EPHEMERAL_META). */
export function isEphemeralNote(message: Msg): boolean {
  return message.role === "user" && message.metadata?.[APEX_EPHEMERAL_META] === true
}

/** A person's message: a user message that is not the plan recite block (APEX_RECITE_META, added by plan.ts). */
function isPersonTurn(message: Msg): boolean {
  return message.role === "user" && message.metadata?.[APEX_RECITE_META] !== true
}

/** The turn [start, end) ended with a text answer: a reply after the note, and every tool call has its result. */
function completed(messages: readonly Msg[], start: number, end: number): boolean {
  if (end - 1 === start) return false
  const last = messages[end - 1]!
  if (last.role !== "assistant" || callsOf(last).length > 0) return false
  const results = new Set<string>()
  for (let k = start; k < end; k++) {
    for (const part of partsOf(messages[k]!)) if (part.type === "tool-result" && typeof part.id === "string") results.add(part.id)
  }
  for (let k = start; k < end; k++) {
    for (const call of callsOf(messages[k]!)) if (!results.has(String(call.id))) return false
  }
  return true
}

/** Every tool the turn called is a memory tool (learn.memoryTools globs). */
function memoryOnly(messages: readonly Msg[], start: number, end: number, memoryTools: readonly string[]): boolean {
  for (let k = start; k < end; k++) {
    for (const call of callsOf(messages[k]!)) {
      if (!isMemoryTool(String(call.name), memoryTools)) return false
    }
  }
  return true
}

/** A message after the turn refers to one of its tool call IDs. */
function referencedAfter(messages: readonly Msg[], start: number, end: number): boolean {
  const ids = new Set<string>()
  for (let k = start; k < end; k++) {
    for (const call of callsOf(messages[k]!)) if (typeof call.id === "string") ids.add(call.id)
  }
  if (ids.size === 0) return false
  for (let k = end; k < messages.length; k++) {
    if (idsOf(messages[k]!).some((id) => ids.has(id))) return true
  }
  return false
}

/**
 * Removes, in place, the ephemeral note turns that are over. Only the note and the messages of its own
 * turn are removed: the prefix before the note is untouched (prompt cache), and no other user message is
 * ever removed. Returns how many messages it removed (for the log).
 */
export function dropEphemeralTurns(messages: Msg[], memoryTools: readonly string[]): number {
  const count = messages.length
  const drop = new Set<number>()
  for (let i = 0; i < count; i++) {
    if (!isEphemeralNote(messages[i]!)) continue
    let end = i + 1
    while (end < count && !isPersonTurn(messages[end]!)) end++
    // No later user message: this is the last user message, the in-flight turn. Nothing after it is a note either.
    if (end >= count) break
    if (completed(messages, i, end) && memoryOnly(messages, i, end, memoryTools) && !referencedAfter(messages, i, end)) {
      for (let k = i; k < end; k++) drop.add(k)
    }
    i = end - 1
  }
  if (drop.size === 0) return 0
  let kept = 0
  for (let r = 0; r < count; r++) {
    if (!drop.has(r)) messages[kept++] = messages[r]!
  }
  messages.length = kept
  return drop.size
}

/** Registers the filter on the `context` hook. Inert if no note is marked. */
export function registerEphemeralNotes(
  ctx: Plugin.Context,
  memoryTools: readonly string[],
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    yield* ctx.session.hook("context", (event: { messages: Msg[] }) =>
      // console.* does not reach opencode.log in service mode: use Effect.log*.
      Effect.sync(() => dropEphemeralTurns(event.messages, memoryTools)).pipe(
        Effect.flatMap((removed) =>
          removed > 0
            ? Effect.logInfo(`[apex.notes] ${removed} ephemeral note message(s) left out of context`)
            : Effect.void,
        ),
      ),
    )
    yield* Effect.logInfo("[apex.notes] ephemeral note filter active")
  })
}
