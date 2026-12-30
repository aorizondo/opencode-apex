/**
 * Usage queries (docs/design/WORKBENCH.md §2, W1): the shapes of `usage.summary`, `usage.models`,
 * `usage.tools`, `usage.timeseries` and `usage.audit`. They read the rollup (usage-rollup.ts) read-only;
 * `usage.audit` also reads the swarm ledger. Paths and `now` are arguments, so the daemon and the tests
 * can call them without plugin context. Errors are UsageError with a code.
 *
 * Windows are `days` back from `now`. Buckets are hours, so the step and tool windows start at the hour
 * that contains the cut (at most one hour more than requested).
 */

import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { bucketMs, hourOf } from "./usage-rollup.js"
import { mergeAttempts, readLedger } from "./metrics-ledger.js"

export const DAY_MS = 86_400_000

export class UsageError extends Error {
  constructor(
    readonly code: "bad-input" | "no-rollup",
    message: string,
  ) {
    super(message)
    this.name = "UsageError"
  }
}

/** Wilson score interval, z = 1.96 (95 %). With n = 0 there is no information: [0, 1]. */
export function wilson(k: number, n: number, z = 1.959964): { lo: number; hi: number } {
  if (n <= 0) return { lo: 0, hi: 1 }
  const p = k / n
  const z2 = z * z
  const denom = 1 + z2 / n
  const center = (p + z2 / (2 * n)) / denom
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom
  return { lo: round4(Math.max(0, center - half)), hi: round4(Math.min(1, center + half)) }
}

const round4 = (value: number): number => Math.round(value * 1e4) / 1e4
const round6 = (value: number): number => Math.round(value * 1e6) / 1e6

/** Nearest-rank percentile of a histogram (bucket → count), in ms. Null when empty. */
export function histPercentile(hist: ReadonlyMap<number, number>, p: number): number | null {
  let total = 0
  for (const n of hist.values()) total += n
  if (total === 0) return null
  const target = Math.max(1, Math.ceil(p * total))
  let seen = 0
  for (const bucket of [...hist.keys()].sort((a, b) => a - b)) {
    seen += hist.get(bucket) ?? 0
    if (seen >= target) return bucketMs(bucket)
  }
  return null
}

/** Nearest-rank percentile of a sorted array. Null when empty. */
function rankOf(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] ?? null
}

function openRead(path: string): Database {
  if (!existsSync(path)) throw new UsageError("no-rollup", `no usage rollup at ${path}; run the rollup first`)
  const db = new Database(path, { readonly: true })
  // The rollup writes this file in batches: wait for its lock instead of failing the query with SQLITE_BUSY.
  db.run("PRAGMA busy_timeout = 5000")
  return db
}

interface Window {
  days: number
  now: number
  /** Hour start of the cut: rows with hour >= this are in the window. */
  sinceHour: number
  /** Exact cut (ledger attempts use it). */
  since: number
}

function windowOf(days: number, now: number): Window {
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new UsageError("bad-input", "days must be an integer from 1 to 365")
  const since = now - days * DAY_MS
  return { days, now, sinceHour: hourOf(since), since }
}

function assertProject(projectID: string | undefined): void {
  if (projectID !== undefined && (typeof projectID !== "string" || projectID.length === 0)) throw new UsageError("bad-input", "projectID must be a non-empty string")
}

interface StepRow {
  hour: number
  session_id: string
  model: string
  variant: string
  agent: string
  project: string
  steps: number
  timed: number
  dur_ms: number
  token_n: number
  tokens: number
  cost: number
}

interface HistRow {
  session_id: string
  model: string
  variant: string
  agent: string
  project: string
  bucket: number
  n: number
}

interface ToolRow {
  hour: number
  tool: string
  agent: string
  project: string
  cls: string
  n: number
  timed: number
  ms_total: number
}

interface AttemptRow {
  role: string | null
  model: string | null
  variant: string | null
  task_class: string | null
  judged: number
  first_try: number
  minutes: number | null
}

function stepRows(db: Database, w: Window, projectID?: string): StepRow[] {
  const project = projectID === undefined ? "" : " AND project = ?"
  const args: unknown[] = [w.sinceHour]
  if (projectID !== undefined) args.push(projectID)
  return db
    .query(`SELECT hour, session_id, model, variant, agent, project, steps, timed, dur_ms, token_n, tokens, cost FROM step_bucket WHERE hour >= ?${project}`)
    .all(...(args as never[])) as StepRow[]
}

function stepHist(db: Database, w: Window, projectID?: string): HistRow[] {
  const project = projectID === undefined ? "" : " AND project = ?"
  const args: unknown[] = [w.sinceHour]
  if (projectID !== undefined) args.push(projectID)
  return db
    .query(
      `SELECT session_id, model, variant, agent, project, bucket, SUM(n) AS n FROM step_hist WHERE hour >= ?${project} GROUP BY session_id, model, variant, agent, project, bucket`,
    )
    .all(...(args as never[])) as HistRow[]
}

function toolRows(db: Database, w: Window, projectID?: string, agent?: string): ToolRow[] {
  const where = [projectID === undefined ? "" : " AND project = ?", agent === undefined ? "" : " AND agent = ?"].join("")
  const args: unknown[] = [w.sinceHour]
  if (projectID !== undefined) args.push(projectID)
  if (agent !== undefined) args.push(agent)
  return db
    .query(`SELECT hour, tool, agent, project, cls, n, timed, ms_total FROM tool_bucket WHERE hour >= ?${where}`)
    .all(...(args as never[])) as ToolRow[]
}

function toolHist(db: Database, w: Window, projectID?: string, agent?: string): { tool: string; bucket: number; n: number }[] {
  const where = [projectID === undefined ? "" : " AND project = ?", agent === undefined ? "" : " AND agent = ?"].join("")
  const args: unknown[] = [w.sinceHour]
  if (projectID !== undefined) args.push(projectID)
  if (agent !== undefined) args.push(agent)
  return db
    .query(`SELECT tool, bucket, SUM(n) AS n FROM tool_hist WHERE hour >= ?${where} GROUP BY tool, bucket`)
    .all(...(args as never[])) as { tool: string; bucket: number; n: number }[]
}

/** Counted attempts since the cut, optionally of one project (joined through the child session). */
function attemptRows(db: Database, w: Window, projectID?: string): AttemptRow[] {
  if (projectID === undefined) {
    return db
      .query("SELECT role, model, variant, task_class, judged, first_try, minutes FROM attempt WHERE counted = 1 AND at >= ?")
      .all(w.since) as AttemptRow[]
  }
  return db
    .query(
      "SELECT a.role, a.model, a.variant, a.task_class, a.judged, a.first_try, a.minutes FROM attempt a JOIN session_dim d ON d.session_id = a.child_session_id WHERE a.counted = 1 AND a.at >= ? AND d.project = ?",
    )
    .all(w.since, projectID) as AttemptRow[]
}

/** Child session → task class of its counted attempt. Steps of other sessions are `(none)`. */
function taskClassBySession(db: Database): Map<string, string> {
  const rows = db
    .query("SELECT child_session_id, MIN(task_class) AS task_class FROM attempt WHERE counted = 1 AND child_session_id IS NOT NULL GROUP BY child_session_id")
    .all() as { child_session_id: string; task_class: string }[]
  return new Map(rows.map((r) => [r.child_session_id, r.task_class] as const))
}

function freshness(db: Database, now: number): { watermark: number; lagMs: number } {
  const row = db.query("SELECT value FROM meta WHERE key = 'watermark'").get() as { value: string } | null
  const watermark = row ? Number(row.value) : 0
  return { watermark, lagMs: watermark > 0 ? now - watermark : now }
}

export interface SummaryOptions {
  rollupDb: string
  days: number
  projectID?: string
  now?: number
}

/** `usage.summary`: totals over the window and how fresh the rollup is. */
export function usageSummary(options: SummaryOptions): {
  window: { days: number; since: number; until: number }
  freshness: { watermark: number; lagMs: number }
  totals: { steps: number; sessions: number; tokens: number; costUSD: number; toolCalls: number; toolErrors: number }
} {
  assertProject(options.projectID)
  const now = options.now ?? Date.now()
  const w = windowOf(options.days, now)
  const db = openRead(options.rollupDb)
  try {
    const steps = stepRows(db, w, options.projectID)
    const tools = toolRows(db, w, options.projectID)
    let stepCount = 0
    let tokens = 0
    let cost = 0
    const sessions = new Set<string>()
    for (const s of steps) {
      stepCount += s.steps
      tokens += s.tokens
      cost += s.cost
      sessions.add(s.session_id)
    }
    let calls = 0
    let errors = 0
    for (const t of tools) {
      calls += t.n
      if (t.cls !== "ok") errors += t.n
    }
    return {
      window: { days: w.days, since: w.sinceHour, until: now },
      freshness: freshness(db, now),
      totals: { steps: stepCount, sessions: sessions.size, tokens, costUSD: round6(cost), toolCalls: calls, toolErrors: errors },
    }
  } finally {
    db.close()
  }
}

export type ModelDim = "model" | "variant" | "agent" | "taskClass"
const MODEL_DIMS: readonly ModelDim[] = ["model", "variant", "agent", "taskClass"]

export interface ModelsOptions {
  rollupDb: string
  days: number
  projectID?: string
  /** Grouping: any of model, variant, agent, taskClass. Default model + variant. */
  by?: readonly ModelDim[]
  now?: number
}

export interface ModelRow {
  /** `*` when `model` is not in `by`. */
  model: string
  variant: string
  agent?: string
  taskClass?: string
  steps: number
  /** Counted attempts, judged or not. */
  attempts: number
  /** Judged attempts only (METRICS.md §5): k first tries of n judged, with the Wilson interval. */
  firstTry: { k: number; n: number; lo: number; hi: number }
  /** Counted attempts nobody judged, when there are any: in `attempts`, in neither k nor n of `firstTry` (2.5.2). */
  unjudged?: number
  stepMs: { p50: number | null; p95: number | null }
  wallMin: { p50: number | null }
  tokens: { avg: number | null; total: number }
  costUSD: number
}

interface ModelAcc {
  model: string
  variant: string
  agent: string
  taskClass: string
  steps: number
  tokens: number
  tokenN: number
  cost: number
  hist: Map<number, number>
  attempts: number
  judged: number
  k: number
  minutes: number[]
}

/** `usage.models`: per model, variant and optionally agent or task class. Speed, first try, tokens, cost. */
export function usageModels(options: ModelsOptions): { rows: ModelRow[] } {
  assertProject(options.projectID)
  const by = options.by ?? ["model", "variant"]
  if (by.length === 0 || by.some((dim) => !MODEL_DIMS.includes(dim))) throw new UsageError("bad-input", `by must use ${MODEL_DIMS.join(", ")}`)
  const want = new Set<string>(by)
  const now = options.now ?? Date.now()
  const w = windowOf(options.days, now)
  const db = openRead(options.rollupDb)
  try {
    const taskOf = by.includes("taskClass") ? taskClassBySession(db) : new Map<string, string>()
    const groups = new Map<string, ModelAcc>()
    const group = (model: string, variant: string, agent: string, taskClass: string): ModelAcc => {
      const m = want.has("model") ? model : "*"
      const v = want.has("variant") ? variant : "*"
      const a = want.has("agent") ? agent : "*"
      const t = want.has("taskClass") ? taskClass : "*"
      const key = [m, v, a, t].join("\u0001")
      let acc = groups.get(key)
      if (!acc) {
        acc = { model: m, variant: v, agent: a, taskClass: t, steps: 0, tokens: 0, tokenN: 0, cost: 0, hist: new Map(), attempts: 0, judged: 0, k: 0, minutes: [] }
        groups.set(key, acc)
      }
      return acc
    }
    for (const s of stepRows(db, w, options.projectID)) {
      const acc = group(s.model, s.variant, s.agent, taskOf.get(s.session_id) ?? "(none)")
      acc.steps += s.steps
      acc.tokens += s.tokens
      acc.tokenN += s.token_n
      acc.cost += s.cost
    }
    for (const h of stepHist(db, w, options.projectID)) {
      const acc = group(h.model, h.variant, h.agent, taskOf.get(h.session_id) ?? "(none)")
      acc.hist.set(h.bucket, (acc.hist.get(h.bucket) ?? 0) + h.n)
    }
    for (const a of attemptRows(db, w, options.projectID)) {
      const acc = group(a.model ?? "(none)", a.variant ?? "(none)", a.role ?? "(none)", a.task_class ?? "(none)")
      acc.attempts++
      // An unjudged attempt is in neither k nor n of first try (METRICS.md §5).
      if (a.judged) {
        acc.judged++
        acc.k += a.first_try
      }
      if (a.minutes !== null) acc.minutes.push(a.minutes)
    }
    const rows = [...groups.values()].map((acc): ModelRow => {
      const row: ModelRow = {
        model: acc.model,
        variant: acc.variant,
        steps: acc.steps,
        attempts: acc.attempts,
        firstTry: { k: acc.k, n: acc.judged, ...wilson(acc.k, acc.judged) },
        ...(acc.attempts > acc.judged ? { unjudged: acc.attempts - acc.judged } : {}),
        stepMs: { p50: histPercentile(acc.hist, 0.5), p95: histPercentile(acc.hist, 0.95) },
        wallMin: { p50: rankOf(acc.minutes, 0.5) },
        tokens: { avg: acc.tokenN ? Math.round(acc.tokens / acc.tokenN) : null, total: acc.tokens },
        costUSD: round6(acc.cost),
      }
      if (want.has("agent")) row.agent = acc.agent
      if (want.has("taskClass")) row.taskClass = acc.taskClass
      return row
    })
    rows.sort((x, y) => y.steps - x.steps || y.attempts - x.attempts || x.model.localeCompare(y.model) || x.variant.localeCompare(y.variant))
    return { rows }
  } finally {
    db.close()
  }
}

export interface ToolsOptions {
  rollupDb: string
  days: number
  projectID?: string
  agent?: string
  now?: number
}

export interface ToolRowOut {
  tool: string
  calls: number
  errors: number
  policy: number
  errorRate: number
  ms: { p50: number | null; p95: number | null; total: number }
  classes: Record<string, number>
}

/** `usage.tools`: calls, errors by class, errors rate and durations per tool. */
export function usageTools(options: ToolsOptions): { rows: ToolRowOut[] } {
  assertProject(options.projectID)
  if (options.agent !== undefined && typeof options.agent !== "string") throw new UsageError("bad-input", "agent must be a string")
  const now = options.now ?? Date.now()
  const w = windowOf(options.days, now)
  const db = openRead(options.rollupDb)
  try {
    const byTool = new Map<string, ToolRowOut & { hist: Map<number, number> }>()
    const get = (tool: string) => {
      let row = byTool.get(tool)
      if (!row) {
        row = { tool, calls: 0, errors: 0, policy: 0, errorRate: 0, ms: { p50: null, p95: null, total: 0 }, classes: {}, hist: new Map() }
        byTool.set(tool, row)
      }
      return row
    }
    for (const t of toolRows(db, w, options.projectID, options.agent)) {
      const row = get(t.tool)
      row.calls += t.n
      row.ms.total += t.ms_total
      if (t.cls !== "ok") {
        row.errors += t.n
        row.classes[t.cls] = (row.classes[t.cls] ?? 0) + t.n
        if (t.cls === "policy") row.policy += t.n
      }
    }
    for (const h of toolHist(db, w, options.projectID, options.agent)) {
      const row = get(h.tool)
      row.hist.set(h.bucket, (row.hist.get(h.bucket) ?? 0) + h.n)
    }
    const rows = [...byTool.values()].map(({ hist, ...row }) => {
      row.errorRate = row.calls ? round4(row.errors / row.calls) : 0
      row.ms.p50 = histPercentile(hist, 0.5)
      row.ms.p95 = histPercentile(hist, 0.95)
      return row
    })
    rows.sort((x, y) => y.calls - x.calls || x.tool.localeCompare(y.tool))
    return { rows }
  } finally {
    db.close()
  }
}

export type TimeseriesMetric = "steps" | "tokens" | "costUSD" | "toolCalls" | "toolErrors"

export interface TimeseriesOptions {
  rollupDb: string
  metric: TimeseriesMetric
  days: number
  bucket: "hour" | "day"
  /** Step metrics: model or agent. Tool metrics: tool or agent. Omitted: one total series. */
  by?: "model" | "agent" | "tool"
  projectID?: string
  now?: number
}

/** `usage.timeseries`: one metric over time, optionally split. Only buckets with a value are returned. */
export function usageTimeseries(options: TimeseriesOptions): { series: { key: string; points: [number, number][] }[] } {
  assertProject(options.projectID)
  const stepMetric = options.metric === "steps" || options.metric === "tokens" || options.metric === "costUSD"
  const toolMetric = options.metric === "toolCalls" || options.metric === "toolErrors"
  if (!stepMetric && !toolMetric) throw new UsageError("bad-input", "unknown metric")
  if (options.bucket !== "hour" && options.bucket !== "day") throw new UsageError("bad-input", "bucket must be hour or day")
  if (options.by !== undefined && !(stepMetric ? options.by === "model" || options.by === "agent" : options.by === "tool" || options.by === "agent")) {
    throw new UsageError("bad-input", "by does not apply to this metric")
  }
  const now = options.now ?? Date.now()
  const w = windowOf(options.days, now)
  const bucketOf = (hour: number) => (options.bucket === "day" ? Math.floor(hour / DAY_MS) * DAY_MS : hour)
  const series = new Map<string, Map<number, number>>()
  const add = (key: string, t: number, v: number) => {
    const points = series.get(key) ?? new Map<number, number>()
    points.set(t, (points.get(t) ?? 0) + v)
    series.set(key, points)
  }
  const db = openRead(options.rollupDb)
  try {
    if (stepMetric) {
      for (const s of stepRows(db, w, options.projectID)) {
        const key = options.by === "model" ? s.model : options.by === "agent" ? s.agent : "total"
        const value = options.metric === "steps" ? s.steps : options.metric === "tokens" ? s.tokens : s.cost
        add(key, bucketOf(s.hour), value)
      }
    } else {
      const where = options.projectID === undefined ? "" : " AND project = ?"
      const args: unknown[] = [w.sinceHour]
      if (options.projectID !== undefined) args.push(options.projectID)
      const rows = db
        .query(`SELECT hour, tool, agent, cls, SUM(n) AS n FROM tool_bucket WHERE hour >= ?${where} GROUP BY hour, tool, agent, cls`)
        .all(...(args as never[])) as { hour: number; tool: string; agent: string; cls: string; n: number }[]
      for (const r of rows) {
        if (options.metric === "toolErrors" && r.cls === "ok") continue
        const key = options.by === "tool" ? r.tool : options.by === "agent" ? r.agent : "total"
        add(key, bucketOf(r.hour), r.n)
      }
    }
  } finally {
    db.close()
  }
  const out = [...series.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, points]) => ({
      key,
      points: [...points.entries()]
        .sort(([a], [b]) => a - b)
        .map(([t, v]): [number, number] => [t, options.metric === "costUSD" ? round6(v) : v]),
    }))
  return { series: out }
}

export interface AuditOptions {
  rollupDb: string
  ledgerDir: string
  days: number
  now?: number
}

export interface AuditOrphan {
  attemptID: string
  kind: "no-child" | "child-missing"
  child?: string
}

export interface AuditDupe {
  key: string
  kind: "open-twice" | "link-twice" | "child-twice"
  n: number
}

/**
 * `usage.audit`: ledger attempts opened in the window, linked children, and the broken joins: attempts
 * with no child, children missing from the rollup's session list, and duplicate lines. Reads the ledger
 * and the rollup's session dimensions (as of the last rollup).
 */
export function usageAudit(options: AuditOptions): { ledgerAttempts: number; linkedChildren: number; orphans: AuditOrphan[]; dupes: AuditDupe[] } {
  const now = options.now ?? Date.now()
  const w = windowOf(options.days, now)
  const lines = readLedger(options.ledgerDir)
  const inWindow = mergeAttempts(lines).filter((view) => view.open.at >= w.since)
  const ids = new Set(inWindow.map((view) => view.attemptID))
  const db = openRead(options.rollupDb)
  let known: Set<string>
  try {
    known = new Set((db.query("SELECT session_id FROM session_dim").all() as { session_id: string }[]).map((r) => r.session_id))
  } finally {
    db.close()
  }
  const opens = new Map<string, number>()
  const links = new Map<string, number>()
  const childAttempts = new Map<string, Set<string>>()
  for (const line of lines) {
    if (!("attemptID" in line) || !ids.has(line.attemptID)) continue
    if (line.t === "open") opens.set(line.attemptID, (opens.get(line.attemptID) ?? 0) + 1)
    if (line.t === "link") {
      links.set(line.attemptID, (links.get(line.attemptID) ?? 0) + 1)
      const set = childAttempts.get(line.childSessionID) ?? new Set<string>()
      set.add(line.attemptID)
      childAttempts.set(line.childSessionID, set)
    }
  }
  const orphans: AuditOrphan[] = []
  const children = new Set<string>()
  for (const view of inWindow) {
    if (view.child === undefined) {
      if (!view.close) orphans.push({ attemptID: view.attemptID, kind: "no-child" })
      continue
    }
    children.add(view.child)
    if (!known.has(view.child)) orphans.push({ attemptID: view.attemptID, kind: "child-missing", child: view.child })
  }
  const dupes: AuditDupe[] = []
  for (const [id, n] of opens) if (n > 1) dupes.push({ key: id, kind: "open-twice", n })
  for (const [id, n] of links) if (n > 1) dupes.push({ key: id, kind: "link-twice", n })
  for (const [child, set] of childAttempts) if (set.size > 1) dupes.push({ key: child, kind: "child-twice", n: set.size })
  return { ledgerAttempts: inWindow.length, linkedChildren: children.size, orphans, dupes }
}
