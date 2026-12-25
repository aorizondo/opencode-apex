/**
 * Proposal envelope (WORKBENCH.md D10, §2 "Proposal autonomy ceilings", W12). One record per proposal, whatever
 * produced it: route (metrics), memory, prompt or agent-append text, user file (AGENTS.md, skills), maintenance.
 *
 * Pure rules and the store. The store is `<stateDirectory>/apex/workbench/proposals.jsonl`: one full envelope per
 * line, appended on every change; the last line of an id wins. Nothing here calls a model or the network.
 *
 * Ceilings (the highest mode a kind may be applied at, before the `workbench.autonomy` cap):
 *   memory → unattended (daily cap); route and prompt → unattended only with canary data and n ≥ 15 (METRICS §10),
 *   otherwise supervised; userFile, maintenance and hex (Hex vocabulary, core/hex-adapter.ts) → supervised, never higher.
 */

import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { stateDirectory } from "./server-endpoint.js"
import { MIN_CONCLUSION_N } from "./metrics-stats.js"
import type { RouteFinding } from "./metrics-proposals.js"

export const PROPOSAL_KINDS = ["memory", "route", "prompt", "userFile", "maintenance", "hex"] as const
export type ProposalKind = (typeof PROPOSAL_KINDS)[number]

/** `workbench.autonomy`. `manual` is viewer only. */
export const AUTONOMY_LEVELS = ["manual", "supervised", "unattended"] as const
export type Autonomy = (typeof AUTONOMY_LEVELS)[number]

/** How a change is applied: `supervised` (the person approved) or `unattended` (automatic, within the cap). */
export type ApplyMode = "supervised" | "unattended"

export const PROPOSAL_STATUSES = ["pending", "applied", "rejected", "reverted"] as const
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number]

export const DAY_MS = 24 * 60 * 60 * 1000
export const DEFAULT_WATCH_DAYS = 7
export const DEFAULT_UNATTENDED_CAP = 3

export interface WatchWindow {
  /** Epoch ms after which the change is kept without further checks. */
  readonly until: number
  /** Route: the bar the promoted member must not fall under (the displaced candidate's lower bound). */
  readonly bar?: number
}

/** Snapshot taken before an apply: whatever the adapter needs to restore the previous state. */
export type Snapshot = unknown

export interface Proposal {
  readonly id: string
  readonly kind: ProposalKind
  readonly status: ProposalStatus
  readonly createdAt: number
  readonly updatedAt: number
  readonly evidence: string
  readonly diff: string
  /** Highest mode this proposal may be applied at, from its kind and data. */
  readonly ceiling: ApplyMode
  /** How it was applied. Set on apply and kept after a revert (the daily cap counts applies). */
  readonly mode?: ApplyMode
  readonly appliedAt?: number
  /** Kind-specific input for the adapter (route: tier and order; memory: id and by). */
  readonly payload: Readonly<Record<string, unknown>>
  readonly snapshot?: Snapshot
  readonly watch?: WatchWindow
  /** Supervised apply that regressed in the watch window: the person is asked to revert. */
  readonly revertProposed?: boolean
  readonly reason?: string
  /** Failed engine operations (apply or revert) so far. The auto pass backs off and stops at MAX_PROPOSAL_FAILURES. */
  readonly failures?: number
}

/** Failed attempts after which the auto pass stops trying a proposal (the person can still apply or revert it). */
export const MAX_PROPOSAL_FAILURES = 3
/** Base wait before the auto pass retries a failed apply; the wait grows by one base per failure. */
export const APPLY_RETRY_MS = 60 * 60 * 1000

/** May the auto pass try this pending proposal now? Failed ones wait `APPLY_RETRY_MS * failures`, then stop. */
export function autoRetryDue(proposal: Pick<Proposal, "failures" | "updatedAt">, now: number): boolean {
  const failures = proposal.failures ?? 0
  if (failures === 0) return true
  if (failures >= MAX_PROPOSAL_FAILURES) return false
  return now - proposal.updatedAt >= APPLY_RETRY_MS * failures
}

export const rank = (level: Autonomy | ApplyMode): number => (level === "manual" ? 0 : level === "supervised" ? 1 : 2)

/** The highest mode a kind may be applied at. `canary` is METRICS §10: canary data exists. */
export function kindCeiling(kind: ProposalKind, data: { readonly canary?: boolean; readonly n?: number } = {}): ApplyMode {
  if (kind === "memory") return "unattended"
  if (kind === "route" || kind === "prompt") return data.canary && (data.n ?? 0) >= MIN_CONCLUSION_N ? "unattended" : "supervised"
  return "supervised"
}

/** The mode a proposal may reach under the autonomy setting: the lower of the two. `manual` gives none. */
export function effectiveCeiling(proposal: Pick<Proposal, "ceiling">, autonomy: Autonomy): ApplyMode | undefined {
  if (rank(autonomy) === 0) return undefined
  return rank(proposal.ceiling) <= rank(autonomy) ? proposal.ceiling : (autonomy as ApplyMode)
}

/** Unattended applies made on the UTC day of `now`. */
export function appliedTodayUnattended(all: readonly Proposal[], now: number): number {
  const start = Math.floor(now / DAY_MS) * DAY_MS
  return all.filter((p) => p.kind !== "hex" && p.mode === "unattended" && p.appliedAt !== undefined && p.appliedAt >= start && p.appliedAt < start + DAY_MS).length
}

export type ApplyDecision = { readonly ok: true; readonly mode: ApplyMode } | { readonly ok: false; readonly code: string; readonly reason: string }

/**
 * May this proposal be applied now?
 *  - `person`: the person approved. Needs autonomy ≥ supervised; applies as `supervised`, which every ceiling allows.
 *  - `auto`: the engine. Needs autonomy `unattended`, a proposal ceiling of `unattended`, and daily cap left.
 */
export function applyDecision(
  proposal: Proposal,
  by: "person" | "auto",
  ctx: { readonly autonomy: Autonomy; readonly cap: number; readonly all: readonly Proposal[]; readonly now: number },
): ApplyDecision {
  if (proposal.status !== "pending") return { ok: false, code: "not-pending", reason: `proposal is ${proposal.status}` }
  if (ctx.autonomy === "manual") return { ok: false, code: "manual", reason: "workbench.autonomy is manual: viewer only" }
  if (by === "person") return { ok: true, mode: "supervised" }
  if (ctx.autonomy !== "unattended") return { ok: false, code: "supervised", reason: "waits for the person" }
  if (proposal.ceiling !== "unattended") return { ok: false, code: "ceiling", reason: `ceiling is ${proposal.ceiling}` }
  if (appliedTodayUnattended(ctx.all, ctx.now) >= ctx.cap) return { ok: false, code: "daily-cap", reason: `daily cap of ${ctx.cap} reached` }
  return { ok: true, mode: "unattended" }
}

/** Live data for the watch window: the promoted member's interval, and the displaced member's over the same period. */
export interface Observed {
  readonly hi: number
  readonly n: number
  readonly displaced?: { readonly lo: number; readonly n: number }
}

/**
 * Watch rule (W12, METRICS §10): a route whose promoted member's interval tops out below the bar regressed. The bar is
 * the displaced member's lower bound over the same period when it has enough attempts (same-period comparison, so a
 * class-wide drop does not revert); otherwise the bar frozen at proposal time.
 */
export function regressed(watch: WatchWindow | undefined, observed: Observed | undefined): boolean {
  if (!watch || !observed) return false
  const sameBar = observed.displaced && observed.displaced.n >= MIN_CONCLUSION_N ? observed.displaced.lo : undefined
  const bar = sameBar ?? watch.bar
  if (bar === undefined) return false
  return observed.n >= MIN_CONCLUSION_N && observed.hi < bar
}

export function newProposal(input: {
  readonly kind: ProposalKind
  readonly evidence: string
  readonly diff: string
  readonly payload: Readonly<Record<string, unknown>>
  readonly ceiling: ApplyMode
  readonly now?: number
}): Proposal {
  const now = input.now ?? Date.now()
  return {
    id: randomUUID(),
    kind: input.kind,
    status: "pending",
    createdAt: now,
    updatedAt: now,
    evidence: input.evidence,
    diff: input.diff,
    ceiling: input.ceiling,
    payload: input.payload,
  }
}

/** Route producer: a metrics finding (core/metrics-proposals.ts `routeFindings`) as an envelope. */
export function routeProposal(finding: RouteFinding, canary: boolean, now?: number): Proposal {
  return newProposal({
    kind: "route",
    evidence: finding.text,
    diff: `tier ${finding.tier}: ${finding.order.join(" > ")}`,
    payload: { tier: finding.tier, order: [...finding.order], displaced: finding.displaced, bar: finding.displacedLo },
    ceiling: kindCeiling("route", { canary, n: finding.n }),
    now,
  })
}

// ---------- store ----------

export const PROPOSALS_FILE = "proposals.jsonl"

/** `<stateDirectory>/apex/workbench` (WORKBENCH §2). */
export function workbenchDirectory(base: string = stateDirectory()): string {
  return join(base, "apex", "workbench")
}

/** Folds the log: the last line of each id wins. Unreadable lines are skipped. */
export function readProposals(dir: string): Proposal[] {
  let raw: string
  try {
    raw = readFileSync(join(dir, PROPOSALS_FILE), "utf8")
  } catch {
    return []
  }
  const byId = new Map<string, Proposal>()
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line) as Proposal
      if (typeof parsed.id === "string" && typeof parsed.kind === "string") byId.set(parsed.id, parsed)
    } catch {
      // A torn line is skipped; the next write of that proposal repairs it.
    }
  }
  return [...byId.values()]
}

export function saveProposal(dir: string, proposal: Proposal): void {
  mkdirSync(dir, { recursive: true })
  appendFileSync(join(dir, PROPOSALS_FILE), `${JSON.stringify(proposal)}\n`)
}
