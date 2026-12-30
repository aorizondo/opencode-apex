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
import { columnsFor, formatWaiting, ganttChartWidth, ganttX, GANTT_PAD_RIGHT, middleEllipsis, ROW, TITLE_OFFSET, waitingParts } from "./plan-panel-model"
import { closedCounts, closedSplitWords, durationParts, shiftHeadings, showsState, chipsFit, tickCells } from "./plan-panel-model"
import { chipDotOf, chipName, ganttBarBox, GANTT_HEADER, GANTT_ROW, headerRoom, rowName, TICK_INSET, textFits } from "./plan-panel-model"
import { DetailSlots, type DetailView } from "./plan-detail-model"
import {
  applyFilter,
  barShare,
  dependencyLookup,
  durationScale,
  jumpPlan,
  nextFilter,
  percentOf,
  placementOf,
  rowMarks,
  SECTIONS,
  sectionsOf,
  stopStep,
  stripSegments,
  type Section,
  type StopEvent,
  type StopState,
  type Status,
} from "./plan-panel-model"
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
const ROW_HEIGHT = GANTT_ROW
const HEADER = GANTT_HEADER
const MIN_BAR = 2
const CHART_PAD = 8

/** The status icon of each status: names from the kit's built-in list (crates/opencode-plugin-spec/src/codegen/icons.rs). */
const STATUS_ICON: Record<PlanStatus, "circle-check" | "status-active" | "help" | "circle-x" | "outline-dots" | "dash"> = {
  delivered: "circle-check",
  "in-progress": "status-active",
  blocked: "help",
  failed: "circle-x",
  pending: "outline-dots",
  skipped: "dash",
}
type MarkIcon = "check" | "circle-x" | "clock" | "warning"
type Obj = Record<string, unknown>
type PlanStatus = Status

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
  parent?: number
  dependsOn?: number[]
  dependents?: number[]
  check?: "pass" | "fail" | "timeout" | "not-run"
  startedAt?: number
  finishedAt?: number
  blockedMs?: number
}

interface PlanProcess {
  pid: number
  head: string
  ports: number[]
  stepID?: number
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
  /** Background processes of the task (plan.view). */
  processes?: PlanProcess[]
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
  return step.ownerState && showsState(step.status) ? say("ownerState", { who, state: stateWord(step.ownerState, locale) }) : who
}

type Tone = "accent" | "status-success" | "status-danger" | "status-warning" | "text-weak" | "text-weaker"
function toneOf(status: PlanStatus): Tone {
  if (status === "in-progress") return "accent"
  if (status === "delivered") return "status-success"
  if (status === "blocked") return "status-warning"
  if (status === "failed") return "status-danger"
  if (status === "skipped") return "text-weaker"
  return "text-weak"
}

/** The bar and the strip segment of a status: the tone's fill, with pending and skipped quieter. */
type Fill = "accent" | "status-success" | "status-danger" | "status-warning" | "text-weak" | "text-weaker"
function fillOf(status: PlanStatus): Fill {
  if (status === "in-progress") return "accent"
  if (status === "delivered") return "status-success"
  if (status === "blocked") return "status-warning"
  if (status === "failed") return "status-danger"
  if (status === "pending") return "text-weak"
  return "text-weaker"
}

/** Typography of the panel: the Context panel's sizes, one place. */
const LINE = { size: 13, lineHeight: 16, tracking: -0.04 } as const
const LINE_SEMI = { size: 13, weight: "semibold", lineHeight: 16, tracking: -0.04 } as const
const LINE_MED = { size: 13, weight: "medium", lineHeight: 16, tracking: -0.04 } as const
const SUB = { size: 12, lineHeight: 16, tracking: -0.02 } as const
const MICRO = { size: 11, lineHeight: 14, tracking: 0.02 } as const
const CARD_RADIUS = 8
const ROW_HEIGHT_SUMMARY = 30
const MAX_GOAL_LINES = 3
const FLASH_MS = 1600

interface PanelState {
  filter: Status | null
  /** The Done section is folded by default. */
  doneOpen: boolean
  openRows: Set<number>
  goalOpen: boolean
  /** The step a jump landed on, marked for a moment. */
  flash: number | null
  stop: StopState
}

function barWidth(width: number): number {
  return Math.min(64, Math.max(32, Math.round(width * 0.1)))
}

/** The card's own rule: rounded, bordered, clipped, so its rows' hairlines meet the edges. */
function card(children: UiNode[]): UiNode {
  return ui.frame({ direction: "col", w: "full", radius: CARD_RADIUS, fill: "surface-1", border: "border-weak", borderWidth: 1, clip: true }, children)
}

function compact(items: (UiNode | false | null | undefined)[]): UiNode[] {
  return items.filter((item): item is UiNode => Boolean(item))
}

/** The Gantt drawn on a canvas `chartWidth` points wide: time runs between the pads of ganttX; each bar is centred on its label's line. */
export function ganttGeometry(layout: GanttLayout, chartWidth: number): { height: number; shapes: CanvasShapes } {
  const height = GANTT_HEADER + Math.max(1, layout.rows.length) * GANTT_ROW + 4
  const xAt = (t: number): number => ganttX(t, layout.t0, layout.t1, chartWidth)
  const right = chartWidth - GANTT_PAD_RIGHT
  const shapes: CanvasShapes = []
  for (const tick of layout.ticks) {
    shapes.push({ kind: "line" as const, from: [xAt(tick.t), 0], to: [xAt(tick.t), height], color: "border-weak", width: 1 })
  }
  layout.rows.forEach((row, index) => {
    const box = ganttBarBox(index)
    const bar = (from: number, to: number, fill: "accent" | "status-warning" | "status-warning-bg") => {
      const x = Math.min(xAt(from), right - MIN_BAR)
      shapes.push({ kind: "rect" as const, rect: [x, box.y, Math.max(MIN_BAR, Math.min(right, xAt(to)) - x), box.h], fill, radius: 2 })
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
  /** Per session, while the app runs: the status filter, the Done fold, the open rows, the goal, a jump's mark, the Stop state. */
  const panelState = new Map<string, PanelState>()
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

  function stateOf(sessionID: string): PanelState {
    const existing = panelState.get(sessionID)
    if (existing) return existing
    const created: PanelState = { filter: null, doneOpen: false, openRows: new Set(), goalOpen: false, flash: null, stop: { kind: "idle" } }
    panelState.set(sessionID, created)
    return created
  }

  function pressFilter(sessionID: string, status: Status): void {
    const st = stateOf(sessionID)
    st.filter = nextFilter(st.filter, status)
    changed.Fire()
  }

  function toggleSet<T>(set: Set<T>, value: T): void {
    if (set.has(value)) set.delete(value)
    else set.add(value)
    changed.Fire()
  }

  /** A jump from a chip: the step's section opens, the filter goes when it would hide the step, and the step is marked for a moment. */
  function jump(sessionID: string, id: number): void {
    const st = stateOf(sessionID)
    const target = entries.get(sessionID)?.plan?.steps.find((step) => step.id === id)
    if (!target) return
    const landing = jumpPlan(st.filter, target)
    if (landing.clearFilter) st.filter = null
    if (landing.section === "done") st.doneOpen = true
    st.flash = id
    changed.Fire()
    task.delay(FLASH_MS / 1000, () => {
      if (st.flash !== id) return
      st.flash = null
      changed.Fire()
    })
  }

  function sendStop(sessionID: string, event: StopEvent): void {
    const st = stateOf(sessionID)
    const out = stopStep(st.stop, event)
    st.stop = out.state
    changed.Fire()
    if (out.effect) void stopProcess(sessionID, out.effect.pid)
  }

  /** plan.stopProcess of the session's task: the answer is the Stop state's next event; a stopped process reloads the plan. */
  async function stopProcess(sessionID: string, pid: number): Promise<void> {
    const entry = entries.get(sessionID)
    if (!entry) return sendStop(sessionID, { type: "error", error: "" })
    const res = await Server.RpcAsync(RPC_ID, "plan.stopProcess", { sessionID, pid }, { server: entry.server, directory: entry.directory }).catch((e: unknown) => ({
      ok: false,
      json: undefined,
      error: e instanceof Error ? e.message : String(e),
    }))
    const out = outputOf(res)
    if (out?.status === "stopped") {
      sendStop(sessionID, { type: "done" })
      void load(sessionID, entry)
      return
    }
    sendStop(sessionID, { type: "error", error: out && typeof out.error === "string" ? out.error : "" })
  }

  /** A row cell of fixed width: it never shrinks, so the columns of every card line up. */
  function cell(width: number, children: UiNode[], end = false) {
    return ui.row({ w: width, shrink: false, align: "center", justify: end ? "end" : undefined }, children)
  }

  /** A small bordered button look (the plan-file actions, the step chips): hover and press, text in the micro size. */
  function actionChip(text: string, help: string, onPress: () => void) {
    return ui.frame(
      { role: "button", label: help, h: 22, px: 8, radius: 6, border: "border-base", borderWidth: 1, hover: "surface-2", press: "surface-press", hoverTransition: 0.18, onPress },
      [ui.text(text, { ...MICRO, truncate: true, maxW: 220 })],
    )
  }

  /** The three views, drawn as the Context panel's own text toggles: no fill, no border; the active one medium in text-muted at 0.92, the others regular in text-faint at 0.48. */
  function modeToggles(sessionID: string, current: Mode) {
    return ui.row(
      { gap: 2, align: "center" },
      MODES.map((item) => {
        const active = item === current
        return ui.frame(
          { role: "button", label: say(`mode.${item}`), h: 18, px: 4, radius: 3, align: "center", fill: active ? "surface-3" : undefined, hover: active ? undefined : "surface-hover", press: active ? undefined : "surface-press", hoverTransition: 0.18, onPress: () => setMode(item, sessionID) },
          [
            ui.text(say(`mode.${item}`), {
              size: 11,
              weight: active ? "medium" : "regular",
              lineHeight: 14,
              color: active ? "text-muted" : "text-faint",
              opacity: active ? 0.92 : 0.48,
              noWrap: true,
            }),
          ],
        )
      }),
    )
  }

  /** The strip: one segment per status present (named with its count), and a chip per status. Chips go compact (dot and count) when the full ones would not fit one row. */
  function statusStrip(sessionID: string, steps: PlanStep[], width: number) {
    const st = stateOf(sessionID)
    const segments = stripSegments(steps)
    if (segments.length === 0) return null
    const filter = st.filter
    const dim = (status: Status) => (filter === null || filter === status ? undefined : 0.35)
    const bar = ui.row(
      { w: "full", gap: 2, align: "center" },
      segments.map((segment) =>
        ui.frame(
          {
            role: "button",
            label: `${say(`status.${segment.status}`)}: ${segment.count}`,
            grow: segment.count,
            h: 12,
            direction: "col",
            justify: "center",
            hover: "surface-2",
            press: "surface-press",
            hoverTransition: 0.18,
            opacity: dim(segment.status),
            onPress: () => pressFilter(sessionID, segment.status),
          },
          [ui.frame({ w: "full", h: 4, radius: 2, fill: fillOf(segment.status) }, [])],
        ),
      ),
    )
    const fits = chipsFit(segments.map((segment) => `${say(`status.${segment.status}`)} ${segment.count}`), width - 24, 6)
    const chips = segments.map((segment) => {
      const name = say(`status.${segment.status}`)
      const picked = filter === segment.status
      const common = { role: "button", h: 20, radius: 10, border: picked ? fillOf(segment.status) : "border-weak", borderWidth: 1, fill: picked ? "surface-2" : undefined, hover: "surface-2", press: "surface-press", hoverTransition: 0.18, onPress: () => pressFilter(sessionID, segment.status) } as const
      if (!fits) {
        return ui.frame({ ...common, label: `${name} ${segment.count}`, help: name, px: 6 }, [
          ui.row({ gap: 4, align: "center" }, [
            dot(segment.status, 6),
            ui.text(String(segment.count), { ...MICRO, tabular: true, color: toneOf(segment.status) }),
          ]),
        ])
      }
      return ui.frame({ ...common, label: name, px: 8 }, [ui.text(`${name} ${segment.count}`, { ...MICRO, tabular: true, color: toneOf(segment.status) })])
    })
    // One removable chip says what the list is filtered to; a press on it shows every step again.
    const active =
      filter === null
        ? null
        : ui.frame(
            { role: "button", label: say("clearFilterHelp"), h: 20, px: 8, radius: 10, fill: "surface-2", border: "border-base", borderWidth: 1, hover: "surface-hover", press: "surface-press", hoverTransition: 0.18, onPress: () => { st.filter = null; changed.Fire() } },
            [ui.text(say("filterChip", { status: say(`status.${filter}`) }), { ...MICRO, weight: "semibold" })],
          )
    return ui.col({ w: "full", gap: 6 }, [bar, ui.row({ gap: 6, align: "center", wrap: true }, compact([...chips, active]))])
  }

  /** The Goal: a small label and the text, clamped to a few lines; a press shows it whole. */
  function goalBlock(sessionID: string, plan: PlanData) {
    const st = stateOf(sessionID)
    return ui.frame(
      { role: "button", label: say(st.goalOpen ? "goalLess" : "goalMore"), w: "full", direction: "col", gap: 2, radius: 6, hover: "surface-2", press: "surface-press", hoverTransition: 0.18, onPress: () => { st.goalOpen = !st.goalOpen; changed.Fire() } },
      [
        ui.text(say("goalLabel"), { ...MICRO, color: "text-weak" }),
        ui.text(plan.goal || say("noGoal"), { ...LINE_MED, wrap: true, maxLines: st.goalOpen ? undefined : MAX_GOAL_LINES }),
      ],
    )
  }

  /** A section's header: a small muted title, a muted count at the right. Done's header is a press that folds it. */
  function sectionHeader(title: string, count: number, onPress?: () => void, chevron?: string) {
    return ui.frame(
      { w: "full", h: 26, px: ROW.pad, gap: 8, align: "center", direction: "row", role: onPress ? "button" : undefined, label: title, hover: onPress ? "surface-2" : undefined, press: onPress ? "surface-press" : undefined, hoverTransition: 0.18, onPress },
      compact([
        chevron !== undefined && ui.text(chevron, { ...MICRO, color: "text-weak" }),
        ui.text(title, { ...MICRO, weight: "semibold", color: "text-weak" }),
        ui.frame({ grow: 1 }, []),
        ui.text(String(count), { ...MICRO, tabular: true, color: "text-weaker" }),
      ]),
    )
  }

  /** The row's mark as an icon: passed, failed, timed out, or unverified. Not-run and no check show nothing (the detail says it). */
  function markOf(step: PlanStep): { icon: MarkIcon; tone: Tone; word: string } | undefined {
    const marks = rowMarks(step)
    if (marks.check === "pass") return { icon: "check", tone: "status-success", word: say("verified") }
    if (marks.check === "fail") return { icon: "circle-x", tone: "status-danger", word: say("checkFailed") }
    if (marks.check === "timeout") return { icon: "clock", tone: "status-danger", word: say("checkTimeout") }
    if (marks.unverified) return { icon: "warning", tone: "status-warning", word: say("unverified") }
    return undefined
  }

  /** The marks of a row in words, for the open row: the check result, else unverified or not run. */
  function markWords(step: PlanStep): { text: string; tone: Tone } | undefined {
    const marks = rowMarks(step)
    if (marks.check === "pass") return { text: say("verified"), tone: "status-success" }
    if (marks.check === "fail") return { text: say("checkFailed"), tone: "status-danger" }
    if (marks.check === "timeout") return { text: say("checkTimeout"), tone: "status-danger" }
    if (marks.check === "not-run") return { text: say("checkNotRun"), tone: "text-weak" }
    if (marks.unverified) return { text: say("unverified"), tone: "text-weak" }
    return undefined
  }

  /** A status dot: solid in the status colour, or (skipped) a hollow ring. Used by the strip's chips and by the in-progress row. */
  function dot(status: PlanStatus, size: number) {
    const ring = chipDotOf(status) === "ring"
    return ui.frame({ w: size, h: size, radius: size / 2, shrink: false, fill: ring ? undefined : fillOf(status), border: ring ? "text-weaker" : undefined, borderWidth: ring ? 1 : undefined }, [])
  }

  /** The status icon of a row: an accent dot while the step runs (no glyph reads as "running"), else the kit's icon. */
  function statusIcon(step: PlanStep) {
    if (step.status === "in-progress") return dot(step.status, 6)
    return ui.icon(STATUS_ICON[step.status], { size: 14, color: toneOf(step.status) })
  }
  /** The duration: the number bold in the text colour, the unit muted; right-aligned in its fixed cell; empty when unknown. */
  function durationCell(ms: number | undefined) {
    if (ms === undefined) return cell(ROW.duration, [], true)
    const parts = durationParts(ms, locale())
    return cell(ROW.duration, [
      ui.row({ gap: 2, align: "center" }, [
        ui.text(parts.value, { size: 12, weight: "semibold", lineHeight: 14, tabular: true, noWrap: true }),
        ui.text(parts.unit, { ...MICRO, tabular: true, noWrap: true, color: "text-weak" }),
      ]),
    ], true)
  }

  /** The owner cell: the owner's name, or for a step that is under another one (not in this card) a pressable chip to that parent. */
  function ownerCell(sessionID: string, plan: PlanData, step: PlanStep, cardIDs: Set<number>) {
    const { under } = placementOf(step, cardIDs)
    if (under === undefined) return cell(ROW.owner, [ui.text(ownerOf(step, say, locale()), { ...MICRO, color: "text-weak", truncate: true, grow: 1, minW: 0 })])
    return cell(ROW.owner, [actionChip(say("under", { id: under }), chipName("parent", under, titleOf(plan, under), say), () => jump(sessionID, under))])
  }

  function titleOf(plan: PlanData, id: number): string {
    return plan.steps.find((step) => step.id === id)?.title ?? ""
  }

  /** One step of a card: a summary row on the grid (a press opens it) and, opened, its detail under the title column, on the same fill. */
  function stepRow(sessionID: string, plan: PlanData, step: PlanStep, cardIDs: Set<number>, scale: number, cols: { owner: boolean; bar: boolean }) {
    const st = stateOf(sessionID)
    const open = st.openRows.has(step.id)
    const flashed = st.flash === step.id
    const { indent } = placementOf(step, cardIDs)
    const fw = Math.round(barShare(step.durationMs, scale) * ROW.bar)
    const mark = markOf(step)
    const summary = ui.frame(
      { key: `row-${step.id}`, w: "full", h: ROW_HEIGHT_SUMMARY, hover: "surface-2", hoverTransition: 0.18, fill: flashed ? "surface-2" : undefined },
      compact([
        ui.box({ pin: { left: 0, right: 0, top: 0 }, h: 0.5, fill: "border-weak" }),
        ui.row(
          { pin: { left: 0, right: 0, top: 0, bottom: 0 }, pl: ROW.pad, pr: ROW.pad, gap: ROW.gap, align: "center" },
          compact([
            cell(ROW.icon, [statusIcon(step)]),
            cell(ROW.id, [ui.text(String(step.id), { ...MICRO, tabular: true, color: "text-weaker" })]),
            // The title cell is the row's press target: a chip beside it is then a button of its own, not nested in one.
            ui.frame(
              { grow: 1, minW: 0, shrink: true, h: ROW_HEIGHT_SUMMARY, direction: "row", align: "center", gap: 4, role: "button", label: rowName(step.id, step.title), press: "surface-press", hoverTransition: 0.18, onPress: () => toggleSet(st.openRows, step.id) },
              compact([
                indent > 0 && ui.frame({ w: indent, shrink: false }, []),
                ui.text(step.title, { ...(step.status === "in-progress" ? LINE_SEMI : LINE), truncate: true, grow: 1, shrink: true, minW: 0 }),
              ]),
            ),
            cols.owner && ownerCell(sessionID, plan, step, cardIDs),
            cols.bar && cell(ROW.bar, step.durationMs !== undefined ? [ui.box({ w: ROW.bar, h: 3, radius: 1.5, fill: "surface-3", shrink: false }, fw > 0 ? [ui.box({ w: Math.max(2, fw), h: 3, radius: 1.5, fill: fillOf(step.status) })] : [])] : []),
            durationCell(step.durationMs),
            cell(ROW.mark, mark ? [ui.icon(mark.icon, { size: 14, color: mark.tone, help: mark.word })] : []),
          ]),
        ),
      ]),
    )
    if (!open) return summary
    const stepChip = (id: number) => actionChip(rowName(id, titleOf(plan, id)), chipName("step", id, titleOf(plan, id), say), () => jump(sessionID, id))
    const links = dependencyLookup(plan.steps, step)
    const words = markWords(step)
    const lines = compact([
      step.note !== undefined && ui.text(step.note, { ...SUB, wrap: true, color: "text-weak" }),
      step.question !== undefined && ui.text(say("question", { question: step.question }), { ...SUB, wrap: true, color: "status-warning" }),
      words && ui.text(words.text, { ...MICRO, color: words.tone }),
      step.startedAt !== undefined && ui.text(say("startedAt", { time: formatDateTime(locale(), step.startedAt) }), { ...MICRO, tabular: true, color: "text-weak" }),
      step.finishedAt !== undefined && ui.text(say("finishedAt", { time: formatDateTime(locale(), step.finishedAt) }), { ...MICRO, tabular: true, color: "text-weak" }),
      step.blockedMs !== undefined && ui.text(say("blockedFor", { time: formatDuration(locale(), step.blockedMs) }), { ...MICRO, tabular: true, color: "text-weak" }),
      links.dependsOn.length > 0 && ui.col({ gap: 4 }, [ui.text(say("dependsOn"), { ...MICRO, color: "text-weak" }), ui.row({ gap: 6, wrap: true }, links.dependsOn.map(stepChip))]),
      links.neededBy.length > 0 && ui.col({ gap: 4 }, [ui.text(say("neededBy"), { ...MICRO, color: "text-weak" }), ui.row({ gap: 6, wrap: true }, links.neededBy.map(stepChip))]),
    ])
    return ui.col({ w: "full", fill: "surface-2" }, [summary, ui.col({ pl: TITLE_OFFSET + indent, pr: ROW.pad, pb: 8, pt: 4, gap: 5, w: "full" }, lines)])
  }

  /** The rows of one card, in view order. The bar scale is the whole plan's (passed in), so a filter does not change a bar. */
  function rowsOf(sessionID: string, plan: PlanData, items: PlanStep[], cols: { owner: boolean; bar: boolean }, scale: number): UiNode[] {
    const ids = new Set(items.map((step) => step.id))
    return items.map((step) => stepRow(sessionID, plan, step, ids, scale, cols))
  }

  function listView(sessionID: string, plan: PlanData, width: number) {
    const st = stateOf(sessionID)
    if (plan.steps.length === 0) return ui.text(say("noSteps"), { ...SUB, color: "text-weak" })
    const shown = applyFilter(plan.steps, st.filter)
    if (shown.length === 0) return ui.text(say("noneThisStatus"), { ...SUB, color: "text-weak" })
    const sections = sectionsOf(shown)
    const cols = columnsFor(width)
    const scale = durationScale(plan.steps)
    return ui.col(
      { gap: 8, w: "full" },
      SECTIONS.flatMap((key: Section) => {
        const items = sections[key]
        if (items.length === 0) return []
        if (key === "done") return [card([sectionHeader(say("sectionDone"), items.length, () => { st.doneOpen = !st.doneOpen; changed.Fire() }, st.doneOpen ? "▾" : "▸"), ...(st.doneOpen ? rowsOf(sessionID, plan, items, cols, scale) : [])])]
        const title = key === "now" ? say("sectionNow") : say("sectionNext")
        return [card([sectionHeader(title, items.length), ...rowsOf(sessionID, plan, items, cols, scale)])]
      }),
    )
  }

  function compactView(sessionID: string, plan: PlanData, width: number) {
    const st = stateOf(sessionID)
    if (plan.steps.length === 0) return ui.text(say("noSteps"), { ...SUB, color: "text-weak" })
    const shown = applyFilter(plan.steps, st.filter)
    if (shown.length === 0) return ui.text(say("noneThisStatus"), { ...SUB, color: "text-weak" })
    const ids = new Set(shown.map((step) => step.id))
    const cols = columnsFor(width)
    const rows = shown.flatMap((step, index) => {
      const { indent } = placementOf(step, ids)
      const line = ui.row({ h: 24, pl: ROW.pad, pr: ROW.pad, gap: ROW.gap, align: "center" }, compact([
        cell(ROW.icon, [statusIcon(step)]),
        cell(ROW.id, [ui.text(String(step.id), { ...MICRO, tabular: true, color: "text-weaker" })]),
        ui.row({ grow: 1, minW: 0, shrink: true, gap: 4, align: "center" }, compact([
          indent > 0 && ui.frame({ w: indent, shrink: false }, []),
          ui.text(step.title, { ...LINE, truncate: true, grow: 1, shrink: true, minW: 0, weight: step.status === "in-progress" ? "semibold" : "regular" }),
        ])),
        cols.owner && ownerCell(sessionID, plan, step, ids),
      ]))
      return index === 0 ? [line] : [ui.box({ w: "full", h: 0.5, fill: "border-weak" }), line]
    })
    return card(rows)
  }

  function ganttView(entry: Entry, width: number) {
    if (entry.layout === undefined) {
      return ui.text(entry.layoutError ? say("ganttFailed") : say("ganttLoading"), { color: entry.layoutError ? "status-danger" : "text-weak" })
    }
    if (entry.layout === null) return ui.text(say("ganttNone"), { color: "text-weak" })
    const layout = entry.layout
    const chartWidth = ganttChartWidth(width, LABEL_WIDTH)
    const geometry = ganttGeometry(layout, chartWidth)
    // The tick labels: cells on the time axis, each starting on its gridline, after a spacer as wide as the label column.
    const axis = tickCells(layout.ticks, layout.t0, layout.t1, chartWidth)
    const axisRow = ui.row({ gap: 0, h: HEADER, w: "full" }, [
      ui.frame({ w: LABEL_WIDTH + axis.lead, shrink: false }, []),
      ...axis.cells.map((tick) => ui.frame({ w: tick.width, shrink: false, clip: true, pl: TICK_INSET }, [ui.text(layout.ticks[tick.index]?.label ?? "", { ...MICRO, noWrap: true, color: "text-weak" })])),
    ])
    // Labels: a fixed column, cut with an ellipsis, so the chart never draws over them.
    const labels = layout.rows.map((row) =>
      ui.row({ w: LABEL_WIDTH, h: ROW_HEIGHT, shrink: false, pl: Math.min(row.depth, 3) * 8, align: "center" }, [
        ui.text(row.label, { ...LINE, truncate: true, grow: 1, shrink: true, minW: 0, color: toneOf(row.status) }),
      ]),
    )
    const idle = layout.rows.filter((row) => row.start === undefined).length
    return ui.col({ gap: 6, w: "full" }, [
      ui.col({ gap: 0, w: "full" }, [
        axisRow,
        ui.row({ gap: 0 }, [
          ui.col({ w: LABEL_WIDTH, shrink: false, gap: 0 }, [ui.frame({ h: HEADER }, []), ...labels]),
          ui.canvas({ w: chartWidth, h: geometry.height, shapes: geometry.shapes, label: say("ganttCanvasLabel") }),
        ]),
      ]),
      ui.text(say("ganttLegend"), { ...MICRO, color: "text-weak", wrap: true }),
      ...(idle > 0 ? [ui.text(say("ganttNoStart", { idle, total: layout.rows.length }), { ...MICRO, color: "text-weak" })] : []),
    ])
  }

  /** The background processes: one row each; Stop asks once inline, then stops, and shows a failure inline. */
  function processesCard(sessionID: string, plan: PlanData) {
    const processes = plan.processes ?? []
    if (processes.length === 0) return null
    const st = stateOf(sessionID)
    const rows = processes.flatMap((proc, index) => {
      const mine = st.stop.kind !== "idle" && st.stop.pid === proc.pid ? st.stop : undefined
      const stopButton = ui.button({ text: say("bgStop"), help: say("bgStopHelp"), variant: "ghost", size: "small", onPress: () => sendStop(sessionID, { type: "ask", pid: proc.pid }) })
      const action = !mine || mine.kind === "failed" ? stopButton : mine.kind === "ask"
        ? ui.row({ gap: 6, align: "center" }, [
            ui.text(say("bgConfirm", { pid: proc.pid }), { ...SUB, color: "status-warning" }),
            ui.button({ text: say("bgConfirmYes"), variant: "ghost", size: "small", onPress: () => sendStop(sessionID, { type: "confirm" }) }),
            ui.button({ text: say("bgCancel"), variant: "ghost", size: "small", onPress: () => sendStop(sessionID, { type: "cancel" }) }),
          ])
        : ui.text(say("bgStopping"), { ...SUB, color: "text-weak" })
      const failure = mine?.kind === "failed" ? ui.text(say("bgStopFailed", { error: mine.error }), { ...MICRO, color: "status-danger", wrap: true }) : undefined
      const line = ui.col({ px: ROW.pad, py: 6, gap: 4, w: "full" }, [
        ui.row({ gap: 8, align: "center" }, compact([
          cell(52, [ui.text(String(proc.pid), { ...MICRO, mono: true, tabular: true, color: "text-weaker" })]),
          ui.text(proc.head, { ...LINE, mono: true, truncate: true, shrink: true, minW: 0, grow: 1 }),
          proc.ports.length > 0 && ui.text(say("bgPorts", { ports: proc.ports.join(", ") }), { ...MICRO, color: "text-weak", noWrap: true }),
          proc.stepID !== undefined && ui.text(say("bgStep", { id: proc.stepID }), { ...MICRO, color: "text-weak", noWrap: true }),
          action,
        ])),
        failure,
      ])
      return index === 0 ? [line] : [ui.box({ w: "full", h: 0.5, fill: "border-weak" }), line]
    })
    return card([sectionHeader(say("sectionBackground"), processes.length), ...rows])
  }

  /** The detail file: the path (cut in the middle, full in its tooltip) and the update time; the actions as small buttons; open, the Markdown with its headings at the panel's scale. */
  function detailBlock(sessionID: string, plan: PlanData): UiNode[] {
    if (!plan.detail) return [ui.text(say("noDetail"), { ...MICRO, color: "text-weak" })]
    const path = plan.detail.path
    const open = details.view(sessionID)
    const actions: UiNode[] = [
      open
        ? actionChip(say("detailHide"), say("detailHideHelp"), () => closeDetail(sessionID))
        : actionChip(say("detailButton"), say("detailHelp"), () => void openDetail(sessionID)),
    ]
    if (open) actions.push(actionChip(say("detailReload"), say("detailReloadHelp"), () => void openDetail(sessionID)))
    actions.push(actionChip(say("copyPath"), say("copyPathHelp"), () => System.CopyText(path)))
    const nodes: UiNode[] = [
      ui.row({ gap: 6, align: "center", wrap: true }, actions),
      ui.text(say("detailPath", { path: middleEllipsis(path, 44) }), { ...MICRO, mono: true, color: "text-weaker", truncate: true, help: path }),
      ui.text(formatDateTime(locale(), plan.detail.updatedAt), { ...MICRO, tabular: true, color: "text-weak" }),
    ]
    if (!open) return nodes
    if (open.state === "loading") nodes.push(ui.text(say("detailLoading"), { ...SUB, color: "text-weak" }))
    else if (open.state === "failed") nodes.push(ui.text(say("detailFailed"), { ...SUB, color: "status-danger" }))
    else nodes.push(ui.markdown({ source: shiftHeadings(open.markdown), size: "small", selectable: true, w: "full" }))
    return nodes
  }

  /** The panel: a header (ring, closed share, view toggles), the waiting line, the status strip, then the scrolling body. */
  function body(sessionID: string, width: number, height: number) {
    const pad = { gap: 10, px: 12, py: 10, w: "full" } as const
    // The panel is part of the workbench (experimental, off by default): with the switch off it says so and reads nothing.
    if (!workbenchOn) return ui.col(pad, [ui.text(say("off"), { color: "text-weak" })])
    const entry = entries.get(sessionID)
    const current = currentMode()
    if (!entry) {
      const failed = failures.get(sessionID)
      if (failed && failed.tries >= PLAN_RETRY_MAX) {
        const retry = ui.button({ text: say("retry"), help: say("retryHelp"), variant: "ghost", size: "small", onPress: () => retryPlan(sessionID) })
        return ui.col(pad, [ui.row({ justify: "end" }, [modeToggles(sessionID, current)]), ui.text(say("planFailed"), { color: "status-danger" }), retry])
      }
      const text = failed ? say("planRetrying") : say("planLoading")
      return ui.col(pad, [ui.row({ justify: "end" }, [modeToggles(sessionID, current)]), ui.text(text, { color: "text-weak" })])
    }
    if (!entry.plan) return ui.col(pad, [ui.row({ justify: "end" }, [modeToggles(sessionID, current)]), ui.text(say("noPlan"), { color: "text-weak" })])
    const plan = entry.plan
    const counts = closedCounts(plan.steps)
    const percent = percentOf(counts.closed, counts.total)
    const split = closedSplitWords(counts.done, counts.skipped, say)
    // The header's line: the full sentence when it fits the room beside the ring and the toggles, else the short form; the full one stays the label.
    const rest = [plan.closedAt !== undefined ? say("closed") : "", formatDuration(locale(), plan.elapsedMs)].filter((part) => part !== "")
    const fullLine = [say("closedOf", { closed: counts.closed, total: counts.total }), ...rest].join(" · ")
    const shortLine = [say("closedShort", { closed: counts.closed, total: counts.total }), ...rest].join(" · ")
    const headerLine = textFits(fullLine, headerRoom(width, MODES.map((item) => say(`mode.${item}`)))) ? fullLine : shortLine
    const header = ui.row({ w: "full", gap: 10, align: "center" }, [
      ui.progressCircle({ appearance: "indicator", size: 30, strokeWidth: 3, percentage: percent, overlay: "surface-press", help: say("ringLabel") }),
      ui.col({ gap: 1, grow: 1, minW: 0 }, [
        ui.text(`${percent}%`, { size: 18, weight: "semibold", tabular: true, lineHeight: 20, help: split !== "" ? split : undefined }),
        ui.text(headerLine, { ...SUB, color: "text-weak", truncate: true, label: fullLine }),
      ]),
      modeToggles(sessionID, current),
    ])
    const waiting = formatWaiting(waitingParts(plan.steps), say)
    const content = current === "list" ? listView(sessionID, plan, width) : current === "compact" ? compactView(sessionID, plan, width) : ganttView(entry, width)
    const contentCard = current === "gantt" ? card([ui.col({ px: 12, py: 10, w: "full" }, [content])]) : content
    const scroller = ui.col({ gap: 10, px: 12, py: 10, grow: 1, shrink: true, scrollY: true, w: "full", minH: 0 }, compact([
      header,
      waiting !== "" ? ui.text(waiting, { ...SUB, color: "status-warning", wrap: true }) : undefined,
      statusStrip(sessionID, plan.steps, width),
      goalBlock(sessionID, plan),
      card([ui.col({ px: ROW.pad, py: 8, gap: 6, w: "full" }, [ui.text(say("detailCard"), { ...MICRO, weight: "semibold", color: "text-weak" }), ...detailBlock(sessionID, plan)])]),
      processesCard(sessionID, plan),
      contentCard,
    ]))
    // Nothing is fixed: the header, the strip and the rest scroll together, so no text is ever cut under a fixed area.
    return ui.col({ h: height > 0 ? height : "full", w: "full" }, [scroller])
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