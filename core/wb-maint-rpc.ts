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
import { readEntries } from "./maint-ledger.js"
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

export type MaintAlertSink = (data: Record<string, unknown>) => void

/**
 * The registry lives on globalThis (Symbol.for), not in this module: a hot reload can leave two copies of this file
 * loaded (ui.ts and maintenance.ts may hold different ones), and both must see the same watcher and sink.
 */
const CELL = Symbol.for("apex.maint.registry.v1")
interface Registry {
  provider?: MaintProvider
  alertSink?: MaintAlertSink
}
function registry(): Registry {
  const bag = globalThis as unknown as Record<symbol, Registry | undefined>
  bag[CELL] ??= {}
  return bag[CELL]
}

/** Set by maintenance.ts when its watcher starts, cleared when it stops. */
export function setMaintProvider(next: MaintProvider | undefined): void {
  registry().provider = next
}

/** Set by ui.ts: forwards `maint.alert` to the GUIs (rpc-ui.ts). */
export function setMaintAlertSink(sink: MaintAlertSink | undefined): void {
  registry().alertSink = sink
}

/** Sends one alert to the sink. A failing GUI never stops the watcher. */
export function publishMaintAlert(data: Record<string, unknown>): void {
  try {
    registry().alertSink?.(data)
  } catch {
    // The sink belongs to the GUI; a failure there is not the watcher's problem.
  }
}

/** The apex state directory. The ledger lives in `<this>/maint/` (core/maint-ledger.ts). */
export function maintStateDir(): string {
  return join(stateDirectory(), "apex")
}

/**
 * Ledger rows of the last `days` (newest first, at most 200) and the shadow totals. `falsePositiveMarks` is
 * always 0 until the person can mark a detection as a false positive.
 */
export function historyFrom(dir: string, days: number, now: number) {
  const since = now - days * DAY_MS
  const rows = readEntries(dir).filter((row) => row.at >= since)
  const shadow = rows.filter((row) => row.mode === "shadow")
  return {
    rows: rows.slice(-200).reverse(),
    shadow: {
      detections: shadow.length,
      wouldAct: shadow.filter((row) => row.wouldAct).length,
      falsePositiveMarks: 0,
    },
  }
}

export function maintHandlers(): WbHandlers {
  return {
    "maint.stuck": async (_input: EmptyInput) => {
      const provider = registry().provider
      return provider ? provider.stuck() : { mode: "off", at: null, sessions: [] }
    },
    "maint.act": async (input: MaintActInput) => {
      const sessionID = typeof input?.sessionID === "string" ? input.sessionID : ""
      const action = typeof input?.action === "string" ? input.action : ""
      if (sessionID.length === 0) return { error: "sessionID is required", code: "invalid-input" }
      if (!(MAINT_ACTIONS as readonly string[]).includes(action))
        return { error: `action must be one of ${MAINT_ACTIONS.join(", ")}`, code: "invalid-input" }
      const provider = registry().provider
      if (!provider) return { error: "the stuck watcher is not running (maintenance.stuck.mode is off)", code: "not-running" }
      return provider.act({ sessionID, action })
    },
    "maint.history": async (input: MaintHistoryInput) => {
      const days = Number.isInteger(input?.days) && input.days >= 1 && input.days <= 90 ? input.days : 7
      const provider = registry().provider
      return provider ? provider.history(days) : historyFrom(maintStateDir(), days, Date.now())
    },
  }
}
