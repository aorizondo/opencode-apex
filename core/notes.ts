/**
 * apex notes dispatcher for the agent. Three modes, per note:
 *
 *  - `now`: wakes the agent right away (`synthetic` with `resume: true`). Used by the pre-compaction
 *    dump (idle-compact.ts), which must finish before compaction continues.
 *  - `next-turn`: no wake. The note waits in the queue and enters with the person's next message
 *    (`prompt` hook), without `resume`, so it stays in the history. Per session and kind, the last one wins.
 *  - `idle`: no wake while the session works. When it goes idle (`experimental.idle` hook), waits
 *    `IDLE_DEBOUNCE_MS` and sends ONE wake with all queued notes. If the person writes first, no wake:
 *    the notes move to `next-turn`. An `idle` note queued while the session works does not arm the
 *    timer: it waits for the next `experimental.idle`.
 *
 * State lives on globalThis (`Symbol.for`): several plugin instances in one process share queues and
 * timers. Each queue is emptied synchronously before any `await`, so a note is delivered once even if
 * two instances try to send it.
 *
 * Run: bun test/notes.test.ts
 */

import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { pluginLog } from "./plugin-log.js"
import { noteFor } from "./silent-sentinel.js"
import { quietWindow } from "./memory-track.js"
import { noteForWake, shadow, stripKnownSuffixes, WAKE_SUFFIX, type SessionClock } from "./shadow.js"
import { APEX_DELIVERED_META, APEX_EPHEMERAL_META } from "./apex-prompts.js"
import { HIDDEN_FLAG } from "./hidden-messages.js"

export type NoteMode = "now" | "next-turn" | "idle"

export interface NoteRequest {
  /** Note kind («memory», «hint», «parallel»…). The queue keeps only the last note per kind. */
  readonly kind: string
  /** Text without the shadow suffix (known suffixes are stripped anyway). */
  readonly text: string
  readonly mode: NoteMode
  /** `now` only: the session clock to pick the suffix (noteForWake). Without it, the general one (shadow). */
  readonly clock?: SessionClock
  /** Description of the synthetic message. Defaults to `apex · <kind>`. */
  readonly description?: string
}

/** Wait after the session goes idle before sending the `idle` wake. */
export const IDLE_DEBOUNCE_MS = 5_000

/** Note kinds whose idle wake may leave the context once done (memory and hint work, no visible answer). */
const EPHEMERAL_KINDS = new Set(["memory", "hint"])

interface Note {
  readonly text: string
  readonly description: string
}

interface Pending {
  ctx: Plugin.Context
  notes: Map<string, Note>
  timer?: unknown
}

interface Cell {
  next: Map<string, Pending>
  idle: Map<string, Pending>
  /** Sessions the `experimental.idle` hook left idle and that have not received a message yet, with the time they went idle. */
  idleSessions: Map<string, number>
}

const CELL = Symbol.for("apex.notes.v1")

/** An idle session older than this is forgotten: its next `idle` note waits for the person's next message. */
export const IDLE_SESSION_TTL_MS = 24 * 60 * 60 * 1000

function cell(): Cell {
  const bag = globalThis as Record<symbol, Cell | undefined>
  bag[CELL] ??= { next: new Map(), idle: new Map(), idleSessions: new Map() }
  return bag[CELL]!
}

/** Stores a note in a queue: per kind, the last one wins. Refreshes the ctx to the latest one. */
function put(map: Map<string, Pending>, ctx: Plugin.Context, sessionID: string, kind: string, note: Note): void {
  const entry = map.get(sessionID) ?? { ctx, notes: new Map<string, Note>() }
  entry.ctx = ctx
  entry.notes.set(kind, note)
  map.set(sessionID, entry)
}

function noteOf(req: NoteRequest): Note {
  return { text: stripKnownSuffixes(req.text).trim(), description: req.description ?? `apex · ${req.kind}` }
}

/** Text of several notes: one line per kind. A single note as is (no header). */
function batchText(notes: ReadonlyMap<string, Note>): string {
  const entries = [...notes.entries()]
  if (entries.length === 1) return entries[0]![1].text
  return `[apex] notes:\n${entries.map(([kind, note]) => `- ${kind}: ${note.text}`).join("\n")}`
}

/** Description of the message that joins the notes: the note's own if there is only one. */
function batchDescription(notes: ReadonlyMap<string, Note>): string {
  if (notes.size === 1) return [...notes.values()][0]!.description
  return "apex · notes"
}

function clearTimer(entry: Pending): void {
  if (entry.timer !== undefined) clearTimeout(entry.timer as ReturnType<typeof setTimeout>)
  entry.timer = undefined
}

/**
 * Admits a synthetic message into the session: with `resume` it wakes the agent. `ephemeral` marks a
 * wake note whose turn leaves the model context once done (APEX_EPHEMERAL_META, core/ephemeral-notes.ts).
 */
async function admit(
  ctx: Plugin.Context,
  sessionID: string,
  body: string,
  description: string,
  resume: boolean,
  ephemeral = false,
): Promise<void> {
  quietWindow(sessionID, Date.now())
  const text = await noteFor(ctx, sessionID, body)
  const metadata = ephemeral ? { [APEX_EPHEMERAL_META]: true } : undefined
  await Effect.runPromise(ctx.session.synthetic({ sessionID: sessionID as never, text, description, resume, metadata } as never))
}

/** Sends a note according to its mode. `now` resolves once admitted; `next-turn` and `idle` only queue it. */
export async function sendNote(ctx: Plugin.Context, sessionID: string, req: NoteRequest): Promise<void> {
  const c = cell()
  if (req.mode === "now") {
    const body = req.clock ? noteForWake(req.text, req.clock) : shadow(req.text)
    // Only the wake form (idle session) is ephemeral; a note sent mid-task keeps its turn in the context.
    return admit(ctx, sessionID, body, req.description ?? `apex · ${req.kind}`, true, body.endsWith(WAKE_SUFFIX))
  }
  if (req.mode === "next-turn") {
    put(c.next, ctx, sessionID, req.kind, noteOf(req))
    return
  }
  put(c.idle, ctx, sessionID, req.kind, noteOf(req))
  // Session still working: do not arm. The note waits for the next `experimental.idle` (markIdle).
  if (cell().idleSessions.has(sessionID)) armIdle(sessionID)
}

/**
 * Arms the `idle` timer (one per session, per process). No queued notes: no-op.
 * If a timer is already armed, it is not restarted: the flush still happens once.
 */
function armIdle(sessionID: string): void {
  const entry = cell().idle.get(sessionID)
  if (!entry || entry.timer !== undefined) return
  const handle = setTimeout(() => void flushIdle(sessionID), IDLE_DEBOUNCE_MS)
  ;(handle as { unref?: () => void }).unref?.()
  entry.timer = handle
}

/**
 * `experimental.idle` hook: the session just went idle. Arms the timer if there are `idle` notes.
 * Never throws.
 */
export function markIdle(sessionID: string): void {
  try {
    const c = cell()
    const now = Date.now()
    c.idleSessions.set(sessionID, now)
    // Prune sessions left idle for longer than the TTL, so the set does not grow for the life of the process.
    for (const [id, since] of c.idleSessions) if (now - since > IDLE_SESSION_TTL_MS) c.idleSessions.delete(id)
    armIdle(sessionID)
  } catch (error) {
    pluginLog("warn", `[apex.notes] idle arming failed: ${String(error)}`)
  }
}

/**
 * The `idle` timer fires: ONE wake with all queued notes. If sending fails, the notes move to
 * `next-turn` and are not lost.
 */
export async function flushIdle(sessionID: string): Promise<void> {
  const c = cell()
  const entry = c.idle.get(sessionID)
  if (!entry) return
  clearTimer(entry)
  c.idle.delete(sessionID)
  // The wake puts the session back to work: until its next `experimental.idle`, notes wait.
  c.idleSessions.delete(sessionID)
  if (entry.notes.size === 0) return
  const { ctx, notes } = entry
  // Ephemeral only when every merged note is memory/hint work: a plan note asks for a visible answer,
  // and that answer must stay in the context.
  const ephemeral = [...notes.keys()].every((kind) => EPHEMERAL_KINDS.has(kind))
  try {
    // Shadow wording, not the wake suffix: a merged note may ask for work (plan steps), so the
    // agent finishes pending work and answers as usual; with nothing to do it ends silently.
    await admit(ctx, sessionID, shadow(batchText(notes)), batchDescription(notes), true, ephemeral)
  } catch (error) {
    for (const [kind, note] of notes) put(c.next, ctx, sessionID, kind, note)
    pluginLog("warn", `[apex.notes] idle wake failed, notes kept for next turn: ${String(error)}`)
  }
}

/**
 * The person writes: cancels the pending wake (its notes move to `next-turn`) and delivers the queued
 * notes in a message without `resume`. Called from the `prompt` hook. Never throws.
 */
export async function userTurn(ctx: Plugin.Context, sessionID: string): Promise<void> {
  const c = cell()
  // The person writes: the session is no longer idle (incoming `idle` notes wait).
  c.idleSessions.delete(sessionID)
  const idle = c.idle.get(sessionID)
  if (idle) {
    clearTimer(idle)
    c.idle.delete(sessionID)
    for (const [kind, note] of idle.notes) put(c.next, idle.ctx, sessionID, kind, note)
  }
  const entry = c.next.get(sessionID)
  if (!entry) return
  c.next.delete(sessionID)
  if (entry.notes.size === 0) return
  try {
    await admit(ctx, sessionID, shadow(batchText(entry.notes)), batchDescription(entry.notes), false)
  } catch (error) {
    pluginLog("warn", `[apex.notes] next-turn notes not admitted: ${String(error)}`)
  }
}

const registeredContexts = new WeakSet<object>()

/**
 * Registers the dispatcher hooks on the plugin context: `experimental.idle` (arms `idle`) and `prompt`
 * (the person's message: delivers `next-turn`). Both are synchronous: async work runs outside the hook,
 * so it does not block message admission.
 */
export function registerNotes(ctx: Plugin.Context) {
  // Once per instance: if plan and advisor both ask, the second call adds no hooks.
  if (registeredContexts.has(ctx)) return Effect.void
  registeredContexts.add(ctx)
  return Effect.gen(function* () {
    yield* ctx.session.hook("experimental.idle", (event) =>
      Effect.sync(() => markIdle(String(event.sessionID))),
    )
    yield* ctx.session.hook("prompt", (event) =>
      Effect.sync(() => {
        // apex's own prompts (sayHidden, event deliveries) are not the person's turn: they must not cancel
        // the pending idle wake.
        const meta = event.metadata
        if (meta?.[HIDDEN_FLAG] === true || meta?.[APEX_DELIVERED_META] !== undefined) return
        void userTurn(ctx, String(event.sessionID)).catch((error) =>
          pluginLog("warn", `[apex.notes] prompt hook failed: ${String(error)}`),
        )
      }),
    )
  })
}

/** Tests: empties the queues and cancels the timers. */
export function resetNotesForTest(): void {
  const c = cell()
  for (const map of [c.next, c.idle]) {
    for (const entry of map.values()) clearTimer(entry)
    map.clear()
  }
  c.idleSessions.clear()
}
