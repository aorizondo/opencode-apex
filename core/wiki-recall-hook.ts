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
  type RecallExtra,
  type RecallIndex,
  type RecallSession,
  type Selection,
  type WikiEntry,
} from "./wiki-recall.js"
import { appendRecall, armOf, queryHash } from "./recall-ledger.js"
import { gateMismatch, hybridRank, RRF_K } from "./recall-hybrid.js"
import { textHash } from "./embed-index.js"
import { readEmbedGate, type EmbedClient } from "./embed-client.js"
import { ensureConsent } from "./embed-consent.js"
import { RUNTIME_DOWNLOAD_ESTIMATE_BYTES } from "../daemon/model-runtime.js"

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
  /** Embeddings (WORKBENCH D9, W14). Absent or mode off: lexical recall only, no daemon call. */
  readonly embeddings?: RecallEmbeddings
  /** Indexed sources (`memory.sources`, mode `index`): what is read in place right now. Absent: wiki only. */
  readonly extra?: () => RecallExtra | undefined
  /**
   * 2.4.42: true while OpenCode's own `home_memory` serves the same folder (memory.store "opencode" and the flag on): apex
   * injects nothing then (one injection, not two). Reads and `apex_memory_search` are not affected.
   */
  readonly yieldTo?: () => Promise<boolean>
}

/** One plugin instance's embedding settings: the mode from config, the daemon client and the workbench switch. */
export interface RecallEmbeddings {
  readonly mode: "off" | "shadow" | "hybrid"
  readonly model: string
  readonly client: EmbedClient
  /** The workbench switch of this instance. Nothing reaches the daemon while it is off. */
  readonly enabled: () => boolean
  /** Directory of the eval gate file (`embed-gate.json`), the recall ledger's directory. */
  readonly memoryDir: string
  /**
   * 2.4.16: explicit consent before a model download. Present: the first use asks (size in MB), a model already installed is not asked about,
   * no UI means no. Absent (tests, old callers): the mode itself is the consent, as before 2.4.16.
   */
  readonly consent?: { readonly directory: string }
}

/** Daemon budget of the semantic query (WORKBENCH D9): past it the hook falls back to the lexical order. */
export const EMBED_QUERY_TIMEOUT_MS = 300
/** Daemon budget of an index update (it may embed many entries). */
export const EMBED_UPDATE_TIMEOUT_MS = 120_000
/** Budget of each background warm-up request (the first query of a daemon loads the model). Nobody waits for it. */
const EMBED_WARM_TIMEOUT_MS = 120_000
/** After a failed warm-up or index update, no new one for this long: a daemon that cannot start is not launched on every prompt. */
export const EMBED_WARM_RETRY_MS = 5 * 60_000
/** Text sent per entry for embedding: the start of `title body` (the model reads a short window). */
const EMBED_TEXT_CHARS = 600
/** Largest update body the daemon takes (1 MiB control-port cap, daemon/main.ts): above it the update is skipped. */
const EMBED_UPDATE_MAX_BYTES = 900_000

interface Cell {
  runtime?: RecallRuntime
  sessions: Map<string, RecallSession>
  roots: Map<string, string>
  /** Per session id: apex does not watch it (advisor, tour, librarian, memory fork). */
  unwatched: Map<string, boolean>
  noRedactLogged: boolean
  timeoutLogged: boolean
  /** Wiki index mtime the daemon index was last updated for (refresh skipped while unchanged). */
  embedMtime?: number
  /** Embedding dim the daemon reported on the last update (undefined until one succeeded). */
  embedDim?: number
  /** Model the daemon index state above belongs to: another model starts from scratch (its own index file, never mixed). */
  embedModel?: string
  /** Signature of the entry set last skipped for the body cap: no retry until the set changes. */
  embedSkipped?: string
  embedCapLogged: boolean
  embedRefreshing: boolean
  embedLogged: boolean
  /** Apart from `embedLogged`: a failed query must not use up the line that says why the update failed. */
  embedUpdateLogged: boolean
  /** The "indexing" line was written and no update has worked since. */
  embedIndexingLogged?: boolean
  /** A daemon warm-up is in flight (`warmEmbeddings`). */
  embedWarming: boolean
  embedWarmLogged: boolean
  /** When the last index attempt failed: the model check, the update, or a start of the daemon (`EMBED_WARM_RETRY_MS`). */
  embedFailedAt?: number
  /** The last update timed out here and the daemon may still be working on it. */
  embedUnfinished?: boolean
  /** When the last warm-up failed (`EMBED_WARM_RETRY_MS`). */
  embedWarmFailedAt?: number
  /** Download consent per model, for this process. */
  embedConsent?: Record<string, "granted" | "denied">
}

const CELL = Symbol.for("apex.recall.v1")
const SESSION_CAP = 200
/** Time bound of the whole prompt-hook body: OpenCode runs plugin hooks in series, with no timeout of its own. */
export const RECALL_HOOK_TIMEOUT_MS = 1500

function cell(): Cell {
  const bag = globalThis as Record<symbol, Cell | undefined>
  bag[CELL] ??= { sessions: new Map(), roots: new Map(), unwatched: new Map(), noRedactLogged: false, timeoutLogged: false, embedRefreshing: false, embedLogged: false, embedUpdateLogged: false, embedCapLogged: false, embedWarming: false, embedWarmLogged: false }
  // A cell made by an older plugin instance (hot reload) may lack newer fields.
  bag[CELL]!.unwatched ??= new Map()
  bag[CELL]!.embedRefreshing ??= false
  bag[CELL]!.embedLogged ??= false
  bag[CELL]!.embedUpdateLogged ??= false
  bag[CELL]!.embedCapLogged ??= false
  bag[CELL]!.embedWarming ??= false
  bag[CELL]!.embedWarmLogged ??= false
  return bag[CELL]!
}

/** Sets the runtime the hook, the error trigger and the hints read. Called by `registerRecall`. */
export function configureRecall(runtime: RecallRuntime | undefined): void {
  cell().runtime = runtime
}

/**
 * Whether the holdout arm and the recall ledger are on (the workbench switch, WORKBENCH D8). Process-wide: the plugin
 * instance that loaded last sets its own switch (index.ts); the release clears it only while that instance still owns it.
 * Unset: off.
 */
const RECALL_RECORDING = Symbol.for("apex.wiki.recall.recording.v1")

export function setRecallRecording(on: () => boolean): () => void {
  const bag = globalThis as Record<symbol, (() => boolean) | undefined>
  bag[RECALL_RECORDING] = on
  return () => {
    if (bag[RECALL_RECORDING] === on) bag[RECALL_RECORDING] = undefined
  }
}

function recallRecording(): boolean {
  const on = (globalThis as Record<symbol, (() => boolean) | undefined>)[RECALL_RECORDING]
  return on?.() === true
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
  c.embedMtime = undefined
  c.embedDim = undefined
  c.embedSkipped = undefined
  c.embedCapLogged = false
  c.embedRefreshing = false
  c.embedLogged = false
  c.embedUpdateLogged = false
  c.embedIndexingLogged = undefined
  c.embedWarming = false
  c.embedWarmLogged = false
  c.embedWarmFailedAt = undefined
  c.embedFailedAt = undefined
  c.embedUnfinished = undefined
}

/** Forgets the daemon index state: the next refresh sends the whole wiki again (after a runtime removal). */
export function forgetEmbedIndex(): void {
  const c = cell()
  c.embedMtime = undefined
  c.embedDim = undefined
  c.embedSkipped = undefined
}

/** Embedding dim the daemon reported on its last update, or undefined before one succeeded. */
export const embedDimKnown = (): number | undefined => cell().embedDim

// ---------------------------------------------------------------------------
// Embeddings (shadow and hybrid)
// ---------------------------------------------------------------------------

/** The embedding settings when they are on: mode not off and the workbench switch on. Otherwise undefined. */
function embedOn(): RecallEmbeddings | undefined {
  const embeddings = cell().runtime?.embeddings
  if (!embeddings || embeddings.mode === "off" || !embeddings.enabled()) return undefined
  if (embeddings.consent && cell().embedConsent?.[embeddings.model] === "denied") return undefined
  return embeddings
}

/** Entries the daemon index holds: every live entry (superseded ones are never indexed). */
export function indexable(index: RecallIndex): { id: string; text: string }[] {
  return index.entries
    // Indexed source files (2.4.16) are read in place and never go to the embedding index.
    .filter((entry) => entry.superseded === undefined && !(entry.path ?? "").startsWith("file:"))
    .map((entry) => ({ id: entry.key, text: `${entry.title} ${entry.body}`.slice(0, EMBED_TEXT_CHARS) }))
}

/** True while the wait after a failure at `at` lasts (`EMBED_WARM_RETRY_MS`). */
const waiting = (at: number | undefined, now: () => number): boolean => at !== undefined && now() - at < EMBED_WARM_RETRY_MS

/**
 * A failed index update: the next attempt waits `EMBED_WARM_RETRY_MS`, also if the wiki changes. Logged once, except a
 * timeout: the daemon goes on with a first run (install, download) after the client gave up, and that is no failure.
 */
function updateFailed(embeddings: RecallEmbeddings, error: unknown, now: () => number): void {
  const c = cell()
  c.embedFailedAt = now()
  c.embedUnfinished = (error as { code?: unknown } | undefined)?.code === "timeout"
  if (c.embedUnfinished) {
    if (embeddings.consent) pluginLog("info", `[apex.recall] embeddings model ${embeddings.model}: index not ready yet, asked again in ${EMBED_WARM_RETRY_MS / 60_000} minutes`)
    return
  }
  if (c.embedUpdateLogged) return
  c.embedUpdateLogged = true
  pluginLog("warn", `[apex.recall] embedding index update failed, lexical recall only: ${String((error as Error)?.message ?? error)}`)
}

/**
 * Keeps the daemon index in step with the wiki: one update per wiki change (the index mtime), never two at once.
 * Fire and forget: a failure is logged once, stops new attempts for a while (`embedFailedAt`), and the hook keeps
 * using the lexical order.
 */
export function refreshEmbedIndex(
  embeddings: RecallEmbeddings,
  index: RecallIndex,
  where?: { readonly sessionID: string; readonly directory: string },
  now: () => number = Date.now,
): void {
  const c = cell()
  if (c.embedModel !== undefined && c.embedModel !== embeddings.model) {
    c.embedMtime = undefined
    c.embedDim = undefined
    c.embedSkipped = undefined
    c.embedFailedAt = undefined
    c.embedUnfinished = false
    c.embedIndexingLogged = false
  }
  c.embedModel = embeddings.model
  if (c.embedRefreshing || c.embedMtime === index.mtime || waiting(c.embedFailedAt, now)) return
  if (embeddings.consent && c.embedConsent?.[embeddings.model] !== "granted") {
    if (c.embedConsent?.[embeddings.model] === "denied") return
    // Ask (or find the model installed) first; the update runs once consent is known. One question at a time.
    c.embedRefreshing = true
    const model = embeddings.model
    void ensureConsent({
      dir: embeddings.consent.directory,
      model,
      sessionID: where?.sessionID,
      // The question belongs to the session's own folder: a window only shows the requests of its folder.
      directory: where?.directory ?? "",
      // Noted here: `ensureConsent` answers "later" both for this failure and for a prompt with no session to ask in.
      status: () =>
        embeddings.client.call("status", { model }, 10_000, { spawn: true }).catch((error: unknown) => {
          c.embedFailedAt = now()
          // The daemon did not answer, as in a failed warm-up: they share the log line, and the update keeps its own.
          if (!c.embedWarmLogged) {
            c.embedWarmLogged = true
            pluginLog("warn", `[apex.recall] embeddings model check failed, lexical recall only: ${String((error as Error)?.message ?? error)}`)
          }
          throw error
        }),
      runtimeEstimate: RUNTIME_DOWNLOAD_ESTIMATE_BYTES,
    })
      .then((answer) => {
        if (answer === "later") return
        c.embedConsent = { ...(c.embedConsent ?? {}), [model]: answer }
        if (answer === "denied") pluginLog("info", `[apex.recall] embeddings model ${model} not downloaded (no consent); keyword recall only`)
      })
      .catch(() => undefined)
      .finally(() => {
        c.embedRefreshing = false
        if (c.embedConsent?.[model] === "granted") refreshEmbedIndex(embeddings, index, where, now)
      })
    return
  }
  const entries = indexable(index)
  const body = { consent: true, model: embeddings.model, entries }
  const payload = JSON.stringify(body)
  if (payload.length > EMBED_UPDATE_MAX_BYTES) {
    // Known limit: the daemon update is a full sync (daemon/embed.ts), so it cannot be sent in parts. A wiki over the
    // cap is not indexed. Logged once, and not sent again until the entry set changes.
    c.embedMtime = index.mtime
    const signature = textHash(payload)
    if (c.embedSkipped === signature) return
    c.embedSkipped = signature
    if (!c.embedCapLogged) {
      c.embedCapLogged = true
      pluginLog("warn", `[apex.recall] embedding index not updated: ${entries.length} entries are over the daemon body cap (${EMBED_UPDATE_MAX_BYTES} bytes); lexical recall only`)
    }
    return
  }
  c.embedSkipped = undefined
  c.embedRefreshing = true
  if (embeddings.consent && !c.embedIndexingLogged) {
    c.embedIndexingLogged = true
    pluginLog("info", `[apex.recall] embeddings model ${embeddings.model}: indexing ${entries.length} entries (a first run installs the runtime and downloads the model, which takes minutes; progress: daemon embed status, runtime.models[].bytes of totalBytes)`)
  }
  embeddings.client
    .call("update", body, EMBED_UPDATE_TIMEOUT_MS, { spawn: true })
    .then((reply) => {
      c.embedMtime = index.mtime
      c.embedUnfinished = false
      c.embedIndexingLogged = false
      if (typeof reply.dim === "number") c.embedDim = reply.dim
      if (embeddings.consent) pluginLog("info", `[apex.recall] embeddings model ${embeddings.model}: index ready`)
    })
    .catch((error: unknown) => updateFailed(embeddings, error, now))
    .finally(() => {
      c.embedRefreshing = false
    })
}

/**
 * The semantic ranking of a query (entry keys, best first) and the round trip. On timeout or error: no ids, `ms` at
 * budget + 1 and `error` set to the code, so the ledger and the eval count the failure (never a silent gap).
 * It never downloads a model (`noFetch`) and never starts the daemon (`spawn: false`): a cold daemon gives lexical
 * recall for that turn, and the live recall path then warms it in the background (`warmEmbeddings`).
 */
export async function semanticRanking(
  embeddings: RecallEmbeddings,
  index: RecallIndex,
  query: string,
  limit: number,
): Promise<{ ids: string[]; ms: number; error?: string }> {
  const started = performance.now()
  // Only the hash of each entry travels with a query (daemon/embed.ts `query`): never the text.
  const entries = indexable(index).map((item) => ({ id: item.id, hash: textHash(item.text) }))
  try {
    const reply = await embeddings.client.call(
      "query",
      { consent: true, noFetch: true, model: embeddings.model, query, limit, entries },
      EMBED_QUERY_TIMEOUT_MS,
      { spawn: false },
    )
    const ids = Array.isArray(reply.ids) ? reply.ids.filter((id): id is string => typeof id === "string") : []
    return { ids, ms: Math.round(performance.now() - started) }
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code
    // No daemon is the normal state after an idle exit, and so is a timeout while the warm-up loads the model, or a timeout
    // and a missing model while an index update installs it: none may use up the one log line of a real failure.
    const c = cell()
    const updating = c.embedRefreshing || c.embedUnfinished === true
    const cold = code === "daemon-not-running" || (code === "timeout" && (c.embedWarming || updating)) || (code === "not-installed" && updating)
    if (!cold && !cell().embedLogged) {
      cell().embedLogged = true
      pluginLog("warn", `[apex.recall] semantic query failed, lexical recall used: ${String((error as Error)?.message ?? error)}`)
    }
    return { ids: [], ms: EMBED_QUERY_TIMEOUT_MS + 1, error: typeof code === "string" ? code : "failed" }
  }
}

/**
 * Brings the semantic recall back after the daemon exited for idleness: starts the daemon and makes it load the model,
 * in the background, so a later prompt finds both ready. Only the live recall path calls it (`deliverRecall`, after a
 * query that found no daemon). Fire and forget, one at a time. A failure is logged once and stops new ones for
 * `EMBED_WARM_RETRY_MS`; a failed start counts for the index update too, and the other way round.
 *
 * Skipped while an index refresh is in flight: that one already starts the daemon, and two would launch two processes.
 * It never downloads (`noFetch`, daemon/embed.ts). It is one request, not a keep-alive: the daemon exits again when idle.
 */
function warmEmbeddings(embeddings: RecallEmbeddings, now: () => number): void {
  const c = cell()
  if (c.embedWarming || c.embedRefreshing) return
  if (waiting(c.embedWarmFailedAt, now) || waiting(c.embedFailedAt, now)) return
  c.embedWarming = true
  let started = false
  void (async () => {
    const { client, model } = embeddings
    await client.call("status", { model }, EMBED_WARM_TIMEOUT_MS, { spawn: true })
    started = true
    // The start took seconds: the person may have turned embeddings off, or changed the model, meanwhile.
    if (embedOn()?.model !== model) return
    // An `update` with nothing new does not load the model; a query does (daemon/embed.ts). A fixed text, no entries: the
    // result is discarded, and a prompt over the daemon's query limit would be refused before the model loads.
    await client.call("query", { consent: true, noFetch: true, model, query: "warm-up", limit: 1, entries: [] }, EMBED_WARM_TIMEOUT_MS, { spawn: false })
  })()
    .catch((error: unknown) => {
      c.embedWarmFailedAt = now()
      if (!started) c.embedFailedAt = c.embedWarmFailedAt
      if (c.embedWarmLogged) return
      c.embedWarmLogged = true
      pluginLog("warn", `[apex.recall] embeddings warm-up failed, lexical recall until the daemon runs: ${String((error as Error)?.message ?? error)}`)
    })
    .finally(() => {
      c.embedWarming = false
    })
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
export function preparedBy(redact: (text: string) => string | undefined): (entry: WikiEntry) => WikiEntry | undefined {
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
    if (runtime.yieldTo && (yield* Effect.promise(() => runtime.yieldTo!().catch(() => false)))) return NOTHING
    const redact = runtime.redact
    // No redaction engine: nothing leaves for the model (as the plan recite, plan.ts). Logged once.
    if (!redact || redact("") === undefined) {
      if (!cell().noRedactLogged) {
        cell().noRedactLogged = true
        pluginLog("warn", "[apex.recall] recall skipped: no redaction engine")
      }
      return NOTHING
    }
    const session = recallSessionOf(rootKey)
    const now = (runtime.now ?? Date.now)()
    const started = performance.now()
    const index = loadRecallIndex(runtime.wikiDir, runtime.extra?.())
    const query = input.query ?? ""
    // Embeddings (shadow / hybrid): the semantic order of this query, with a 300 ms budget. Lexical on any failure.
    const embeddings = query !== "" ? embedOn() : undefined
    const limit = runtime.config.maxItems * 4
    if (embeddings) refreshEmbedIndex(embeddings, index, { sessionID, directory: ctx.location?.directory ?? process.cwd() }, runtime.now ?? Date.now)
    const semantic = embeddings ? yield* Effect.promise(() => semanticRanking(embeddings, index, query, limit)) : undefined
    // The daemon exited for idleness: this turn stays lexical, a later one finds the daemon and the model ready.
    if (embeddings && semantic?.error === "daemon-not-running") warmEmbeddings(embeddings, runtime.now ?? Date.now)
    // Hybrid order only while the stored eval gate is usable (WORKBENCH §3): passed, for this model and dim, current.
    // A failed or timed-out query has no order to merge, so the lexical order is delivered.
    const hybrid =
      embeddings?.mode === "hybrid" &&
      semantic !== undefined &&
      semantic.error === undefined &&
      gateMismatch(readEmbedGate(embeddings.memoryDir), now, {
        model: embeddings.model,
        dim: embedDimKnown(),
        indexed: indexable(index).length,
      }) === undefined
    const order = hybrid
      ? hybridRank(
          rankEntries(index, query, now, limit).map((ranked) => ranked.entry.key),
          semantic.ids,
          limit,
          RRF_K,
        )
      : undefined
    const selection: Selection = selectRecall({
      index,
      session,
      query,
      now,
      options: { maxItems: runtime.config.maxItems, maxChars: runtime.config.maxChars, maxSessionChars: runtime.config.maxSessionChars },
      ...(input.hints ? { hints: input.hints } : {}),
      prepare: preparedBy(redact),
      ...(order ? { order } : {}),
    })
    const latencyMs = Math.round(performance.now() - started)
    // Redacted once, before the arm check, so the holdout arm logs the length the deliver arm would send.
    const text = selection.text === "" ? "" : (redact(selection.text) ?? "")
    // Every decision is logged (ids, counts, hashes; never text). The holdout applies to the person's prompts only:
    // error and hint deliveries (advisor) are always sent, so the holdout never changes advisor behaviour.
    // The holdout and its ledger are the workbench's measurement (WORKBENCH D8, W4): with the switch off, everyone gets
    // the deliver arm and nothing is written to the recall ledger.
    const recording = recallRecording()
    const arm = input.kind === "prompt" && recording ? armOf(rootKey, runtime.config.holdoutPct ?? 0) : "deliver"
    // The first row written after the root's state was created or cleared carries `reset` once (kept until a row is written).
    const reset = recording ? session.ledgerReset : undefined
    if (
      recording &&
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
        ranker: hybrid ? "hybrid" : "lexical",
        // Shadow ranking: the semantic order is logged whenever it ran, delivered or not. A failure logs its code instead.
        ...(semantic
          ? semantic.error === undefined
            ? { shadowIds: semantic.ids.slice(0, limit), semanticMs: semantic.ms }
            : { semanticMs: semantic.ms, semanticError: semantic.error }
          : {}),
        ...(reset ? { reset } : {}),
      }) &&
      reset
    )
      session.ledgerReset = undefined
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
    // At start: the daemon index follows the wiki (one update when its mtime differs from the last one sent).
    const embeddings = embedOn()
    if (embeddings) refreshEmbedIndex(embeddings, loadRecallIndex(runtime.wikiDir), undefined, runtime.now ?? Date.now)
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
