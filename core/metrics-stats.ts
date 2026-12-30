/**
 * Swarm figures (docs/design/METRICS.md §5–§9, F2): `/apex-swarm stats`, `/apex-swarm baseline`
 * and the read-only `apex_swarm_advice` tool. Pure over the attempt ledger (metrics-ledger.ts).
 * `LedgerCache` re-reads a month file only when its size or mtime changes, so the advice answers
 * from memory (§8: under 50 ms, no full rescan per call). The panel is English;
 * the advice is terse English for the model.
 *
 * F3 adds cards in the stats and advice (metrics-cards.ts) and tier proposals (metrics-proposals.ts).
 * F4 adds exploration rows (`[explor.]`, separate from live rows) and `/apex-swarm canary`, which only
 * prints how to run the battery (core/canary.ts). Canary lines never join attempts here.
 * 2.5.2 (plan-2.5.2, decisions 8 to 14): first-try is three-valued and charged to the initial member, reviewers have
 * no first-try, the lean needs separated intervals, the advice reads 30 days and leaves flagged history out.
 * Not yet: decay of old attempts (§7), alias merging of members.
 */

import { readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { canaryCommand } from "./canary.js"
import {
  appendLine,
  LEDGER_VERSION,
  ledgerDirectory,
  mergeAttempts,
  readLedger,
  sizeOf,
  TASK_CLASSES,
  cardKey,
  type AttemptOpen,
  type AttemptView,
  type BaselineLine,
  type CaseCard,
  type LedgerLine,
  type Size,
  type TaskClass,
  type Verdict,
} from "./metrics-ledger.js"
import { personSay, spoken } from "./speaking.js"
import { EN, ES } from "./text/swarm-text.js"
import { formatNumber } from "../gui/i18n.js"

const say = personSay(EN, ES)
/** Stats-table text added in 2.5.2 (kept here: core/text/swarm-text.ts belongs to the /apex-swarm command). */
const sayMore = personSay(
  {
    colUnjudged: "unjudged",
    footUnjudged: "unjudged: no verified note and nothing against first-try; outside k and n. Reviewers (oracle) have no first-try.",
    footFlagged: "left out: {n} flagged ({late} late link, {mismatch} role mismatch, {classRole} class/role): their link or class cannot be trusted.",
  },
  {
    colUnjudged: "sin juzgar",
    footUnjudged: "sin juzgar: sin nota verified y nada en contra de la primera; fuera de k y n. Los revisores (oracle) no tienen «a la primera».",
    footFlagged: "fuera: {n} marcados ({late} enlace tardío, {mismatch} rol distinto, {classRole} clase/rol): su enlace o su clase no son fiables.",
  },
)

const DAY_MS = 86_400_000
/** §13 risk 1: no conclusion below this many attempts per cell. */
export const MIN_CONCLUSION_N = 15
/** §6: pseudo-observations of ratio 1 in the calibration factor. */
const CALIB_K = 5
/** §7: weight of the class prior, in pseudo-observations. */
const PRIOR_W = 4
/** Members with this many judged attempts are listed first in the advice (plan 2.5.2, decision 11). */
export const MIN_LIST_N = 5
/** Days the advice reads by default, as `/apex-swarm stats` (decision 12). */
export const ADVICE_DAYS = 30
/** A link that came this long after its open is not trusted to be that delegation's child (decision 13). */
export const LATE_LINK_MS = 120_000
/** Legacy rows (no plan generation): the only role that may carry each class; another one is flagged (decision 13). */
const LEGACY_ROLE: Partial<Record<TaskClass, string>> = {
  "git-ops": "git-ops",
  review: "oracle",
  visual: "observer",
  "bounded-edit": "fixer",
  "mechanical-refactor": "fixer",
  "integration-test": "fixer",
}
/** Keyword overlap (Jaccard) from which an attempt counts as similar. */
const SIMILAR = 0.2
const SIZES: readonly Size[] = ["S", "M", "L"]
const SEGMENTS = ["prompt", "brief", "catalog"] as const
export type Segment = (typeof SEGMENTS)[number]
const STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "into", "of", "to", "a", "an", "in", "on", "la", "el", "de", "y", "en", "con", "por", "para", "que"])

/** Why an attempt is left out of the advice (decision 13): its link or its class cannot be trusted. */
export type Flag = "late-link" | "role-mismatch" | "class-role"

/** A verdict received by a reviewed attempt. */
export interface Received {
  verdict: "go" | "no-go"
  blockers: number
  by: string
  round: number
  at: number
}

/**
 * What the joined view does not keep and the rules need, read from the rows (`historyOf`, LedgerCache). Without it,
 * `toDone` judges from the view alone: a failed close before the last one and an earlier `verified: false` go unseen.
 */
export interface AttemptHistory {
  /** A `failed` close at any point. */
  failedClose?: boolean
  /** `verified: false` at any point. */
  unverified?: boolean
  /** Verdicts received, derived for a legacy review (its open's `reviews=N`, no `review` note). */
  reviews?: Received[]
  /** A reviewer's attempt: the round of each verdict it gave, read from the reviewed side. */
  rounds?: { verdict: "go" | "no-go"; round: number }[]
}

/** The ledger's `at` of a joined attempt, members and segments, ready for statistics. */
export interface Done {
  attemptID: string
  at: number
  /** `role|provider/model|variant`: the initial member (§5), charged with first-try. */
  member: string
  label: string
  /** The effective member (`actualModel`): minutes and cost stay with it (decision 9). Set by `toDone`; absent means `member`. */
  effective?: string
  effectiveLabel?: string
  cls: TaskClass
  size?: Size
  /**
   * True, false or unjudged (undefined: no `verified` and nothing against it). Always undefined for a reviewer and for
   * a flagged attempt (out of every first-try figure, in every reader).
   */
  first: boolean | undefined
  /** An `oracle` attempt: no first-try of its own (decision 10). */
  reviewer?: true
  /** Left out of the advice (decision 13). */
  flag?: Flag
  /** NEEDS rows of the attempt. */
  needs?: number
  /** The plan step's clock (`wallMin`): calibration against `expected` (§6). */
  minutes?: number
  /** The member's own minutes (`memberMin`): the p50 of the stats and the advice (decision 11). */
  memberMin?: number
  expected?: number
  costUSD?: number
  tunes: number
  segments: Partial<Record<Segment, string>>
  text: string
  /** Exploration draw (F4): explored attempts are shown in their own rows. */
  explored: boolean
  propensity?: number
  /** Delegation number of the step: above 1 is a re-delegation (rework, F3, experimental). */
  attempt?: number
  /** `cardKey` of the step: reviewed attempts of one step count as one sequence. */
  stepKey?: string
  /** The first verdict this attempt received. */
  firstReview?: "go" | "no-go"
  /** A reviewer: the verdicts it gave (every one, in order of the rows), and the round of its first go. */
  goGiven?: number
  noGoGiven?: number
  goRound?: number
}

const effectiveOf = (d: Done): string => d.effective ?? d.member

const memberOf = (role: string, ref: string): { key: string; label: string } => {
  const hash = ref.lastIndexOf("#")
  const model = hash > 0 ? ref.slice(0, hash) : ref
  const variant = hash > 0 ? ref.slice(hash + 1) : ""
  return { key: `${role}|${model}|${variant}`, label: `${role} · ${model}${variant ? `#${variant}` : ""}` }
}

/**
 * Flag of an attempt (decision 13), or undefined when its history can be trusted. `late-link` and `class-role` apply
 * to rows written before 2.5.2 only (an open with no `planGen`): since 2.5.2 a child is paired by its mark.
 */
function flagOf(view: AttemptView, cls: TaskClass, role: string): Flag | undefined {
  const legacy = view.open.planGen === undefined
  if (legacy && view.linkAt !== undefined && view.linkAt - view.open.at > LATE_LINK_MS) return "late-link"
  if (view.open.role && view.open.role !== role) return "role-mismatch"
  const only = LEGACY_ROLE[cls]
  if (legacy && only && only !== role) return "class-role"
  return undefined
}

/**
 * One joined attempt → one `Done`, or undefined if it is not a closed delegation with a class and a member.
 * First-try (§5, decision 8): false when the last close is not `delivered`, a close `failed`, `verified` was false,
 * a correction came after a delivery, a tune, or the first verdict received was a no-go; else true with
 * `verified === true`, else unjudged.
 */
export function toDone(view: AttemptView, history: AttemptHistory = {}): Done | undefined {
  const close = view.close
  if (!close || (close.outcome !== "delivered" && close.outcome !== "failed")) return undefined
  const cls = view.open.taskClass
  const role = view.role
  const requested = view.requestedModel ?? view.open.requestedModel
  const effectiveRef = close.actualModel ?? requested
  // The member the child started on (§5). Exploration is the choice of model at launch (switched at the link, before any
  // work), so the drawn model comes first: a later tune's `from` may name the tier's model, which swarm.ts records when
  // the session reports none. Then the first tune's `from`, the requested model, the actual one.
  const drawn = view.explore?.explored ? view.explore.model : undefined
  const initialRef = drawn ?? view.tunes[0]?.from ?? requested ?? close.actualModel
  if (!cls || !role || !effectiveRef || !initialRef) return undefined
  const initial = memberOf(role, initialRef)
  const effective = memberOf(role, effectiveRef)
  const open = view.open
  const segments: Partial<Record<Segment, string>> = {}
  if (open.promptHash) segments.prompt = open.promptHash
  if (open.briefTpl) segments.brief = open.briefTpl
  if (open.catalogFP) segments.catalog = open.catalogFP
  const reviewer = role === "oracle"
  const received = view.reviews.length ? view.reviews : (history.reviews ?? [])
  const against =
    close.outcome !== "delivered" ||
    history.failedClose === true ||
    view.verified === false ||
    history.unverified === true ||
    view.correctionPhases.includes("delivered") ||
    view.tunes.length > 0 ||
    received[0]?.verdict === "no-go"
  const flag = flagOf(view, cls, role)
  const first = reviewer || flag ? undefined : against ? false : view.verified === true ? true : undefined
  // Verdicts given: the reviewer's own notes; when it has none, the ones the reviewed side recorded (`historyOf`).
  const given: readonly { verdict: "go" | "no-go" }[] = view.verdicts.length ? view.verdicts : (history.rounds ?? [])
  const goRound = history.rounds?.find((item) => item.verdict === "go")?.round
  return {
    attemptID: view.attemptID,
    at: open.at,
    member: initial.key,
    label: initial.label,
    effective: effective.key,
    effectiveLabel: effective.label,
    cls,
    size: open.size ?? sizeOf(open.expectedMin),
    first,
    ...(reviewer ? { reviewer: true as const } : {}),
    ...(flag ? { flag } : {}),
    needs: view.needs.length,
    ...(close.wallMin !== undefined ? { minutes: close.wallMin } : {}),
    ...(view.memberMin !== undefined ? { memberMin: view.memberMin } : {}),
    ...(open.expectedMin !== undefined ? { expected: open.expectedMin } : {}),
    ...(close.costUSD !== undefined ? { costUSD: close.costUSD } : {}),
    tunes: view.tunes.length,
    segments,
    text: [open.rationale, view.closeNote].filter(Boolean).join(" "),
    explored: view.explore?.explored === true,
    ...(view.explore ? { propensity: view.explore.propensity } : {}),
    attempt: open.attempt,
    stepKey: cardKey(open),
    ...(received[0] ? { firstReview: received[0].verdict } : {}),
    ...(reviewer ? { goGiven: given.filter((item) => item.verdict === "go").length, noGoGiven: given.filter((item) => item.verdict === "no-go").length } : {}),
    ...(reviewer && goRound !== undefined ? { goRound } : {}),
  }
}

/**
 * What `toDone` needs beyond the view, from the rows in file order: failed closes, `verified: false` notes, and the
 * verdicts of legacy reviews (before 2.5.2 the verdict was noted only on the reviewer's own attempt). A legacy verdict
 * goes to the latest attempt of step `reviews=N` in the reviewer's root and plan generation opened before the review,
 * unless that reviewer has `review` notes of its own.
 */
export function historyOf(lines: readonly LedgerLine[]): Map<string, AttemptHistory> {
  const out = new Map<string, AttemptHistory>()
  const get = (id: string): AttemptHistory => {
    let found = out.get(id)
    if (!found) out.set(id, (found = {}))
    return found
  }
  const opens = new Map<string, AttemptOpen>()
  const byStep = new Map<string, AttemptOpen[]>()
  const roles = new Map<string, string>()
  const marked = new Set<string>()
  const given: { by: string; verdict: Verdict; at: number }[] = []
  const stepOf = (rootID: string, planGen: number | undefined, stepID: number) => `${rootID}|${planGen ?? ""}|${stepID}`
  for (const line of lines) {
    if (line.t === "open") {
      opens.set(line.attemptID, line)
      const key = stepOf(line.rootID, line.planGen, line.stepID)
      byStep.set(key, [...(byStep.get(key) ?? []), line])
    } else if (line.t === "link") {
      roles.set(line.attemptID, line.role)
    } else if (line.t === "close") {
      if (line.outcome === "failed") get(line.attemptID).failedClose = true
    } else if (line.t === "note") {
      if (line.verified === false) get(line.attemptID).unverified = true
      if (line.review) {
        marked.add(line.review.by)
        ;(get(line.review.by).rounds ??= []).push({ verdict: line.review.verdict, round: line.review.round })
      }
      if (line.oracle) given.push({ by: line.attemptID, verdict: line.oracle, at: line.at })
    }
  }
  const rounds = new Map<string, number>()
  for (const item of given) {
    if (marked.has(item.by)) continue
    const open = opens.get(item.by)
    if (!open?.reviews) continue
    const key = stepOf(open.rootID, open.planGen, open.reviews)
    // A reviewer's attempt on that step is never the reviewed one.
    const target = (byStep.get(key) ?? [])
      .filter((candidate) => candidate.at <= open.at && candidate.attemptID !== open.attemptID && (roles.get(candidate.attemptID) ?? candidate.role) !== "oracle")
      .at(-1)
    if (!target) continue
    const round = (rounds.get(key) ?? 0) + 1
    rounds.set(key, round)
    ;(get(target.attemptID).reviews ??= []).push({ verdict: item.verdict.verdict, blockers: item.verdict.blockers, by: item.by, round, at: item.at })
    ;(get(item.by).rounds ??= []).push({ verdict: item.verdict.verdict, round })
  }
  return out
}

/**
 * Closed attempts in the window, minus whatever came before a member's baseline (§2: the person
 * starts a member's history with `/apex-swarm baseline`; without it, the history stays joined). A tiers baseline
 * (`scope: "tiers"`) cuts nothing. `history` (`historyOf`, or `LedgerCache`'s snapshot) completes the first-try rule;
 * it is required so that no reader computes a different first-try for the same attempts.
 */
export function doneList(
  views: readonly AttemptView[],
  baselines: readonly BaselineLine[],
  now: number,
  days: number | undefined,
  history: ReadonlyMap<string, AttemptHistory>,
): Done[] {
  const cut = new Map<string, number>()
  for (const line of baselines) if (line.member) cut.set(line.member, Math.max(cut.get(line.member) ?? 0, line.at))
  const since = days ? now - days * DAY_MS : 0
  const out: Done[] = []
  for (const view of views) {
    const done = toDone(view, history?.get(view.attemptID))
    if (!done || done.at < since || done.at < (cut.get(done.member) ?? 0)) continue
    out.push(done)
  }
  return out
}

/**
 * The tier proposals' input (swarm.ts and ui.ts): every closed attempt with the full first-try rule, flagged ones out.
 */
export function proposalItems(snapshot: { views: readonly AttemptView[]; baselines: readonly BaselineLine[]; history: ReadonlyMap<string, AttemptHistory> }, now: number): Done[] {
  return doneList(snapshot.views, snapshot.baselines, now, undefined, snapshot.history).filter((d) => !d.flag)
}

/** `at` of the last tiers baseline (the last `apex_swarm_models` save), or undefined. */
export function tiersSavedAt(baselines: readonly BaselineLine[]): number | undefined {
  let at: number | undefined
  for (const line of baselines) if (line.scope === "tiers" && (at === undefined || line.at > at)) at = line.at
  return at
}

/** First-try over the whole ledger for `apex_stats` (decision 14): judged, true, unjudged; flagged attempts apart. */
export function ledgerFirstTry(
  snapshot: { views: readonly AttemptView[]; baselines: readonly BaselineLine[]; history: ReadonlyMap<string, AttemptHistory> },
  now: number,
): { k: number; n: number; unjudged: number; flagged: number } {
  const items = doneList(snapshot.views, snapshot.baselines, now, undefined, snapshot.history)
  const kept = items.filter((d) => !d.flag)
  const judged = kept.filter((d) => d.first !== undefined)
  return {
    k: judged.filter((d) => d.first === true).length,
    n: judged.length,
    unjudged: kept.filter((d) => d.first === undefined && !d.reviewer).length,
    flagged: items.length - kept.length,
  }
}

// ---------------------------------------------------------------------------
// Statistics (§6, §7)
// ---------------------------------------------------------------------------

/** Lanczos log-gamma. */
function lnGamma(x: number): number {
  const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61503916999185, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7]
  if (x < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - lnGamma(1 - x)
  const y = x - 1
  let a = c[0]!
  const t = y + 7.5
  for (let i = 1; i < 9; i++) a += c[i]! / (y + i)
  return 0.5 * Math.log(2 * Math.PI) + (y + 0.5) * Math.log(t) - t + Math.log(a)
}

/** Continued fraction of the incomplete beta (Numerical Recipes betacf). */
function betacf(a: number, b: number, x: number): number {
  const FPMIN = 1e-300
  const qab = a + b
  const qap = a + 1
  const qam = a - 1
  let c = 1
  let d = 1 - (qab * x) / qap
  if (Math.abs(d) < FPMIN) d = FPMIN
  d = 1 / d
  let h = d
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2))
    d = 1 + aa * d
    if (Math.abs(d) < FPMIN) d = FPMIN
    c = 1 + aa / c
    if (Math.abs(c) < FPMIN) c = FPMIN
    d = 1 / d
    h *= d * c
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2))
    d = 1 + aa * d
    if (Math.abs(d) < FPMIN) d = FPMIN
    c = 1 + aa / c
    if (Math.abs(c) < FPMIN) c = FPMIN
    d = 1 / d
    const del = d * c
    h *= del
    if (Math.abs(del - 1) < 3e-12) break
  }
  return h
}

/** Regularized incomplete beta I_x(a, b). */
function betainc(x: number, a: number, b: number): number {
  if (x <= 0) return 0
  if (x >= 1) return 1
  const bt = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x))
  return x < (a + 1) / (a + b + 2) ? (bt * betacf(a, b, x)) / a : 1 - (bt * betacf(b, a, 1 - x)) / b
}

/** Quantile of Beta(a, b) by bisection. */
export function betaQuantile(p: number, a: number, b: number): number {
  let lo = 0
  let hi = 1
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2
    if (betainc(mid, a, b) < p) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

/** Posterior Beta(4m + k, 4(1 − m) + n − k) (§7): its 80 % interval and its mean. */
export function posterior(k: number, n: number, m: number): { lo: number; hi: number; mean: number } {
  const a = Math.max(1e-6, PRIOR_W * m + k)
  const b = Math.max(1e-6, PRIOR_W * (1 - m) + n - k)
  return { lo: betaQuantile(0.1, a, b), hi: betaQuantile(0.9, a, b), mean: a / (a + b) }
}

export interface Cell {
  /** Judged attempts (first-try true or false). */
  n: number
  k: number
  /** Attempts with no verdict on first-try (not reviewers). */
  unjudged: number
  /** Attempts with a NEEDS. */
  needs: number
  /** Every attempt of the cell. */
  total: number
  lo: number
  hi: number
  mean: number
  escalations: number
  median?: number
  cost?: number
  /** Real minutes ÷ estimated minutes, shrunk to 1 (§6). */
  calib?: number
  calibN: number
}

const median = (sorted: readonly number[]): number | undefined =>
  sorted.length === 0 ? undefined : sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2

/** Class rate over the judged attempts of all members (§7 prior m). Without data, one half. */
export function classRate(items: readonly Done[]): number {
  const judged = items.filter((d) => d.first !== undefined)
  return judged.length ? judged.filter((d) => d.first === true).length / judged.length : 0.5
}

/**
 * k of n over the judged attempts of `items` (unjudged counted apart). Minutes, calibration and cost come from
 * `spend`: the attempts whose effective member is this one (decision 9); by default the same list.
 */
export function cellOf(items: readonly Done[], m: number, spend: readonly Done[] = items): Cell {
  const judged = items.filter((d) => d.first !== undefined)
  const n = judged.length
  const k = judged.filter((d) => d.first === true).length
  const minutes = spend.flatMap((d) => (d.memberMin !== undefined ? [d.memberMin] : [])).sort((x, y) => x - y)
  const logs = spend.flatMap((d) => (d.minutes! > 0 && d.expected! > 0 ? [Math.log(d.minutes! / d.expected!)] : []))
  const costs = spend.flatMap((d) => (d.costUSD !== undefined ? [d.costUSD] : []))
  const p = posterior(k, n, m)
  const mid = median(minutes)
  return {
    n,
    k,
    unjudged: items.filter((d) => d.first === undefined && !d.reviewer && !d.flag).length,
    needs: items.filter((d) => (d.needs ?? 0) > 0).length,
    total: items.length,
    lo: p.lo,
    hi: p.hi,
    mean: p.mean,
    escalations: items.reduce((sum, d) => sum + d.tunes, 0),
    ...(mid !== undefined ? { median: mid } : {}),
    ...(costs.length ? { cost: costs.reduce((sum, c) => sum + c, 0) } : {}),
    ...(logs.length ? { calib: Math.exp(logs.reduce((sum, x) => sum + x, 0) / (logs.length + CALIB_K)) } : {}),
    calibN: logs.length,
  }
}

const group = <T>(list: readonly T[], key: (item: T) => string): Map<string, T[]> => {
  const map = new Map<string, T[]>()
  for (const item of list) map.set(key(item), [...(map.get(key(item)) ?? []), item])
  return map
}

// ---------------------------------------------------------------------------
// /apex-swarm stats (for the person, in their language)
// ---------------------------------------------------------------------------

export interface StatRow {
  label: string
  cls: TaskClass
  cell: Cell
  /** Pooled over the class: the reference line. */
  base?: boolean
}

/** Rows per class: member × class, then its segment views (not partitions), then the class baseline. */
export function statRows(items: readonly Done[], segment?: Segment): StatRow[] {
  // Exploration (F4) is its own block, with the same prior as the live rows of its class.
  const live = items.filter((d) => !d.explored)
  const explored = items.filter((d) => d.explored)
  return [...rowsOf(live, items, segment, ""), ...rowsOf(explored, items, segment, say("explored"))]
}

function rowsOf(items: readonly Done[], all: readonly Done[], segment: Segment | undefined, suffix: string): StatRow[] {
  const rows: StatRow[] = []
  for (const cls of TASK_CLASSES) {
    const inClass = items.filter((d) => d.cls === cls)
    if (inClass.length === 0) continue
    const m = classRate(all.filter((d) => d.cls === cls))
    const members = [...group(inClass, (d) => d.member).entries()].sort(([a], [b]) => a.localeCompare(b))
    for (const [key, list] of members) {
      rows.push({ label: `${list[0]!.label}${suffix}`, cls, cell: cellOf(list, m, inClass.filter((d) => effectiveOf(d) === key)) })
      if (segment) {
        const values = [...group(list, (d) => d.segments[segment] ?? say("noData")).entries()].sort(([a], [b]) => a.localeCompare(b))
        for (const [value, sub] of values) rows.push({ label: `  ↳ ${value}${suffix}`, cls, cell: cellOf(sub, m) })
      }
    }
    rows.push({ label: `(base)${suffix}`, cls, cell: cellOf(inClass, m), base: true })
  }
  return rows
}

const fixed = (value: number, digits: number): string => formatNumber(spoken(), value, { minimumFractionDigits: digits, maximumFractionDigits: digits })
const pct = (value: number): string => `${Math.round(value * 100)}`

export function renderSwarmStats(given: readonly Done[], options: { days: number; cls?: TaskClass; segment?: Segment }): string {
  // Flagged attempts (METRICS §7) are out of every first-try figure: left out of the table and counted on one line.
  const flagged = given.filter((d) => d.flag)
  const items = given.filter((d) => !d.flag)
  const flagLine = flagged.length
    ? sayMore("footFlagged", {
        n: flagged.length,
        late: flagged.filter((d) => d.flag === "late-link").length,
        mismatch: flagged.filter((d) => d.flag === "role-mismatch").length,
        classRole: flagged.filter((d) => d.flag === "class-role").length,
      })
    : ""
  if (items.length === 0) return [say("none", { days: options.days }), flagLine].filter(Boolean).join("\n")
  const rows = statRows(items, options.segment)
  const header = [say("colMember"), say("colClass"), say("colTasks"), say("colFirst"), sayMore("colUnjudged"), say("colEscalations"), say("colMedian"), say("colCost"), say("colCalibration")]
  const body = rows.map((row) => {
    const c = row.cell
    return [
      row.label,
      row.cls,
      String(c.total),
      c.n ? say("first", { k: c.k, n: c.n, lo: pct(c.lo), hi: pct(c.hi) }) : "—",
      String(c.unjudged),
      String(c.escalations),
      c.median !== undefined ? fixed(c.median, 1) : "—",
      c.cost !== undefined ? `$${fixed(c.cost, 2)}` : "—",
      c.calib !== undefined ? `${fixed(c.calib, 1)}× (n ${c.calibN})` : "—",
    ]
  })
  const all = [header, ...body]
  const widths = header.map((_, i) => Math.max(...all.map((row) => (row[i] ?? "").length)))
  const line = (row: string[]) => row.map((cell, i) => (i <= 1 ? cell.padEnd(widths[i] ?? 0) : cell.padStart(widths[i] ?? 0))).join("  ")
  const thin = rows.some((row) => !row.base && row.cell.n < MIN_CONCLUSION_N)
  const reworked = items.filter((d) => (d.attempt ?? 1) > 1).length
  return [
    say("head", { days: options.days, cls: options.cls ? say("headClass", { cls: options.cls }) : "" }),
    ...all.map(line),
    say("footFirst"),
    sayMore("footUnjudged"),
    flagLine,
    say("footBase", { segment: options.segment ? say("footSegment", { segment: options.segment }) : "" }).trimEnd(),
    say("footRework", { n: reworked, total: items.length }),
    thin ? say("footThin", { n: MIN_CONCLUSION_N }) : "",
  ]
    .filter(Boolean)
    .join("\n")
}

// ---------------------------------------------------------------------------
// apex_swarm_advice (English, terse, for build and plan)
// ---------------------------------------------------------------------------

export const terms = (text: string | undefined): Set<string> =>
  new Set(
    String(text ?? "")
      .toLowerCase()
      .split(/[^\p{L}\p{N}_-]+/u)
      .filter((word) => word.length > 2 && !STOP.has(word)),
  )

export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let both = 0
  for (const word of a) if (b.has(word)) both++
  return both / (a.size + b.size - both)
}

export interface AdviceQuery {
  cls: TaskClass
  size?: Size
  keywords?: string
}

/** Confidence labels of METRICS §8. */
export function confidenceOf(n: number, top?: { lo: number }, second?: { hi: number }): "prior" | "low" | "medium" | "high" {
  if (n < 3) return "prior"
  if (n < 5) return "low"
  if (n < 10) return "medium"
  return !second || (top && top.lo > second.hi) ? "high" : "medium"
}

/**
 * Best case card for the step (§8): same class, size adjacent, keyword overlap from SIMILAR, and an
 * approach (cards without one stay out). Undefined if none is similar enough.
 */
export function matchCard(cards: readonly CaseCard[], query: AdviceQuery, keywords: ReadonlySet<string>): CaseCard | undefined {
  const sizeIndex = query.size ? SIZES.indexOf(query.size) : -1
  let best: { card: CaseCard; sim: number } | undefined
  for (const card of cards) {
    if (card.taskClass !== query.cls || !card.approach) continue
    if (sizeIndex >= 0) {
      const index = card.size ? SIZES.indexOf(card.size) : -1
      if (index < 0 || Math.abs(index - sizeIndex) > 1) continue
    }
    const sim = jaccard(terms(`${card.summary} ${card.approach}`), keywords)
    if (sim >= SIMILAR && (!best || sim > best.sim)) best = { card, sim }
  }
  return best?.card
}

/** One advice line from a card: member, first try, retried or unjudged, minutes, approach (≤ 140 chars). */
/**
 * What a card says about first-try. A card written before 2.5.2 has no `unjudged` field, so its `firstTry: false` may
 * mean nobody judged it: it says "retried" only when its own data shows a failure, a correction or an escalation.
 */
const cardTry = (card: CaseCard): string => {
  if (card.firstTry) return "first try"
  if (card.unjudged) return "unjudged"
  const shown = card.outcome === "failed" || card.traps.some((trap) => trap.startsWith("corrected") || trap.startsWith("escalated"))
  return shown ? "retried" : "first try unknown"
}

const caseLine = (card: CaseCard): string => {
  const [role = "", model = "", variant = ""] = card.member.split("|")
  const label = `${role} · ${model}${variant ? `#${variant}` : ""}`
  const minutes = card.minutes !== undefined ? `, ${Math.round(card.minutes)} min` : ""
  return `case: ${label}, ${cardTry(card)}${minutes}: ${(card.approach ?? "").slice(0, 140)}`
}

export interface AdviceContext {
  /** Now, for the window. Without it every attempt given is read. */
  now?: number
  /** Window in days (default `ADVICE_DAYS`). */
  days?: number
  /** `at` of the last tiers baseline: each member line says how many attempts it has since. */
  tiersAt?: number
}

const FLAG_TEXT: Record<Flag, string> = { "late-link": "late link", "role-mismatch": "role mismatch", "class-role": "class/role" }
const day = (at: number): string => new Date(at).toISOString().slice(0, 10)

/**
 * Compact advice (§8, plan 2.5.2 decisions 8 to 13): the last `ADVICE_DAYS` days, this size and adjacent, flagged
 * attempts left out and counted on their own line. Workers: k of n judged first-try by initial member, unjudged and
 * NEEDS counts, members with n ≥ `MIN_LIST_N` first; a lean only when the leader has n ≥ `MIN_CONCLUSION_N` and its
 * 80 % interval does not overlap the runner-up's. Reviewers (`review` class): no first-try; n, minutes, cost, go and
 * no-go, round of the go, and the share of reviewed steps accepted at their first review.
 * With a matching card (§8) it shows 2 members and the card last.
 */
export function adviceText(items: readonly Done[], query: AdviceQuery, cards: readonly CaseCard[] = [], context: AdviceContext = {}): string {
  const days = context.days ?? ADVICE_DAYS
  const since = context.now !== undefined ? context.now - days * DAY_MS : -Infinity
  const sizeIndex = query.size ? SIZES.indexOf(query.size) : -1
  const keywords = terms(query.keywords)
  const inScope = (d: Done): boolean => {
    if (d.cls !== query.cls) return false
    if (sizeIndex < 0) return true
    const index = d.size ? SIZES.indexOf(d.size) : -1
    return index >= 0 && Math.abs(index - sizeIndex) <= 1
  }
  const windowed = items.filter((d) => d.at >= since)
  const scoped = windowed.filter(inScope)
  const flagged = scoped.filter((d) => d.flag)
  const matched = scoped.filter((d) => !d.flag)
  const tiersAt = context.tiersAt
  const sinceTiers = (key: string, side: "member" | "effective"): string =>
    tiersAt === undefined ? "" : `, ${items.filter((d) => !d.flag && inScope(d) && d.at >= tiersAt && (side === "member" ? d.member : effectiveOf(d)) === key).length} since tiers saved`
  const head = `[apex · swarm] ${query.cls}${query.size ? `/${query.size} (${query.size} and adjacent)` : ""}, last ${days} days`
  const flagLine = flagged.length
    ? `left out: ${flagged.length} flagged (${(Object.keys(FLAG_TEXT) as Flag[]).map((flag) => `${flagged.filter((d) => d.flag === flag).length} ${FLAG_TEXT[flag]}`).join(", ")})`
    : ""
  const tiersNote = tiersAt !== undefined ? `, tiers saved ${day(tiersAt)}` : ""
  if (matched.length === 0) return [`${head}: no closed attempts. Use the step estimate.`, flagLine].filter(Boolean).join("\n")
  const card = matchCard(cards, query, keywords)
  const shown = card ? 2 : 3
  const similarOf = (list: readonly Done[]) => list.filter((d) => jaccard(terms(d.text), keywords) >= SIMILAR).length
  const similar = keywords.size ? `, ${similarOf(matched)} similar` : ""
  const lines: string[] = []

  if (query.cls === "review") {
    const reviewers = [...group(matched, effectiveOf).entries()]
      .map(([key, list]) => ({ key, list, label: list[0]!.effectiveLabel ?? list[0]!.label }))
      .sort((x, y) => y.list.length - x.list.length || x.label.localeCompare(y.label))
    lines.push(`${head}: ${matched.length} closed${similar}${tiersNote}`)
    if (flagLine) lines.push(flagLine)
    for (const reviewer of reviewers.slice(0, shown)) {
      const list = reviewer.list
      const mid = median(list.flatMap((d) => (d.memberMin !== undefined ? [d.memberMin] : [])).sort((x, y) => x - y))
      const costs = list.flatMap((d) => (d.costUSD !== undefined ? [d.costUSD] : []))
      const rounds = list.flatMap((d) => (d.goRound !== undefined ? [d.goRound] : [])).sort((x, y) => x - y)
      lines.push(
        `${reviewer.label}: n ${list.length}` +
          (mid !== undefined ? `, p50 ${Math.round(mid)} min` : "") +
          (costs.length ? `, $${costs.reduce((sum, c) => sum + c, 0).toFixed(2)}` : "") +
          `, go ${list.reduce((sum, d) => sum + (d.goGiven ?? 0), 0)}, no-go ${list.reduce((sum, d) => sum + (d.noGoGiven ?? 0), 0)}` +
          (rounds.length ? `, go at round ${median(rounds)} (p50, n ${rounds.length})` : "") +
          sinceTiers(reviewer.key, "effective"),
      )
    }
    // Reviewed steps of any class in the window: the first verdict of each step, from its earliest reviewed attempt.
    const steps = new Map<string, Done>()
    for (const d of windowed)
      if (d.firstReview && !d.flag) {
        const key = d.stepKey ?? d.attemptID
        const seen = steps.get(key)
        if (!seen || d.at < seen.at) steps.set(key, d)
      }
    const accepted = [...steps.values()].filter((d) => d.firstReview === "go").length
    lines.push(`accepted at first review: ${accepted} of ${steps.size} reviewed steps. No lean: a review has no first-try.`)
    if (card) lines.push(caseLine(card))
    return lines.join("\n")
  }

  const m = classRate(matched)
  const judged = matched.filter((d) => d.first !== undefined).length
  const unjudged = matched.filter((d) => d.first === undefined && !d.reviewer).length
  const members = [...group(matched, (d) => d.member).entries()]
    .map(([key, list]) => ({ key, list, cell: cellOf(list, m, matched.filter((d) => effectiveOf(d) === key)), label: list[0]!.label }))
    .sort((x, y) => Number(y.cell.n >= MIN_LIST_N) - Number(x.cell.n >= MIN_LIST_N) || y.cell.mean - x.cell.mean || y.cell.n - x.cell.n)
  lines.push(`${head}: ${matched.length} closed, ${judged} judged, ${unjudged} unjudged${similar}${tiersNote}`)
  if (flagLine) lines.push(flagLine)
  for (const member of members.slice(0, shown)) {
    const c = member.cell
    lines.push(
      `${member.label}: ${c.k} of ${c.n} first-try (80%: ${pct(c.lo)}-${pct(c.hi)}%), ${c.unjudged} unjudged, ${c.needs} NEEDS` +
        (c.median !== undefined ? `, p50 ${Math.round(c.median)} min` : "") +
        (c.calib !== undefined ? `, real ${c.calib.toFixed(1)}x est (n ${c.calibN})` : "") +
        sinceTiers(member.key, "member"),
    )
  }
  const top = members[0]
  const second = members[1]
  const confidence = confidenceOf(judged, top?.cell, second?.cell)
  const lean = !top || top.cell.n < MIN_CONCLUSION_N
    ? `no lean: leader n < ${MIN_CONCLUSION_N}`
    : !second
      ? "no lean: no other member to compare"
      : top.cell.lo <= second.cell.hi
        ? "no lean: 80% intervals overlap"
        : `lean: ${top.label}`
  // With no lean, a confidence word would read as a verdict on a member: only the judged n and the reason.
  lines.push(lean.startsWith("lean:") ? `confidence: ${confidence} (judged n ${judged}). ${lean}` : `judged n ${judged}. ${lean}`)
  if (card) lines.push(caseLine(card))
  return lines.join("\n")
}

/** Validates the tool input and answers; bad input gets a one-line correction, not a throw. */
export function adviceReport(input: unknown, cache: LedgerCache, now: number): string {
  const raw = (input ?? {}) as { class?: unknown; size?: unknown; keywords?: unknown }
  if (!(TASK_CLASSES as readonly string[]).includes(String(raw.class))) return `Unknown class. Use one of: ${TASK_CLASSES.join(", ")}.`
  const size = raw.size === undefined ? undefined : (SIZES as readonly string[]).includes(String(raw.size)) ? (String(raw.size) as Size) : undefined
  if (raw.size !== undefined && size === undefined) return "Unknown size. Use S, M or L."
  const snapshot = cache.get()
  const items = doneList(snapshot.views, snapshot.baselines, now, undefined, snapshot.history)
  const tiersAt = tiersSavedAt(snapshot.baselines)
  return adviceText(items, { cls: raw.class as TaskClass, ...(size ? { size } : {}), keywords: String(raw.keywords ?? "").slice(0, 500) }, snapshot.cards, {
    now,
    days: ADVICE_DAYS,
    ...(tiersAt !== undefined ? { tiersAt } : {}),
  })
}

// ---------------------------------------------------------------------------
// /apex-swarm command
// ---------------------------------------------------------------------------

/** Finds one member by label, key or role. Returns the key, or an error for the person. */
export function resolveMember(items: readonly Done[], arg: string): { member: string } | { error: string } {
  const norm = (text: string) => text.toLowerCase().replace(/[|·#]/g, " ").replace(/\s+/g, " ").trim()
  const wanted = norm(arg)
  const found = [...new Map(items.map((d) => [d.member, d] as const)).values()].filter(
    (d) => norm(d.label) === wanted || norm(d.member) === wanted || norm(d.member.split("|")[0]!) === wanted,
  )
  if (found.length === 0) return { error: say("noMember", { name: arg }) }
  if (found.length > 1) return { error: say("manyMembers", { name: arg, list: found.map((d) => d.label).join(", ") }) }
  return { member: found[0]!.member }
}

/** Runs `/apex-swarm …`. `now` is injected for tests. Baseline writes one line to the ledger. */
export function swarmCommand(argument: string, cache: LedgerCache, now: number): string {
  const [sub = "stats", ...rest] = argument.trim().split(/\s+/).filter(Boolean)
  const snapshot = cache.get()
  if (sub === "stats") {
    let days = 30
    let cls: TaskClass | undefined
    let segment: Segment | undefined
    for (const token of rest) {
      const [key = "", value = ""] = token.split("=")
      if (key === "class" && (TASK_CLASSES as readonly string[]).includes(value)) cls = value as TaskClass
      else if (key === "days" && Number.isInteger(Number(value)) && Number(value) > 0 && Number(value) <= 365) days = Number(value)
      else if (key === "segment" && (SEGMENTS as readonly string[]).includes(value)) segment = value as Segment
      else return say("badOption", { option: token, usage: say("usage") })
    }
    const items = doneList(snapshot.views, snapshot.baselines, now, days, snapshot.history).filter((d) => !cls || d.cls === cls)
    return renderSwarmStats(items, { days, ...(cls ? { cls } : {}), ...(segment ? { segment } : {}) })
  }
  if (sub === "baseline") {
    const arg = rest.join(" ")
    if (!arg) return say("usage")
    const resolved = resolveMember(doneList(snapshot.views, [], now, undefined, snapshot.history), arg)
    if ("error" in resolved) return resolved.error
    appendLine(cache.dir, { t: "baseline", v: LEDGER_VERSION, at: now, member: resolved.member })
    return say("baseline", { member: resolved.member.split("|").join(" · ") })
  }
  if (sub === "canary") return canaryCommand(rest)
  return say("usage")
}

// ---------------------------------------------------------------------------
// Cache (the ledger is read when its files change, not on every call)
// ---------------------------------------------------------------------------

/** Name, size and mtime of each month file: changes whenever a line is appended or rotated. */
export function fingerprint(dir: string): string {
  try {
    const names = readdirSync(dir)
      .filter((name) => /^ledger-\d{4}-\d{2}\.jsonl$/.test(name))
      .sort()
    return names.map((name) => {
      const st = statSync(join(dir, name))
      return `${name}:${st.size}:${st.mtimeMs}`
    }).join("|")
  } catch {
    // Unreadable or vanished between calls: force a reread, which handles a missing folder.
    return `!${Date.now()}`
  }
}

/** One card per step (`cardKey`: root, plan generation, step): the last line of the file wins (§8). */
export function cardsOf(lines: readonly LedgerLine[]): CaseCard[] {
  const byID = new Map<string, CaseCard>()
  for (const line of lines) if (line.t === "card") byID.set(line.id, line)
  return [...byID.values()]
}

export interface LedgerSnapshot {
  views: AttemptView[]
  baselines: BaselineLine[]
  cards: CaseCard[]
  /** What the first-try rule needs beyond the views (`historyOf`). */
  history: Map<string, AttemptHistory>
}

export class LedgerCache {
  private key = "\u0000"
  private snapshot: LedgerSnapshot = { views: [], baselines: [], cards: [], history: new Map() }

  constructor(readonly dir: string) {}

  get(): LedgerSnapshot {
    const key = fingerprint(this.dir)
    if (key !== this.key || key.startsWith("!")) {
      const lines = readLedger(this.dir)
      this.snapshot = {
        views: mergeAttempts(lines),
        baselines: lines.filter((line): line is BaselineLine => line.t === "baseline"),
        cards: cardsOf(lines),
        history: historyOf(lines),
      }
      this.key = key
    }
    return this.snapshot
  }
}

/**
 * The key changes whenever the snapshot or the view gains a field its readers rely on: an update followed by
 * `opencode reload` keeps the old module's cache on `globalThis`, and its views would lack the new fields (v2, 2.5.2:
 * `history`, `reviews`, `verdicts`, `correctionPhases`).
 */
const CACHE = Symbol.for("apex.metrics.stats.v2")

/** The process cache for the default ledger folder (survives hot reloads, like sharedTracker). */
export function sharedLedgerCache(): LedgerCache {
  const bag = globalThis as Record<symbol, LedgerCache | undefined>
  const dir = ledgerDirectory()
  if (!bag[CACHE] || bag[CACHE].dir !== dir) bag[CACHE] = new LedgerCache(dir)
  return bag[CACHE]
}
