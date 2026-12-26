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
import { cell, errorText, gateLine, row, rungLabel, sinceLabel } from "./tui-wb-format.js"
import type { WbTuiHost, WbTuiTab } from "./tui-wb-tab.js"
import { LOCALE, say } from "./tui-wb-text.js"
import { formatNumber, sayCount } from "../gui/i18n.js"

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

/** A failed call's message: its text, never a code or a value. */
const failure = errorText

/** The words of a signal or next step the watcher reports; a name this build does not know shows as it came. */
const KNOWN_SIGNALS = ["busy-silent", "job-silent", "pending-human", "drain-loop", "mcp-retry", "busy-after-terminal", "idle-no-report", "post-compaction-stall", "orphaned-children"]
const signalText = (signal: string): string => (KNOWN_SIGNALS.includes(signal) ? say(LOCALE, `stuck.signal.${signal}` as Parameters<typeof say>[1]) : signal)
const nextText = (rung: number, raw: string): string => (rung >= 1 && rung <= 6 ? say(LOCALE, `stuck.next.${rung}` as Parameters<typeof say>[1]) : raw)
const MODES = ["off", "shadow", "supervised", "unattended"]

function StuckBody(props: { host: WbTuiHost }) {
  const { ctx } = props.host
  const [sessions, setSessions] = createSignal<StuckSession[]>([])
  const [mode_, setMode] = createSignal<string | undefined>(undefined)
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
    return p ? say(LOCALE, p.action === "interrupt" ? "stuck.pending.interrupt" : "stuck.pending.job-cancel", { id: p.sessionID }) : ""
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
      setNote(failed ? say(LOCALE, `stuck.fail.${action}` as Parameters<typeof say>[1], { error: failed }) : say(LOCALE, `stuck.done.${action}` as Parameters<typeof say>[1], { id: sessionID.slice(0, 12) }))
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
      setNote(say(LOCALE, "stuck.noDetection"))
      return
    }
    const args = { sessionID: session.sessionID, at: latest.at, verdict, signal: latest.signal, rung: latest.rung, target: latest.target }
    void props.host.call("maint.review", args).then((out) => {
      if (!alive) return
      const failed = failure(out)
      setNote(out.code === "ambiguous" ? say(LOCALE, "stuck.ambiguous") : failed ? say(LOCALE, "stuck.reviewFailed", { error: failed }) : say(LOCALE, `stuck.reviewed.${verdict}` as Parameters<typeof say>[1]))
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
      { bind: "up", title: say(LOCALE, "stuck.prev"), run: () => move(-1) },
      { bind: "k", title: say(LOCALE, "stuck.prev"), run: () => move(-1) },
      { bind: "down", title: say(LOCALE, "stuck.nextSession"), run: () => move(1) },
      { bind: "j", title: say(LOCALE, "stuck.nextSession"), run: () => move(1) },
      { bind: "a", title: say(LOCALE, "stuck.keyNudge"), run: () => requestAct("nudge") },
      { bind: "p", title: say(LOCALE, "stuck.keyReport"), run: () => requestAct("report") },
      { bind: "i", title: say(LOCALE, "stuck.keyInterrupt"), run: () => requestAct("interrupt") },
      { bind: "c", title: say(LOCALE, "stuck.keyJobCancel"), run: () => requestAct("job-cancel") },
      { bind: "return", title: say(LOCALE, "stuck.keyConfirm"), run: () => {
        const p = pending()
        if (p) act(p.action, p.sessionID)
      } },
      { bind: "x", title: say(LOCALE, "stuck.keyCancelPending"), run: () => setPending(undefined) },
      { bind: "t", title: say(LOCALE, "stuck.keyTrue"), run: () => review("true-positive") },
      { bind: "f", title: say(LOCALE, "stuck.keyFalse"), run: () => review("false-positive") },
      { bind: "r", title: say(LOCALE, "stuck.keyReload"), run: load },
    ],
  }))

  // Columns: session 10 · agent 8 · signal 20 · stuck for 10 · level 7 · next step 14 · auto 4 = 73 cells + 6 spaces = 79.
  const header = () =>
    row([
      cell(say(LOCALE, "stuck.session"), 10),
      cell(say(LOCALE, "stuck.agent"), 8),
      cell(say(LOCALE, "stuck.signal"), 20),
      cell(say(LOCALE, "stuck.for"), 10, true),
      cell(say(LOCALE, "stuck.level"), 7),
      cell(say(LOCALE, "stuck.next"), 14),
      cell(say(LOCALE, "stuck.auto"), 4),
    ])

  const title = () => {
    const mode = mode_()
    const modeText = mode === undefined ? say(LOCALE, "stuck.modeUnknown") : MODES.includes(mode) ? say(LOCALE, `stuck.mode.${mode}` as Parameters<typeof say>[1]) : mode
    return say(LOCALE, "stuck.title", { mode: modeText, flagged: sayCount(say, LOCALE, "stuck.flagged", sessions().length) })
  }

  return (
    <box flexDirection="column" flexGrow={1} minHeight={0}>
      <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD}>
        {title()}
      </text>
      <Show when={error()}>
        <text fg={ctx.theme.text.feedback.warning.base}>{say(LOCALE, "stuck.error", { error: error() ?? "" })}</text>
      </Show>
      <Show when={loaded() && !error() && sessions().length === 0}>
        <text fg={ctx.theme.text.muted}>{say(LOCALE, "stuck.empty")}</text>
      </Show>
      <Show when={sessions().length > 0}>
        <text fg={ctx.theme.text.muted}>{header()}</text>
        <For each={sessions()}>
          {(item, index) => (
            <text fg={index() === cursor() ? ctx.theme.text.action.primary.focused : ctx.theme.text.base} attributes={index() === cursor() ? TextAttributes.BOLD : undefined}>
              {row([
                cell(`${index() === cursor() ? ">" : " "}${item.sessionID}`, 10),
                cell(item.agent, 8),
                cell(signalText(item.signal), 20),
                cell(sinceLabel(item.sinceMs, LOCALE), 10, true),
                cell(rungLabel(item.rung, LOCALE), 7),
                cell(nextText(item.rung, item.next), 14),
                cell(say(LOCALE, item.auto ? "yes" : "no"), 4),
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
        {`${gateLine(history()?.gate, LOCALE)} · ${say(LOCALE, "stuck.shadow", {
          detections: formatNumber(LOCALE, history()?.shadow.detections ?? 0),
          marks: formatNumber(LOCALE, history()?.shadow.falsePositiveMarks ?? 0),
          wouldAct: formatNumber(LOCALE, history()?.shadow.wouldAct ?? 0),
        })}`}
      </text>
      <text fg={ctx.theme.text.muted}>{say(LOCALE, "stuck.hint")}</text>
    </box>
  )
}

export const wbStuckTuiTab: WbTuiTab = {
  id: "stuck",
  title: say(LOCALE, "tab.stuck"),
  Body: StuckBody,
}
