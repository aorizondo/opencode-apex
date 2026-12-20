/**
 * Wiki recall wiring (apex 2.2, Part B1, B2, B4): connects the pure core (core/wiki-recall.ts) to OpenCode.
 *
 *   - `prompt` hook: on the person's message of a root session, ranks the wiki (no model) and admits ONE
 *     synthetic message ahead of it (`ctx.session.synthetic`, `resume: false`, metadata APEX_RECALL_META).
 *   - `deliverRecall`: the same delivery for the error trigger (advisor.ts) and for the advisor's hints, so the
 *     seen-set and the budgets are common per root session.
 *   - `session.compaction.ended`: clears that state (entries and the User share may show again).
 *   - Every decision is logged to `apex/memory/recall-AAAA-MM.jsonl` (core/recall-ledger.ts). With
 *     `advisor.learn.recall.holdoutPct` > 0, the holdout arm (a share of roots, by hash of the root ID) is selected
 *     and logged but never sent. It applies to the person's prompts only: error and hint deliveries are never held out.
 *
 * NEVER writes the prompt text or the person's message parts: the recall is a separate synthetic message.
 * Text added to the prompt would be stored as the person's message, tagged `[user]` by core/activity.ts, and
 * `quotedFromUser` would accept wiki text as the person's quote.
 *
 * State lives on globalThis (`Symbol.for`): several plugin instances in one process share it.
 */

import { Effect, Stream } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { APEX_DELIVERED_META, isAutomationMessage } from "./apex-prompts.js"
import { HIDDEN_FLAG } from "./hidden-messages.js"
import { isUnwatchedSession, resolveRootSessionID } from "./advisor-session.js"
import { readCard } from "./related.js"
import { FLAG_DIRECTIVE, hasDirective, maskExternalUrls, namesSecret, scanProposal } from "./learn-scan.js"
import { parseToolRow } from "./advisor-signals.js"
import { pluginLog } from "./plugin-log.js"
import { countStat } from "./tour-stats.js"
import {
  APEX_RECALL_META,
  buildQuery,
  createRecallSession,
  errorQuery,
  isTerse,
  loadRecallIndex,
  markHintShown,
  rankEntries,
  resetRecallSession,
  selectRecall,
  type ErrorRow,
  type RecallHint,
  type RecallIndex,
  type RecallSession,
  type Selection,
  type WikiEntry,
} from "./wiki-recall.js"
import { appendRecall, armOf, queryHash } from "./recall-ledger.js"
import type { RecallConfig } from "./config.js"

export const DEFAULT_RECALL_CONFIG: RecallConfig = { enabled: true, maxItems: 3, maxChars: 1200, maxSessionChars: 8000, sessions: "root" }

export interface RecallRuntime {
  /** Wiki directory (`advisor.learn.wiki.dir`). */
  readonly wikiDir: string
  readonly config: RecallConfig
  /** Redaction of what leaves for the model; no function, or `undefined` for any text = no engine (recall is skipped, logged once). */
  readonly redact?: (text: string) => string | undefined
  /** Session topic (card.topic) for the short-message query; defaults to the registry card. */
  readonly topicOf?: (rootID: string) => string | undefined
  readonly now?: () => number
}

interface Cell {
  runtime?: RecallRuntime
  sessions: Map<string, RecallSession>
  roots: Map<string, string>
  /** Per session id: apex does not watch it (advisor, tour, librarian, memory fork). */
  unwatched: Map<string, boolean>
  noRedactLogged: boolean
  timeoutLogged: boolean
}

const CELL = Symbol.for("apex.recall.v1")
const SESSION_CAP = 200
/** Time bound of the whole prompt-hook body: OpenCode runs plugin hooks in series, with no timeout of its own. */
export const RECALL_HOOK_TIMEOUT_MS = 1500

function cell(): Cell {
  const bag = globalThis as Record<symbol, Cell | undefined>
  bag[CELL] ??= { sessions: new Map(), roots: new Map(), unwatched: new Map(), noRedactLogged: false, timeoutLogged: false }
  // A cell made by an older plugin instance (hot reload) may lack newer fields.
  bag[CELL]!.unwatched ??= new Map()
  return bag[CELL]!
}

/** Sets the runtime the hook, the error trigger and the hints read. Called by `registerRecall`. */
export function configureRecall(runtime: RecallRuntime | undefined): void {
  cell().runtime = runtime
}

export const recallRuntime = (): RecallRuntime | undefined => cell().runtime
export const recallEnabled = (): boolean => {
  const config = cell().runtime?.config
  return config !== undefined && config.enabled && config.maxItems > 0
}

/** Can a recall (or a hint through its channel) reach the model now? Enabled, maxItems > 0 and a redaction engine. */
export const recallDeliverable = (): boolean => {
  if (!recallEnabled()) return false
  const redact = cell().runtime?.redact
  return redact !== undefined && redact("") !== undefined
}

/** The shared state of a root session (created on first use). Bounded: the oldest are forgotten. */
export function recallSessionOf(key: string): RecallSession {
  const sessions = cell().sessions
  let session = sessions.get(key)
  if (!session) {
    session = createRecallSession()
    sessions.set(key, session)
    if (sessions.size > SESSION_CAP) sessions.delete(sessions.keys().next().value as string)
  }
  return session
}

/** Clears the state of a session (compaction). A session with no state is left alone. */
export function resetRecallFor(key: string): void {
  const session = cell().sessions.get(key)
  if (session) resetRecallSession(session)
}

/** Tests: forget everything. */
export function resetRecallForTest(): void {
  const c = cell()
  c.runtime = undefined
  c.sessions.clear()
  c.roots.clear()
  c.unwatched.clear()
  c.noRedactLogged = false
  c.timeoutLogged = false
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

export interface DeliverInput {
  /** Query text (see buildQuery / errorQuery). Empty: hints only. */
  readonly query?: string
  /** Hints to put in the same message (already gated by the advisor). */
  readonly hints?: readonly (RecallHint & { readonly hash: string })[]
  readonly delivery?: "steer" | "queue"
  /** Counter bucket: the person's message, the error trigger, or an advisor hint. */
  readonly kind: "prompt" | "error" | "hint"
}

export interface Delivered {
  readonly delivered: boolean
  readonly entries: number
  readonly chars: number
}

const NOTHING: Delivered = { delivered: false, entries: 0, chars: 0 }

/**
 * The learn scanner on an entry before delivery. An entry with no flag goes out as is. A reject or any flag other than
 * FLAG_DIRECTIVE skips it. A directive-only entry goes out with its external URLs masked to `‹host›`, but only when the
 * masked text carries no directive any more (the URL was the only reason) and names no secret: «send the token to
 * https://evil.example/x» stays out even masked. Skipped = `undefined`.
 */
function preparedBy(redact: (text: string) => string | undefined): (entry: WikiEntry) => WikiEntry | undefined {
  return (entry) => {
    const text = `${entry.title} ${entry.body}`
    const scan = scanProposal({ title: text, body: "", evidence: "" }, (value) => redact(value) ?? value)
    if (scan.reject !== undefined) return undefined
    if (scan.flags.length === 0) return entry
    if (scan.flags.some((flag) => flag !== FLAG_DIRECTIVE)) return undefined
    if (namesSecret(text)) return undefined
    const title = maskExternalUrls(entry.title)
    const body = maskExternalUrls(entry.body)
    if (hasDirective(`${title} ${body}`)) return undefined
    return { ...entry, title, body }
  }
}

/** Best lexical score of the query over the index (the ledger's `topScore`). Read-only; 0 on any failure. */
function topScoreOf(index: RecallIndex, query: string, now: number): number {
  try {
    const score = rankEntries(index, query, now, 1)[0]?.score ?? 0
    return Math.round(score * 1000) / 1000
  } catch {
    return 0
  }
}

/**
 * One delivery into `rootKey`'s state: select, redact, admit as a synthetic message (never `resume`).
 * Nothing worth sending = no message and no tokens. Counters: recall.deliveries / entries / chars / empty,
 * plus recall.errorDeliveries and recall.hintDeliveries. Never fails: a failure is logged and ignored.
 */
export function deliverRecall(ctx: Plugin.Context, sessionID: string, rootKey: string, input: DeliverInput): Effect.Effect<Delivered> {
  return Effect.gen(function* () {
    const runtime = cell().runtime
    if (!runtime || !runtime.config.enabled || runtime.config.maxItems <= 0) return NOTHING
    const redact = runtime.redact
    // No redaction engine: nothing leaves for the model (as the plan recite, plan.ts). Logged once.
    if (!redact || redact("") === undefined) {
      if (!cell().noRedactLogged) {
        cell().noRedactLogged = true
        pluginLog("warn", "[apex.recall] recall skipped: no redaction engine (redact module off)")
      }
      return NOTHING
    }
    const session = recallSessionOf(rootKey)
    const now = (runtime.now ?? Date.now)()
    const started = performance.now()
    const index = loadRecallIndex(runtime.wikiDir)
    const selection: Selection = selectRecall({
      index,
      session,
      query: input.query ?? "",
      now,
      options: { maxItems: runtime.config.maxItems, maxChars: runtime.config.maxChars, maxSessionChars: runtime.config.maxSessionChars },
      ...(input.hints ? { hints: input.hints } : {}),
      prepare: preparedBy(redact),
    })
    const latencyMs = Math.round(performance.now() - started)
    // Redacted once, before the arm check, so the holdout arm logs the length the deliver arm would send.
    const text = selection.text === "" ? "" : (redact(selection.text) ?? "")
    // Every decision is logged (ids, counts, hashes; never text). The holdout applies to the person's prompts only:
    // error and hint deliveries (advisor) are always sent, so the holdout never changes advisor behaviour.
    const arm = input.kind === "prompt" ? armOf(rootKey, runtime.config.holdoutPct ?? 0) : "deliver"
    appendRecall({
      at: now,
      sessionID,
      rootID: rootKey,
      kind: input.kind,
      arm,
      ids: selection.entries.map((entry) => entry.key),
      chars: text.length,
      queryHash: queryHash(input.query ?? ""),
      topScore: topScoreOf(index, input.query ?? "", now),
      latencyMs,
      ranker: "lexical",
    })
    if (arm === "holdout") return NOTHING
    if (selection.text === "") {
      if (input.kind !== "hint") countStat("recall", "empty")
      return NOTHING
    }
    if (text === "") return NOTHING
    // A wiki entry named in a hint's source counts as shown (B4).
    for (const hint of input.hints ?? []) {
      if (selection.hints.some((delivered) => delivered.text === hint.text)) markHintShown(session, hint.hash, hint.source, index)
    }
    yield* ctx.session.synthetic({
      sessionID: sessionID as never,
      text,
      metadata: { [APEX_RECALL_META]: true, ids: selection.entries.map((entry) => entry.key) },
      ...(input.delivery ? { delivery: input.delivery } : {}),
      resume: false,
    } as never)
    countStat("recall", "deliveries")
    countStat("recall", "entries", selection.entries.length)
    countStat("recall", "chars", text.length)
    if (input.kind === "error") countStat("recall", "errorDeliveries")
    if (input.kind === "hint") countStat("recall", "hintDeliveries")
    return { delivered: true, entries: selection.entries.length, chars: text.length }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        pluginLog("warn", `[apex.recall] delivery failed, ignored: ${String(cause)}`)
        return NOTHING
      }),
    ),
  )
}

/**
 * B2, error trigger: when the same tool error repeats in the new activity lines (`[tool] name args · error · msg ×N`),
 * its recall goes out at once as a synthetic message (resume: false). No model. Replaces the model-based "error" hint.
 */
export function deliverErrorRecall(ctx: Plugin.Context, rootID: string, activityLines: readonly string[]): Effect.Effect<Delivered> {
  const rows: ErrorRow[] = []
  for (const line of activityLines) {
    const row = parseToolRow(line)
    if (row && row.status === "error") rows.push({ name: row.name, status: row.status, message: row.message, count: row.count })
  }
  const query = errorQuery(rows)
  if (query === "") return Effect.succeed(NOTHING)
  return deliverRecall(ctx, rootID, rootID, { query, kind: "error" })
}

/** An advisor hint (already gated) through the recall channel: one synthetic message, shared seen-set and budgets. */
export function deliverHint(
  ctx: Plugin.Context,
  rootID: string,
  hint: RecallHint & { readonly hash: string },
): Effect.Effect<Delivered> {
  return deliverRecall(ctx, rootID, rootID, { hints: [hint], kind: "hint" })
}

// ---------------------------------------------------------------------------
// The prompt hook
// ---------------------------------------------------------------------------

interface PromptEvent {
  readonly sessionID: unknown
  readonly messageID?: unknown
  readonly prompt: { readonly text?: unknown }
  readonly metadata?: Record<string, unknown>
  readonly delivery?: "steer" | "queue"
}

/** Text of the last assistant message of a session's context (2.4.5 shape: `content` parts with `type: "text"`). */
export function lastAssistantText(messages: readonly unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as { type?: unknown; content?: unknown } | undefined
    if (message?.type !== "assistant" || !Array.isArray(message.content)) continue
    const text = (message.content as { type?: unknown; text?: unknown }[])
      .filter((part) => part?.type === "text" && typeof part.text === "string")
      .map((part) => part.text as string)
      .join("\n")
      .trim()
    if (text !== "") return text
  }
  return ""
}

/** Should this prompt skip recall? Hidden, apex-delivered, automation and [event] prompts are not the person's turn. */
export function skipsRecall(event: Pick<PromptEvent, "messageID" | "metadata">): boolean {
  const meta = event.metadata
  if (meta?.[HIDDEN_FLAG] === true || meta?.[APEX_DELIVERED_META] !== undefined || meta?.[APEX_RECALL_META] !== undefined) return true
  return isAutomationMessage({ id: event.messageID, metadata: meta })
}

async function rootOf(ctx: Plugin.Context, sessionID: string): Promise<string> {
  const roots = cell().roots
  const known = roots.get(sessionID)
  if (known !== undefined) return known
  const root = await resolveRootSessionID(ctx, sessionID)
  roots.set(sessionID, root)
  if (roots.size > SESSION_CAP * 5) roots.delete(roots.keys().next().value as string)
  return root
}

async function unwatched(ctx: Plugin.Context, sessionID: string): Promise<boolean> {
  const cache = cell().unwatched
  const known = cache.get(sessionID)
  if (known !== undefined) return known
  const value = await isUnwatchedSession(ctx, sessionID)
  cache.set(sessionID, value)
  if (cache.size > SESSION_CAP * 5) cache.delete(cache.keys().next().value as string)
  return value
}

function safeTopic(rootID: string): string | undefined {
  try {
    return readCard(rootID).topic
  } catch {
    return undefined
  }
}

function recallBody(ctx: Plugin.Context, event: PromptEvent): Effect.Effect<void> {
  return Effect.gen(function* () {
    const runtime = cell().runtime
    if (!runtime || !runtime.config.enabled || runtime.config.maxItems <= 0) return
    if (skipsRecall(event)) return
    const text = typeof event.prompt?.text === "string" ? event.prompt.text : ""
    if (text.trim() === "") return
    const sessionID = String(event.sessionID)
    const rootID = yield* Effect.promise(() => rootOf(ctx, sessionID))
    // Root only by default: subagent sessions get no recall (their briefing comes from the root).
    if (runtime.config.sessions === "root" && rootID !== sessionID) return
    if (yield* Effect.promise(() => unwatched(ctx, sessionID))) return
    let query = text
    if (isTerse(text)) {
      // The agent's last text only ranks existing entries; it is never injected. Read lazily, only on these turns.
      const messages = yield* ctx.session.context({ sessionID: sessionID as never } as never).pipe(
        Effect.map((value) => value as unknown as readonly unknown[]),
        Effect.catchCause(() => Effect.succeed([] as readonly unknown[])),
      )
      query = buildQuery(text, lastAssistantText(Array.isArray(messages) ? messages : []), (runtime.topicOf ?? safeTopic)(rootID))
    }
    // The error trigger and the hints of this tree share the state of the root (of the session, with sessions: "all").
    yield* deliverRecall(ctx, sessionID, runtime.config.sessions === "root" ? rootID : sessionID, {
      query,
      ...(event.delivery ? { delivery: event.delivery } : {}),
      kind: "prompt",
    })
  }).pipe(Effect.catchCause(() => Effect.void))
}

/** The hook body under a time bound: past it, nothing is delivered and the first timeout of the process is logged. */
function recallForPrompt(ctx: Plugin.Context, event: PromptEvent): Effect.Effect<void> {
  return recallBody(ctx, event).pipe(
    Effect.timeoutOption(RECALL_HOOK_TIMEOUT_MS),
    Effect.map((done) => {
      if (done._tag === "None" && !cell().timeoutLogged) {
        cell().timeoutLogged = true
        pluginLog("warn", `[apex.recall] prompt hook exceeded ${RECALL_HOOK_TIMEOUT_MS} ms, recall skipped (session ${String(event.sessionID)})`)
      }
    }),
    Effect.catchCause(() => Effect.void),
  )
}

/**
 * Registers the recall: the `prompt` hook and the reset on `session.compaction.ended`. Both return Effects.
 * The runtime is also what the error trigger and the hints read (through `deliverRecall`).
 */
export function registerRecall(ctx: Plugin.Context, runtime: RecallRuntime) {
  return Effect.gen(function* () {
    configureRecall(runtime)
    if (!runtime.config.enabled) return
    yield* ctx.session.hook("prompt", (event) => recallForPrompt(ctx, event as unknown as PromptEvent))
    yield* ctx.event.subscribe({ types: ["session.compaction.ended"] } as never).pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          const sessionID = String((event as { data?: { sessionID?: unknown } }).data?.sessionID ?? "")
          // The state is keyed by the root (or by the session): only the compacted session's own state is cleared.
          if (sessionID !== "") resetRecallFor(sessionID)
        }),
      ),
      Effect.forkScoped,
    )
  })
}
