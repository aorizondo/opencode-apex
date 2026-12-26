/**
 * Workbench tabs of the Desktop plugin (WORKBENCH.md §3 W7): Models, Tools, Failures and Stuck. Each tab asks its
 * apex-ui method through `host.call` (the routed session's server), keeps the answer in module state and redraws
 * when it changes; a failed call shows as a note, never as a throw. The answer shapes are copies of
 * core/usage-query.ts, core/usage-failures.ts, core/wb-maint-rpc.ts and core/stuck-rules.ts: keep them in step.
 * Drawing: gui/charts.ts (pure layout) with `ui.canvas`.
 *
 * Risk 4: every rate is `k of n` with its Wilson interval, and no tab names a "best" model.
 * Stuck actions that interrupt or cancel take two presses: the first arms the row, the second runs.
 * Every sentence comes from gui/workbench-text.ts in the window's language (`host.locale()`); dates, numbers and
 * durations go through gui/i18n.ts. A tab loads only while it is the one the person looks at (`show`, `onEvent`).
 */
import ui from "@opencode/ui"
import { barShapes, count, dotShapes, hBarHeight, hBarRects, kOfN, pct, scatterDots, secs, sparkPoints, sparkShapes } from "./charts"
import { formatDateTime, formatDuration, formatNumber, sayCount } from "./i18n"
import type { WbEvent, WbNode, WbTab, WbTabHost } from "./wb-tab"
import { say, type WorkbenchKey } from "./workbench-text"

const LABEL_WIDTH = 170
const ROW_HEIGHT = 22
const SCATTER_HEIGHT = 180
const TREND_HEIGHT = 48
const DAY_CHOICES = [7, 30] as const
const MAX_ROWS = 15
const MAX_CLUSTERS = 20
const MAX_SHADOW_ROWS = 20

// --- Answer shapes (copies; see the header) -------------------------------------------------------

interface Answer<T> {
  data?: T
  error?: string
}

interface ModelRow {
  model: string
  variant: string
  agent?: string
  taskClass?: string
  steps: number
  attempts: number
  firstTry: { k: number; n: number; lo: number; hi: number }
  stepMs: { p50: number | null; p95: number | null }
  wallMin: { p50: number | null }
  tokens: { avg: number | null; total: number }
  costUSD: number
}

interface ToolRow {
  tool: string
  calls: number
  errors: number
  policy: number
  errorRate: number
  ms: { p50: number | null; p95: number | null; total: number }
  classes: Record<string, number>
}

interface Series {
  key: string
  points: [number, number][]
}

interface FailureSample {
  sessionID: string
  at: number
  msg60: string
}

interface InstructionRef {
  key: string
  hash: string
  changedAt: number
  rateBefore: number | null
  rateAfter: number | null
}

interface FailureCluster {
  key: string
  cls: string
  n: number
  agents: string[]
  tools: string[]
  instruction?: InstructionRef
  sample: FailureSample
}

interface FailuresOut {
  by: string
  days: number
  from: number
  to: number
  calls: number
  failures: number
  policy: number
  aborted: number
  clusters: FailureCluster[]
  ms: number
}

interface StuckSession {
  sessionID: string
  rootID: string
  agent: string
  signal: string
  sinceMs: number
  rung: number
  next: string
  auto?: boolean
  target?: string
}

interface StuckOut {
  mode?: string
  at?: number | null
  sessions?: StuckSession[]
}

/** One ledger row (core/maint-ledger.ts): a detection (`shadow`), a review (`review`, with `reviewOf`) or an action. */
interface MaintRow {
  at: number
  sessionID: string
  rootID: string
  agent: string
  signal: string
  rung: number
  action: string
  mode: string
  wouldAct: boolean
  result: string
  reviewOf?: number
  target?: string
}

interface HistoryOut {
  rows: MaintRow[]
  shadow: { detections: number; reviewed: number; falsePositiveMarks: number; wouldAct: number }
  gate: { detections: number; reviewed: number; falsePositives: number; open: boolean }
}

// --- Helpers ------------------------------------------------------------------------------------------

type Vars = Record<string, string | number>

/** A sentence of the catalogue in the window's language. */
function t(host: WbTabHost, key: WorkbenchKey, vars?: Vars): string {
  return say(host.locale(), key, vars)
}

/** A one/other sentence of the catalogue (`key.one`, `key.other`). */
function tn(host: WbTabHost, key: string, count: number, vars?: Vars): string {
  return sayCount(say, host.locale(), key, count, vars)
}

/** One RPC call as an answer: a missing answer, or the method's own `error`, becomes a note. */
async function ask<T>(host: WbTabHost, method: string, input: Record<string, unknown> | null = {}): Promise<Answer<T>> {
  // A null input goes as `{}`: apex answers a bare body with rpc.invalid_input.
  const out = await host.call(method, input ?? {})
  if (!out) return { error: t(host, "panel.noAnswer") }
  // A failed call says why: `type: message` from the RPC error (gui/wb-panel.ts failureOf).
  if (typeof out.error === "string") return { error: out.error }
  return { data: out as unknown as T }
}

/** Wilson score interval, z = 1.96 (same as core/usage-query.ts). No calls: [0, 1]. */
function wilson(k: number, n: number, z = 1.959964): { lo: number; hi: number } {
  if (n <= 0) return { lo: 0, hi: 1 }
  const p = k / n
  const z2 = z * z
  const denom = 1 + z2 / n
  const center = (p + z2 / (2 * n)) / denom
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom
  return { lo: Math.max(0, center - half), hi: Math.min(1, center + half) }
}

function money(host: WbTabHost, usd: number): string {
  // No `style: "currency"`: the window's Intl ignores it.
  return t(host, "money", { amount: formatNumber(host.locale(), usd, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) })
}

/**
 * Bar rows: a label column of LABEL_WIDTH and the bar canvas of `barW`, clipped to the row. A label that does not fit
 * ends with an ellipsis and shows in full as its tooltip; the longest bar is `barW` long (charts-model hBarRects).
 */
function barRows(labels: readonly string[], barW: number, bars: ReturnType<typeof hBarRects>, fill: "accent" | "status-danger", name: string): WbNode {
  return ui.row({ gap: 0, clip: true }, [
    ui.col({ w: LABEL_WIDTH, gap: 0, shrink: false }, labels.map((label) => ui.text(label, { h: ROW_HEIGHT, size: 11, mono: true, color: "text-weak", truncate: true, help: label }))),
    ui.canvas({ w: barW, h: hBarHeight(labels.length, ROW_HEIGHT), shapes: barShapes(bars, fill), shrink: true, role: "img", label: name }),
  ])
}

function chartWidth(host: WbTabHost): number {
  return Math.max(160, host.width() - 24 - LABEL_WIDTH)
}

function fullWidth(host: WbTabHost): number {
  return Math.max(160, host.width() - 24)
}

const PAGE = { gap: 10, px: 12, py: 10, w: "full" } as const
const NOTE = { size: 12, color: "text-weak", wrap: true } as const
const BAD = { size: 12, color: "status-danger", wrap: true } as const

/** A failed read: the reason in red and a button to read again. */
function errorNode(host: WbTabHost, text: string, retry: () => void): WbNode {
  return ui.col({ gap: 6, w: "full" }, [ui.text(text, BAD), ui.button({ text: t(host, "retry"), variant: "neutral", size: "small", onPress: retry })])
}

/** A period switch: 7 or 30 days. */
function daysPicker(host: WbTabHost, value: number, onPick: (days: number) => void) {
  return ui.segmented({
    items: DAY_CHOICES.map((d) => ({ id: String(d), label: tn(host, "days", d) })),
    value: String(value),
    onChange: (event) => onPick(String(event.value) === "30" ? 30 : 7),
  })
}

/** The controls row of a tab: they wrap in a narrow panel and sit on one centre line. */
function controls(children: WbNode[]): WbNode {
  return ui.row({ gap: 8, align: "center", wrap: true }, children)
}

/** Keeps the latest answer of a tab: an older request that finishes late is dropped. */
interface Gate {
  seq: number
}
function nextSeq(gate: Gate): number {
  gate.seq += 1
  return gate.seq
}

// --- Models ---------------------------------------------------------------------------------------

type ModelGroup = "class" | "agent"
interface ModelsState extends Gate {
  days: number
  group: ModelGroup
  answer?: Answer<{ rows: ModelRow[] }>
}
const modelsState: ModelsState = { seq: 0, days: 7, group: "class" }

async function loadModels(host: WbTabHost): Promise<void> {
  const seq = nextSeq(modelsState)
  const by = modelsState.group === "class" ? ["model", "variant", "taskClass"] : ["model", "variant", "agent"]
  const answer = await ask<{ rows: ModelRow[] }>(host, "usage.models", { days: modelsState.days, by })
  if (seq !== modelsState.seq) return
  modelsState.answer = answer
  host.redraw()
}

function modelLabel(row: ModelRow): string {
  const extra = row.taskClass ?? row.agent
  return `${row.model}${row.variant ? ` (${row.variant})` : ""}${extra ? ` · ${extra}` : ""}`
}

function modelsBody(host: WbTabHost): WbNode {
  const s = modelsState
  const locale = host.locale()
  const picker = controls([
    daysPicker(host, s.days, (days) => {
      s.days = days
      void loadModels(host)
      host.redraw()
    }),
    ui.segmented({
      items: [
        { id: "class", label: t(host, "models.byTask") },
        { id: "agent", label: t(host, "models.byAgent") },
      ],
      value: s.group,
      onChange: (event) => {
        s.group = String(event.value) === "agent" ? "agent" : "class"
        void loadModels(host)
        host.redraw()
      },
    }),
  ])
  if (!s.answer) return ui.col(PAGE, [picker, ui.text(t(host, "models.loading"), NOTE)])
  if (s.answer.error) return ui.col(PAGE, [picker, errorNode(host, t(host, "models.error", { error: s.answer.error }), () => void loadModels(host))])
  const rows = s.answer.data?.rows ?? []
  if (rows.length === 0) return ui.col(PAGE, [picker, ui.text(t(host, "models.empty", { days: s.days }), NOTE)])

  const timed = rows.filter((row) => row.stepMs.p50 !== null).slice(0, MAX_ROWS)
  const scatter = rows.filter((row) => row.firstTry.n > 0 && row.stepMs.p50 !== null)
  const barW = chartWidth(host)
  const bars = hBarRects(
    timed.map((row) => row.stepMs.p50),
    barW,
    ROW_HEIGHT,
  )
  const barsNode = barRows(
    timed.map((row) => modelLabel(row)),
    barW,
    bars,
    "accent",
    t(host, "chart.barsLabel"),
  )

  const dotInputs = scatter.map((row) => {
    const ft = row.firstTry
    return { x: row.stepMs.p50 ?? 0, y: ft.n > 0 ? ft.k / ft.n : 0, lo: ft.lo, hi: ft.hi, size: row.tokens.total }
  })
  const fullW = fullWidth(host)
  const dots = scatterDots(dotInputs, fullW, SCATTER_HEIGHT)
  const scatterNode = ui.canvas({ w: fullW, h: SCATTER_HEIGHT, shapes: dotShapes(dots, "accent", "border-weak"), role: "img", label: t(host, "chart.scatterLabel") })

  const details = timed.map((row) =>
    ui.text(
      t(host, "models.detail", {
        label: modelLabel(row),
        time: secs(locale, row.stepMs.p50),
        rate: kOfN(locale, row.firstTry.k, row.firstTry.n, row.firstTry.lo, row.firstTry.hi),
        tokens: count(locale, row.tokens.total),
        cost: money(host, row.costUSD),
      }),
      NOTE,
    ),
  )
  const hidden = rows.length - timed.length
  return ui.col(PAGE, [
    picker,
    ui.text(t(host, "models.legend"), NOTE),
    barsNode,
    scatterNode,
    ui.text(t(host, "models.scatterNote", { shown: formatNumber(locale, scatter.length), total: formatNumber(locale, rows.length) }), NOTE),
    ...details,
    ...(hidden > 0 ? [ui.text(tn(host, "models.hidden", hidden), NOTE)] : []),
  ])
}

export const modelsTab: WbTab = {
  id: "models",
  title: (locale) => say(locale, "tab.models"),
  mount: () => {
    modelsState.seq += 1
    return () => {
      modelsState.seq += 1
      modelsState.answer = undefined
    }
  },
  show: (host) => void loadModels(host),
  render: (host) => modelsBody(host),
  onEvent: (event: WbEvent, host) => {
    if (event === "usage.updated") void loadModels(host)
  },
}

// --- Tools ----------------------------------------------------------------------------------------

interface ToolsState extends Gate {
  days: number
  answer?: Answer<{ rows: ToolRow[] }>
  trend?: Answer<{ series: Series[] }>
}
const toolsState: ToolsState = { seq: 0, days: 7 }

async function loadTools(host: WbTabHost): Promise<void> {
  const seq = nextSeq(toolsState)
  const days = toolsState.days
  const [answer, trend] = await Promise.all([
    ask<{ rows: ToolRow[] }>(host, "usage.tools", { days }),
    ask<{ series: Series[] }>(host, "usage.timeseries", { metric: "toolCalls", days, bucket: "day" }),
  ])
  if (seq !== toolsState.seq) return
  toolsState.answer = answer
  toolsState.trend = trend
  host.redraw()
}

function toolsBody(host: WbTabHost): WbNode {
  const s = toolsState
  const locale = host.locale()
  const picker = controls([
    daysPicker(host, s.days, (days) => {
      s.days = days
      void loadTools(host)
      host.redraw()
    }),
  ])
  if (!s.answer) return ui.col(PAGE, [picker, ui.text(t(host, "tools.loading"), NOTE)])
  if (s.answer.error) return ui.col(PAGE, [picker, errorNode(host, t(host, "tools.error", { error: s.answer.error }), () => void loadTools(host))])
  const rows = [...(s.answer.data?.rows ?? [])].sort((a, b) => b.calls - a.calls).slice(0, MAX_ROWS)
  if (rows.length === 0) return ui.col(PAGE, [picker, ui.text(t(host, "tools.empty", { days: s.days }), NOTE)])

  const barW = chartWidth(host)
  const bars = hBarRects(
    rows.map((row) => row.calls),
    barW,
    ROW_HEIGHT,
  )
  const barsNode = barRows(
    rows.map((row) => row.tool),
    barW,
    bars,
    "accent",
    t(host, "chart.barsLabel"),
  )

  const trendSeries = s.trend?.data?.series[0]?.points.map((point) => point[1]) ?? []
  const fullW = fullWidth(host)
  const trendNode = ui.canvas({ w: fullW, h: TREND_HEIGHT, shapes: sparkShapes(sparkPoints(trendSeries, fullW, TREND_HEIGHT), "accent"), role: "img", label: t(host, "chart.trendLabel") })
  const trendNote = s.trend?.error ? t(host, "tools.trendError", { error: s.trend.error }) : t(host, "tools.trend", { days: s.days })

  const details = rows.map((row) => {
    const w = wilson(row.errors, row.calls)
    return ui.text(
      t(host, "tools.detail", {
        tool: row.tool,
        failed: kOfN(locale, row.errors, row.calls, w.lo, w.hi),
        policy: formatNumber(locale, row.policy),
        p50: secs(locale, row.ms.p50),
        p95: secs(locale, row.ms.p95),
      }),
      NOTE,
    )
  })
  return ui.col(PAGE, [picker, ui.text(t(host, "tools.legend"), NOTE), barsNode, ui.text(trendNote, NOTE), trendNode, ...details])
}

export const toolsTab: WbTab = {
  id: "tools",
  title: (locale) => say(locale, "tab.tools"),
  mount: () => {
    toolsState.seq += 1
    return () => {
      toolsState.seq += 1
      toolsState.answer = undefined
      toolsState.trend = undefined
    }
  },
  show: (host) => void loadTools(host),
  render: (host) => toolsBody(host),
  onEvent: (event: WbEvent, host) => {
    if (event === "usage.updated") void loadTools(host)
  },
}

// --- Failures -------------------------------------------------------------------------------------

type FailureBy = "instruction" | "agent" | "tool"
interface FailuresState extends Gate {
  by: FailureBy
  answer?: Answer<FailuresOut>
}
const failuresState: FailuresState = { seq: 0, by: "agent" }
const FAILURE_DAYS = 7

async function loadFailures(host: WbTabHost): Promise<void> {
  const seq = nextSeq(failuresState)
  const answer = await ask<FailuresOut>(host, "usage.failures", { days: FAILURE_DAYS, by: failuresState.by })
  if (seq !== failuresState.seq) return
  failuresState.answer = answer
  host.redraw()
}

function failuresBody(host: WbTabHost): WbNode {
  const s = failuresState
  const locale = host.locale()
  const picker = controls([
    ui.segmented({
      items: [
        { id: "instruction", label: t(host, "failures.byInstruction") },
        { id: "agent", label: t(host, "failures.byAgent") },
        { id: "tool", label: t(host, "failures.byTool") },
      ],
      value: s.by,
      onChange: (event) => {
        const value = String(event.value)
        s.by = value === "instruction" || value === "tool" ? value : "agent"
        void loadFailures(host)
        host.redraw()
      },
    }),
  ])
  if (!s.answer) return ui.col(PAGE, [picker, ui.text(t(host, "failures.loading"), NOTE)])
  if (s.answer.error) return ui.col(PAGE, [picker, errorNode(host, t(host, "failures.error", { error: s.answer.error }), () => void loadFailures(host))])
  const out = s.answer.data
  if (!out) return ui.col(PAGE, [picker, ui.text(t(host, "failures.noData"), NOTE)])

  const w = wilson(out.failures, out.calls)
  const clusters = out.clusters.slice(0, MAX_CLUSTERS)
  const barW = chartWidth(host)
  const bars = hBarRects(
    clusters.map((c) => c.n),
    barW,
    ROW_HEIGHT,
  )
  const barsNode = barRows(
    clusters.map((c) => `${c.key} · ${c.cls}`),
    barW,
    bars,
    "status-danger",
    t(host, "chart.barsLabel"),
  )
  const none = t(host, "none")
  const details = clusters.map((c) => {
    const lines = [
      ui.text(tn(host, "failures.group", c.n, { key: c.key, cls: c.cls, agents: c.agents.join(", ") || none, tools: c.tools.join(", ") || none }), NOTE),
    ]
    if (c.sample.msg60) lines.push(ui.text(t(host, "failures.example", { text: c.sample.msg60 }), { size: 11, mono: true, color: "text-weak", wrap: true, pl: 8 }))
    const ins = c.instruction
    if (ins) {
      lines.push(
        ui.text(
          t(host, "failures.instruction", {
            key: ins.key,
            time: formatDateTime(locale, ins.changedAt),
            before: pct(locale, ins.rateBefore ?? Number.NaN),
            after: pct(locale, ins.rateAfter ?? Number.NaN),
          }),
          { ...NOTE, pl: 8 },
        ),
      )
    }
    return ui.col({ gap: 2, w: "full" }, lines)
  })
  return ui.col(PAGE, [
    picker,
    ui.text(t(host, "failures.summary", { days: out.days, rate: kOfN(locale, out.failures, out.calls, w.lo, w.hi) }), NOTE),
    ui.text(t(host, "failures.excluded", { policy: formatNumber(locale, out.policy), aborted: formatNumber(locale, out.aborted) }), NOTE),
    barsNode,
    ...(clusters.length === 0 ? [ui.text(t(host, "failures.noGroups"), NOTE)] : details),
    ...(out.clusters.length > clusters.length ? [ui.text(tn(host, "failures.moreGroups", out.clusters.length - clusters.length), NOTE)] : []),
  ])
}

export const failuresTab: WbTab = {
  id: "failures",
  title: (locale) => say(locale, "tab.failures"),
  mount: () => {
    failuresState.seq += 1
    return () => {
      failuresState.seq += 1
      failuresState.answer = undefined
    }
  },
  show: (host) => void loadFailures(host),
  render: (host) => failuresBody(host),
  onEvent: (event: WbEvent, host) => {
    if (event === "usage.updated") void loadFailures(host)
  },
}

// --- Stuck ----------------------------------------------------------------------------------------

/** The ladder actions `maint.act` takes (core/wb-maint-rpc.ts). Interrupt and job-cancel need a second press. */
const LADDER: { action: string; confirm: boolean }[] = [
  { action: "nudge", confirm: false },
  { action: "interrupt", confirm: true },
  { action: "job-cancel", confirm: true },
  { action: "report", confirm: false },
]
/** The action of each rung (core/stuck-rules.ts RUNG_ACTION). */
const RUNG_ACTION: Record<number, string> = { 1: "nudge", 2: "interrupt", 3: "job-cancel", 4: "mcp-reconnect", 5: "fork-compact", 6: "report" }
const STUCK_DAYS = 7

/** A catalogue word for a code the server sends (`stuck.signal.busy-silent`), or the code itself when it is new. */
function known(host: WbTabHost, prefix: string, code: string): string {
  const key = `${prefix}.${code}` as WorkbenchKey
  const text = t(host, key)
  return text === key ? code : text
}

interface StuckState extends Gate {
  stuck?: Answer<StuckOut>
  history?: Answer<HistoryOut>
  armed?: { sessionID: string; action: string }
  notes: Record<string, string>
  reviewNote?: string
}
const stuckState: StuckState = { seq: 0, notes: {} }

async function loadStuck(host: WbTabHost): Promise<void> {
  const seq = nextSeq(stuckState)
  const [stuck, history] = await Promise.all([
    ask<StuckOut>(host, "maint.stuck", {}),
    ask<HistoryOut>(host, "maint.history", { days: STUCK_DAYS }),
  ])
  if (seq !== stuckState.seq) return
  stuckState.stuck = stuck
  stuckState.history = history
  host.redraw()
}

async function runAct(host: WbTabHost, sessionID: string, action: string): Promise<void> {
  stuckState.armed = undefined
  const out = await ask<{ status?: string }>(host, "maint.act", { sessionID, action })
  const label = known(host, "stuck.act", action)
  stuckState.notes[sessionID] = out.error ? t(host, "stuck.noteFailed", { action: label, error: out.error }) : t(host, "stuck.noteDone", { action: label, status: out.data?.status ?? t(host, "done") })
  host.redraw()
  await loadStuck(host)
}

/** The latest review of one shadow detection (review rows point at it by `reviewOf`), if any. */
function verdictOf(rows: MaintRow[], detection: MaintRow): string | undefined {
  const reviews = rows.filter((r) => r.mode === "review" && r.sessionID === detection.sessionID && r.reviewOf === detection.at)
  return reviews.sort((a, b) => b.at - a.at)[0]?.result
}

async function review(host: WbTabHost, detection: MaintRow, verdict: "true-positive" | "false-positive"): Promise<void> {
  const locale = host.locale()
  const out = await host.call("maint.review", {
    sessionID: detection.sessionID,
    at: detection.at,
    verdict,
    signal: detection.signal,
    rung: detection.rung,
    target: detection.target,
  })
  if (!out) stuckState.reviewNote = t(host, "stuck.reviewNoAnswer")
  else if (out.code === "ambiguous") stuckState.reviewNote = t(host, "stuck.reviewAmbiguous", { time: formatDateTime(locale, detection.at) })
  else if (typeof out.error === "string") stuckState.reviewNote = t(host, "stuck.reviewFailed", { error: out.error })
  else stuckState.reviewNote = t(host, "stuck.reviewSaved", { verdict: known(host, "stuck.verdict", verdict), signal: known(host, "stuck.signal", detection.signal), time: formatDateTime(locale, detection.at) })
  host.redraw()
  await loadStuck(host)
}

function sessionRow(host: WbTabHost, session: StuckSession): WbNode {
  const locale = host.locale()
  const armedHere = stuckState.armed?.sessionID === session.sessionID ? stuckState.armed.action : undefined
  const buttons = LADDER.map((step) => {
    const label = t(host, `stuck.act.${step.action}` as WorkbenchKey)
    if (armedHere === step.action) {
      return ui.button({
        text: t(host, "stuck.confirm", { action: label }),
        variant: "danger",
        size: "small",
        onPress: () => void runAct(host, session.sessionID, step.action),
      })
    }
    return ui.button({
      text: label,
      variant: "neutral",
      size: "small",
      onPress: () => {
        if (step.confirm) stuckState.armed = { sessionID: session.sessionID, action: step.action }
        else void runAct(host, session.sessionID, step.action)
        host.redraw()
      },
    })
  })
  const cancel = armedHere ? [ui.button({ text: t(host, "stuck.back"), variant: "ghost", size: "small", onPress: () => { stuckState.armed = undefined; host.redraw() } })] : []
  const note = stuckState.notes[session.sessionID]
  const next = known(host, "stuck.act", RUNG_ACTION[session.rung] ?? session.next)
  const extra = [session.auto ? t(host, "stuck.auto") : "", session.target ? t(host, "stuck.target", { target: session.target }) : ""].filter((part) => part !== "")
  return ui.col({ gap: 4, w: "full" }, [
    ui.text(t(host, "stuck.head", { signal: known(host, "stuck.signal", session.signal), agent: session.agent || t(host, "unknownAgent"), id: session.sessionID.slice(-8) }), { weight: "semibold", wrap: true }),
    ui.text([t(host, "stuck.detail", { time: formatDuration(locale, session.sinceMs), level: formatNumber(locale, session.rung), next }), ...extra].join(" · "), NOTE),
    ui.row({ gap: 6, align: "center", wrap: true }, [...buttons, ...cancel]),
    ...(note ? [ui.text(note, NOTE)] : []),
  ])
}

function shadowRow(host: WbTabHost, rows: MaintRow[], detection: MaintRow): WbNode {
  const verdict = verdictOf(rows, detection)
  const head = ui.text(`${known(host, "stuck.signal", detection.signal)} · ${detection.agent || t(host, "unknownAgent")} · ${formatDateTime(host.locale(), detection.at)}`, { ...NOTE, size: 12 })
  if (verdict) return ui.col({ gap: 2, w: "full" }, [head, ui.text(t(host, "stuck.reviewed", { verdict: known(host, "stuck.verdict", verdict) }), { size: 12, color: "accent" })])
  return ui.col({ gap: 4, w: "full" }, [
    head,
    ui.row({ gap: 6, align: "center", wrap: true }, [
      ui.button({ text: t(host, "stuck.realProblem"), variant: "ghost", size: "small", onPress: () => void review(host, detection, "true-positive") }),
      ui.button({ text: t(host, "stuck.falseAlarm"), variant: "ghost", size: "small", onPress: () => void review(host, detection, "false-positive") }),
    ]),
  ])
}

function stuckBody(host: WbTabHost): WbNode {
  const locale = host.locale()
  const top = controls([ui.button({ text: t(host, "refresh"), variant: "neutral", size: "small", onPress: () => void loadStuck(host) })])
  if (!stuckState.stuck) return ui.col(PAGE, [top, ui.text(t(host, "stuck.loading"), NOTE)])
  if (stuckState.stuck.error) return ui.col(PAGE, [top, errorNode(host, t(host, "stuck.error", { error: stuckState.stuck.error }), () => void loadStuck(host))])
  const stuck = stuckState.stuck.data ?? {}
  const mode = stuck.mode ?? "off"
  const sessions = stuck.sessions ?? []
  const sessionNodes =
    mode === "off"
      ? [ui.text(t(host, "stuck.off"), NOTE)]
      : sessions.length === 0
        ? [ui.text(t(host, "stuck.none"), NOTE)]
        : sessions.map((session) => sessionRow(host, session))

  const history = stuckState.history
  let gateNodes: WbNode[]
  let shadowNodes: WbNode[] = []
  if (!history) gateNodes = [ui.text(t(host, "stuck.trialLoading"), NOTE)]
  else if (history.error) gateNodes = [ui.text(t(host, "stuck.trialError", { error: history.error }), BAD)]
  else {
    const h = history.data
    if (!h) gateNodes = []
    else {
      gateNodes = [
        ui.text(
          t(host, "stuck.trialSummary", {
            days: STUCK_DAYS,
            detections: formatNumber(locale, h.shadow.detections),
            reviewed: formatNumber(locale, h.shadow.reviewed),
            falseAlarms: formatNumber(locale, h.shadow.falsePositiveMarks),
            wouldAct: formatNumber(locale, h.shadow.wouldAct),
          }),
          NOTE,
        ),
        ui.text(
          t(host, "stuck.gate", {
            reviewed: formatNumber(locale, h.gate.reviewed),
            falseAlarms: formatNumber(locale, h.gate.falsePositives),
            state: t(host, h.gate.open ? "stuck.gate.open" : "stuck.gate.closed"),
          }),
          NOTE,
        ),
      ]
    }
    const shadows = (h?.rows ?? []).filter((r) => r.mode === "shadow").slice(0, MAX_SHADOW_ROWS)
    shadowNodes =
      shadows.length === 0
        ? [ui.text(t(host, "stuck.trialNone"), NOTE)]
        : shadows.map((detection) => shadowRow(host, h?.rows ?? [], detection))
  }
  const reviewNodes = stuckState.reviewNote ? [ui.text(stuckState.reviewNote, NOTE)] : []
  const modeText = known(host, "stuck.mode", mode)
  const modeLine = stuck.at ? t(host, "stuck.modeAsOf", { mode: modeText, time: formatDateTime(locale, stuck.at) }) : t(host, "stuck.mode", { mode: modeText })

  return ui.col(PAGE, [
    top,
    ui.text(modeLine, NOTE),
    ...sessionNodes,
    ui.text(t(host, "stuck.trialIntro"), NOTE),
    ...gateNodes,
    ...reviewNodes,
    ...shadowNodes,
  ])
}

export const stuckTab: WbTab = {
  id: "stuck",
  title: (locale) => say(locale, "tab.stuck"),
  mount: () => {
    stuckState.seq += 1
    return () => {
      stuckState.seq += 1
      stuckState.stuck = undefined
      stuckState.history = undefined
      stuckState.armed = undefined
    }
  },
  show: (host) => void loadStuck(host),
  render: (host) => stuckBody(host),
  onEvent: (event: WbEvent, host) => {
    if (event === "maint.alert") void loadStuck(host)
  },
}

/** The four workbench tabs in bar order: Models, Tools, Failures, Stuck (gui/wb-panel.ts). */
export const workbenchTabs: WbTab[] = [modelsTab, toolsTab, failuresTab, stuckTab]
