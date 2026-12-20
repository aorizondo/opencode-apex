/**
 * Swarm attempt ledger (docs/design/METRICS.md §3). One JSON line per event in
 * `<stateDirectory>/apex/swarm/ledger-AAAA-MM.jsonl` (one file per month, UTC).
 *
 * This file is the source of truth: the attempt → child link lives here and survives restarts.
 * Functions in this module are pure except the I/O ones (append, read, rotation).
 * The plugin writes through `AttemptTracker` (metrics-attempts.ts).
 */

import { createHash } from "node:crypto"
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { stateDirectory } from "./server-endpoint.js"
import { userMessageText } from "./message-text.js"
import { withFileLock } from "./registry.js"
import { redactHandler } from "../redact.js"

export const LEDGER_VERSION = 1
/** Cap for one line (METRICS.md §3: appends under 2 KB). */
export const LINE_MAX_BYTES = 2048
/** Months kept (METRICS.md §3: 12-month retention). */
export const RETENTION_MONTHS = 12

export const TASK_CLASSES = [
  "read-only-investigation",
  "bounded-edit",
  "mechanical-refactor",
  "integration-test",
  "review",
  "external-research",
  "git-ops",
  "visual",
] as const
export type TaskClass = (typeof TASK_CLASSES)[number]
export const RISKS = ["low", "medium", "high"] as const
export type Risk = (typeof RISKS)[number]
export type Size = "S" | "M" | "L"
export type Outcome = "delivered" | "failed" | "blocked" | "skipped" | "interrupted"

export interface Tokens {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

/** When delegating a step: what Build declared in the `[step N]` line, before assigning. */
export interface AttemptOpen {
  t: "open"
  v: typeof LEDGER_VERSION
  at: number
  attemptID: string
  rootID: string
  stepID: number
  goalVersion: number
  attempt: number
  /** PID of the process that opened the attempt: the next startup closes the ones not linked. */
  pid: number
  taskClass?: TaskClass
  risk?: Risk
  expectedMin?: number
  size?: Size
  rationale?: string
  reviews?: number
  briefLen: number
  /**
   * Panel segments (METRICS.md §2): views, not part of the member. Written at open: `promptHash` (role prompt +
   * agent-append, `fingerprint12`), `briefTpl` (`briefTemplate`), `catalogFP` (`catalogFingerprint`, swarm.ts).
   */
  promptHash?: string
  catalogFP?: string
  briefTpl?: string
}

/** Child linked to the attempt (when the child starts). Persisted: survives restarts. */
export interface AttemptLink {
  t: "link"
  v: typeof LEDGER_VERSION
  at: number
  attemptID: string
  childSessionID: string
  role: string
  requestedModel?: string
}

/** Escalation: model or effort change of the child (`apex_swarm_models` action=tune). */
export interface AttemptTune {
  t: "tune"
  v: typeof LEDGER_VERSION
  at: number
  attemptID: string
  from: string
  to: string
  by: "build" | "plugin"
}

/** The child's NEEDS. Not a failure: a cost. */
export interface AttemptNeeds {
  t: "needs"
  v: typeof LEDGER_VERSION
  at: number
  attemptID: string
  kind: string
}

/** Continuation on a step already delivered or in progress: correction (METRICS.md §3). */
export interface AttemptCorrection {
  t: "correction"
  v: typeof LEDGER_VERSION
  at: number
  attemptID: string
}

/** Attempt close. May repeat (the same child retried): the last one wins. */
export interface AttemptClose {
  t: "close"
  v: typeof LEDGER_VERSION
  at: number
  attemptID: string
  outcome: Outcome
  actualModel?: string
  /** finishedAt − startedAt − blockedMs, in minutes. */
  wallMin?: number
  blockedMin: number
  busyMin?: number
  turns?: number
  tokens?: Tokens
  /** `cost` of the assistant messages; 0 = free or covered by subscription, not cheap. */
  costUSD?: number
  error?: string
}

/** Data arriving after close: Build's verification and the `oracle` verdict. */
export interface AttemptNote {
  t: "note"
  v: typeof LEDGER_VERSION
  at: number
  attemptID: string
  verified?: boolean
  verifiedNote?: string
  closeNote?: string
  oracle?: { verdict: "go" | "no-go"; blockers: number }
}

/** The person marks where a member's history starts (`/apex-swarm baseline`, METRICS.md §2). No attemptID. */
export interface BaselineLine {
  t: "baseline"
  v: typeof LEDGER_VERSION
  at: number
  member: string
  segment?: "prompt" | "brief" | "catalog"
  value?: string
}

/**
 * Exploration draw of a low-risk attempt (METRICS.md §7, F4). Written after the link. `propensity` is
 * the probability of this assignment under the draw; `explored` marks the alternative candidate.
 */
export interface AttemptExplore {
  t: "explore"
  v: typeof LEDGER_VERSION
  at: number
  attemptID: string
  explored: boolean
  propensity: number
  model?: string
}

/**
 * Canary run (METRICS.md §10, F4): one task × one model in an isolated instance. No attemptID:
 * it never joins a live attempt, and stats skip it.
 */
export interface CanaryLine {
  t: "canary"
  v: typeof LEDGER_VERSION
  at: number
  runID: string
  task: string
  model: string
  firstTry: boolean
  minutes: number
  tokens?: Tokens
  costUSD?: number
  error?: string
}

/**
 * Case card of a closed step (METRICS.md §8, F3). Written by code, no model tokens. `id` is
 * `rootID:stepID`: the last card of a step wins (LedgerCache). No attemptID, so the joins skip it.
 */
export interface CaseCard {
  t: "card"
  v: typeof LEDGER_VERSION
  at: number
  id: string
  taskClass: TaskClass
  size?: Size
  risk?: Risk
  /** Rationale of the `[step N]` line, ≤ 200 chars. */
  summary: string
  /** closeNote of Build, ≤ 300 chars. Without it the card stays out of the advice. */
  approach?: string
  /** ≤ 3: needs, escalations and corrections of the attempt. */
  traps: string[]
  member: string
  attempts: number
  minutes?: number
  expectedMin?: number
  costUSD?: number
  outcome: "delivered" | "failed"
  firstTry: boolean
}

export type LedgerLine =
  | AttemptOpen
  | AttemptLink
  | AttemptTune
  | AttemptNeeds
  | AttemptCorrection
  | AttemptClose
  | AttemptNote
  | AttemptExplore
  | BaselineLine
  | CanaryLine
  | CaseCard

/** An attempt with its lines joined. View for the plugin and tests; never written. */
export interface AttemptView {
  attemptID: string
  open: AttemptOpen
  child?: string
  role?: string
  requestedModel?: string
  tunes: AttemptTune[]
  needs: string[]
  corrections: number
  close?: AttemptClose
  verified?: boolean
  verifiedNote?: string
  closeNote?: string
  oracle?: { verdict: "go" | "no-go"; blockers: number }
  explore?: { explored: boolean; propensity: number; model?: string }
}

// ---------------------------------------------------------------------------
// Build and child text
// ---------------------------------------------------------------------------

export interface StepLine {
  step: number
  taskClass?: TaskClass
  risk?: Risk
  expectedMin?: number
  reviews?: number
  rationale?: string
}

/**
 * `[step N] class=… risk=… min=… reviews=… — rationale` in the first non-empty line of the brief.
 * Fields are optional and invalid ones are ignored. Returns null if there is no mark.
 */
export function parseStepLine(prompt: string): StepLine | null {
  const first = String(prompt ?? "")
    .split("\n")
    .find((line) => line.trim().length > 0)
  const match = first?.match(/^\s*\[step\s+(\d+)\](.*)$/i)
  if (!match) return null
  const step = Number(match[1])
  if (!Number.isInteger(step) || step <= 0) return null
  const rest = match[2] ?? ""
  const cut = rest.search(/\s(?:—|--|-)\s/)
  const fields = cut < 0 ? rest : rest.slice(0, cut)
  const why = cut < 0 ? "" : rest.slice(cut).replace(/^\s*(?:—|--|-)\s*/, "").trim()
  const out: StepLine = { step }
  for (const [, key = "", value = ""] of fields.matchAll(/(\w+)=(\S+)/g)) {
    if (key === "class" && (TASK_CLASSES as readonly string[]).includes(value)) out.taskClass = value as TaskClass
    else if (key === "risk" && (RISKS as readonly string[]).includes(value)) out.risk = value as Risk
    else if (key === "min" && Number.isFinite(Number(value)) && Number(value) > 0) out.expectedMin = Number(value)
    else if (key === "reviews" && Number.isInteger(Number(value)) && Number(value) > 0) out.reviews = Number(value)
  }
  if (why) out.rationale = why.slice(0, 120)
  return out
}

/** Size by estimated minutes (METRICS.md §4, proposal): S ≤ 10, M ≤ 40, L > 40. */
export function sizeOf(minutes: number | undefined): Size | undefined {
  if (minutes === undefined) return undefined
  return minutes <= 10 ? "S" : minutes <= 40 ? "M" : "L"
}

/** Verdict from the `oracle` report (`VERDICT:` and `BLOCKERS:` block, ORACLE_PROMPT). */
export function parseVerdict(text: string): { verdict: "go" | "no-go"; blockers: number } | undefined {
  const verdict = String(text ?? "").match(/VERDICT:[ \t]*(go|no-go)\b/i)
  if (!verdict) return undefined
  const blockers = String(text).match(/BLOCKERS:[ \t]*(\d+)/i)
  return { verdict: verdict[1]!.toLowerCase() as "go" | "no-go", blockers: blockers ? Number(blockers[1]) : 0 }
}

/** `provider/model#variant`, the format of members (core/model-tiers.ts). */
export function formatRef(model: { providerID?: unknown; id?: unknown; variant?: unknown } | null | undefined): string | undefined {
  if (!model || typeof model.providerID !== "string" || typeof model.id !== "string") return undefined
  return `${model.providerID}/${model.id}${typeof model.variant === "string" && model.variant ? `#${model.variant}` : ""}`
}

/** Trims and runs it through secret redaction (redact.ts). Without a redaction engine, passes through as is (like ui.ts). */
export function scrubText(text: string | undefined, max = 300): string | undefined {
  if (text === undefined) return undefined
  const clipped = text.slice(0, max)
  return redactHandler ? redactHandler({ text: clipped, mode: "strict" }).redacted : clipped
}

// ---------------------------------------------------------------------------
// Fingerprints (panel segments, METRICS.md §2)
// ---------------------------------------------------------------------------

/** sha256 in hex, first 12 chars. Stable for the same text; the ledger stores this, never the text. */
export const fingerprint12 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12)

/**
 * `briefTpl`: the template of a brief, so briefs of the same template group together. Hash (`fingerprint12`) of
 * the brief's first non-empty line, normalised in this order:
 *   1. trim; 2. drop the `[step N]` mark; 3. cut the free text: everything from the first ` — `, ` -- ` or ` - `
 *      (the rationale of the step line, as `parseStepLine` cuts it); 4. lowercase; 5. every run of digits → `#`;
 *   6. runs of whitespace → one space.
 * Undefined when the brief has no non-empty line. Only the template is kept, never the text.
 */
export function briefTemplate(brief: string | undefined): string | undefined {
  const first = String(brief ?? "")
    .split("\n")
    .find((line) => line.trim().length > 0)
  if (first === undefined) return undefined
  const noMark = first.trim().replace(/^\[step\s+\d+\]/i, "")
  const cut = noMark.search(/\s(?:—|--|-)\s/)
  const head = cut < 0 ? noMark : noMark.slice(0, cut)
  return fingerprint12(head.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim())
}

// ---------------------------------------------------------------------------
// Child messages (session.context: type, tokens, text of user messages)
// ---------------------------------------------------------------------------

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0)

/**
 * Sums the tokens of completed assistant messages (`tokens` null = in progress, skipped).
 * This is what the child spends over the whole attempt, without using `session.tokens` (cumulative, no `total`).
 */
export function sumTokens(messages: readonly unknown[]): { tokens?: Tokens; turns: number; costUSD?: number } {
  const total: Tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
  let turns = 0
  let cost = 0
  let costSeen = false
  for (const message of messages) {
    const m = message as {
      type?: unknown
      cost?: unknown
      tokens?: { input?: unknown; output?: unknown; reasoning?: unknown; cache?: { read?: unknown; write?: unknown } } | null
    }
    if (m?.type !== "assistant" || !m.tokens || typeof m.tokens.input !== "number") continue
    turns++
    total.input += num(m.tokens.input)
    total.output += num(m.tokens.output)
    total.reasoning += num(m.tokens.reasoning)
    total.cacheRead += num(m.tokens.cache?.read)
    total.cacheWrite += num(m.tokens.cache?.write)
    if (typeof m.cost === "number" && Number.isFinite(m.cost)) {
      cost += m.cost
      costSeen = true
    }
  }
  return { ...(turns ? { tokens: total } : {}), turns, ...(costSeen ? { costUSD: cost } : {}) }
}

/** Text of the first user message: the child's brief (carries the `[step N]` mark). */
export function firstUserText(messages: readonly unknown[]): string | undefined {
  for (const message of messages) {
    const text = userMessageText(message)
    if (text !== undefined) return text
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Joining lines
// ---------------------------------------------------------------------------

/** Joins an attempt's lines. Each close replaces the previous one; notes accumulate. */
export function mergeAttempts(lines: readonly LedgerLine[]): AttemptView[] {
  const byID = new Map<string, AttemptView>()
  for (const line of lines) {
    if (line.t === "baseline" || line.t === "card" || line.t === "canary") continue
    if (line.t === "open") {
      byID.set(line.attemptID, { attemptID: line.attemptID, open: line, tunes: [], needs: [], corrections: 0 })
      continue
    }
    const view = byID.get(line.attemptID)
    if (!view) continue
    switch (line.t) {
      case "link":
        view.child = line.childSessionID
        view.role = line.role
        if (line.requestedModel) view.requestedModel = line.requestedModel
        break
      case "tune":
        view.tunes.push(line)
        break
      case "needs":
        view.needs.push(line.kind)
        break
      case "correction":
        view.corrections++
        break
      case "close":
        view.close = line
        break
      case "note":
        if (line.verified !== undefined) view.verified = line.verified
        if (line.verifiedNote !== undefined) view.verifiedNote = line.verifiedNote
        if (line.closeNote !== undefined) view.closeNote = line.closeNote
        if (line.oracle) view.oracle = line.oracle
        break
      case "explore":
        view.explore = { explored: line.explored, propensity: line.propensity, ...(line.model ? { model: line.model } : {}) }
        break
    }
  }
  return [...byID.values()]
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** `<stateDirectory>/apex/swarm` (METRICS.md §3). */
export function ledgerDirectory(base: string = stateDirectory()): string {
  return join(base, "apex", "swarm")
}

/** UTC month `AAAA-MM` of an instant. */
export const monthOf = (at: number): string => new Date(at).toISOString().slice(0, 7)

export const ledgerFile = (dir: string, at: number): string => join(dir, `ledger-${monthOf(at)}.jsonl`)

/** Appends a line to the month of its `at`. Throws if the line exceeds 2 KB: the caller logs it. */
export function appendLine(dir: string, line: LedgerLine): void {
  const text = JSON.stringify(line)
  if (Buffer.byteLength(text, "utf8") + 1 > LINE_MAX_BYTES) throw new Error(`ledger line over ${LINE_MAX_BYTES} bytes (${line.t})`)
  mkdirSync(dir, { recursive: true })
  appendFileSync(ledgerFile(dir, line.at), `${text}\n`, "utf8")
}

/** All lines of all months, in file order. Broken lines are skipped. */
export function readLedger(dir: string): LedgerLine[] {
  let names: string[]
  try {
    names = readdirSync(dir).filter((name) => /^ledger-\d{4}-\d{2}\.jsonl$/.test(name)).sort()
  } catch {
    return []
  }
  const out: LedgerLine[] = []
  for (const name of names) {
    for (const raw of readFileSync(join(dir, name), "utf8").split("\n")) {
      if (!raw.trim()) continue
      try {
        out.push(JSON.parse(raw) as LedgerLine)
      } catch {
        // line truncated by a cut: ignored
      }
    }
  }
  return out
}

/**
 * Retention: deletes the months before the last `retentionMonths` (including the current one).
 * Under the folder lock: it is the only thing competing with appends. Returns the deleted files.
 */
export function rotateLedger(dir: string, now: number = Date.now(), retentionMonths = RETENTION_MONTHS): string[] {
  let names: string[]
  try {
    names = readdirSync(dir).filter((name) => /^ledger-\d{4}-\d{2}\.jsonl$/.test(name))
  } catch {
    return []
  }
  const current = new Date(now)
  const cutoff = current.getUTCFullYear() * 12 + current.getUTCMonth() - (retentionMonths - 1)
  return withFileLock(join(dir, "ledger"), () => {
    const removed: string[] = []
    for (const name of names) {
      const [year, month] = name.slice("ledger-".length, -".jsonl".length).split("-").map(Number)
      if (year! * 12 + (month! - 1) < cutoff) {
        rmSync(join(dir, name), { force: true })
        removed.push(name)
      }
    }
    return removed
  })
}
