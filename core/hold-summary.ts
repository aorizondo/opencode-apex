/**
 * Held compaction summary (`idleCompact.mode: "hold"`): the pure parts. No Effect, no I/O.
 *
 * WHAT IS HELD. While a root session is idle and its prompt cache is about to expire, a copy of the session writes the
 * summary (core/summary-fork.ts). The text waits here, tied to the exact history it covers, until it is used (the person
 * comes back with a cold cache, or a compaction of that session starts) or discarded (core/hold-compactor.ts).
 *
 * THE BOUNDARY. The summary covers every message up to `covers.lastID` (the last message when it was prepared). It is
 * handed to OpenCode through the `compaction` hook's `result` (packages/plugin/src/effect/session.ts), which skips the model
 * call. OpenCode then keeps verbatim every message from `metadata.keepID` on (packages/core/src/session/history.ts
 * `withRecentText`: the messages between `keepID` and the compaction marker are rebuilt as text beside the summary). So:
 *   - nothing after the boundary: OpenCode's own `keepID` stands (it is inside the covered range, so nothing is lost);
 *   - something after the boundary: `keepID` is the first message after it, so those messages stay verbatim, never in the
 *     summary only, and never dropped.
 * `checkCoverage` is the only place that decides this, and it says "no" on any doubt.
 *
 * The summary prompt is OpenCode's own (packages/core/src/session/compaction.ts v2.6.6 `buildPrompt`, `SUMMARY_TEMPLATE`,
 * `SUMMARY_RULES`), copied because the plugin API does not export it; the `compaction_jobs` variant is left out (the
 * subagents and jobs are listed by core/open-work.ts instead).
 *
 * Run: bun test/idle-compact-hold.test.ts
 */

import { createHash } from "node:crypto"

// ---------------------------------------------------------------------------
// OpenCode's summary prompt (copied: see above)
// ---------------------------------------------------------------------------

export const SUMMARY_TEMPLATE = `You MUST use this format for your response (you may omit sections that aren't applicable). Do not include the <template> tags in your response.
<template>
## Objective
- [one or two brief sentences describing what the user is trying to accomplish]

## Requirements
- [constraints, preferences, requirements, and scope boundaries stated by the user, or "(none)"]

## Decisions
- [decisions already made and why, or "(none)"]

## Work State
Break the objective into smaller goals and report which are completed, which are being worked on, and which are blocked.
### Completed
- [goals that have been completed; otherwise "(none)"]

### Active
- [goals currently being worked on; otherwise "(none)"]

### Blocked
- [anything blocking progress, and why; otherwise "(none)"]

## Next Move
1. [ordered list of next actions, or "(none)"]

## Relevant Files
List the files and directories, other than the current working directory, that another agent would need to open to continue this work. Include at most 15, most important first. Do not list every file that was read or changed. Include paths outside the current working directory when relevant. If none, write "(none)".
- \`[file or directory path]\`: [brief reason it matters]

## Important Context
- [facts the next agent cannot continue without and cannot easily find on its own; or "(none)"]
</template>`

export const SUMMARY_RULES = `Rules:
- Keep each section concise. Use terse, single-line bullets, not prose paragraphs or nested lists.
- Prefer short references over detailed restatement. It is fine to leave out information the next agent can recover from the code or the files listed above.
- Preserve exact file paths, symbols, commands, error strings, URLs, and identifiers.
- Carry forward only user questions or requests that remain unanswered or require further action. Do not repeat ones that newer history has answered or resolved. Preserve exact wording when carrying one forward.
- Preserve consequential workflow state, including whether changes are uncommitted, committed, pushed, under review, or merged.
- Do not mention the summary process or that context was compacted.`

/** Summaries written with the previous template carry this catch-all heading. */
const LEGACY_HEADING = "## Additional Context"

/** The `##` lines of the template: a real summary has several of them. */
export const TEMPLATE_HEADINGS: readonly string[] = SUMMARY_TEMPLATE.split("\n").filter((line) => line.startsWith("##"))

/** OpenCode's `buildPrompt(update, legacy, false)`. `update`: the history already starts with a completed compaction. */
export function buildSummaryPrompt(update: boolean, legacy = false): string {
  const shared = [
    "Summarize only what the user and the assistant said and did. Leave out instructions and setup the assistant was given rather than told by the user: repository conventions, instruction files such as AGENTS.md, and environment details like the session ID. The next agent receives current versions of all of these separately.",
    SUMMARY_TEMPLATE,
    SUMMARY_RULES,
    "Do not continue the task or call tools.",
    "Return only the structured summary in the requested format. Do not include a preamble, explanation, or other commentary.",
  ]
  if (!update) {
    return ["You MUST summarize the conversation above into a structured summary that will be given to another agent to resume the work.", ...shared].join("\n\n")
  }
  return [
    "Update the existing checkpoint in the conversation above into one consolidated summary.",
    ...(legacy
      ? [
          "The existing checkpoint was written with an earlier format that recorded far more detail than this one asks for. Rewrite it at the level of detail described below rather than carrying its detail forward. Keep its requirements, decisions, and open questions; they came from earlier conversation with the user.",
        ]
      : []),
    "Newer history always takes precedence over the existing checkpoint. Preserve previous information unless newer history clearly contradicts, supersedes, resolves, or makes it stale. If something is no longer relevant to continuing the work, you may remove it.",
    "Incorporate newer requirements, decisions, progress, and context. Reconcile Work State and Next Move: move completed work out of Active, remove resolved blockers and answered questions, and preserve unresolved or pending work.",
    "Return only the updated Markdown sections. Do not reproduce the `<conversation-checkpoint>`, `<summary>`, or `<recent-context>` wrapper tags from the previous checkpoint.",
    ...shared,
  ].join("\n\n")
}

// ---------------------------------------------------------------------------
// Messages as `session.context` returns them
// ---------------------------------------------------------------------------

export interface Msg {
  readonly id?: unknown
  readonly type?: unknown
  readonly status?: unknown
  readonly summary?: unknown
  readonly tokens?: unknown
  readonly model?: unknown
  readonly content?: unknown
}

const idOf = (message: Msg): string => (typeof message.id === "string" ? message.id : "")
const isRunningCompaction = (message: Msg) => message.type === "compaction" && message.status === "running"
const isCompleted = (message: Msg) => message.type === "compaction" && message.status === "completed"

/** Whether the history already starts with a completed compaction (the "update" prompt) and whether it is the old format. */
export function previousCompactionOf(messages: readonly Msg[]): { update: boolean; legacy: boolean } {
  const first = messages[0]
  if (!first || !isCompleted(first)) return { update: false, legacy: false }
  return { update: true, legacy: typeof first.summary === "string" && first.summary.includes(LEGACY_HEADING) }
}

/** What a held summary covers: everything up to and including `lastID`, as `count` messages with this id hash. */
export interface Covers {
  readonly lastID: string
  readonly count: number
  readonly hash: string
}

const hashIds = (messages: readonly Msg[]): string =>
  createHash("sha256")
    .update(messages.map((message) => `${idOf(message)}:${String(message.type)}`).join("\n"))
    .digest("hex")
    .slice(0, 24)

/** The coverage of a history as it is now. Undefined (so: nothing to hold) if it is empty, has an id-less message or a compaction in flight. */
export function coverOf(messages: readonly Msg[]): Covers | undefined {
  if (messages.length === 0) return undefined
  if (messages.some((message) => idOf(message) === "")) return undefined
  if (messages.some(isRunningCompaction)) return undefined
  return { lastID: idOf(messages[messages.length - 1]!), count: messages.length, hash: hashIds(messages) }
}

/** The most messages after the boundary that stay verbatim beside a held summary, and their rough size (4 chars a token). */
export const MAX_TAIL_MESSAGES = 40
export const MAX_TAIL_TOKENS = 30_000

export type Coverage =
  | { readonly ok: true; /** First message OpenCode must keep verbatim; undefined when nothing follows the boundary. */ readonly keepID?: string; readonly tail: number }
  | { readonly ok: false; readonly reason: string }

const sizeOf = (message: Msg): number => {
  try {
    return Math.ceil(JSON.stringify(message).length / 4)
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/**
 * Does the held summary still describe this history? `messages` is `session.context` right now (the compaction marker that
 * a running compaction already wrote is expected and ignored). Every "no" names its cause.
 */
export function checkCoverage(covers: Covers, messages: readonly Msg[]): Coverage {
  const index = messages.findIndex((message) => idOf(message) === covers.lastID)
  if (index < 0) return { ok: false, reason: "the last covered message is gone (history changed, reverted or compacted)" }
  if (index + 1 !== covers.count) return { ok: false, reason: "a message was added or removed before the boundary" }
  if (hashIds(messages.slice(0, index + 1)) !== covers.hash) return { ok: false, reason: "a message before the boundary changed" }
  const after = messages.slice(index + 1)
  if (after.some(isCompleted)) return { ok: false, reason: "another compaction happened after the summary was prepared" }
  // A running compaction is the one being delivered; a failed one changed nothing.
  const tail = after.filter((message) => message.type !== "compaction")
  if (after.some((message) => idOf(message) === "")) return { ok: false, reason: "a message without id after the boundary" }
  if (tail.length > MAX_TAIL_MESSAGES) return { ok: false, reason: `${tail.length} messages after the boundary (more than ${MAX_TAIL_MESSAGES})` }
  const size = tail.reduce((sum, message) => sum + sizeOf(message), 0)
  if (size > MAX_TAIL_TOKENS) return { ok: false, reason: `about ${size} tokens after the boundary (more than ${MAX_TAIL_TOKENS})` }
  return tail.length === 0 ? { ok: true, tail: 0 } : { ok: true, keepID: idOf(tail[0]!), tail: tail.length }
}

// ---------------------------------------------------------------------------
// The text itself
// ---------------------------------------------------------------------------

/** Shortest text that can be a summary, and the most of the context it may be (a "summary" as long as the history is not one). */
export const MIN_SUMMARY_CHARS = 300
export const MAX_SUMMARY_SHARE = 0.5

/** Why a reply is not a usable summary; undefined when it is one. */
export function summaryProblem(text: string, contextTokens: number): string | undefined {
  const trimmed = text.trim()
  if (trimmed.length === 0) return "empty reply"
  if (trimmed.length < MIN_SUMMARY_CHARS) return `much too short (${trimmed.length} chars)`
  const lines = new Set(trimmed.split("\n").map((line) => line.trim()))
  const found = TEMPLATE_HEADINGS.filter((heading) => lines.has(heading)).length
  if (found < 3) return `not a summary: ${found} of the template's headings`
  if (Math.ceil(trimmed.length / 4) > contextTokens * MAX_SUMMARY_SHARE) return "longer than half of the history it should shorten"
  return undefined
}

// ---------------------------------------------------------------------------
// Cache life
// ---------------------------------------------------------------------------

/** What `idleCompact.cacheMinutes` assumes when neither the config nor the model says (OpenCode's own idle compaction assumes the same). */
export const DEFAULT_CACHE_MINUTES = 60
/** Below this a summary cannot be prepared in time (a dump and a summary take a minute or more): the same floor as OpenCode's own. */
export const MIN_CACHE_MINUTES = 30
/** Share of the cache life at which the summary is prepared. */
export const PREPARE_AT = 0.9

const DURATION_UNITS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const

/** A `cache.ttl` such as "5m", "1h" in models.dev's duration format (packages/schema/src/provider.ts CacheTTL); undefined if not one. */
export function parseTtl(ttl: unknown): number | undefined {
  const match = typeof ttl === "string" ? /^(\d+)(ms|s|m|h|d)$/.exec(ttl) : null
  return match ? Number(match[1]) * DURATION_UNITS[match[2] as keyof typeof DURATION_UNITS] : undefined
}

export type CacheLife = { readonly ms: number; readonly source: "config" | "model" | "default" }

/**
 * How long the provider keeps the prompt cache after its last use. The person's `idleCompact.cacheMinutes` first, then the
 * model's own `cache.ttl` (what OpenCode sends the provider; `ctx.model.list()`), then DEFAULT_CACHE_MINUTES. The default errs
 * on the long side on purpose: a summary is only APPLIED once the cache is surely cold, and a longer assumed life only delays
 * that, while a shorter one would compact (and lose detail) with a cache that is still warm.
 */
export function resolveCacheLife(input: { override?: number; modelTtl?: unknown }): CacheLife {
  if (typeof input.override === "number" && input.override > 0) return { ms: input.override * 60_000, source: "config" }
  const fromModel = parseTtl(input.modelTtl)
  if (fromModel !== undefined && fromModel > 0) return { ms: fromModel, source: "model" }
  return { ms: DEFAULT_CACHE_MINUTES * 60_000, source: "default" }
}

// ---------------------------------------------------------------------------
// OpenCode's own `idle_compaction` flag
// ---------------------------------------------------------------------------

export type FlagState = "on" | "off" | "unknown"

/**
 * Is OpenCode's experimental `idle_compaction` flag on? The server reports only its UI flags at /api/experimental/flag, so
 * this repeats the resolution of packages/core/src/flag/resolve.ts for this one opt-in-only key: `OPENCODE_FLAGS` of the server
 * process first (`idle_compaction` on, `-idle_compaction` off), then `experimental.idle_compaction` of the highest-priority
 * config document that sets `experimental` (GET /api/config). Opt-in-only: `all` and `all_flags` do not turn it on.
 * `unknown` when the config could not be read and the environment did not decide: the caller does nothing then.
 */
export function idleCompactionFlag(env: string | undefined, entries: unknown): FlagState {
  const items = (env ?? "").split(",").map((item) => item.trim()).filter(Boolean)
  if (items.includes("-idle_compaction")) return "off"
  if (items.includes("idle_compaction")) return "on"
  const list = Array.isArray(entries) ? entries : Array.isArray((entries as { data?: unknown } | null)?.data) ? ((entries as { data: unknown[] }).data) : undefined
  if (!list) return "unknown"
  const documents = list.filter(
    (entry): entry is { type: string; info: { experimental?: Record<string, unknown> } } =>
      typeof entry === "object" && entry !== null && (entry as { type?: unknown }).type === "document" && typeof (entry as { info?: unknown }).info === "object" && (entry as { info: { experimental?: unknown } }).info !== null,
  )
  const experimental = documents.findLast((entry) => entry.info.experimental !== undefined)?.info.experimental
  return experimental?.idle_compaction === true ? "on" : "off"
}

// ---------------------------------------------------------------------------
// Process-wide state (survives a plugin reload; dies with the process)
// ---------------------------------------------------------------------------

export type HeldState = "held" | "applying" | "delivering"

export interface Spent {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
}

export interface Held {
  readonly sessionID: string
  readonly text: string
  readonly covers: Covers
  /** `provider/model#variant` the history was written for and the summary was prepared with. */
  readonly model: string
  readonly contextTokens: number
  readonly preparedAt: number
  /** `time.idle` of the session when the summary was prepared: the cache's last use. */
  readonly idleAt: number
  readonly lifeMs: number
  readonly spent: Spent
  state: HeldState
}

interface HoldCell {
  held: Map<string, Held>
  /** Sessions a summary is being prepared for (one instance prepares). */
  preparing: Set<string>
  /** Sessions a summary is being applied to → since when. */
  applying: Map<string, number>
  /** Sessions already prepared (or tried) in this idle period; the person's next activity clears it. */
  periodDone: Set<string>
  daily: { day: string; count: number }
}

const CELL = Symbol.for("apex.idle-compact.hold.v1")

export function holdCell(): HoldCell {
  const bag = globalThis as Record<symbol, HoldCell | undefined>
  return (bag[CELL] ??= { held: new Map(), preparing: new Set(), applying: new Map(), periodDone: new Set(), daily: { day: "", count: 0 } })
}

/** Summaries prepared today (UTC) in this process. */
export function dailyCount(now: number): number {
  const day = new Date(now).toISOString().slice(0, 10)
  const cell = holdCell()
  return cell.daily.day === day ? cell.daily.count : 0
}

/**
 * Takes one of the day's summaries, atomically (no await between the check and the count: several sessions can come due in the
 * same tick). False when the cap is reached.
 */
export function reserveDaily(now: number, max: number): boolean {
  const day = new Date(now).toISOString().slice(0, 10)
  const cell = holdCell()
  if (cell.daily.day !== day) cell.daily = { day, count: 0 }
  if (cell.daily.count >= max) return false
  cell.daily.count++
  return true
}

/** Gives the slot back: the summary was never asked for. */
export function refundDaily(): void {
  const cell = holdCell()
  if (cell.daily.count > 0) cell.daily.count--
}

/** `provider/model#variant` of a model ref (as session.get and assistant messages carry it). */
export function modelKey(ref: unknown): string | undefined {
  const model = ref as { providerID?: unknown; id?: unknown; variant?: unknown } | null | undefined
  if (typeof model?.providerID !== "string" || typeof model.id !== "string") return undefined
  return `${model.providerID}/${model.id}${typeof model.variant === "string" && model.variant ? `#${model.variant}` : ""}`
}

const n = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0)

/** Tokens of one assistant message, as the plugin API gives them. */
export function spentOf(tokens: unknown): Spent {
  const t = tokens as { input?: unknown; output?: unknown; reasoning?: unknown; cache?: { read?: unknown; write?: unknown } } | null | undefined
  return { input: n(t?.input), output: n(t?.output) + n(t?.reasoning), cacheRead: n(t?.cache?.read), cacheWrite: n(t?.cache?.write) }
}

export const totalSpent = (spent: Spent): number => spent.input + spent.output + spent.cacheRead + spent.cacheWrite

export const describeSpent = (spent: Spent): string =>
  `${totalSpent(spent)} tokens (input ${spent.input}, cache read ${spent.cacheRead}, cache write ${spent.cacheWrite}, output ${spent.output})`
