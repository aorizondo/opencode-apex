/**
 * `maint.*` methods of `apex-ui` (WORKBENCH.md §2; W5 stuck detector).
 *
 * maintenance.ts registers its running watcher with `setMaintProvider` and removes it when it stops. The handlers
 * read that registry, so `maintHandlers()` keeps its no-argument signature. Without a watcher, `maint.stuck` says
 * mode "off" and `maint.history` reads the ledger on disk.
 *
 * `maint.alert` (rpc-ui.ts) goes out through the sink set by `setMaintAlertSink`. ui.ts owns the GUI emitter and
 * sets it; until then an alert reaches the bus and the plugin log only.
 */

import { join } from "node:path"
import { appendEntry, readEntries } from "./maint-ledger.js"
import { detectionKey, GATE_MODE, GATE_REOPENED, GATE_SIGNAL, openGate, REVIEW_MODE, REVIEW_VERDICTS, shadowGate, type GateOptions } from "./stuck-rules.js"
import { stateDirectory } from "./server-endpoint.js"
import type { EmptyInput, WbHandlers } from "./workbench-rpc.js"

export interface MaintActInput {
  sessionID: string
  /** Ladder actions (nudge, interrupt, job-cancel) or report. Rungs 4 and 5 are never run from here. */
  action: string
}

export interface MaintHistoryInput {
  days: number
}

/** What the handlers need from the running watcher (maintenance.ts). */
export interface MaintProvider {
  stuck(): Record<string, unknown>
  act(input: MaintActInput): Promise<Record<string, unknown>>
  history(days: number): Record<string, unknown>
}

export const MAINT_ACTIONS = ["nudge", "interrupt", "job-cancel", "report"] as const

const DAY_MS = 86_400_000

/** Receives an alert and the directory of the watcher that raised it. */
export type MaintAlertSink = (data: Record<string, unknown>, directory: string) => void

/**
 * The registry lives on globalThis (Symbol.for), not in this module: a hot reload can leave two copies of this file
 * loaded (ui.ts and maintenance.ts may hold different ones), and both must see the same watchers and sink.
 * Watchers are keyed by the plugin's directory: `maint.*` of an instance reads the watcher of its own directory.
 */
const CELL = Symbol.for("apex.maint.registry.v2")
interface Registry {
  providers: Map<string, MaintProvider>
  alertSink?: MaintAlertSink
}
function registry(): Registry {
  const bag = globalThis as unknown as Record<symbol, Registry | undefined>
  bag[CELL] ??= { providers: new Map() }
  return bag[CELL]
}

/** Set by maintenance.ts when its watcher of `directory` starts, cleared (undefined) when it stops. */
export function setMaintProvider(next: MaintProvider | undefined, directory = ""): void {
  if (next) registry().providers.set(directory, next)
  else registry().providers.delete(directory)
}

/** The running watcher of `directory`, if any. */
export function maintProviderOf(directory = ""): MaintProvider | undefined {
  return registry().providers.get(directory)
}

/** Set by ui.ts (workbench-rpc.ts sinks): forwards `maint.alert` to the GUIs of the watcher's directory. */
export function setMaintAlertSink(sink: MaintAlertSink | undefined): void {
  registry().alertSink = sink
}

/** Sends one alert to the sink, tagged with the watcher's directory. A failing GUI never stops the watcher. */
export function publishMaintAlert(data: Record<string, unknown>, directory = ""): void {
  try {
    registry().alertSink?.(data, directory)
  } catch {
    // The sink belongs to the GUI; a failure there is not the watcher's problem.
  }
}

/** The apex state directory. The ledger lives in `<this>/maint/` (core/maint-ledger.ts). */
export function maintStateDir(): string {
  return join(stateDirectory(), "apex")
}

/**
 * Ledger rows of the last `days` (newest first, at most 200), the shadow totals of those rows, and the gate over
 * the whole ledger. `shadow.reviewed` and `shadow.falsePositiveMarks` count reviewed detections (latest verdict).
 */
export function historyFrom(dir: string, days: number, now: number, opts: GateOptions = {}) {
  const since = now - days * DAY_MS
  const all = readEntries(dir)
  const rows = all.filter((row) => row.at >= since)
  const shadow = rows.filter((row) => row.mode === "shadow")
  const windowGate = shadowGate(rows, opts)
  return {
    rows: rows.slice(-200).reverse(),
    shadow: {
      detections: windowGate.detections,
      reviewed: windowGate.reviewed,
      falsePositiveMarks: windowGate.falsePositives,
      wouldAct: shadow.filter((row) => row.wouldAct).length,
    },
    gate: shadowGate(all, opts),
  }
}

export interface MaintReviewInput {
  sessionID: string
  /** The `at` of the shadow detection row being judged. */
  at: number
  verdict: string
  /** Which detection of that tick: needed when one tick recorded several (see `ambiguous`). */
  signal?: string
  rung?: number
  target?: string
}

/**
 * Appends a review row for one shadow detection. A later review of the same detection replaces the earlier one
 * (the ledger stays append-only; the gate reads the latest). Unknown detections answer not-found. When the session
 * and time match several detections, the input must name one (signal, rung, target), or it answers ambiguous.
 */
export function reviewDetection(dir: string, input: MaintReviewInput, now: number): Record<string, unknown> {
  if (typeof input?.sessionID !== "string" || input.sessionID.length === 0) return { error: "sessionID is required", code: "invalid-input" }
  if (typeof input.at !== "number" || !Number.isFinite(input.at)) return { error: "at must be the detection's time", code: "invalid-input" }
  if (!(REVIEW_VERDICTS as readonly string[]).includes(input.verdict))
    return { error: `verdict must be ${REVIEW_VERDICTS.join(" or ")}`, code: "invalid-input" }
  const { sessionID, at } = input
  // A shadow row, or an action the watcher took on its own (gate "open": the person marks those too).
  const matches = readEntries(dir).filter(
    (row) =>
      (row.mode === "shadow" || (row.mode === "unattended" && row.wouldAct && row.result === "ok")) &&
      row.sessionID === sessionID &&
      row.at === at &&
      (input.signal === undefined || row.signal === input.signal) &&
      (input.rung === undefined || row.rung === input.rung) &&
      (input.target === undefined || (row.target ?? undefined) === input.target),
  )
  if (matches.length === 0) return { error: "no shadow detection with this session and time", code: "not-found" }
  const keys = new Set(matches.map((row) => detectionKey(row.sessionID, row.at, row.signal, row.rung, row.target)))
  if (keys.size > 1)
    return { error: "several detections share this session and time: give signal, rung and target", code: "ambiguous" }
  const detection = matches[0]
  if (!detection) return { error: "no shadow detection with this session and time", code: "not-found" }
  appendEntry(dir, {
    at: now,
    sessionID,
    rootID: detection.rootID,
    agent: detection.agent,
    signal: detection.signal,
    rung: detection.rung,
    action: detection.action,
    mode: REVIEW_MODE,
    wouldAct: false,
    result: input.verdict,
    reviewOf: at,
    ...(detection.target !== undefined ? { target: detection.target } : {}),
  })
  return { status: "ok", verdict: input.verdict, reviewOf: at, signal: detection.signal, rung: detection.rung }
}

/**
 * Reopens the unattended gate after it closed itself (gate "open", core/stuck-rules.ts `openGate`): appends a "gate"
 * row with result "open". False positives from before it no longer count. Harmless when the gate is open.
 */
export function reopenGate(dir: string, now: number): Record<string, unknown> {
  const was = openGate(readEntries(dir), {}, now)
  appendEntry(dir, {
    at: now,
    sessionID: "gate",
    rootID: "gate",
    agent: "",
    signal: GATE_SIGNAL,
    rung: 6,
    action: "report",
    mode: GATE_MODE,
    wouldAct: false,
    result: GATE_REOPENED,
  })
  return { status: "ok", wasClosed: !was.open }
}

/** The `maint.*` handlers of one plugin instance: they read the watcher of its own `directory`. */
export function maintHandlers(directory = ""): WbHandlers {
  return {
    "maint.stuck": async (_input: EmptyInput) => {
      const provider = maintProviderOf(directory)
      return provider ? provider.stuck() : { mode: "off", at: null, sessions: [] }
    },
    "maint.act": async (input: MaintActInput) => {
      const sessionID = typeof input?.sessionID === "string" ? input.sessionID : ""
      const action = typeof input?.action === "string" ? input.action : ""
      if (sessionID.length === 0) return { error: "sessionID is required", code: "invalid-input" }
      if (!(MAINT_ACTIONS as readonly string[]).includes(action))
        return { error: `action must be one of ${MAINT_ACTIONS.join(", ")}`, code: "invalid-input" }
      const provider = maintProviderOf(directory)
      if (!provider) return { error: "the stuck watcher is not running (maintenance.stuck.mode is off)", code: "not-running" }
      return provider.act({ sessionID, action })
    },
    "maint.review": async (input: MaintReviewInput) => reviewDetection(maintStateDir(), input, Date.now()),
    "maint.gate": async (_input: EmptyInput) => reopenGate(maintStateDir(), Date.now()),
    "maint.history": async (input: MaintHistoryInput) => {
      const days = Number.isInteger(input?.days) && input.days >= 1 && input.days <= 90 ? input.days : 7
      const provider = maintProviderOf(directory)
      return provider ? provider.history(days) : historyFrom(maintStateDir(), days, Date.now())
    },
  }
}
