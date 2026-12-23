/**
 * Stuck-agent watcher (WORKBENCH.md D7, §2 "Stuck rules and remediation ladder", §3 W5). Registered from index.ts.
 *
 * One watcher per server process: `engage` keeps the last one registered and stops the previous one (a hot reload
 * replaces the old code; a second plugin instance in the same server takes over). Every TICK_MS the watcher folds
 * the plugin events and the session API into evidence (core/stuck-rules.ts), runs the rules, and records each
 * decision in the maintenance ledger (core/maint-ledger.ts). By mode:
 *   shadow      records what it would do ("shadow" rows). Nothing else: no action, no alert, no visible text.
 *   supervised  rung 6 is reported (maint.alert, plugin log). Rungs 1-3 are recorded as "pending" for the person.
 *   unattended  rungs 1-3 run (nudge, interrupt, job.cancel quiet) only while the shadow ledger passes shadowGate
 *               (stuck-rules.ts). Rung 6 is reported. Rungs 4-5 never run.
 * The nudge is a synthetic without description (invisible to the person; core/notes.ts). Nothing here answers a
 * permission or a form, and nothing creates a chat message except the nudge.
 */

import { Effect, Stream, type Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import type { ApexConfig } from "./core/config.js"
import { emit as busEmit } from "./core/bus.js"
import { jobCancelIsQuiet } from "./core/compat.js"
import { pluginLog } from "./core/plugin-log.js"
import { noteFor } from "./core/silent-sentinel.js"
import { readServerPassword, resolveServerEndpoint, SERVER_USERNAME } from "./core/server-endpoint.js"
import { appendEntry, entryOf, readEntries, type MaintEntry } from "./core/maint-ledger.js"
import { readRecord } from "./core/registry.js"
import { planFromRecord } from "./plan.js"
import {
  detect,
  detectFalsePositives,
  foldSessions,
  FALSE_POSITIVE,
  GATE_CLOSED,
  GATE_MODE,
  GATE_SIGNAL,
  openGate,
  resolveOptions,
  REVIEW_MODE,
  RUNG_ACTION,
  shadowGate,
  type Detection,
  type OrphanItem,
  type PendingHuman,
  type Rung,
  type SessionEvidence,
  type ShadowGate,
  type StuckEvent,
  type StuckOptions,
} from "./core/stuck-rules.js"
import {
  historyFrom,
  maintStateDir,
  publishMaintAlert,
  setMaintProvider,
  type MaintActInput,
  type MaintProvider,
} from "./core/wb-maint-rpc.js"

const MIN = 60_000
const HOUR = 60 * MIN
/** How often the rules run. The thresholds are minutes, so 30 s is fine-grained enough for maint.act too. */
export const TICK_MS = 30_000
/** Events kept in memory, and the backfill window. The longest rule window is the drain window (30 min). */
const WINDOW_MS = 6 * HOUR
/** A decision already recorded for the same key is not recorded again within this time. */
const DEDUPE_MS = HOUR
const BACKFILL_SESSIONS = 100
const MAX_EVENTS = 50_000
const SERVER_TIMEOUT_MS = 10_000

const NUDGE_TEXT =
  "The last turn has been silent for a while. If you are waiting on something, say what in one line; otherwise carry on with the task."
// A child's notes end in its own report or a NEEDS block (swarm-prompts.ts, "As a subagent"): that is what its orchestrator reads.
const CHILD_BUSY_TEXT =
  "The last turn has been silent for a while. If you are blocked, end your turn with your report and a NEEDS block saying what you need; otherwise carry on with the task and hand in your report when it is done."
const CHILD_IDLE_TEXT =
  "Your run ended without a report reaching the orchestrator. If the task is done, reply now with your final report. If you are blocked, reply with a short report ending in a NEEDS block. Otherwise carry on with the task."
const CHILD_COMPACTION_TEXT =
  "Your context was compacted and you stopped before finishing. Carry on with the task from your summary; when it is done, hand in your report, or if you are blocked end it with a NEEDS block."

const ITEM_STATE: Record<OrphanItem["state"], string> = {
  "report-unread": "its report is unread",
  "no-report": "it went idle and no report arrived, and it did not answer a note asking for one",
  "stalled-after-compaction": "it compacted and stopped, and did not answer a note asking it to continue",
}

/**
 * The one note an orchestrator gets: which child, what state, since when. Never a generic "check your agents".
 * `describe` names the plan step a child belongs to, when the plan says.
 */
export function orphanNote(items: ReadonlyArray<OrphanItem>, describe: (childID: string) => string | undefined): string {
  const lines = items.map((i) => {
    const step = describe(i.childID)
    return `- ${i.agent || "subagent"} sessionID ${i.childID}${step ? ` (${step})` : ""}: ${ITEM_STATE[i.state]}, for ${Math.max(1, Math.floor(i.sinceMs / MIN))} min`
  })
  return [
    `You are idle and ${items.length === 1 ? "a child needs" : `${items.length} children need`} your decision:`,
    ...lines,
    "For each: read its report, answer it in its own session (`subagent` with that sessionID), re-delegate the step, or tell the user what is blocked.",
  ].join("\n")
}

function noteTextOf(d: Detection, describe: (childID: string) => string | undefined): NudgeRequest {
  const wake = d.wake === true
  if (d.note === "orphan" && d.items) return { text: orphanNote(d.items, describe), wake }
  if (d.note === "child-idle") return { text: CHILD_IDLE_TEXT, wake }
  if (d.note === "child-compaction") return { text: CHILD_COMPACTION_TEXT, wake }
  if (d.note === "child-busy") return { text: CHILD_BUSY_TEXT, wake }
  return { text: NUDGE_TEXT, wake }
}

/** Events the rules read. Names as in OpenCode 2.6.6 (WORKBENCH.md §2; stuck-rules.ts header). */
// 2.4.7 adds what the swarm rules read: inbox (reports, the person's prompts), compaction, retry, revert.
const WATCHED =
  /^(session\.(execution|step|text|reasoning|tool)\.|permission\.(asked|replied)$|form\.(created|replied|cancelled)$|session\.(inbox\.(enqueued|delivered)|compaction\.(started|ended|failed)|retry\.scheduled|revert\.staged)$)/

/** How long an answer of `confirmReports` that found no report stands for the same run of the child. */
const CONFIRM_AGAIN_MS = 10 * 60_000
/** Messages of the parent read to confirm a child's report. */
const CONFIRM_MESSAGES = 100

type Row = Record<string, unknown>
/** The rows of a `{ data: [...] }` reply (or a bare list); undefined when it is neither: unknown, not empty. */
function rowsIn(reply: unknown): Row[] | undefined {
  const list = Array.isArray(reply) ? reply : (reply as { data?: unknown } | null | undefined)?.data
  return Array.isArray(list) ? list.filter((row): row is Row => typeof row === "object" && row !== null) : undefined
}

const createdOf = (row: Row): number | undefined => num((row.time as { created?: unknown } | undefined)?.created)

/** The child a synthetic message, or a queued inbox item, reports. */
function reportOf(row: Row): string | undefined {
  const metadata = (row.metadata ?? (row.payload as Row | undefined)?.metadata) as Row | undefined
  return metadata?.source === "subagent" ? str(metadata.childID) : undefined
}

const ACTION_RUNG: Record<string, Rung> = { nudge: 1, interrupt: 2, "job-cancel": 3, report: 6 }

/** A session as the session API lists it. */
export interface SessionRow {
  id: string
  parentID?: string
  agent: string
  /** The session API says it is working: its last start is after its last end (see `running`). */
  busy: boolean
  /** Its last run, when it has ended: start, end and how (Session.Info `time.busy`, `time.idle`, `outcome`). */
  lastRun?: { start: number; end: number; outcome: "succeeded" | "failed" | "interrupted" }
  updated?: number
  /** `time.archived` is set. */
  archived?: boolean
  /** A revert is staged: the person is rolling the session back. */
  reverted?: boolean
  /** Not a swarm child though it may have a parent: an apex helper, a Code Mode worker, an automation run (they end without a report by design). */
  helper?: boolean
}

/** What rung 1 sends. Without it: the 2.4.6 nudge, no wake. */
export interface NudgeRequest {
  text: string
  wake: boolean
}

/** Everything the watcher touches. `liveDeps` wires the real plugin; the test wires fakes. */
export interface WatcherDeps {
  options: StuckOptions
  now(): number
  listSessions(): Promise<SessionRow[]>
  permissionsOf(sessionID: string): Promise<Array<{ id: string; created?: number }>>
  formsOf(sessionID: string): Promise<Array<{ id: string }>>
  /** OpenCode HTTP API with the server password: session log, running jobs, job cancel. */
  server(path: string, method: "GET" | "POST"): Promise<unknown>
  /**
   * False when this OpenCode ignores `?quiet=true` on a job cancel (before 2.6.4, core/compat.ts): the cancel still
   * works, but the session also gets OpenCode's own cancellation notice. Unset: quiet.
   */
  quietCancel?: boolean
  /**
   * Rung 1: a synthetic without description. `resume: false` (it waits in the queue of a running session) unless
   * `request.wake`: an idle session, a child that stopped or an orchestrator, is woken by it.
   */
  nudge(sessionID: string, request?: NudgeRequest): Promise<void>
  /** Rung 2: `session.interrupt` with `resume: true`. False when nothing was running (`interrupted: false`). */
  interrupt(sessionID: string): Promise<boolean>
  ledgerDir: string
  schedule(run: () => void, ms: number): () => void
  log(level: "info" | "warn", text: string): void
  /** Rung 6 alert: the bus event and the GUI sink. The log line is written by the watcher. */
  alert(payload: Record<string, unknown>): void
  /**
   * The switch and the stuck options of the owning plugin instance, read on every pass. Unset: `options` holds for good.
   * `enabled` false: the pass does nothing (no sessions read, no ledger write, no alert).
   */
  live?(): { enabled: boolean; options: StuckOptions }
  /** Names a child for an orchestrator note, e.g. `step 3 "Add the endpoint"`. Unset or undefined: the agent only. */
  describeChild?(orchestratorID: string, rootID: string, childID: string): string | undefined
}

export interface Watcher {
  readonly provider: MaintProvider
  /** A plugin event (`{type, data}`). Anything the rules do not read is ignored. */
  ingest(raw: unknown): void
  /** Backfills from the session log, runs one check, and starts the timer. Logs one line. */
  start(): Promise<void>
  /** One check: evidence, rules, ledger, and the actions the mode allows. */
  tick(): Promise<void>
  stop(): void
}

interface RunningJob {
  id: string
  /** The session that owns the job (for a subagent job: the orchestrator). */
  sessionID: string
  childSessionID?: string
  startedAt: number
}

interface Snapshot {
  at: number
  detections: Detection[]
  evidence: Map<string, SessionEvidence>
  jobs: Map<string, string[]>
  gate: ShadowGate
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined)
/** Milliseconds of a time as the session API may return it: a number, a Date, or an Effect DateTime. */
function millis(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v
  if (v instanceof Date) return v.getTime()
  const ms = (v as { epochMilliseconds?: unknown } | null | undefined)?.epochMilliseconds
  return typeof ms === "number" ? ms : undefined
}
const message = (error: unknown): string => String((error as Error)?.message ?? error)
const listOf = (v: unknown): unknown[] =>
  Array.isArray(v) ? v : Array.isArray((v as { data?: unknown } | undefined)?.data) ? ((v as { data: unknown[] }).data) : []

async function safe<T>(run: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await run()
  } catch {
    return fallback
  }
}

/** One plugin event as the rules read it, or undefined. */
export function toStuckEvent(type: unknown, data: unknown, at: number): StuckEvent | undefined {
  if (typeof type !== "string" || !WATCHED.test(type)) return undefined
  const d = (data ?? {}) as Record<string, unknown>
  const sessionID = str(d.sessionID)
  if (!sessionID) return undefined
  const id = str(d.callID) ?? str(d.requestID) ?? str(d.formID) ?? str(d.inboxID) ?? str(d.id)
  const tool = str(d.tool) ?? str(d.name)
  const timeoutMs = num(d.timeoutMs)
  const reason = str(d.reason)
  // An inbox item: its type, and for a synthetic the metadata that says it is a subagent's report (OpenCode
  // subagent-completion.ts:105: `{ source: "subagent", childID, agent, state }`). Nothing else of the item is kept.
  const item = (d.item ?? undefined) as { type?: unknown; payload?: { metadata?: Record<string, unknown> } } | undefined
  const itemType = str(item?.type)
  const meta = item?.payload?.metadata
  const source = str(meta?.source)
  const childID = str(meta?.childID)
  const until = type === "session.retry.scheduled" ? num(d.at) : undefined
  return {
    type,
    at,
    sessionID,
    ...(id ? { id } : {}),
    ...(tool ? { tool } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(reason ? { reason } : {}),
    ...(itemType ? { itemType } : {}),
    ...(source ? { source } : {}),
    ...(childID && source === "subagent" ? { childID } : {}),
    ...(until !== undefined ? { until } : {}),
  }
}

const keyOf = (e: StuckEvent): string => `${e.type}|${e.at}|${e.sessionID}|${e.id ?? ""}`

/**
 * Working now. OpenCode keeps `time.busy` when a run ends (session/projector.ts `terminalSummary`: running is
 * `time_busy > time_idle`), so its presence alone says nothing: on a real server every session that ever ran has it.
 */
function running(busy: unknown, idle: unknown): boolean {
  const started = millis(busy)
  if (started === undefined) return false
  const ended = millis(idle)
  return ended === undefined || started > ended
}

/** The session rows of one directory. A row that names another directory is skipped (the server filters too). */
export function rowsOf(out: unknown, directory?: string): SessionRow[] {
  const rows: SessionRow[] = []
  for (const item of listOf(out)) {
    const s = item as {
      id?: unknown
      parentID?: unknown
      agent?: unknown
      directory?: unknown
      revert?: unknown
      outcome?: unknown
      metadata?: Record<string, unknown>
      time?: { busy?: unknown; idle?: unknown; updated?: unknown; archived?: unknown }
    }
    const id = str(s.id)
    if (!id) continue
    if (directory !== undefined && s.directory !== undefined && s.directory !== directory) continue
    const parentID = str(s.parentID)
    const updated = millis(s.time?.updated)
    const start = millis(s.time?.busy)
    const end = millis(s.time?.idle)
    const outcome = s.outcome === "failed" || s.outcome === "interrupted" ? s.outcome : "succeeded"
    const agent = str(s.agent) ?? ""
    // helper: apex's own helpers (apex-advisor, apex-librarian), Code Mode workers (metadata.codemodeAgent, OpenCode
    // codemode/agents.ts:23), fan-out children and automation runs (id "ses_aut_", schema/automation.ts:88) finish without reporting.
    // A fan-out child (apex_agent, apex_worker: metadata.apexFanout, core/fanout.ts) reports to its script, never to its parent's inbox.
    const helper = agent.startsWith("apex-") || s.metadata?.codemodeAgent !== undefined || s.metadata?.apexFanout !== undefined || id.startsWith("ses_aut_")
    rows.push({
      id,
      ...(parentID ? { parentID } : {}),
      agent,
      busy: running(s.time?.busy, s.time?.idle),
      ...(start !== undefined && end !== undefined && end >= start ? { lastRun: { start, end, outcome } } : {}),
      ...(updated !== undefined ? { updated } : {}),
      ...(s.time?.archived !== undefined && s.time?.archived !== null ? { archived: true } : {}),
      ...(s.revert !== undefined && s.revert !== null ? { reverted: true } : {}),
      ...(helper ? { helper: true } : {}),
    })
  }
  return rows
}

function jobsOf(out: unknown, now: number): RunningJob[] {
  const jobs: RunningJob[] = []
  for (const item of listOf(out)) {
    const j = item as { id?: unknown; sessionID?: unknown; childSessionID?: unknown; status?: unknown; time?: { started?: unknown } }
    const id = str(j.id)
    const sessionID = str(j.sessionID)
    if (!id || !sessionID || j.status !== "running") continue
    const childSessionID = str(j.childSessionID)
    jobs.push({ id, sessionID, ...(childSessionID ? { childSessionID } : {}), startedAt: millis(j.time?.started) ?? now })
  }
  return jobs
}

/** The root of a session: follow parentID while the parent is known (or named). */
function rootOf(id: string, rows: Map<string, SessionRow>): string {
  let current = id
  for (let hops = 0; hops < 32; hops++) {
    const parent = rows.get(current)?.parentID
    if (!parent) return current
    current = parent
  }
  return current
}

function bareEvidence(sessionID: string, rootID: string, agent: string): SessionEvidence {
  return { sessionID, rootID, agent, marked: false, pending: [], runningTools: [], childJobs: [], drainFailures: [], mcp: [] }
}

/** What a mode does with one detection. Rungs 4 and 5 always wait for the person. */
function resultOf(d: Detection, mode: StuckOptions["mode"], gateClosed = false): string {
  if (d.rung === 4 || d.rung === 5) return "pending"
  if (!d.wouldAct) return "suppressed"
  if (d.act) return "ok"
  if (mode === "shadow") return "shadow"
  // Unattended rungs 1-3 that did not pass the shadow gate (or the 30 min rule for rung 3): recorded, not counted as done.
  // An open gate that closed itself is supervised from then on: the row waits for the person, as in supervised.
  if (mode === "unattended" && gateClosed && d.rung <= 3) return "pending"
  return mode === "unattended" ? "gated" : "pending"
}

export function createWatcher(deps: WatcherDeps): Watcher {
  // Replaced by the live options at each pass (deps.live); the closures below read the current value.
  let o = deps.options
  let events: StuckEvent[] = []
  let known = new Set<string>()
  // The sessions of this directory, from the last session list. The bus carries every project's events: only these pass.
  let owned = new Set<string>()
  // Events whose session was not listed yet (a session created since the last tick): held until the next session
  // list says whether they belong to this directory, then remembered or dropped.
  const HELD_MAX = 500
  let heldEvents: Array<{ raw: unknown; at: number }> = []
  const firstSeen = new Map<string, number>()
  const reported = new Map<string, number>()
  const warned = new Set<string>()
  let last: Snapshot | undefined
  // The open gate closed itself (ledger row "gate"/"closed"): unattended rungs 1-3 wait for the person, as in supervised.
  let gateClosedNow = false
  let started = false
  let stopped = false
  let ticking = false
  let cancelTimer: (() => void) | undefined

  const warnOnce = (key: string, text: string) => {
    if (warned.has(key)) return
    warned.add(key)
    deps.log("warn", text)
  }

  const remember = (event: StuckEvent) => {
    const key = keyOf(event)
    if (known.has(key)) return
    known.add(key)
    events.push(event)
    if (events.length > MAX_EVENTS) {
      events = events.slice(-MAX_EVENTS)
      known = new Set(events.map(keyOf))
    }
  }

  const prune = (now: number) => {
    const cutoff = now - WINDOW_MS
    if (!events.some((e) => e.at < cutoff)) return
    events = events.filter((e) => e.at >= cutoff)
    known = new Set(events.map(keyOf))
  }

  const sinceOf = (id: string, created: number | undefined, now: number): number => {
    if (!firstSeen.has(id)) firstSeen.set(id, created ?? now)
    return firstSeen.get(id) ?? now
  }

  const record = (entry: MaintEntry) => {
    try {
      appendEntry(deps.ledgerDir, entry)
    } catch (error) {
      warnOnce("ledger", `[apex.maintenance] ledger write failed: ${message(error)}`)
    }
  }

  const perform = async (sessionID: string, rung: Rung, target?: string, request?: NudgeRequest): Promise<void> => {
    if (rung === 1) return request ? deps.nudge(sessionID, request) : deps.nudge(sessionID)
    if (rung === 2) {
      // `interrupted: false` means nothing was running: not an action, so the ladder does not advance.
      if (!(await deps.interrupt(sessionID))) throw new Error("nothing was running to interrupt")
      return
    }
    if (rung === 3) {
      if (!target) throw new Error("no job to cancel")
      await deps.server(`/api/experimental/job/${encodeURIComponent(target)}/cancel?quiet=true`, "POST")
      if (deps.quietCancel === false) warnOnce("quiet-cancel", "[apex.maintenance] this OpenCode cannot cancel a job quietly (needs 2.6.4): the session also gets OpenCode's cancellation notice")
      return
    }
    throw new Error(`rung ${rung} is not a ladder action`)
  }

  const reportTo = (sessionID: string, rootID: string, agent: string, signal: string, rung: Rung, reason: string, now: number, extra: { sinceMs?: number; target?: string } = {}) => {
    deps.alert({ at: now, sessionID, rootID, agent, signal, rung, reason, ...(extra.sinceMs !== undefined ? { sinceMs: extra.sinceMs } : {}), ...(extra.target !== undefined ? { target: extra.target } : {}) })
    deps.log("warn", `[apex.maintenance] ${signal} on ${sessionID}: ${reason}`)
  }

  // Names a child in an orchestrator note: the plan step it belongs to, when the plan says.
  const describe = (d: Detection) => (childID: string) => deps.describeChild?.(d.sessionID, d.rootID, childID)

  const handle = async (d: Detection, now: number) => {
    const key = [d.sessionID, d.signal, d.rung, d.target ?? "", d.wouldAct, d.act].join("|")
    const at = reported.get(key)
    if (at !== undefined && now - at < DEDUPE_MS) return
    reported.set(key, now)
    let result = resultOf(d, o.mode, gateClosedNow)
    if (d.act) {
      try {
        if (d.rung === 6) reportTo(d.sessionID, d.rootID, d.agent, d.signal, 6, d.reason, now, { sinceMs: d.sinceMs, ...(d.target !== undefined ? { target: d.target } : {}) })
        else {
          await perform(d.sessionID, d.rung, d.target, d.rung === 1 && d.note && d.note !== "default" ? noteTextOf(d, describe(d)) : undefined)
          deps.log("info", `[apex.maintenance] ${RUNG_ACTION[d.rung]} on ${d.sessionID} (${d.signal}): ${d.reason}`)
        }
        result = "ok"
      } catch (error) {
        result = `error: ${message(error)}`
      }
    }
    record(entryOf(d, o.mode, result, now))
  }

  /**
   * The facts the swarm rules read that no event carries, from the session list and the running jobs: whose child is
   * whose, what each session still owns, whether OpenCode holds a child's report, and which sessions are not ours to touch.
   * A parent that is not in the list (the list holds the newest 200 sessions) freezes its children: unknown is never flagged.
   */
  const swarmFacts = (evidence: SessionEvidence[], info: Map<string, SessionRow>, jobs: RunningJob[]) => {
    const work = new Map<string, number>()
    const bump = (id: string) => work.set(id, (work.get(id) ?? 0) + 1)
    const lineage = (id: string): string[] => {
      const out = [id]
      for (let hops = 0; hops < 32; hops++) {
        const parent = info.get(out[out.length - 1]!)?.parentID
        if (!parent || out.includes(parent)) break
        out.push(parent)
      }
      return out
    }
    // Running jobs: a shell, Code Mode script or media job counts for its owner and every ancestor; a subagent job is
    // the owner waiting for its child, and the child's report is held while it runs.
    const held = new Set<string>()
    for (const job of jobs) {
      for (const id of lineage(job.sessionID)) bump(id)
      if (job.childSessionID) held.add(job.childSessionID)
    }
    // A busy descendant is work its ancestors wait for.
    for (const row of info.values()) if (row.busy) for (const id of lineage(row.id).slice(1)) bump(id)
    const kids = new Map<string, string[]>()
    for (const row of info.values()) if (row.parentID) kids.set(row.parentID, [...(kids.get(row.parentID) ?? []), row.id])
    for (const s of evidence) {
      const row = info.get(s.sessionID)
      if (!row) continue
      const parent = row.parentID ? info.get(row.parentID) : undefined
      if (row.parentID) s.parentID = row.parentID
      if (row.helper) s.excluded = true
      s.frozen = row.archived === true || row.reverted === true || (row.parentID !== undefined && (!parent || parent.archived === true || parent.reverted === true))
      s.ownWork = work.get(s.sessionID) ?? 0
      // Held means idle with its subagent job still running (busy: the job runs for the whole turn, that is normal).
      s.reportHeld = held.has(s.sessionID) && !s.marked
      const list = kids.get(s.sessionID)
      if (list) s.children = list
    }
  }

  /**
   * The gate rungs 1-3 pass in unattended. "earned": the shadow ledger (2.4.6). "open": acts at once; the watcher's own
   * actions the person answered right away (stop, revert, new prompt) are written as automatic false-positive reviews,
   * and when they reach the threshold inside the window the gate closes by itself: a "gate" row, one log line and one
   * alert, and from then on unattended rungs 1-3 wait for the person (supervised) until `maint.gate` reopens it.
   */
  const judgeGate = (entries: MaintEntry[], byID: Map<string, SessionEvidence>, now: number): ShadowGate => {
    if (o.gate !== "open") {
      gateClosedNow = false
      return shadowGate(entries, o)
    }
    for (const { row, why } of detectFalsePositives(entries, byID, now)) {
      const review: MaintEntry = {
        at: now,
        sessionID: row.sessionID,
        rootID: row.rootID,
        agent: row.agent,
        signal: row.signal,
        rung: row.rung,
        action: row.action,
        mode: REVIEW_MODE,
        wouldAct: false,
        result: FALSE_POSITIVE,
        reviewOf: row.at,
        by: "auto",
        ...(row.target !== undefined ? { target: row.target } : {}),
      }
      record(review)
      entries.push(review)
      deps.log("info", `[apex.maintenance] false positive on ${row.sessionID} (${row.signal}, ${RUNG_ACTION[row.rung as Rung]}): ${why}`)
    }
    const gate = openGate(entries, o, now)
    const closedInLedger = [...entries].reverse().find((e) => e.mode === GATE_MODE)?.result === GATE_CLOSED
    if (!gate.open && !closedInLedger) {
      const reason = `the unattended gate closed itself: ${gate.falsePositives} false positives in ${o.gateWindowHours} h; rungs 1-3 wait for you from now on (reopen with maint.gate)`
      const row: MaintEntry = { at: now, sessionID: "gate", rootID: "gate", agent: "", signal: GATE_SIGNAL, rung: 6, action: RUNG_ACTION[6], mode: GATE_MODE, wouldAct: false, result: GATE_CLOSED }
      record(row)
      entries.push(row)
      reportTo("gate", "gate", "", GATE_SIGNAL, 6, reason, now)
    }
    gateClosedNow = !gate.open
    return gate
  }

  const backfill = async () => {
    const now = deps.now()
    const rows = await deps.listSessions()
    owned = new Set(rows.map((r) => r.id))
    const recent = rows.filter((r) => r.busy || (r.updated !== undefined && now - r.updated < WINDOW_MS)).slice(0, BACKFILL_SESSIONS)
    for (const row of recent) {
      const log = await safe<unknown>(() => deps.server(`/api/experimental/session/${encodeURIComponent(row.id)}/log`, "GET"), undefined)
      for (const item of listOf(log)) {
        const rec = item as { type?: unknown; created?: unknown; data?: unknown }
        const at = num(rec.created)
        if (at === undefined || at < now - WINDOW_MS) continue
        const event = toStuckEvent(rec.type, rec.data, at)
        if (event) remember(event)
      }
      // OpenCode 2.6 keeps no durable session events (the log answers with its sync mark only), so after a reload the
      // past comes from the session list: the last run, when it ended. A run still going is left unknown on purpose: what
      // it is doing (a long tool, a stream) cannot be told from here, and unknown is never flagged.
      const run = row.lastRun
      if (!run || run.end < now - WINDOW_MS) continue
      if (events.some((e) => e.sessionID === row.id && e.type.startsWith("session.execution."))) continue
      remember({ type: "session.execution.started", at: run.start, sessionID: row.id })
      remember({
        type: `session.execution.${run.outcome}`,
        at: run.end,
        sessionID: row.id,
        // Who interrupted is not kept: taken as the person's, which is never touched.
        ...(run.outcome === "interrupted" ? { reason: "user" } : {}),
      })
    }
  }

  const tick = async () => {
    if (stopped || ticking) return
    // The switch and the mode are read on each pass: with the switch off, or the mode off, the pass does nothing.
    const live = deps.live?.()
    if (live) {
      if (!live.enabled || live.options.mode === "off") return
      o = live.options
    }
    ticking = true
    try {
      const now = deps.now()
      prune(now)
      for (const key of [...reported.keys()]) if (now - (reported.get(key) ?? 0) >= DEDUPE_MS) reported.delete(key)
      const rows = await deps.listSessions()
      owned = new Set(rows.map((r) => r.id))
      if (heldEvents.length > 0) {
        const held = heldEvents
        heldEvents = []
        for (const item of held) {
          const raw = (item.raw ?? {}) as { type?: unknown; data?: unknown }
          const id = str((raw.data as { sessionID?: unknown } | undefined)?.sessionID)
          if (!id || !owned.has(id)) continue
          const event = toStuckEvent(raw.type, raw.data, item.at)
          if (event) remember(event)
        }
      }
      const info = new Map(rows.map((r) => [r.id, r] as const))
      const marks: Record<string, boolean> = {}
      for (const r of rows) if (r.busy) marks[r.id] = true
      // Pending permissions and forms come from the API for busy sessions: the snapshot is the truth, the events are not.
      const pending = new Map<string, PendingHuman[]>()
      const present = new Set<string>()
      for (const id of Object.keys(marks)) {
        const items: PendingHuman[] = []
        for (const p of await safe(() => deps.permissionsOf(id), [])) items.push({ kind: "permission", id: p.id, since: sinceOf(p.id, p.created, now) })
        for (const f of await safe(() => deps.formsOf(id), [])) items.push({ kind: "form", id: f.id, since: sinceOf(f.id, undefined, now) })
        for (const item of items) present.add(item.id)
        pending.set(id, items)
      }
      for (const id of [...firstSeen.keys()]) if (!present.has(id)) firstSeen.delete(id)
      // The server's running jobs belong to every project: only those of this directory's sessions count.
      const jobs = jobsOf(await safe<unknown>(() => deps.server("/api/experimental/job?status=running", "GET"), undefined), now).filter((job) => info.has(job.sessionID))

      const entries = readEntries(deps.ledgerDir)
      // Interruptions apex itself caused (rung 2; rung 3 interrupts the child its job runs): not the person's.
      const own = entries.filter((e) => e.wouldAct && e.result === "ok" && (e.rung === 2 || e.rung === 3)).map((e) => ({ sessionID: e.rung === 3 && e.target ? e.target : e.sessionID, at: e.at }))
      const parents: Record<string, string> = {}
      for (const r of rows) if (r.parentID) parents[r.id] = r.parentID
      const evidence = foldSessions(events, marks, { own, parents })
      const byID = new Map(evidence.map((s) => [s.sessionID, s] as const))
      for (const s of evidence) {
        s.rootID = rootOf(s.sessionID, info)
        s.agent = info.get(s.sessionID)?.agent || s.agent
        s.pending = pending.get(s.sessionID) ?? []
        // The session API is the authority on "busy": a start with no terminal, in a session it calls idle, is not a running turn.
        if (!s.marked) s.busySince = undefined
      }
      const jobMap = new Map<string, string[]>()
      for (const job of jobs) {
        let parent = byID.get(job.sessionID)
        if (!parent) {
          parent = bareEvidence(job.sessionID, rootOf(job.sessionID, info), info.get(job.sessionID)?.agent ?? "")
          evidence.push(parent)
          byID.set(parent.sessionID, parent)
        }
        const child = job.childSessionID
        const lastChild = child ? byID.get(child)?.lastActivityAt : undefined
        parent.childJobs.push({
          jobID: job.id,
          ...(child ? { childSessionID: child } : {}),
          startedAt: job.startedAt,
          ...(lastChild !== undefined ? { lastChildActivityAt: lastChild } : {}),
        })
        jobMap.set(job.sessionID, [...(jobMap.get(job.sessionID) ?? []), job.id])
      }
      swarmFacts(evidence, info, jobs)

      const gate = judgeGate(entries, byID, now)
      let detections = detect({ sessions: evidence, actions: entries, gate }, o, now)
      if (await confirmReports(detections, byID)) detections = detect({ sessions: evidence, actions: entries, gate }, o, now)
      last = { at: now, detections, evidence: byID, jobs: jobMap, gate }
      for (const d of detections) await handle(d, now)
    } catch (error) {
      warnOnce("tick", `[apex.maintenance] check failed: ${message(error)}`)
    } finally {
      ticking = false
    }
  }

  /** Children looked up lately (`childID|start of its run`), by confirmReports. */
  const looked = new Map<string, { at: number; unknown: boolean }>()
  /**
   * "No report" rests on an event that was not seen, and the event stream may drop events (OpenCode groups/event.ts:
   * "events during disconnection are missed"). So before a child is called unreported, or its report unread, the parent's own
   * history and inbox are read (only then, once per parent). What they show wins; when they cannot answer, the child is
   * left alone for this pass. Returns true when the evidence changed.
   */
  const confirmReports = async (detections: readonly Detection[], byID: ReadonlyMap<string, SessionEvidence>): Promise<boolean> => {
    const byParent = new Map<string, Set<string>>()
    const add = (childID: string, parentID: string | undefined) => {
      if (childID && parentID) byParent.set(parentID, (byParent.get(parentID) ?? new Set()).add(childID))
    }
    for (const d of detections) {
      if (d.signal === "idle-no-report") add(d.sessionID, byID.get(d.sessionID)?.parentID)
      else if (d.signal === "orphaned-children") for (const childID of (d.target ?? "").split(",")) add(childID, d.sessionID)
    }
    let changed = false
    const now = deps.now()
    for (const [key, look] of looked) if (now - look.at >= CONFIRM_AGAIN_MS) looked.delete(key)
    const lookKey = (childID: string) => `${childID}|${byID.get(childID)?.lastStartedAt ?? 0}`
    for (const [parentID, children] of byParent) {
      // Asked a short while ago for the same run: the answer stands, the parent's history is not read on every pass.
      for (const childID of [...children]) {
        const look = looked.get(lookKey(childID))
        const child = byID.get(childID)
        if (!look || !child) continue
        children.delete(childID)
        if (look.unknown) {
          child.frozen = true
          changed = true
        }
      }
      if (children.size === 0) continue
      const id = encodeURIComponent(parentID)
      const history = rowsIn(await safe<unknown>(() => deps.server(`/api/session/${id}/message?limit=${CONFIRM_MESSAGES}&order=desc`, "GET"), undefined))
      const inbox = rowsIn(await safe<unknown>(() => deps.server(`/api/session/${id}/inbox`, "GET"), undefined))
      // The page may not reach back to the child's run: a report older than its last row is not "missing".
      const oldest = history && history.length >= CONFIRM_MESSAGES ? Math.min(...history.map((m) => createdOf(m) ?? 0)) : 0
      for (const childID of children) {
        const child = byID.get(childID)
        if (!child) continue
        const since = child.lastStartedAt ?? 0
        const read = history?.find((m) => reportOf(m) === childID && (createdOf(m) ?? 0) >= since)
        const queued = inbox?.find((m) => reportOf(m) === childID && (createdOf(m) ?? 0) >= since)
        const found = read ?? queued
        if (found) {
          const at = createdOf(found) ?? since
          const inboxID = str(found.id) ?? `${childID}:${at}`
          // Kept as the events that were missed, so the next pass needs no second look.
          remember({ type: "session.inbox.enqueued", at, sessionID: parentID, id: inboxID, itemType: "synthetic", source: "subagent", childID })
          if (read) remember({ type: "session.inbox.delivered", at, sessionID: parentID, id: inboxID })
          if ((child.reportedAt ?? 0) < at) {
            child.reportedAt = at
            changed = true
          }
          if (read) {
            for (const report of byID.get(parentID)?.reports ?? []) {
              if (report.childID !== childID || report.deliveredAt !== undefined) continue
              report.deliveredAt = at
              changed = true
            }
          }
        } else {
          const unknown = history === undefined || inbox === undefined || oldest > since
          looked.set(lookKey(childID), { at: now, unknown })
          if (unknown) {
            child.frozen = true
            changed = true
          }
        }
      }
    }
    return changed
  }

  const act = async ({ sessionID, action }: MaintActInput): Promise<Record<string, unknown>> => {
    const snap = last
    if (!snap) return { error: "the watcher has not checked yet", code: "not-ready" }
    const ev = snap.evidence.get(sessionID)
    if (!ev) return { error: "the watcher does not see this session", code: "unknown-session" }
    const signal = snap.detections.find((d) => d.sessionID === sessionID)?.signal
    if (!signal) return { error: "nothing is stuck on this session now", code: "not-detected" }
    const rung = ACTION_RUNG[action]
    if (rung === undefined) return { error: `unknown action ${action}`, code: "invalid-input" }
    const now = deps.now()
    if (rung <= 3) {
      // The same limits as the rules: executed ladder rows of this session, per hour and per cooldown.
      const ladder = readEntries(deps.ledgerDir).filter(
        (e) => e.sessionID === sessionID && e.wouldAct && e.rung <= 3 && (e.result === "ok" || e.result === "shadow"),
      )
      if (ladder.filter((e) => now - e.at < HOUR).length >= o.maxActionsPerHour)
        return { error: `rate limit: ${o.maxActionsPerHour} ladder actions per hour on this session`, code: "rate-limited" }
      if (ladder.some((e) => now - e.at < o.cooldownMin * MIN)) return { error: "cooldown after the last ladder action", code: "cooldown" }
    }
    const target = rung === 3 ? snap.jobs.get(sessionID)?.[0] : undefined
    if (rung === 3 && !target) return { error: "no running child job on this session", code: "no-target" }
    const base: MaintEntry = {
      at: now,
      sessionID,
      rootID: ev.rootID,
      agent: ev.agent,
      signal,
      rung,
      action: RUNG_ACTION[rung],
      mode: "manual",
      wouldAct: true,
      result: "ok",
      ...(target !== undefined ? { target } : {}),
    }
    if (rung === 6) {
      reportTo(sessionID, ev.rootID, ev.agent, signal, 6, "reported by the person (maint.act)", now, target !== undefined ? { target } : {})
      record(base)
      return { status: "ok", action, rung, signal }
    }
    try {
      await perform(sessionID, rung, target)
    } catch (error) {
      record({ ...base, result: `error: ${message(error)}` })
      return { error: message(error), code: "action-failed" }
    }
    deps.log("info", `[apex.maintenance] ${RUNG_ACTION[rung]} on ${sessionID} by the person (maint.act)`)
    record(base)
    return { status: "ok", action, rung, signal, ...(target !== undefined ? { target } : {}) }
  }

  const provider: MaintProvider = {
    stuck: () => ({
      mode: o.mode,
      at: last?.at ?? null,
      gate: last?.gate ?? null,
      sessions: (last?.detections ?? []).map((d) => ({
        sessionID: d.sessionID,
        rootID: d.rootID,
        agent: d.agent,
        signal: d.signal,
        sinceMs: d.sinceMs,
        rung: d.rung,
        next: d.next,
        auto: d.act,
        wouldAct: d.wouldAct,
        reason: d.reason,
        ...(d.target !== undefined ? { target: d.target } : {}),
      })),
    }),
    act: (input) => act(input),
    history: (days) => historyFrom(deps.ledgerDir, days, deps.now(), o),
  }

  return {
    provider,
    ingest(raw: unknown) {
      if (stopped) return
      const r = (raw ?? {}) as { type?: unknown; data?: unknown }
      // Events of other directories' sessions (the bus is server-wide) and events without a session are not evidence here.
      // A session not listed yet may be this directory's newest: held until the next tick decides.
      const sessionID = str((r.data as { sessionID?: unknown } | undefined)?.sessionID)
      if (!sessionID) return
      if (!owned.has(sessionID)) {
        if (heldEvents.length >= HELD_MAX) heldEvents.shift()
        heldEvents.push({ raw, at: deps.now() })
        return
      }
      const event = toStuckEvent(r.type, r.data, deps.now())
      if (event) remember(event)
    },
    async start() {
      if (started || stopped) return
      started = true
      deps.log("info", `[apex.maintenance] ${o.mode} mode: stuck-agent watcher started`)
      try {
        await backfill()
      } catch (error) {
        warnOnce("backfill", `[apex.maintenance] session log backfill failed, live events only: ${message(error)}`)
      }
      await tick()
      if (!stopped) cancelTimer = deps.schedule(() => void tick(), TICK_MS)
    },
    tick,
    stop() {
      stopped = true
      cancelTimer?.()
      cancelTimer = undefined
    },
  }
}

const OWNER = Symbol.for("apex.maintenance.owner.v2")

/** The running watcher of each directory, keyed by the plugin's directory. */
type OwnerMap = Map<string, Watcher>

function ownersOf(): OwnerMap {
  const bag = globalThis as unknown as Record<symbol, OwnerMap | undefined>
  bag[OWNER] ??= new Map()
  return bag[OWNER]!
}

/**
 * Makes `watcher` the running watcher of directory `key` (one per directory). A previous watcher of the same key
 * stops first; watchers of other directories keep running. Returns the release function: it stops the watcher only
 * while it is still the one of its key.
 */
export function engage(watcher: Watcher, key = ""): () => void {
  const owners = ownersOf()
  owners.get(key)?.stop()
  owners.set(key, watcher)
  setMaintProvider(watcher.provider, key)
  return () => {
    if (owners.get(key) !== watcher) return
    watcher.stop()
    owners.delete(key)
    setMaintProvider(undefined, key)
  }
}

/** Stops the watcher of directory `key`, if any, and clears its maintenance provider. Other directories are untouched. */
export function releaseMaintenance(key = ""): void {
  const owners = ownersOf()
  owners.get(key)?.stop()
  owners.delete(key)
  setMaintProvider(undefined, key)
}

/** The OpenCode HTTP API: Basic auth with the server password, as mcp/apex-events.ts does. */
async function serverCall(directory: string, path: string, method: "GET" | "POST"): Promise<unknown> {
  const endpoint = resolveServerEndpoint({ directory })
  if (!endpoint.baseUrl) throw new Error("OpenCode server URL unknown")
  const password = readServerPassword(endpoint.auth.password)
  const headers: Record<string, string> = password
    ? { authorization: `Basic ${Buffer.from(`${SERVER_USERNAME}:${password}`).toString("base64")}` }
    : {}
  const response = await fetch(`${endpoint.baseUrl}${path}`, { method, headers, signal: AbortSignal.timeout(SERVER_TIMEOUT_MS) })
  if (!response.ok) throw new Error(`HTTP ${response.status} on ${path}`)
  const text = await response.text()
  if (text.length === 0) return undefined
  // The session log is a finite event stream, one JSON object per `data:` line; everything else is one JSON value.
  if (!(response.headers.get("content-type") ?? "").includes("text/event-stream")) return JSON.parse(text)
  return text.split("\n").filter((line) => line.startsWith("data:")).map((line) => JSON.parse(line.slice(5)))
}

function liveDeps(ctx: Plugin.Context, options: StuckOptions, live: () => { enabled: boolean; options: StuckOptions }): WatcherDeps {
  const directory = ctx.location.directory
  return {
    options,
    live,
    now: () => Date.now(),
    // The server lists every project's sessions: this directory's sessions only (sub-sessions included, for the roots).
    listSessions: async () => rowsOf(await Effect.runPromise(ctx.session.list({ limit: 200, order: "desc", directory } as never) as never), directory),
    permissionsOf: async (sessionID) => listOf(await Effect.runPromise(ctx.permission.list({ sessionID } as never) as never)) as Array<{ id: string; created?: number }>,
    formsOf: async (sessionID) => listOf(await Effect.runPromise(ctx.session.form.list({ sessionID } as never) as never)) as Array<{ id: string }>,
    server: (path, method) => serverCall(directory, path, method),
    quietCancel: jobCancelIsQuiet(ctx.app?.version),
    nudge: async (sessionID, request) => {
      const text = await noteFor(ctx, sessionID, request?.text ?? NUDGE_TEXT)
      await Effect.runPromise(ctx.session.synthetic({ sessionID, text, resume: request?.wake === true } as never) as never)
    },
    describeChild: (_orchestratorID, rootID, childID) => {
      try {
        const step = planFromRecord(readRecord(rootID))?.steps.find((candidate) => candidate.childSessionID === childID)
        return step ? `step ${step.id} "${step.title.replace(/\s+/g, " ").slice(0, 80)}"` : undefined
      } catch {
        return undefined
      }
    },
    interrupt: async (sessionID) => {
      const out = await Effect.runPromise(ctx.session.interrupt({ sessionID, resume: true } as never) as never)
      return (out as { interrupted?: unknown } | undefined)?.interrupted !== false
    },
    ledgerDir: maintStateDir(),
    schedule: (run, ms) => {
      const handle = setInterval(run, ms)
      ;(handle as { unref?: () => void }).unref?.()
      return () => clearInterval(handle)
    },
    log: (level, text) => pluginLog(level, text),
    alert: (payload) => {
      void busEmit("maint.alert", payload, "maintenance")
      publishMaintAlert(payload, directory)
    },
  }
}

/**
 * Registers the stuck watcher of one plugin instance, keyed by its directory. `enabled` is that instance's workbench
 * switch (its loaded config). One watcher per directory (engage): an instance with the switch off, or with mode off,
 * releases the watcher of its own directory and starts nothing, so with the switch off no watcher, no ledger and no
 * alerts for that project. Other directories keep their watchers (WORKBENCH D7, core/workbench-gate.ts).
 * `maintenance.stuck.standalone` true runs it without the switch: only the mode decides.
 */
export function registerMaintenance(ctx: Plugin.Context, config: ApexConfig["maintenance"], enabled: () => boolean = () => false): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    // Same key as ui.ts uses for this instance (ctx.location?.directory ?? process.cwd()).
    const directory = ctx?.location?.directory ?? process.cwd()
    // `standalone` (default false, as in 2.4.6): the mode alone decides, without `workbench.enabled`.
    const runs = () => enabled() || resolveOptions(config.stuck).standalone
    if (!runs()) {
      releaseMaintenance(directory)
      return
    }
    const options = resolveOptions(config.stuck)
    if (options.mode === "off") {
      releaseMaintenance(directory)
      return
    }
    const watcher = createWatcher(liveDeps(ctx, options, () => ({ enabled: runs(), options: resolveOptions(config.stuck) })))
    const release = engage(watcher, directory)
    yield* ctx.event.subscribe().pipe(
      Stream.tap((event) => Effect.sync(() => watcher.ingest(event))),
      Stream.runDrain,
      Effect.forkScoped,
    )
    yield* Effect.addFinalizer(() => Effect.sync(release))
    void watcher.start()
  })
}
