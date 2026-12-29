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
 *   - Detail: the plan's detail file path is shown under the header; the Detail button reads `plan.detail` and shows its
 *     Markdown below, and Copy path puts the full path on the clipboard.
 *
 * Desktop loads gui/ as-is (gui/README.md), so the types below are a copy of rpc-ui.ts, and `ganttGeometry` is a copy
 * of `ganttSvg` (core/plan-views.ts) for the canvas. Keep them in step.
 * Every sentence comes from gui/plan-text.ts (English or Spanish, by `App.Locale()`).
 */
import plugin from "@opencode/plugin"
import { onLanguage } from "./language"
import ui from "@opencode/ui"
import { RPC_ID } from "./cred-types"
import { formatDateTime, formatDuration } from "./i18n"
import { stateWord } from "./plan-bar-model"
import { DetailSlots, type DetailView } from "./plan-detail-model"
import { say as sayText, type EN } from "./plan-text"
import { onServerEvents } from "./server-events"

const PANEL_ID = "plan"
const VIEW_STORE = "apex.plan.view"
const PLAN_UPDATED = "rpc.apex-ui.plan.updated"
/** Failed `plan.view` reads retried in a row before the view waits for the Retry button. */
const PLAN_RETRY_MAX = 10
const MODES = ["list", "compact", "gantt"] as const
type Mode = (typeof MODES)[number]
type Say = (key: keyof typeof EN, vars?: Record<string, string | number>) => string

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
  /** The detail file, when the plan has one (plan.view). */
  detail?: { path: string; updatedAt: number }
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
type UiNode = ReturnType<typeof ui.text>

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

/** Why an RPC gave no result, for the log only: the host's `type: message` (an RpcError is a plain object), or the status. The panel shows a fixed sentence. */
function failureOf(res: { ok: boolean; json?: unknown; error?: string } | undefined): string {
  if (!res) return "no-reply"
  if (isObj(res.json) && typeof res.json.message === "string") {
    return typeof res.json.type === "string" ? `${res.json.type}: ${res.json.message}` : res.json.message
  }
  return res.error ?? "no-reply"
}

/** Seconds before retry number `tries` (1, 2, 4, 8, then every 15 s). */
export function retryDelaySeconds(tries: number): number {
  return Math.min(15, 2 ** Math.max(0, tries - 1))
}

function ownerOf(step: PlanStep, say: Say, locale: string): string {
  if (step.owner === "person") return say("owner.person")
  if (step.owner === "build") return say("owner.agent")
  const who = step.specialist ?? say("subagent")
  return step.ownerState ? say("ownerState", { who, state: stateWord(step.ownerState, locale) }) : who
}

/** Second line of a step: owner, question, note, unverified and duration, joined with ` · `. */
function subOf(step: PlanStep, say: Say, locale: string): string {
  const parts = [ownerOf(step, say, locale)]
  if (step.question) parts.push(say("asks", { question: step.question }))
  if (step.note) parts.push(step.note)
  if (step.unverified) parts.push(say("unverified"))
  if (step.durationMs !== undefined) parts.push(formatDuration(locale, step.durationMs))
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
  const System = ctx.GetService("System")
  const locale = (): string => App.Locale()
  const say: Say = (key, vars) => sayText(locale(), key, vars)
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
  /** A plan update that came while a plan read ran: read once more when it ends. */
  const reloadWanted = new Set<string>()
  /** Sessions whose detail is open, and their reads (gui/plan-detail-model.ts: a late answer never overwrites a newer one). */
  const details = new DetailSlots()

  /** Reads the plan. An update that comes while a read runs is not dropped: the read runs once more when this one ends. */
  async function load(sessionID: string, at: Where | undefined): Promise<void> {
    if (!at || !workbenchOn) return
    if (loading.has(sessionID)) {
      reloadWanted.add(sessionID)
      return
    }
    loading.add(sessionID)
    await readPlan(sessionID, at)
    loading.delete(sessionID)
    if (reloadWanted.delete(sessionID)) void load(sessionID, at)
  }

  async function readPlan(sessionID: string, at: Where): Promise<void> {
    const res = await Server.RpcAsync(RPC_ID, "plan.view", { sessionID }, at).catch((e: unknown) => ({ ok: false, json: undefined, error: e instanceof Error ? e.message : String(e) }))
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
    const before = entries.get(sessionID)?.plan?.detail?.updatedAt
    entries.set(sessionID, { ...at, rootID: str(out.rootID) ?? "", plan, layout: undefined })
    changed.Fire()
    // An open detail follows its file: when the plan's detail was written again, it is read again.
    if (details.isOpen(sessionID) && plan?.detail?.updatedAt !== before && details.updated(sessionID) === "read") void openDetail(sessionID)
    if (currentMode() === "gantt") void loadGantt(sessionID)
  }

  /** The Retry button: the failure count starts over, then the plan is read again. */
  function retryPlan(sessionID: string): void {
    failures.delete(sessionID)
    changed.Fire()
    void load(sessionID, where())
  }

  /** The Detail button and Reload: reads the plan's detail (Markdown) through `plan.detail` of the server that holds the plan. */
  async function openDetail(sessionID: string): Promise<void> {
    const entry = entries.get(sessionID)
    if (!entry?.plan?.detail) {
      details.close(sessionID)
      changed.Fire()
      return
    }
    const seq = details.start(sessionID)
    changed.Fire()
    const res = await Server.RpcAsync(RPC_ID, "plan.detail", { sessionID: entry.rootID }, { server: entry.server, directory: entry.directory }).catch(() => undefined)
    const out = outputOf(res)
    const view: DetailView = out && typeof out.markdown === "string" ? { state: "ready", markdown: out.markdown } : { state: "failed" }
    // A newer read or a close came meanwhile: the answer is dropped, and a plan update that came meanwhile reads again.
    if (details.finish(sessionID, seq, view) === "again") void openDetail(sessionID)
    changed.Fire()
  }

  function closeDetail(sessionID: string): void {
    details.close(sessionID)
    changed.Fire()
  }

  async function loadGantt(sessionID: string): Promise<void> {
    const entry = entries.get(sessionID)
    if (!entry?.plan) return
    const res = await Server.RpcAsync(RPC_ID, "plan.gantt", { sessionID }, { server: entry.server, directory: entry.directory }).catch(() => undefined)
    const out = outputOf(res)
    if (!out) entry.layoutError = "no-reply"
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
    if (plan.steps.length === 0) return ui.text(say("noSteps"), { color: "text-weak" })
    return ui.col(
      { gap: 8, w: "full" },
      plan.steps.map((step) =>
        ui.row({ gap: 8, pl: Math.min(step.depth, 6) * 12 }, [
          ui.text(ICON[step.status], { color: toneOf(step.status), w: 14 }),
          ui.col({ gap: 2, w: "full" }, [
            ui.text(`${step.id}. ${step.title}`, { weight: step.status === "in-progress" ? "semibold" : "regular" }),
            ui.text(subOf(step, say, locale()), { size: 12, color: "text-weak" }),
          ]),
        ]),
      ),
    )
  }

  function compactView(plan: PlanData) {
    if (plan.steps.length === 0) return ui.text(say("noSteps"), { color: "text-weak" })
    return ui.col(
      { gap: 3, w: "full" },
      plan.steps.map((step) =>
        ui.row({ gap: 6, pl: Math.min(step.depth, 6) * 12 }, [
          ui.text(ICON[step.status], { color: toneOf(step.status), w: 14 }),
          ui.text(`${step.id}. ${step.title}`, { shrink: true }),
          ui.text(ownerOf(step, say, locale()), { size: 12, color: "text-weak" }),
        ]),
      ),
    )
  }

  function ganttView(entry: Entry, width: number) {
    if (entry.layout === undefined) {
      return ui.text(entry.layoutError ? say("ganttFailed") : say("ganttLoading"), { color: entry.layoutError ? "status-danger" : "text-weak" })
    }
    if (entry.layout === null) return ui.text(say("ganttNone"), { color: "text-weak" })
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
          ui.canvas({ w: chartWidth, h: geometry.height, shapes: geometry.shapes, label: say("ganttCanvasLabel") }),
        ]),
      ]),
      ui.text(say("ganttLegend"), { size: 12, color: "text-weak" }),
      ...(idle > 0 ? [ui.text(say("ganttNoStart", { idle, total: layout.rows.length }), { size: 12, color: "text-weak" })] : []),
    ])
  }

  /** The detail file: its path and update time in a muted line, Detail (Hide when open), Reload when open, and Copy path; open, the Markdown below. */
  function detailBlock(sessionID: string, plan: PlanData): UiNode[] {
    if (!plan.detail) return [ui.text(say("noDetail"), { size: 12, color: "text-weak" })]
    const path = plan.detail.path
    const open = details.view(sessionID)
    const toggle = open
      ? ui.button({ text: say("detailHide"), help: say("detailHideHelp"), variant: "ghost", size: "small", onPress: () => closeDetail(sessionID) })
      : ui.button({ text: say("detailButton"), help: say("detailHelp"), variant: "ghost", size: "small", onPress: () => void openDetail(sessionID) })
    const actions: UiNode[] = [toggle]
    if (open) actions.push(ui.button({ text: say("detailReload"), help: say("detailReloadHelp"), variant: "ghost", size: "small", onPress: () => void openDetail(sessionID) }))
    actions.push(ui.button({ text: say("copyPath"), help: say("copyPathHelp"), variant: "ghost", size: "small", onPress: () => System.CopyText(path) }))
    const nodes: UiNode[] = [
      ui.row({ gap: 8, align: "center", wrap: true }, actions),
      ui.text(`${say("detailPath", { path })} · ${formatDateTime(locale(), plan.detail.updatedAt)}`, { size: 11, mono: true, color: "text-weaker", selectable: true, wrap: true }),
    ]
    if (!open) return nodes
    if (open.state === "loading") nodes.push(ui.text(say("detailLoading"), { size: 12, color: "text-weak" }))
    else if (open.state === "failed") nodes.push(ui.text(say("detailFailed"), { size: 12, color: "status-danger" }))
    else nodes.push(ui.markdown({ source: open.markdown, selectable: true, w: "full" }))
    return nodes
  }

  /** The picker stays at the top; the plan (goal, progress, steps or Gantt) scrolls inside the panel's height. */
  function body(sessionID: string, width: number, height: number) {
    // The panel is part of the workbench (experimental, off by default): with the switch off it says so and reads nothing.
    if (!workbenchOn) return ui.col({ gap: 8, px: 12, py: 10, w: "full" }, [ui.text(say("off"), { color: "text-weak" })])
    const entry = entries.get(sessionID)
    const current = currentMode()
    const picker = ui.segmented({
      items: MODES.map((item) => ({ id: item, label: say(`mode.${item}`) })),
      value: current,
      label: say("modeLabel"),
      onChange: (event) => setMode(isMode(event.value) ? event.value : "list", sessionID),
    })
    if (!entry) {
      const failed = failures.get(sessionID)
      if (failed && failed.tries >= PLAN_RETRY_MAX) {
        const retry = ui.button({ text: say("retry"), help: say("retryHelp"), variant: "ghost", size: "small", onPress: () => retryPlan(sessionID) })
        return ui.col({ gap: 8, px: 12, py: 10, w: "full" }, [picker, ui.text(say("planFailed"), { color: "status-danger" }), retry])
      }
      const text = failed ? say("planRetrying") : say("planLoading")
      return ui.col({ gap: 8, px: 12, py: 10, w: "full" }, [picker, ui.text(text, { color: "text-weak" })])
    }
    if (!entry.plan) return ui.col({ gap: 8, px: 12, py: 10, w: "full" }, [picker, ui.text(say("noPlan"), { color: "text-weak" })])
    const plan = entry.plan
    const progress = plan.progress
    const parts = [say("progress", { done: progress.done, total: progress.total })]
    if (plan.closedAt !== undefined) parts.push(say("closed"))
    parts.push(formatDuration(locale(), plan.elapsedMs))
    const content = current === "list" ? listView(plan) : current === "compact" ? compactView(plan) : ganttView(entry, width)
    const scroller = ui.col({ gap: 10, grow: 1, shrink: true, scrollY: true, w: "full", minH: 0 }, [
      ui.text(plan.goal || say("noGoal"), { weight: "semibold" }),
      ui.text(parts.join(" · "), { size: 12, color: "text-weak" }),
      ...(plan.header ? [ui.text(plan.header, { size: 12, color: "status-warning" })] : []),
      ...detailBlock(sessionID, plan),
      content,
    ])
    return ui.col({ h: height > 0 ? height : "full", gap: 10, px: 12, py: 10, w: "full" }, [picker, scroller])
  }

  // --- Panel, command and events -------------------------------------------------------------------

  // A panel's title and a command's title are fixed when they are added: another interface language adds them again.
  const register = () => [
    ctx.AddPanel({
      id: PANEL_ID,
      title: say("panelTitle"),
      description: say("panelDescription"),
      render: (view, props) =>
        view.Memo("apex-plan", `${locale()}:${props.sessionId}:${mode.Version()}:${changed.Version()}:${props.width}:${props.height}`, () =>
          body(props.sessionId, props.width, props.height),
        ),
    }),
    ctx.AddCommand({
      id: "plan.open",
      title: say("openCommand"),
      description: say("openCommandDescription"),
      group: "apex",
      enabled: () => App.Route().kind === "session",
      run: () => Layout.OpenPanel(PANEL_ID),
    }),
  ]
  let contributions = register()
  onLanguage(App, () => {
    for (const item of contributions) item.Withdraw()
    contributions = register()
    changed.Fire()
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

  onServerEvents(Server, "rpc.apex-ui.plan.").Connect((event) => {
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
