/**
 * TUI Stuck tab of the workbench (WORKBENCH.md §2 maint.stuck, maint.act, maint.history, §3 W9; W5 stuck detector).
 * The sessions the watcher flags, the rung it is on and what comes next. Keys act on the cursor session:
 *   a nudge · p report · i interrupt and c job-cancel (asks first: enter confirms, x cancels)
 *   t true positive · f false positive (review of the latest shadow detection of that session)
 *   up/down or j/k move · r reload.
 * The gate line comes from maint.history: unattended rungs open only when the review data allows it (risk 4).
 */
import { createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { TextAttributes } from "@opentui/core"
import { cell, gateLine, row, rungLabel, sinceLabel } from "./tui-wb-format.js"
import type { WbTuiHost, WbTuiTab } from "./tui-wb-tab.js"

interface StuckSession {
  sessionID: string
  rootID: string
  agent: string
  signal: string
  sinceMs: number
  rung: number
  next: string
  auto: boolean
}

interface HistoryRow {
  at: number
  sessionID: string
  mode: string
  signal: string
  rung: number
  target?: string
}

interface Gate {
  detections: number
  reviewed: number
  falsePositives: number
  open: boolean
}

interface History {
  rows: HistoryRow[]
  shadow: { detections: number; wouldAct: number; falsePositiveMarks: number }
  gate: Gate
}

/** The ladder actions the Stuck tab sends through maint.act. Rungs 4 and 5 are never run from here (WORKBENCH.md §4). */
type Action = "nudge" | "report" | "interrupt" | "job-cancel"

const CONFIRMED: ReadonlyArray<Action> = ["interrupt", "job-cancel"]
const ACTION_NAME: Record<Action, string> = {
  nudge: "Nudge",
  report: "Report",
  interrupt: "Interrupt",
  "job-cancel": "Cancel the job of",
}

/** A failed call's message: its text and code, never a value. */
function failure(out: Record<string, unknown>): string | undefined {
  if (typeof out.error !== "string") return undefined
  return `${out.error}${typeof out.code === "string" ? ` (${out.code})` : ""}`
}

function StuckBody(props: { host: WbTuiHost }) {
  const { ctx } = props.host
  const [sessions, setSessions] = createSignal<StuckSession[]>([])
  const [mode, setMode] = createSignal<string | undefined>(undefined)
  const [history, setHistory] = createSignal<History | undefined>(undefined)
  const [cursor, setCursor] = createSignal(0)
  const [pending, setPending] = createSignal<{ action: Action; sessionID: string } | undefined>(undefined)
  const [note, setNote] = createSignal<string | undefined>(undefined)
  const [error, setError] = createSignal<string | undefined>(undefined)
  const [loaded, setLoaded] = createSignal(false)
  let alive = true

  const load = () => {
    void props.host.call("maint.stuck", {}).then((out) => {
      if (!alive) return
      const failed = failure(out)
      setError(failed)
      if (!failed) {
        setSessions(Array.isArray(out.sessions) ? (out.sessions as StuckSession[]) : [])
        setMode(typeof out.mode === "string" ? out.mode : undefined)
        setCursor((at) => Math.min(at, Math.max(0, (Array.isArray(out.sessions) ? out.sessions.length : 0) - 1)))
      }
      setLoaded(true)
    })
    void props.host.call("maint.history", { days: 7 }).then((out) => {
      if (!alive) return
      if (!failure(out)) setHistory(out as unknown as History)
    })
  }

  const current = (): StuckSession | undefined => sessions()[cursor()]

  const pendingLine = (): string => {
    const p = pending()
    return p ? `${ACTION_NAME[p.action]} ${p.sessionID}? enter confirms, x cancels` : ""
  }

  const move = (step: number) => {
    const last = Math.max(0, sessions().length - 1)
    setCursor(Math.min(Math.max(cursor() + step, 0), last))
  }

  const act = (action: Action, sessionID: string) => {
    setPending(undefined)
    void props.host.call("maint.act", { sessionID, action }).then((out) => {
      if (!alive) return
      const failed = failure(out)
      setNote(failed ? `${ACTION_NAME[action]} failed: ${failed}` : `${ACTION_NAME[action]} sent to ${sessionID.slice(0, 12)}`)
      load()
    })
  }

  const requestAct = (action: Action) => {
    const session = current()
    if (!session) return
    if (CONFIRMED.includes(action)) setPending({ action, sessionID: session.sessionID })
    else act(action, session.sessionID)
  }

  /** Judges the latest shadow detection of the cursor session. maint.review may not be in the RPC contract yet. */
  const review = (verdict: "true-positive" | "false-positive") => {
    const session = current()
    if (!session) return
    const detections = (history()?.rows ?? []).filter((r) => r.mode === "shadow" && r.sessionID === session.sessionID)
    const latest = detections.reduce<HistoryRow | undefined>((best, r) => (best === undefined || r.at > best.at ? r : best), undefined)
    if (!latest) {
      setNote("no shadow detection of this session in the last 7 days to review")
      return
    }
    const args = { sessionID: session.sessionID, at: latest.at, verdict, signal: latest.signal, rung: latest.rung, target: latest.target }
    void props.host.call("maint.review", args).then((out) => {
      if (!alive) return
      const failed = out.code === "ambiguous" ? "several detections of this session share this time, so nothing was saved" : failure(out)
      setNote(failed ? `review failed: ${failed}` : `reviewed as ${verdict}`)
      load()
    })
  }

  onMount(load)
  props.host.onEvent((event) => {
    if (event === "maint.alert") load()
  })
  onCleanup(() => {
    alive = false
  })

  ctx.keymap.layer(() => ({
    mode: "global",
    commands: [
      { bind: "up", title: "Previous session", run: () => move(-1) },
      { bind: "k", title: "Previous session", run: () => move(-1) },
      { bind: "down", title: "Next session", run: () => move(1) },
      { bind: "j", title: "Next session", run: () => move(1) },
      { bind: "a", title: "Nudge", run: () => requestAct("nudge") },
      { bind: "p", title: "Report", run: () => requestAct("report") },
      { bind: "i", title: "Interrupt (asks first)", run: () => requestAct("interrupt") },
      { bind: "c", title: "Cancel job (asks first)", run: () => requestAct("job-cancel") },
      { bind: "return", title: "Confirm", run: () => {
        const p = pending()
        if (p) act(p.action, p.sessionID)
      } },
      { bind: "x", title: "Cancel the pending action", run: () => setPending(undefined) },
      { bind: "t", title: "Review: true positive", run: () => review("true-positive") },
      { bind: "f", title: "Review: false positive", run: () => review("false-positive") },
      { bind: "r", title: "Reload", run: load },
    ],
  }))

  // Columns: session 14 · agent 10 · signal 14 · stuck 6 · rung 7 · next 16 · auto 4 = 71 cells + 6 spaces = 77.
  const header = () => row([cell("session", 14), cell("agent", 10), cell("signal", 14), cell("for", 6, true), cell("rung", 7), cell("next", 16), cell("auto", 4)])

  return (
    <box flexDirection="column" flexGrow={1} minHeight={0}>
      <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD}>
        {`Stuck · ${mode() ? `mode ${mode()}` : "watcher state unknown"} · ${sessions().length} flagged`}
      </text>
      <Show when={error()}>
        <text fg={ctx.theme.text.feedback.warning.base}>{`could not read stuck sessions: ${error()}`}</text>
      </Show>
      <Show when={loaded() && !error() && sessions().length === 0}>
        <text fg={ctx.theme.text.muted}>No session is flagged</text>
      </Show>
      <Show when={sessions().length > 0}>
        <text fg={ctx.theme.text.muted}>{header()}</text>
        <For each={sessions()}>
          {(item, index) => (
            <text fg={index() === cursor() ? ctx.theme.text.action.primary.focused : ctx.theme.text.base} attributes={index() === cursor() ? TextAttributes.BOLD : undefined}>
              {row([
                cell(`${index() === cursor() ? ">" : " "}${item.sessionID}`, 14),
                cell(item.agent, 10),
                cell(item.signal, 14),
                cell(sinceLabel(item.sinceMs), 6, true),
                cell(rungLabel(item.rung), 7),
                cell(item.next, 16),
                cell(item.auto ? "yes" : "no", 4),
              ])}
            </text>
          )}
        </For>
      </Show>
      <Show when={pending()}>
        <text fg={ctx.theme.text.feedback.warning.base}>
          {pendingLine()}
        </text>
      </Show>
      <Show when={note()}>
        <text fg={ctx.theme.text.muted}>{note()}</text>
      </Show>
      <text fg={ctx.theme.text.muted} paddingTop={1}>
        {`${gateLine(history()?.gate)} · shadow ${history()?.shadow.detections ?? 0} detections, ${history()?.shadow.falsePositiveMarks ?? 0} false positive marks, ${history()?.shadow.wouldAct ?? 0} would act`}
      </text>
    </box>
  )
}

export const wbStuckTuiTab: WbTuiTab = {
  id: "stuck",
  title: "Stuck",
  Body: StuckBody,
}
