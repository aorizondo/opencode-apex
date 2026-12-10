/**
 * Swarm figures (docs/design/METRICS.md §5–§9, F2): `/apex-swarm stats`, `/apex-swarm baseline`
 * and the read-only `apex_swarm_advice` tool. Pure over the attempt ledger (metrics-ledger.ts).
 * `LedgerCache` re-reads a month file only when its size or mtime changes, so the advice answers
 * from memory (§8: under 50 ms, no full rescan per call). The panel is Spanish for the person;
 * the advice is terse English for the model.
 *
 * F3 adds cards in the stats and advice (metrics-cards.ts) and tier proposals (metrics-proposals.ts).
 * F4 adds exploration rows (`[explor.]`, separate from live rows) and `/apex-swarm canary`, which only
 * prints how to run the battery (core/canary.ts). Canary lines never join attempts here.
 * Not yet: decay of old attempts (§7).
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
  type AttemptView,
  type BaselineLine,
  type CaseCard,
  type LedgerLine,
  type Size,
  type TaskClass,
} from "./metrics-ledger.js"

const DAY_MS = 86_400_000
/** §13 risk 1: no conclusion below this many attempts per cell. */
export const MIN_CONCLUSION_N = 15
/** §6: pseudo-observations of ratio 1 in the calibration factor. */
const CALIB_K = 5
/** §7: weight of the class prior, in pseudo-observations. */
const PRIOR_W = 4
/** Keyword overlap (Jaccard) from which an attempt counts as similar. */
const SIMILAR = 0.2
const SIZES: readonly Size[] = ["S", "M", "L"]
const SEGMENTS = ["prompt", "brief", "catalog"] as const
export type Segment = (typeof SEGMENTS)[number]
const STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "into", "of", "to", "a", "an", "in", "on", "la", "el", "de", "y", "en", "con", "por", "para", "que"])

/** The ledger's `at` of a joined attempt, members and segments, ready for statistics. */
export interface Done {
  attemptID: string
  at: number
  /** `role|provider/model|variant`: the effective member (§2). */
  member: string
  label: string
  cls: TaskClass
  size?: Size
  first: boolean
  minutes?: number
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
}

/** One joined attempt → one `Done`, or undefined if it is not a closed delegation with a class and a member. */
export function toDone(view: AttemptView): Done | undefined {
  const close = view.close
  if (!close || (close.outcome !== "delivered" && close.outcome !== "failed")) return undefined
  const cls = view.open.taskClass
  const effective = close.actualModel ?? view.requestedModel
  if (!cls || !view.role || !effective) return undefined
  const hash = effective.lastIndexOf("#")
  const model = hash > 0 ? effective.slice(0, hash) : effective
  const variant = hash > 0 ? effective.slice(hash + 1) : ""
  const open = view.open
  const segments: Partial<Record<Segment, string>> = {}
  if (open.promptHash) segments.prompt = open.promptHash
  if (open.briefTpl) segments.brief = open.briefTpl
  if (open.catalogFP) segments.catalog = open.catalogFP
  return {
    attemptID: view.attemptID,
    at: open.at,
    member: `${view.role}|${model}|${variant}`,
    label: `${view.role} · ${model}${variant ? `#${variant}` : ""}`,
    cls,
    size: open.size ?? sizeOf(open.expectedMin),
    first: close.outcome === "delivered" && view.verified === true && view.corrections === 0 && view.tunes.length === 0 && (!view.oracle || view.oracle.verdict === "go"),
    ...(close.wallMin !== undefined ? { minutes: close.wallMin } : {}),
    ...(open.expectedMin !== undefined ? { expected: open.expectedMin } : {}),
    ...(close.costUSD !== undefined ? { costUSD: close.costUSD } : {}),
    tunes: view.tunes.length,
    segments,
    text: [open.rationale, view.closeNote].filter(Boolean).join(" "),
    explored: view.explore?.explored === true,
    ...(view.explore ? { propensity: view.explore.propensity } : {}),
    attempt: open.attempt,
  }
}

/**
 * Closed attempts in the window, minus whatever came before a member's baseline (§2: the person
 * starts a member's history with `/apex-swarm baseline`; without it, the history stays joined).
 */
export function doneList(views: readonly AttemptView[], baselines: readonly BaselineLine[], now: number, days?: number): Done[] {
  const cut = new Map<string, number>()
  for (const line of baselines) cut.set(line.member, Math.max(cut.get(line.member) ?? 0, line.at))
  const since = days ? now - days * DAY_MS : 0
  const out: Done[] = []
  for (const view of views) {
    const done = toDone(view)
    if (!done || done.at < since || done.at < (cut.get(done.member) ?? 0)) continue
    out.push(done)
  }
  return out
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
  n: number
  k: number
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

/** Class rate over all members (§7 prior m). Without data, one half. */
export function classRate(items: readonly Done[]): number {
  return items.length ? items.filter((d) => d.first).length / items.length : 0.5
}

export function cellOf(items: readonly Done[], m: number): Cell {
  const n = items.length
  const k = items.filter((d) => d.first).length
  const minutes = items.flatMap((d) => (d.minutes !== undefined ? [d.minutes] : [])).sort((x, y) => x - y)
  const logs = items.flatMap((d) => (d.minutes! > 0 && d.expected! > 0 ? [Math.log(d.minutes! / d.expected!)] : []))
  const costs = items.flatMap((d) => (d.costUSD !== undefined ? [d.costUSD] : []))
  const p = posterior(k, n, m)
  const mid = median(minutes)
  return {
    n,
    k,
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
// /apex-swarm stats (Spanish, for the person)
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
  return [...rowsOf(live, items, segment, ""), ...rowsOf(explored, items, segment, " [explor.]")]
}

function rowsOf(items: readonly Done[], all: readonly Done[], segment: Segment | undefined, suffix: string): StatRow[] {
  const rows: StatRow[] = []
  for (const cls of TASK_CLASSES) {
    const inClass = items.filter((d) => d.cls === cls)
    if (inClass.length === 0) continue
    const m = classRate(all.filter((d) => d.cls === cls))
    const members = [...group(inClass, (d) => d.member).entries()].sort(([a], [b]) => a.localeCompare(b))
    for (const [, list] of members) {
      rows.push({ label: `${list[0]!.label}${suffix}`, cls, cell: cellOf(list, m) })
      if (segment) {
        const values = [...group(list, (d) => d.segments[segment] ?? "sin datos").entries()].sort(([a], [b]) => a.localeCompare(b))
        for (const [value, sub] of values) rows.push({ label: `  ↳ ${value}${suffix}`, cls, cell: cellOf(sub, m) })
      }
    }
    rows.push({ label: `(base)${suffix}`, cls, cell: cellOf(inClass, m), base: true })
  }
  return rows
}

const es = (value: number, digits: number): string => value.toFixed(digits).replace(".", ",")
const pct = (value: number): string => `${Math.round(value * 100)}`

export function renderSwarmStats(items: readonly Done[], options: { days: number; cls?: TaskClass; segment?: Segment }): string {
  if (items.length === 0) return `[apex · swarm] Sin intentos cerrados en los últimos ${options.days} días.`
  const rows = statRows(items, options.segment)
  const header = ["integrante", "clase", "tareas", "primer intento", "escalados", "mediana min", "coste", "calibración"]
  const body = rows.map((row) => {
    const c = row.cell
    return [
      row.label,
      row.cls,
      String(c.n),
      c.n ? `${c.k} de ${c.n} [${pct(c.lo)}–${pct(c.hi)} %]` : "—",
      String(c.escalations),
      c.median !== undefined ? es(c.median, 1) : "—",
      c.cost !== undefined ? `$${c.cost.toFixed(2)}` : "—",
      c.calib !== undefined ? `${es(c.calib, 1)}× (n ${c.calibN})` : "—",
    ]
  })
  const all = [header, ...body]
  const widths = header.map((_, i) => Math.max(...all.map((row) => (row[i] ?? "").length)))
  const line = (row: string[]) => row.map((cell, i) => (i <= 1 ? cell.padEnd(widths[i] ?? 0) : cell.padStart(widths[i] ?? 0))).join("  ")
  const thin = rows.some((row) => !row.base && row.cell.n < MIN_CONCLUSION_N)
  const reworked = items.filter((d) => (d.attempt ?? 1) > 1).length
  return [
    `[apex · swarm] Intentos cerrados de los últimos ${options.days} días${options.cls ? ` (clase ${options.cls})` : ""}:`,
    ...all.map(line),
    "primer intento: k de n con intervalo creíble al 80 % (prior = tasa de la clase). real = N× lo estimado, con la calibración.",
    "(base): todos los integrantes de la clase, sin separar. " +
      (options.segment ? `Segmento «${options.segment}»: vistas bajo cada integrante; la fila principal sigue con todo el historial.` : ""),
    `rework (experimental, sin validar): ${reworked} de ${items.length} delegaciones cerradas son re-delegaciones del mismo paso.`,
    thin
      ? `Con n < ${MIN_CONCLUSION_N} no se saca conclusión: los datos detectan integrantes malos, no eligen al mejor (§7).`
      : "",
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

/** One advice line from a card: member, first try or retried, minutes, approach (≤ 140 chars). */
const caseLine = (card: CaseCard): string => {
  const [role = "", model = "", variant = ""] = card.member.split("|")
  const label = `${role} · ${model}${variant ? `#${variant}` : ""}`
  const minutes = card.minutes !== undefined ? `, ${Math.round(card.minutes)} min` : ""
  return `case: ${label}, ${card.firstTry ? "first try" : "retried"}${minutes}: ${(card.approach ?? "").slice(0, 140)}`
}

/**
 * Compact advice: k of n by member, top first. Lean only from `MIN_CONCLUSION_N` attempts (§7 riesgo 1).
 * With a matching card (§8) it shows 2 members and the card as the fifth line; the cap is 5 lines.
 */
export function adviceText(items: readonly Done[], query: AdviceQuery, cards: readonly CaseCard[] = []): string {
  const sizeIndex = query.size ? SIZES.indexOf(query.size) : -1
  const keywords = terms(query.keywords)
  const matched = items.filter((d) => {
    if (d.cls !== query.cls) return false
    if (sizeIndex < 0) return true
    const index = d.size ? SIZES.indexOf(d.size) : -1
    return index >= 0 && Math.abs(index - sizeIndex) <= 1
  })
  const head = `[apex · swarm] ${query.cls}${query.size ? `/${query.size}` : ""}`
  if (matched.length === 0) return `${head}: no closed attempts. Use the step estimate.`
  const m = classRate(matched)
  const members = [...group(matched, (d) => d.member).values()]
    .map((list) => ({ list, cell: cellOf(list, m), similar: list.filter((d) => jaccard(terms(d.text), keywords) >= SIMILAR).length, label: list[0]!.label }))
    .sort((a, b) => b.cell.mean - a.cell.mean || b.cell.n - a.cell.n)
  const confidence = confidenceOf(matched.length, members[0]?.cell, members[1]?.cell)
  const lines = [`${head}: ${matched.length} closed${keywords.size ? `, ${members.reduce((s, x) => s + x.similar, 0)} similar` : ""}`]
  const card = matchCard(cards, query, keywords)
  for (const member of members.slice(0, card ? 2 : 3)) {
    const c = member.cell
    lines.push(
      `${member.label}: ${c.k} of ${c.n} first-try (80%: ${pct(c.lo)}-${pct(c.hi)}%)` +
        (c.median !== undefined ? `, p50 ${Math.round(c.median)} min` : "") +
        (c.calib !== undefined ? `, real ${c.calib.toFixed(1)}x est (n ${c.calibN})` : ""),
    )
  }
  const top = members[0]
  const lean = top && top.cell.n >= MIN_CONCLUSION_N && (confidence === "medium" || confidence === "high") ? `lean: ${top.label}` : "no lean: n < 15 or thin data"
  lines.push(`confidence: ${confidence} (n ${matched.length}). ${lean}`)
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
  const items = doneList(snapshot.views, snapshot.baselines, now)
  return adviceText(items, { cls: raw.class as TaskClass, ...(size ? { size } : {}), keywords: String(raw.keywords ?? "").slice(0, 500) }, snapshot.cards)
}

// ---------------------------------------------------------------------------
// /apex-swarm command
// ---------------------------------------------------------------------------

const USAGE = "Uso: /apex-swarm stats [class=<clase>] [days=<N>] [segment=prompt|brief|catalog] · /apex-swarm baseline <integrante>"

/** Finds one member by label, key or role. Returns the key, or an error for the person. */
export function resolveMember(items: readonly Done[], arg: string): { member: string } | { error: string } {
  const norm = (text: string) => text.toLowerCase().replace(/[|·#]/g, " ").replace(/\s+/g, " ").trim()
  const wanted = norm(arg)
  const found = [...new Map(items.map((d) => [d.member, d] as const)).values()].filter(
    (d) => norm(d.label) === wanted || norm(d.member) === wanted || norm(d.member.split("|")[0]!) === wanted,
  )
  if (found.length === 0) return { error: `No hay integrante «${arg}». Mira /apex-swarm stats.` }
  if (found.length > 1) return { error: `«${arg}» coincide con ${found.map((d) => d.label).join(", ")}. Escribe el integrante completo.` }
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
      else return `Opción no válida «${token}». ${USAGE}`
    }
    const items = doneList(snapshot.views, snapshot.baselines, now, days).filter((d) => !cls || d.cls === cls)
    return renderSwarmStats(items, { days, ...(cls ? { cls } : {}), ...(segment ? { segment } : {}) })
  }
  if (sub === "baseline") {
    const arg = rest.join(" ")
    if (!arg) return USAGE
    const resolved = resolveMember(doneList(snapshot.views, [], now), arg)
    if ("error" in resolved) return resolved.error
    appendLine(cache.dir, { t: "baseline", v: LEDGER_VERSION, at: now, member: resolved.member })
    return `[apex · swarm] Baseline de ${resolved.member.split("|").join(" · ")} fijado ahora. Las cifras anteriores dejan de contar para este integrante.`
  }
  if (sub === "canary") return canaryCommand(rest)
  return USAGE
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

/** One card per step (`rootID:stepID`): the last line of the file wins (§8). */
export function cardsOf(lines: readonly LedgerLine[]): CaseCard[] {
  const byID = new Map<string, CaseCard>()
  for (const line of lines) if (line.t === "card") byID.set(line.id, line)
  return [...byID.values()]
}

export class LedgerCache {
  private key = "\u0000"
  private snapshot: { views: AttemptView[]; baselines: BaselineLine[]; cards: CaseCard[] } = { views: [], baselines: [], cards: [] }

  constructor(readonly dir: string) {}

  get(): { views: AttemptView[]; baselines: BaselineLine[]; cards: CaseCard[] } {
    const key = fingerprint(this.dir)
    if (key !== this.key || key.startsWith("!")) {
      const lines = readLedger(this.dir)
      this.snapshot = {
        views: mergeAttempts(lines),
        baselines: lines.filter((line): line is BaselineLine => line.t === "baseline"),
        cards: cardsOf(lines),
      }
      this.key = key
    }
    return this.snapshot
  }
}

const CACHE = Symbol.for("apex.metrics.stats.v1")

/** The process cache for the default ledger folder (survives hot reloads, like sharedTracker). */
export function sharedLedgerCache(): LedgerCache {
  const bag = globalThis as Record<symbol, LedgerCache | undefined>
  const dir = ledgerDirectory()
  if (!bag[CACHE] || bag[CACHE].dir !== dir) bag[CACHE] = new LedgerCache(dir)
  return bag[CACHE]
}
