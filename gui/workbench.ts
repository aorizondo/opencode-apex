/**
 * Workbench tabs of the Desktop plugin (WORKBENCH.md §3 W7): Models, Tools, Failures and Stuck. Each tab asks its
 * apex-ui method through `host.call` (the routed session's server), keeps the answer in module state and redraws
 * when it changes; a failed call shows as a note, never as a throw. The answer shapes are copies of
 * core/usage-query.ts, core/usage-failures.ts, core/wb-maint-rpc.ts and core/stuck-rules.ts: keep them in step.
 * Drawing: gui/charts.ts (pure layout) with `ui.canvas`.
 *
 * Risk 4: every rate is `k of n` with its Wilson interval, and no tab names a "best" model.
 * Stuck actions that interrupt or cancel take two presses: the first arms the row, the second runs.
 */
import ui from "@opencode/ui"
import { barShapes, count, dotShapes, hBarHeight, hBarRects, kOfN, pct, scatterDots, secs, sparkPoints, sparkShapes } from "./charts"
import type { WbEvent, WbNode, WbTab, WbTabHost } from "./wb-tab"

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

/** One RPC call as an answer: a missing answer, or the method's own `error`, becomes a note. */
async function ask<T>(host: WbTabHost, method: string, input: Record<string, unknown> | null = {}): Promise<Answer<T>> {
  // A null input goes as `{}`: apex answers a bare body with rpc.invalid_input.
  const out = await host.call(method, input ?? {})
  if (!out) return { error: `no answer from ${method}` }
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

function since(ms: number): string {
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min`
  return `${Math.floor(m / 60)} h ${m % 60} min`
}

function atText(at: number): string {
  return new Date(at).toISOString().slice(0, 16).replace("T", " ")
}

/**
 * Bar rows: a label column of LABEL_WIDTH and the bar canvas of `barW`, clipped to the row. A label that does not fit
 * ends with an ellipsis and shows in full as its tooltip; the longest bar is `barW` long (charts-model hBarRects).
 */
function barRows(labels: readonly string[], barW: number, bars: ReturnType<typeof hBarRects>, fill: "accent" | "status-danger"): WbNode {
  return ui.row({ gap: 0, clip: true }, [
    ui.col({ w: LABEL_WIDTH, gap: 0, shrink: false }, labels.map((label) => ui.text(label, { h: ROW_HEIGHT, size: 11, mono: true, color: "text-weak", truncate: true, help: label }))),
    ui.canvas({ w: barW, h: hBarHeight(labels.length, ROW_HEIGHT), shapes: barShapes(bars, fill), shrink: true }),
  ])
}

function chartWidth(host: WbTabHost): number {
  return Math.max(160, host.width() - 24 - LABEL_WIDTH)
}

function fullWidth(host: WbTabHost): number {
  return Math.max(160, host.width() - 24)
}

const PAGE = { gap: 10, px: 12, py: 10, w: "full" } as const
const NOTE = { size: 12, color: "text-weak" } as const

/** A period switch: 7 or 30 days. */
function daysPicker(value: number, onPick: (days: number) => void) {
  return ui.segmented({
    items: DAY_CHOICES.map((d) => ({ id: String(d), label: `${d} days` })),
    value: String(value),
    onChange: (event) => onPick(String(event.value) === "30" ? 30 : 7),
  })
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
  return `${row.model}#${row.variant}${extra ? ` · ${extra}` : ""}`
}

function modelsBody(host: WbTabHost): WbNode {
  const s = modelsState
  const picker = ui.row({ gap: 8 }, [
    daysPicker(s.days, (days) => {
      s.days = days
      void loadModels(host)
      host.redraw()
    }),
    ui.segmented({
      items: [
        { id: "class", label: "By class" },
        { id: "agent", label: "By agent" },
      ],
      value: s.group,
      onChange: (event) => {
        s.group = String(event.value) === "agent" ? "agent" : "class"
        void loadModels(host)
        host.redraw()
      },
    }),
  ])
  if (!s.answer) return ui.col(PAGE, [picker, ui.text("Loading the models…", NOTE)])
  if (s.answer.error) return ui.col(PAGE, [picker, ui.text(`Could not read the models: ${s.answer.error}`, { color: "status-danger" })])
  const rows = s.answer.data?.rows ?? []
  if (rows.length === 0) return ui.col(PAGE, [picker, ui.text(`No calls in the last ${s.days} days.`, NOTE)])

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
  )

  const dotInputs = scatter.map((row) => {
    const ft = row.firstTry
    return { x: row.stepMs.p50 ?? 0, y: ft.n > 0 ? ft.k / ft.n : 0, lo: ft.lo, hi: ft.hi, size: row.tokens.total }
  })
  const fullW = fullWidth(host)
  const dots = scatterDots(dotInputs, fullW, SCATTER_HEIGHT)
  const scatterNode = ui.canvas({ w: fullW, h: SCATTER_HEIGHT, shapes: dotShapes(dots, "accent", "border-weak") })

  const details = timed.map((row) =>
    ui.text(
      `${modelLabel(row)}: p50 ${secs(row.stepMs.p50)} · first try ${kOfN(row.firstTry.k, row.firstTry.n, row.firstTry.lo, row.firstTry.hi)} · ${count(row.tokens.total)} tokens · $${row.costUSD.toFixed(2)}`,
      NOTE,
    ),
  )
  const hidden = rows.length - timed.length
  return ui.col(PAGE, [
    picker,
    ui.text(`Bars: p50 step time, ${s.days} days. Scatter: left is a faster p50, up is a higher first-try rate, bubble is tokens, lines are the 95 % interval.`, NOTE),
    barsNode,
    scatterNode,
    ui.text(`Scatter shows ${scatter.length} of ${rows.length} rows; the rest have no first-try attempts. Shown as k of n, not ranked.`, NOTE),
    ...details,
    ...(hidden > 0 ? [ui.text(`${hidden} more rows without step timing are not drawn.`, NOTE)] : []),
  ])
}

export const modelsTab: WbTab = {
  id: "models",
  title: "Models",
  mount: (host) => {
    modelsState.seq += 1
    void loadModels(host)
    return () => {
      modelsState.seq += 1
      modelsState.answer = undefined
    }
  },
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
  const picker = daysPicker(s.days, (days) => {
    s.days = days
    void loadTools(host)
    host.redraw()
  })
  if (!s.answer) return ui.col(PAGE, [picker, ui.text("Loading the tools…", NOTE)])
  if (s.answer.error) return ui.col(PAGE, [picker, ui.text(`Could not read the tools: ${s.answer.error}`, { color: "status-danger" })])
  const rows = [...(s.answer.data?.rows ?? [])].sort((a, b) => b.calls - a.calls).slice(0, MAX_ROWS)
  if (rows.length === 0) return ui.col(PAGE, [picker, ui.text(`No tool calls in the last ${s.days} days.`, NOTE)])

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
  )

  const trendSeries = s.trend?.data?.series[0]?.points.map((point) => point[1]) ?? []
  const fullW = fullWidth(host)
  const trendNode = ui.canvas({ w: fullW, h: TREND_HEIGHT, shapes: sparkShapes(sparkPoints(trendSeries, fullW, TREND_HEIGHT), "accent") })
  const trendNote = s.trend?.error ? `Trend not read: ${s.trend.error}` : `Tool calls per day, ${s.days} days.`

  const details = rows.map((row) => {
    const w = wilson(row.errors, row.calls)
    return ui.text(
      `${row.tool}: ${kOfN(row.errors, row.calls, w.lo, w.hi)} failed · policy refusals ${row.policy} · p50 ${secs(row.ms.p50)} · p95 ${secs(row.ms.p95)}`,
      NOTE,
    )
  })
  return ui.col(PAGE, [
    picker,
    ui.text("Calls per tool. Failures are k of n with the 95 % interval; policy refusals are not failures.", NOTE),
    barsNode,
    ui.text(trendNote, NOTE),
    trendNode,
    ...details,
  ])
}

export const toolsTab: WbTab = {
  id: "tools",
  title: "Tools",
  mount: (host) => {
    toolsState.seq += 1
    void loadTools(host)
    return () => {
      toolsState.seq += 1
      toolsState.answer = undefined
      toolsState.trend = undefined
    }
  },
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
  const picker = ui.segmented({
    items: [
      { id: "instruction", label: "By instruction" },
      { id: "agent", label: "By agent" },
      { id: "tool", label: "By tool" },
    ],
    value: s.by,
    onChange: (event) => {
      const value = String(event.value)
      s.by = value === "instruction" || value === "tool" ? value : "agent"
      void loadFailures(host)
      host.redraw()
    },
  })
  if (!s.answer) return ui.col(PAGE, [picker, ui.text("Loading the failures…", NOTE)])
  if (s.answer.error) return ui.col(PAGE, [picker, ui.text(`Could not read the failures: ${s.answer.error}`, { color: "status-danger" })])
  const out = s.answer.data
  if (!out) return ui.col(PAGE, [picker, ui.text("No failure data.", NOTE)])

  const w = wilson(out.failures, out.calls)
  const clusters = out.clusters.slice(0, MAX_CLUSTERS)
  const barW = chartWidth(host)
  const bars = hBarRects(
    clusters.map((c) => c.n),
    barW,
    ROW_HEIGHT,
  )
  const barsNode = barRows(
    clusters.map((c) => `${c.key}·${c.cls}`),
    barW,
    bars,
    "status-danger",
  )
  const details = clusters.map((c) => {
    const lines = [
      ui.text(`${c.key} · ${c.cls}: ${c.n} calls · agents ${c.agents.join(", ") || "–"} · tools ${c.tools.join(", ") || "–"}`, NOTE),
    ]
    if (c.sample.msg60) lines.push(ui.text(`  e.g. "${c.sample.msg60}"`, { size: 11, mono: true, color: "text-weak" }))
    const ins = c.instruction
    if (ins) {
      lines.push(
        ui.text(
          `  instruction ${ins.key} from ${atText(ins.changedAt)}: failure rate before ${pct(ins.rateBefore ?? Number.NaN)}, after ${pct(ins.rateAfter ?? Number.NaN)}`,
          NOTE,
        ),
      )
    }
    return ui.col({ gap: 2, w: "full" }, lines)
  })
  return ui.col(PAGE, [
    picker,
    ui.text(`Last ${out.days} days: ${kOfN(out.failures, out.calls, w.lo, w.hi)} calls failed.`, NOTE),
    ui.text(`${out.policy} refused by policy and ${out.aborted} cancelled by the person: not counted as failures.`, NOTE),
    barsNode,
    ...(clusters.length === 0 ? [ui.text("No failure clusters in this window.", NOTE)] : details),
    ...(out.clusters.length > clusters.length ? [ui.text(`${out.clusters.length - clusters.length} more clusters not shown.`, NOTE)] : []),
  ])
}

export const failuresTab: WbTab = {
  id: "failures",
  title: "Failures",
  mount: (host) => {
    failuresState.seq += 1
    void loadFailures(host)
    return () => {
      failuresState.seq += 1
      failuresState.answer = undefined
    }
  },
  render: (host) => failuresBody(host),
  onEvent: (event: WbEvent, host) => {
    if (event === "usage.updated") void loadFailures(host)
  },
}

// --- Stuck ----------------------------------------------------------------------------------------

/** The ladder actions `maint.act` takes (core/wb-maint-rpc.ts). Interrupt and job-cancel need a second press. */
const LADDER: { action: string; label: string; confirm: boolean }[] = [
  { action: "nudge", label: "Nudge", confirm: false },
  { action: "interrupt", label: "Interrupt", confirm: true },
  { action: "job-cancel", label: "Cancel job", confirm: true },
  { action: "report", label: "Report", confirm: false },
]
const STUCK_DAYS = 7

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
  stuckState.notes[sessionID] = out.error ? `${action}: ${out.error}` : `${action}: ${out.data?.status ?? "done"}`
  host.redraw()
  await loadStuck(host)
}

/** The latest review of one shadow detection (review rows point at it by `reviewOf`), if any. */
function verdictOf(rows: MaintRow[], detection: MaintRow): string | undefined {
  const reviews = rows.filter((r) => r.mode === "review" && r.sessionID === detection.sessionID && r.reviewOf === detection.at)
  return reviews.sort((a, b) => b.at - a.at)[0]?.result
}

async function review(host: WbTabHost, detection: MaintRow, verdict: "true-positive" | "false-positive"): Promise<void> {
  const out = await host.call("maint.review", {
    sessionID: detection.sessionID,
    at: detection.at,
    verdict,
    signal: detection.signal,
    rung: detection.rung,
    target: detection.target,
  })
  if (!out) stuckState.reviewNote = "maint.review gave no answer: it may not be in this build's RPC contract yet."
  else if (out.code === "ambiguous")
    stuckState.reviewNote = `Not saved: several detections of this session share the time ${atText(detection.at)}, so the review cannot tell them apart.`
  else if (typeof out.error === "string") stuckState.reviewNote = `maint.review: ${out.error}`
  else stuckState.reviewNote = `${verdict} saved for ${detection.signal} at ${atText(detection.at)}.`
  host.redraw()
  await loadStuck(host)
}

function sessionRow(host: WbTabHost, session: StuckSession): WbNode {
  const armedHere = stuckState.armed?.sessionID === session.sessionID ? stuckState.armed.action : undefined
  const buttons = LADDER.map((step) => {
    if (armedHere === step.action) {
      return ui.button({
        text: `Confirm ${step.label.toLowerCase()}`,
        variant: "danger",
        onPress: () => void runAct(host, session.sessionID, step.action),
      })
    }
    return ui.button({
      text: step.label,
      variant: "neutral",
      onPress: () => {
        if (step.confirm) stuckState.armed = { sessionID: session.sessionID, action: step.action }
        else void runAct(host, session.sessionID, step.action)
        host.redraw()
      },
    })
  })
  const cancel = armedHere ? [ui.button({ text: "Back", variant: "ghost", onPress: () => { stuckState.armed = undefined; host.redraw() } })] : []
  const note = stuckState.notes[session.sessionID]
  return ui.col({ gap: 4, w: "full" }, [
    ui.text(`${session.signal} · ${session.agent || "?"} · session ${session.sessionID.slice(-8)}`, { weight: "semibold" }),
    ui.text(
      `since ${since(session.sinceMs)} · rung ${session.rung} · next: ${session.next}${session.auto ? " · automatic" : ""}${session.target ? ` · target ${session.target}` : ""}`,
      NOTE,
    ),
    ui.row({ gap: 6 }, [...buttons, ...cancel]),
    ...(note ? [ui.text(note, NOTE)] : []),
  ])
}

function shadowRow(host: WbTabHost, rows: MaintRow[], detection: MaintRow): WbNode {
  const verdict = verdictOf(rows, detection)
  const head = ui.text(`${detection.signal} · ${detection.agent || "?"} · ${atText(detection.at)} · ${detection.result}`, NOTE)
  if (verdict) return ui.row({ gap: 8 }, [head, ui.text(`reviewed: ${verdict}`, { size: 12, color: "accent" })])
  return ui.row({ gap: 6 }, [
    head,
    ui.button({ text: "True positive", variant: "ghost", onPress: () => void review(host, detection, "true-positive") }),
    ui.button({ text: "False positive", variant: "ghost", onPress: () => void review(host, detection, "false-positive") }),
  ])
}

function stuckBody(host: WbTabHost): WbNode {
  const top = ui.row({ gap: 8 }, [ui.button({ text: "Refresh", variant: "neutral", onPress: () => void loadStuck(host) })])
  if (!stuckState.stuck) return ui.col(PAGE, [top, ui.text("Loading the stuck watcher…", NOTE)])
  if (stuckState.stuck.error) return ui.col(PAGE, [top, ui.text(`Could not read the stuck sessions: ${stuckState.stuck.error}`, { color: "status-danger" })])
  const stuck = stuckState.stuck.data ?? {}
  const mode = stuck.mode ?? "off"
  const sessions = stuck.sessions ?? []
  const sessionNodes =
    mode === "off"
      ? [ui.text("The stuck watcher is off (maintenance.stuck.mode).", NOTE)]
      : sessions.length === 0
        ? [ui.text("No stuck sessions.", NOTE)]
        : sessions.map((session) => sessionRow(host, session))

  const history = stuckState.history
  let gateNodes: WbNode[]
  let shadowNodes: WbNode[] = []
  if (!history) gateNodes = [ui.text("Loading the shadow gate…", NOTE)]
  else if (history.error) gateNodes = [ui.text(`Could not read the shadow gate: ${history.error}`, { color: "status-danger" })]
  else {
    const h = history.data
    if (!h) gateNodes = []
    else {
      gateNodes = [
        ui.text(
          `Shadow, last ${STUCK_DAYS} days: ${h.shadow.detections} detections · ${h.shadow.reviewed} reviewed · ${h.shadow.falsePositiveMarks} false positives · ${h.shadow.wouldAct} would act.`,
          NOTE,
        ),
        ui.text(
          `Gate for unattended rungs 1–3 (all ledger): ${h.gate.reviewed} reviewed, ${h.gate.falsePositives} false positives, ${h.gate.open ? "open" : "closed"}.`,
          NOTE,
        ),
      ]
    }
    const shadows = (h?.rows ?? []).filter((r) => r.mode === "shadow").slice(0, MAX_SHADOW_ROWS)
    shadowNodes =
      shadows.length === 0
        ? [ui.text("No shadow detections in this window.", NOTE)]
        : shadows.map((detection) => shadowRow(host, h?.rows ?? [], detection))
  }
  const reviewNodes = stuckState.reviewNote ? [ui.text(stuckState.reviewNote, NOTE)] : []

  return ui.col(PAGE, [
    top,
    ui.text(`Mode: ${mode}${stuck.at ? ` · as of ${atText(stuck.at)}` : ""}`, NOTE),
    ...sessionNodes,
    ui.text("Shadow detections: say whether each was right. The gate reads these reviews.", NOTE),
    ...gateNodes,
    ...reviewNodes,
    ...shadowNodes,
  ])
}

export const stuckTab: WbTab = {
  id: "stuck",
  title: "Stuck",
  mount: (host) => {
    stuckState.seq += 1
    void loadStuck(host)
    return () => {
      stuckState.seq += 1
      stuckState.stuck = undefined
      stuckState.history = undefined
      stuckState.armed = undefined
    }
  },
  render: (host) => stuckBody(host),
  onEvent: (event: WbEvent, host) => {
    if (event === "maint.alert") void loadStuck(host)
  },
}

/** The four workbench tabs in bar order: Models, Tools, Failures, Stuck (gui/wb-panel.ts). */
export const workbenchTabs: WbTab[] = [modelsTab, toolsTab, failuresTab, stuckTab]
