/**
 * Plan panel of the Desktop plugin (WORKBENCH.md D5, D6, W3): one panel «Plan» in the session's side region, with
 * three views the person switches (list, compact, Gantt). The choice persists in `Store`.
 *
 *   - The panel follows the session it shows. Each session's plan comes from `apex-ui/plan.view`; the Gantt from
 *     `apex-ui/plan.gantt` when the Gantt view is shown. Both use the server and directory of the window's route.
 *   - `rpc.apex-ui.plan.updated` (`{ rootID, version }`) reloads the sessions of that root. Server events carry no
 *     directory, so the match is by ID: the root the session's last `plan.view` answered (not by server ID, which
 *     differs between events and routes).
 *   - A command («apex: open plan») opens the panel. The model is not asked.
 *
 * Desktop loads gui/ as-is (gui/README.md), so the types below are a copy of rpc-ui.ts, and `ganttGeometry` is a copy
 * of `ganttSvg` (core/plan-views.ts) for the canvas. Keep them in step.
 */
import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { RPC_ID } from "./cred-types"

const PANEL_ID = "plan"
const VIEW_STORE = "apex.plan.view"
const PLAN_UPDATED = "rpc.apex-ui.plan.updated"
/** Failed `plan.view` reads retried in a row before the view waits for the Retry button. */
const PLAN_RETRY_MAX = 10
/** Shown while `workbench.enabled` is off (the panel's list, compact and Gantt views belong to the workbench). */
const OFF_TEXT = "The plan panel is experimental and off by default. Set workbench.enabled to true to use it."
const MODES = ["list", "compact", "gantt"] as const
type Mode = (typeof MODES)[number]
const MODE_LABEL: Record<Mode, string> = { list: "List", compact: "Compact", gantt: "Gantt" }

/** Gantt layout of the canvas, in points. Same numbers as the MCP App (core/plan-views.ts). */
const LABEL_WIDTH = 130
const ROW_HEIGHT = 24
const LABEL_CHARS = 22
const HEADER = 18
const MIN_BAR = 2
const CHART_PAD = 8

const ICON: Record<PlanStatus, string> = {
  pending: "·",
  "in-progress": "▶",
  delivered: "✓",
  blocked: "⏸",
  failed: "✗",
  skipped: "–",
}

type Obj = Record<string, unknown>
type PlanStatus = "pending" | "in-progress" | "delivered" | "blocked" | "failed" | "skipped"

interface PlanStep {
  id: number
  title: string
  status: PlanStatus
  depth: number
  owner: "person" | "build" | "subagent"
  ownerState?: string
  specialist?: string
  question?: string
  unverified?: boolean
  durationMs?: number
  note?: string
}

interface PlanData {
  goal: string
  header: string
  progress: { done: number; total: number }
  steps: PlanStep[]
  closedAt?: number
  elapsedMs: number
}

interface GanttRow {
  stepID: number
  label: string
  status: PlanStatus
  depth: number
  start?: number
  end?: number
  blocked: [number, number][]
  blockedApprox?: boolean
  blockedApproxIndex?: number
}

interface GanttLayout {
  t0: number
  t1: number
  ticks: { t: number; label: string }[]
  rows: GanttRow[]
}

interface Where {
  server: string
  directory: string
}

/** What the panel knows of one session: its root's plan, and the Gantt layout when it was asked for. */
interface Entry extends Where {
  rootID: string
  plan: PlanData | null
  /** undefined = not asked (or stale), null = the plan has no Gantt. */
  layout?: GanttLayout | null
  layoutError?: string
}

type CanvasShapes = NonNullable<Parameters<typeof ui.canvas>[0]["shapes"]>

function isObj(value: unknown): value is Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}

/** The RPC method's result inside the HTTP body (`{ output }`, or `{ data: { output } }`). */
function outputOf(res: { ok: boolean; json?: unknown } | undefined): Obj | undefined {
  if (!res?.ok || !isObj(res.json)) return undefined
  const output = "output" in res.json ? res.json.output : isObj(res.json.data) ? res.json.data.output : undefined
  return isObj(output) ? output : undefined
}

/** Why an RPC gave no result, in one line: the host's `type: message` (an RpcError is a plain object), or the status. */
function failureOf(res: { ok: boolean; json?: unknown; error?: string } | undefined): string {
  if (!res) return "no answer"
  if (isObj(res.json) && typeof res.json.message === "string") {
    return typeof res.json.type === "string" ? `${res.json.type}: ${res.json.message}` : res.json.message
  }
  return res.error ?? "no answer"
}

/** Seconds before retry number `tries` (1, 2, 4, 8, then every 15 s). */
export function retryDelaySeconds(tries: number): number {
  return Math.min(15, 2 ** Math.max(0, tries - 1))
}

function duration(ms: number): string {
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min`
  return `${Math.floor(m / 60)} h ${m % 60} min`
}

function ownerOf(step: PlanStep): string {
  if (step.owner === "person") return "you"
  if (step.owner === "build") return "build"
  const who = step.specialist ?? "subagent"
  return step.ownerState ? `${who} (${step.ownerState})` : who
}

/** Second line of a step: owner, question, note, unverified and duration, joined with ` · `. */
function subOf(step: PlanStep): string {
  const parts = [ownerOf(step)]
  if (step.question) parts.push(`asks: ${step.question}`)
  if (step.note) parts.push(step.note)
  if (step.unverified) parts.push("unverified")
  if (step.durationMs !== undefined) parts.push(duration(step.durationMs))
  return parts.join(" · ")
}

type Tone = "accent" | "status-success" | "status-danger" | "text-weak"
function toneOf(status: PlanStatus): Tone {
  if (status === "in-progress") return "accent"
  if (status === "delivered") return "status-success"
  if (status === "blocked" || status === "failed") return "status-danger"
  return "text-weak"
}

/** The Gantt drawn on a canvas of `chartWidth` points: x from 0, rows from HEADER, bars as rects. */
export function ganttGeometry(layout: GanttLayout, chartWidth: number): { height: number; shapes: CanvasShapes } {
  const width = Math.max(10, chartWidth - CHART_PAD)
  const span = Math.max(1, layout.t1 - layout.t0)
  const xAt = (t: number): number => Math.min(1, Math.max(0, (t - layout.t0) / span)) * width
  const height = HEADER + Math.max(1, layout.rows.length) * ROW_HEIGHT + 4
  const shapes: CanvasShapes = []
  for (const tick of layout.ticks) {
    shapes.push({ kind: "line" as const, from: [xAt(tick.t), 0], to: [xAt(tick.t), height], color: "border-weak", width: 1 })
  }
  layout.rows.forEach((row, index) => {
    const y = HEADER + index * ROW_HEIGHT + 6
    const bar = (from: number, to: number, fill: "accent" | "status-warning" | "status-warning-bg") => {
      const x = Math.min(xAt(from), width - MIN_BAR)
      shapes.push({ kind: "rect" as const, rect: [x, y, Math.max(MIN_BAR, xAt(to) - x), ROW_HEIGHT - 12], fill, radius: 2 })
    }
    if (row.start === undefined) return
    bar(row.start, row.end ?? layout.t1, "accent")
    const approxAt = row.blockedApproxIndex ?? (row.blockedApprox ? 0 : -1)
    row.blocked.forEach(([from, to], index) => bar(from, to, index === approxAt ? "status-warning-bg" : "status-warning"))
  })
  return { height, shapes }
}

export function attachPlanPanel(ctx: WindowCtx): void {
  const App = ctx.GetService("App")
  const Layout = ctx.GetService("Layout")
  const Server = ctx.GetService("Server")
  const mode = ctx.GetService("Store").Value<string>(VIEW_STORE, "list")
  const changed = ctx.CreateSignal()
  const entries = new Map<string, Entry>()
  /** `workbench.enabled` of the server (`workbench.status`). Off until read. */
  let workbenchOn = false

  const isMode = (value: unknown): value is Mode => MODES.includes(value as Mode)
  const currentMode = (): Mode => {
    const value = mode.Get()
    return isMode(value) ? value : "list"
  }

  /** Server and directory of the routed session; undefined when the window shows no session. */
  function where(): Where | undefined {
    const route = App.Route()
    if (route.kind !== "session" || !route.server || !route.directory) return undefined
    return { server: route.server, directory: route.directory }
  }

  /** The session the window shows, or undefined. */
  function routedSession(): string | undefined {
    const route = App.Route()
    return route.kind === "session" && route.sessionId ? route.sessionId : undefined
  }

  /**
   * Reads `workbench.enabled` from the server of the routed session. Off until the server says on. When it turns on,
   * the routed session's plan is read: `load` runs at the same time at start and stops while the switch is still off.
   * A failed read (for example while apex reloads) is tried again a few times.
   */
  async function refreshSwitch(tries = 0): Promise<void> {
    const at = where()
    if (!at) return
    const res = await Server.RpcAsync(RPC_ID, "workbench.status", {}, at).catch((e: unknown) => ({ ok: false, json: undefined, error: e instanceof Error ? e.message : String(e) }))
    const out = outputOf(res)
    if (!out) {
      if (tries < 5) task.delay(retryDelaySeconds(tries + 1), () => void refreshSwitch(tries + 1))
      return
    }
    const on = out.enabled === true
    if (on !== workbenchOn) {
      workbenchOn = on
      changed.Fire()
    }
    const sessionID = routedSession()
    if (on && sessionID && !entries.has(sessionID)) void load(sessionID, at)
  }

  /** Why the last read of a session's plan failed, and how many times in a row. Cleared when a read works. */
  const failures = new Map<string, { error: string; tries: number }>()
  const loading = new Set<string>()

  async function load(sessionID: string, at: Where | undefined): Promise<void> {
    if (!at || !workbenchOn || loading.has(sessionID)) return
    loading.add(sessionID)
    const res = await Server.RpcAsync(RPC_ID, "plan.view", { sessionID }, at).catch((e: unknown) => ({ ok: false, json: undefined, error: e instanceof Error ? e.message : String(e) }))
    loading.delete(sessionID)
    const out = outputOf(res)
    if (!out || typeof out.error === "string") {
      // A failed read used to leave "Loading the plan…" for good (a 400 while apex reloads is enough). Say why, and
      // try again while the window still shows the session.
      const tries = (failures.get(sessionID)?.tries ?? 0) + 1
      failures.set(sessionID, { error: out && typeof out.error === "string" ? out.error : failureOf(res), tries })
      changed.Fire()
      // Capped: past PLAN_RETRY_MAX the view offers a Retry button instead (retryPlan resets the count).
      if (tries >= PLAN_RETRY_MAX) return
      task.delay(retryDelaySeconds(tries), () => {
        if (routedSession() === sessionID && !entries.has(sessionID)) void load(sessionID, where())
      })
      return
    }
    failures.delete(sessionID)
    const plan = isObj(out.plan) ? (out.plan as unknown as PlanData) : null
    entries.set(sessionID, { ...at, rootID: str(out.rootID) ?? "", plan, layout: undefined })
    changed.Fire()
    if (currentMode() === "gantt") void loadGantt(sessionID)
  }

  /** The Retry button: the failure count starts over, then the plan is read again. */
  function retryPlan(sessionID: string): void {
    failures.delete(sessionID)
    changed.Fire()
    void load(sessionID, where())
  }

  async function loadGantt(sessionID: string): Promise<void> {
    const entry = entries.get(sessionID)
    if (!entry?.plan) return
    const res = await Server.RpcAsync(RPC_ID, "plan.gantt", { sessionID }, { server: entry.server, directory: entry.directory }).catch(() => undefined)
    const out = outputOf(res)
    if (!out) entry.layoutError = "no answer"
    else if (out.code === "no-plan") entry.layout = null
    else if (typeof out.error === "string") entry.layoutError = out.error
    else {
      entry.layout = out as unknown as GanttLayout
      entry.layoutError = undefined
    }
    changed.Fire()
  }

  function setMode(next: Mode, sessionID: string): void {
    mode.Set(next)
    if (next === "gantt") void loadGantt(sessionID)
    changed.Fire()
  }

  // --- Views ---------------------------------------------------------------------------------------

  function listView(plan: PlanData) {
    if (plan.steps.length === 0) return ui.text("No steps yet.", { color: "text-weak" })
    return ui.col(
      { gap: 8, w: "full" },
      plan.steps.map((step) =>
        ui.row({ gap: 8, pl: Math.min(step.depth, 6) * 12 }, [
          ui.text(ICON[step.status], { color: toneOf(step.status), w: 14 }),
          ui.col({ gap: 2, w: "full" }, [
            ui.text(`${step.id}. ${step.title}`, { weight: step.status === "in-progress" ? "semibold" : "regular" }),
            ui.text(subOf(step), { size: 12, color: "text-weak" }),
          ]),
        ]),
      ),
    )
  }

  function compactView(plan: PlanData) {
    if (plan.steps.length === 0) return ui.text("No steps yet.", { color: "text-weak" })
    return ui.col(
      { gap: 3, w: "full" },
      plan.steps.map((step) =>
        ui.row({ gap: 6, pl: Math.min(step.depth, 6) * 12 }, [
          ui.text(ICON[step.status], { color: toneOf(step.status), w: 14 }),
          ui.text(`${step.id}. ${step.title}`, { shrink: true }),
          ui.text(ownerOf(step), { size: 12, color: "text-weak" }),
        ]),
      ),
    )
  }

  function ganttView(entry: Entry, width: number) {
    if (entry.layout === undefined) {
      return ui.text(entry.layoutError ? `Could not read the Gantt: ${entry.layoutError}` : "Loading the Gantt…", { color: "text-weak" })
    }
    if (entry.layout === null) return ui.text("This plan has no Gantt.", { color: "text-weak" })
    const layout = entry.layout
    const chartWidth = Math.max(160, width - 24 - LABEL_WIDTH)
    const geometry = ganttGeometry(layout, chartWidth)
    const labels = layout.rows.map((row) =>
      ui.text(`${"  ".repeat(Math.min(row.depth, 3))}${row.label}`.slice(0, LABEL_CHARS), {
        h: ROW_HEIGHT,
        size: 11,
        mono: true,
        color: toneOf(row.status),
      }),
    )
    const idle = layout.rows.filter((row) => row.start === undefined).length
    return ui.col({ gap: 6, w: "full" }, [
      ui.row({ gap: 0 }, [
        ui.col({ w: LABEL_WIDTH, gap: 0 }, [ui.text(" ", { h: HEADER }), ...labels]),
        ui.col({ gap: 0 }, [
          ui.text(layout.ticks.map((tick) => tick.label).join(" "), { h: HEADER, size: 10, color: "text-weak" }),
          ui.canvas({ w: chartWidth, h: geometry.height, shapes: geometry.shapes }),
        ]),
      ]),
      ui.text("Blue: running. Amber: blocked (the closed part is approximate).", { size: 12, color: "text-weak" }),
      ...(idle > 0 ? [ui.text(`${idle} of ${layout.rows.length} steps have no start time (older plan): no bar`, { size: 12, color: "text-weak" })] : []),
    ])
  }

  /** The picker stays at the top; the plan (goal, progress, steps or Gantt) scrolls inside the panel's height. */
  function body(sessionID: string, width: number, height: number) {
    // The panel is part of the workbench (experimental, off by default): with the switch off it says so and reads nothing.
    if (!workbenchOn) return ui.col({ gap: 8, px: 12, py: 10, w: "full" }, [ui.text(OFF_TEXT, { color: "text-weak" })])
    const entry = entries.get(sessionID)
    const current = currentMode()
    const picker = ui.segmented({
      items: MODES.map((item) => ({ id: item, label: MODE_LABEL[item] })),
      value: current,
      onChange: (event) => setMode(isMode(event.value) ? event.value : "list", sessionID),
    })
    if (!entry) {
      const failed = failures.get(sessionID)
      if (failed && failed.tries >= PLAN_RETRY_MAX) {
        const retry = ui.button({ text: "Retry", variant: "ghost", size: "small", onPress: () => retryPlan(sessionID) })
        return ui.col({ gap: 8, px: 12, py: 10, w: "full" }, [picker, ui.text(`Could not read the plan (${failed.error}).`, { color: "text-weak" }), retry])
      }
      const text = failed ? `Could not read the plan (${failed.error}). Trying again…` : "Loading the plan…"
      return ui.col({ gap: 8, px: 12, py: 10, w: "full" }, [picker, ui.text(text, { color: "text-weak" })])
    }
    if (!entry.plan) return ui.col({ gap: 8, px: 12, py: 10, w: "full" }, [picker, ui.text("This session has no plan.", { color: "text-weak" })])
    const plan = entry.plan
    const progress = plan.progress
    const parts = [`${progress.done} of ${progress.total} delivered`]
    if (plan.closedAt !== undefined) parts.push("closed")
    parts.push(duration(plan.elapsedMs))
    const content = current === "list" ? listView(plan) : current === "compact" ? compactView(plan) : ganttView(entry, width)
    const scroller = ui.col({ gap: 10, grow: 1, shrink: true, scrollY: true, w: "full", minH: 0 }, [
      ui.text(plan.goal || "(no goal)", { weight: "semibold" }),
      ui.text(parts.join(" · "), { size: 12, color: "text-weak" }),
      ...(plan.header ? [ui.text(plan.header, { size: 12, color: "status-warning" })] : []),
      content,
    ])
    return ui.col({ h: height > 0 ? height : "full", gap: 10, px: 12, py: 10, w: "full" }, [picker, scroller])
  }

  // --- Panel, command and events -------------------------------------------------------------------

  ctx.AddPanel({
    id: PANEL_ID,
    title: "Plan",
    description: "The session's plan: list, compact or Gantt",
    render: (view, props) =>
      view.Memo("apex-plan", `${props.sessionId}:${mode.Version()}:${changed.Version()}:${props.width}:${props.height}`, () =>
        body(props.sessionId, props.width, props.height),
      ),
  })

  ctx.AddCommand({
    id: "plan.open",
    title: "apex: open plan",
    description: "Opens the session's plan panel",
    group: "apex",
    enabled: () => App.Route().kind === "session",
    run: () => Layout.OpenPanel(PANEL_ID),
  })

  App.RouteChanged.Connect(() => {
    const route = App.Route()
    void refreshSwitch()
    // Back on a session starts its failure count over.
    if (route.kind === "session" && route.sessionId) {
      failures.delete(route.sessionId)
      void load(route.sessionId, where())
    }
  })
  const first = App.Route()
  void refreshSwitch()
  if (first.kind === "session" && first.sessionId) void load(first.sessionId, where())

  Server.OnEvent("rpc.apex-ui.plan.", { server: "*" }).Connect((event) => {
    if (event.type !== PLAN_UPDATED) return
    const data = isObj(event.data) && isObj(event.data.data) ? event.data.data : event.data
    const rootID = isObj(data) ? str(data.rootID) : undefined
    if (!rootID) return
    entries.forEach((entry, sessionID) => {
      // By root ID only: OpenCode names one server differently in events (`local`) and routes (`sidecar`), so a
      // server match never fired and the panel never refreshed on plan.updated.
      if (entry.rootID === rootID) void load(sessionID, entry)
    })
  })
}

type WindowCtx = Parameters<Parameters<typeof plugin.defineWindow>[0]>[0]
