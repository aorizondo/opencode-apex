/**
 * Stuck-agent rules (docs/design/WORKBENCH.md §2 "Stuck rules and remediation ladder", D7).
 *
 * Pure: no I/O and no clock (`now` is a parameter). The watcher (maintenance.ts, W0) builds the evidence
 * from plugin events and the session API, reads the ledger, and performs the action that `act` names.
 *
 * Ladder: 1 nudge · 2 interrupt (resume) · 3 job.cancel (quiet) · 4 MCP reconnect · 5 fork/compact · 6 report.
 * Unattended: rungs 1–3 run only while the shadow ledger passes `shadowGate`; 6 is reported; 4 and 5 always wait.
 *
 * Ledger rows count as done when `wouldAct` is set and `result` is "ok" (executed) or "shadow" (simulated).
 * "pending" (waiting for the person) and errors do not advance the ladder.
 */

const MIN = 60_000
const HOUR = 60 * MIN

export const SIGNALS = [
  "busy-silent",
  "job-silent",
  "pending-human",
  "drain-loop",
  "mcp-retry",
  "busy-after-terminal",
] as const
export type Signal = (typeof SIGNALS)[number]

export const MODES = ["off", "shadow", "supervised", "unattended"] as const
export type Mode = (typeof MODES)[number]

export type Rung = 1 | 2 | 3 | 4 | 5 | 6
export const RUNG_ACTION: Record<Rung, string> = {
  1: "nudge",
  2: "interrupt",
  3: "job-cancel",
  4: "mcp-reconnect",
  5: "fork-compact",
  6: "report",
}
export const RUNG_NEXT: Record<Rung, string> = {
  1: "nudge: session.prompt, resume:false",
  2: "interrupt: session.interrupt, resume:true",
  3: "job.cancel, quiet",
  4: "MCP reconnect: the person approves",
  5: "fork or compact: the person only",
  6: "report to the person",
}

/** `maintenance.stuck.*` (WORKBENCH.md §3 W0). `cooldownMin` is not a config key: it is the code default. */
export interface StuckOptions {
  mode: Mode
  busyWarnMin: number
  busyActMin: number
  jobSilentMin: number
  pendingMin: number
  drainMax: number
  drainWindowMin: number
  mcpRetrySec: number
  maxActionsPerHour: number
  cooldownMin: number
  /** unattended: shadow detections needed before rungs 1-3 may act (`shadowGate`). */
  unattendedMinDetections: number
  /** unattended: false positives allowed per `unattendedMinDetections` detections. */
  unattendedMaxFalsePositives: number
}

export const DEFAULT_STUCK_OPTIONS: StuckOptions = {
  mode: "shadow",
  busyWarnMin: 10,
  busyActMin: 20,
  jobSilentMin: 30,
  pendingMin: 5,
  drainMax: 3,
  drainWindowMin: 30,
  mcpRetrySec: 60,
  maxActionsPerHour: 2,
  cooldownMin: 10,
  unattendedMinDetections: 50,
  unattendedMaxFalsePositives: 1,
}

/** unattended rung 3 (job.cancel quiet) waits this long in silence, whatever `jobSilentMin` says (WORKBENCH §2). */
export const UNATTENDED_CANCEL_SILENT_MIN = 30

/** Review verdicts: the person's judgement of one shadow detection (ledger rows with mode `review`). */
export const TRUE_POSITIVE = "true-positive"
export const FALSE_POSITIVE = "false-positive"
export const REVIEW_VERDICTS = [TRUE_POSITIVE, FALSE_POSITIVE] as const
export const REVIEW_MODE = "review"

/** A ledger row as the gate reads it. A review row has `mode` "review", `reviewOf` = the detection's `at`, and copies the detection's signal, rung and target. */
export interface GateRow {
  mode: string
  result: string
  sessionID: string
  at: number
  signal: string
  rung: number
  wouldAct: boolean
  target?: string
  reviewOf?: number
}

/** Identity of one shadow detection: one tick can record several, so `at` alone is not enough. */
export function detectionKey(sessionID: string, at: number, signal: string, rung: number, target?: string): string {
  return [sessionID, at, signal, rung, target ?? ""].join("|")
}

/** The shadow ledger's evidence for unattended rungs 1-3. Only reviewed detections count. */
export interface ShadowGate {
  /** Distinct shadow detections in the ledger, reviewed or not. */
  detections: number
  /** Shadow detections with a review. A later review of the same detection replaces the earlier one. */
  reviewed: number
  /** Reviewed detections whose latest verdict is false-positive. */
  falsePositives: number
  /** True when `reviewed >= minReviewed` and `falsePositives * minReviewed <= maxFalsePositives * reviewed`. */
  open: boolean
}

export type GateOptions = Partial<Pick<StuckOptions, "unattendedMinDetections" | "unattendedMaxFalsePositives">>

/**
 * Gate for unattended rungs 1-3. Unreviewed detections do not count, so with no review the gate is closed.
 * Pure: the caller passes the ledger rows in file order (a later review replaces an earlier one).
 */
export function shadowGate(rows: ReadonlyArray<GateRow>, opts: GateOptions = {}): ShadowGate {
  const minReviewed = opts.unattendedMinDetections ?? DEFAULT_STUCK_OPTIONS.unattendedMinDetections
  const maxFalsePositives = opts.unattendedMaxFalsePositives ?? DEFAULT_STUCK_OPTIONS.unattendedMaxFalsePositives
  // Only the detections rungs 1-3 would have acted on count: rungs 4-6, suppressed rows and reports do not open the gate.
  const verdicts = new Map<string, string>()
  for (const r of rows)
    if (r.mode === REVIEW_MODE && r.reviewOf !== undefined) verdicts.set(detectionKey(r.sessionID, r.reviewOf, r.signal, r.rung, r.target), r.result)
  const detected = new Set<string>()
  for (const r of rows)
    if (r.mode === "shadow" && r.wouldAct && r.rung <= 3) detected.add(detectionKey(r.sessionID, r.at, r.signal, r.rung, r.target))
  let reviewed = 0
  let falsePositives = 0
  for (const key of detected) {
    const verdict = verdicts.get(key)
    if (verdict === undefined) continue
    reviewed++
    if (verdict === FALSE_POSITIVE) falsePositives++
  }
  const open = reviewed >= minReviewed && falsePositives * minReviewed <= maxFalsePositives * reviewed
  return { detections: detected.size, reviewed, falsePositives, open }
}

/** Missing keys take the defaults. An unknown mode is read as "shadow": it logs and never acts. */
export function resolveOptions(opts: Partial<StuckOptions> = {}): StuckOptions {
  const merged = { ...DEFAULT_STUCK_OPTIONS, ...opts }
  if (!(MODES as readonly string[]).includes(merged.mode)) return { ...merged, mode: "shadow" }
  return merged
}

export type Terminal = {
  type: "succeeded" | "failed" | "interrupted"
  at: number
  /** Interruption reason: "user", "shutdown", "superseded" or "inactivity" (OpenCode 2.6.6). */
  reason?: string
}

/** A permission, form or question waiting for the person. */
export interface PendingHuman {
  kind: "permission" | "form" | "question"
  id: string
  since: number
}

export interface RunningTool {
  callID: string
  tool: string
  startedAt: number
  /** Unknown timeouts are treated as "within timeout" (never acted on). OpenCode 2.6.6 events carry none. */
  timeoutMs?: number
}

export interface ChildJob {
  jobID: string
  childSessionID?: string
  startedAt: number
  /** Last message or event of the child session. */
  lastChildActivityAt?: number
}

export interface McpFailure {
  server: string
  /** First failure of the current failing span (reset when the server connects). */
  failingSince: number
}

/** What apex can observe about one session at one moment. Built by `foldSessions` or by the watcher. */
export interface SessionEvidence {
  sessionID: string
  rootID: string
  agent: string
  /** Session still marked busy by the session API or by apex (`session.get` time.busy, or `session.active`). */
  marked: boolean
  /** Start of the execution the events show as running (no terminal after it). Undefined when idle. */
  busySince?: number
  /** Last `session.execution.started`, whether or not a terminal followed. */
  lastStartedAt?: number
  /** Last step, text, reasoning or tool event. */
  lastActivityAt?: number
  lastTerminal?: Terminal
  pending: PendingHuman[]
  runningTools: RunningTool[]
  childJobs: ChildJob[]
  /** Timestamps of `session.execution.failed`. The watcher keeps at least the drain window. */
  drainFailures: number[]
  /** Failing MCP servers the session depends on. */
  mcp: McpFailure[]
}

/** One ledger row, read as-is. `result` "ok" or "shadow" with `wouldAct` counts as done. */
export interface ActionRecord {
  sessionID: string
  signal: string
  rung: number
  at: number
  wouldAct: boolean
  result: string
  target?: string
}

export interface Snapshot {
  sessions: SessionEvidence[]
  actions: ActionRecord[]
  /** Required for unattended rungs 1-3: without it the gate is closed. */
  gate?: ShadowGate
}

export interface Detection {
  sessionID: string
  rootID: string
  agent: string
  signal: Signal
  /** How long the condition has held (ms). */
  sinceMs: number
  rung: Rung
  next: string
  /** Job id, pending request id or MCP server name, when the rung targets one. */
  target?: string
  /** The rule and the ladder allow this rung now (rate limit, cooldown and idempotence checked). */
  wouldAct: boolean
  /** The watcher should perform the rung now, given `mode`. Always false in shadow. */
  act: boolean
  reason: string
}

interface Hit {
  signal: Signal
  start: number
  rung: Rung
  target?: string
  reason: string
}

const executed = (a: ActionRecord) => a.wouldAct && (a.result === "ok" || a.result === "shadow")

const isDone = (acts: ActionRecord[], signal: Signal, rung: Rung, start: number, target?: string) =>
  acts.some((a) => executed(a) && a.signal === signal && a.rung === rung && a.at >= start && a.target === target)

/** First rung of the ladder not yet done in this episode. Undefined when the ladder is exhausted. */
function pick(acts: ActionRecord[], signal: Signal, start: number, target: string | undefined, ladder: Rung[]) {
  return ladder.find((rung) => !isDone(acts, signal, rung, start, target))
}

function busyHits(s: SessionEvidence, acts: ActionRecord[], o: StuckOptions, now: number): Hit[] {
  if (s.busySince === undefined) return []
  if (s.pending.length > 0) return []
  // Exclusion: a tool inside its own timeout (or with no known timeout) is working, not stuck.
  if (s.runningTools.some((t) => t.timeoutMs === undefined || now - t.startedAt < t.timeoutMs)) return []
  const start = Math.max(s.busySince, s.lastActivityAt ?? 0)
  const silent = now - start
  const ladder: Rung[] = silent >= o.busyActMin * MIN ? [1, 2, 6] : silent >= o.busyWarnMin * MIN ? [6] : []
  const rung = pick(acts, "busy-silent", start, undefined, ladder)
  if (rung === undefined) return []
  return [
    {
      signal: "busy-silent",
      start,
      rung,
      reason: `busy ${Math.floor(silent / MIN)} min with no step, text or tool event`,
    },
  ]
}

function jobHits(
  s: SessionEvidence,
  byID: Map<string, SessionEvidence>,
  acts: ActionRecord[],
  o: StuckOptions,
  now: number,
): Hit[] {
  const out: Hit[] = []
  for (const job of s.childJobs) {
    // Exclusion: a child waiting for the person is not silent-stuck.
    if (job.childSessionID && byID.get(job.childSessionID)?.pending.length) continue
    // Exclusion: a child inside a tool with its own timeout (or with no known timeout) is working, not stuck (as busyHits).
    const child = job.childSessionID ? byID.get(job.childSessionID) : undefined
    if (child?.runningTools.some((t) => t.timeoutMs === undefined || now - t.startedAt < t.timeoutMs)) continue
    const start = job.lastChildActivityAt ?? job.startedAt
    const silent = now - start
    if (silent < o.jobSilentMin * MIN) continue
    const rung = pick(acts, "job-silent", start, job.jobID, [3, 6])
    if (rung === undefined) continue
    out.push({
      signal: "job-silent",
      start,
      rung,
      target: job.jobID,
      reason: `child job silent ${Math.floor(silent / MIN)} min`,
    })
  }
  return out
}

function pendingHits(s: SessionEvidence, acts: ActionRecord[], o: StuckOptions, now: number): Hit[] {
  const out: Hit[] = []
  for (const p of s.pending) {
    const age = now - p.since
    if (age < o.pendingMin * MIN) continue
    if (isDone(acts, "pending-human", 6, p.since, p.id)) continue
    out.push({
      signal: "pending-human",
      start: p.since,
      rung: 6,
      target: p.id,
      reason: `${p.kind} waiting ${Math.floor(age / MIN)} min; notify only, never answered automatically`,
    })
  }
  return out
}

function drainHits(s: SessionEvidence, acts: ActionRecord[], o: StuckOptions, now: number): Hit[] {
  const start = now - o.drainWindowMin * MIN
  const failures = s.drainFailures.filter((t) => t >= start).length
  if (failures < o.drainMax) return []
  if (isDone(acts, "drain-loop", 6, start)) return []
  return [
    {
      signal: "drain-loop",
      start,
      rung: 6,
      reason: `${failures} failed executions in ${o.drainWindowMin} min; interrupt does not fix a drain loop`,
    },
  ]
}

function mcpHits(s: SessionEvidence, o: StuckOptions, now: number): Hit[] {
  return s.mcp
    .filter((m) => now - m.failingSince > o.mcpRetrySec * 1000)
    .map((m) => ({
      signal: "mcp-retry" as const,
      start: m.failingSince,
      rung: 4 as const,
      target: m.server,
      reason: `MCP ${m.server} failing for ${Math.floor((now - m.failingSince) / 1000)} s`,
    }))
}

function terminalHits(s: SessionEvidence, acts: ActionRecord[], o: StuckOptions, now: number): Hit[] {
  const t = s.lastTerminal
  if (!s.marked || !t || t.type === "succeeded") return []
  // A shutdown keeps the busy mark on purpose: the next server start resumes the turn (execution.ts:306-309).
  if (t.reason === "shutdown") return []
  if (s.lastStartedAt !== undefined && s.lastStartedAt > t.at) return []
  if (s.pending.length > 0) return []
  if (now - t.at < o.busyWarnMin * MIN) return []
  if (isDone(acts, "busy-after-terminal", 6, t.at)) return []
  return [
    {
      signal: "busy-after-terminal",
      start: t.at,
      rung: 6,
      reason: `execution ${t.type} but the session is still marked busy`,
    },
  ]
}

/** Decides wouldAct and act for one hit: rate limit, cooldown and the rung policy. */
function decide(s: SessionEvidence, hit: Hit, acts: ActionRecord[], o: StuckOptions, now: number, gateOpen: boolean): Detection {
  const ladder = acts.filter((a) => executed(a) && a.rung <= 3)
  const hourly = ladder.filter((a) => now - a.at < HOUR).length
  let wouldAct = true
  let reason = hit.reason
  if (hit.rung === 4 || hit.rung === 5) {
    wouldAct = false
    reason += "; the person approves this rung"
  } else if (hit.rung <= 3 && hourly >= o.maxActionsPerHour) {
    wouldAct = false
    reason += `; rate limit: ${hourly} ladder actions in the last hour`
  } else if (hit.rung <= 3 && ladder.some((a) => now - a.at < o.cooldownMin * MIN)) {
    wouldAct = false
    reason += "; cooldown after the last ladder action"
  }
  // Unattended: rung 6 is only reported; rungs 1-3 need the shadow gate, and rung 3 also 30 min of silence.
  const unattendedOk =
    hit.rung === 6 ||
    (gateOpen && hit.rung <= 3 && (hit.rung !== 3 || now - hit.start >= UNATTENDED_CANCEL_SILENT_MIN * MIN))
  if (wouldAct && o.mode === "unattended" && hit.rung <= 3 && !gateOpen) reason += "; unattended gate closed (shadow ledger)"
  const act = wouldAct && (o.mode === "unattended" ? unattendedOk : o.mode === "supervised" ? hit.rung === 6 : false)
  return {
    sessionID: s.sessionID,
    rootID: s.rootID,
    agent: s.agent,
    signal: hit.signal,
    sinceMs: now - hit.start,
    rung: hit.rung,
    next: RUNG_NEXT[hit.rung],
    ...(hit.target !== undefined ? { target: hit.target } : {}),
    wouldAct,
    act,
    reason,
  }
}

/**
 * The rules over a snapshot. `off` returns nothing. Output order: session order, then signal order.
 * Rung 5 (fork/compact) is never produced: it is reserved for a person's request.
 */
export function detect(snapshot: Snapshot, opts: Partial<StuckOptions> = {}, now: number): Detection[] {
  const o = resolveOptions(opts)
  if (o.mode === "off") return []
  const byID = new Map(snapshot.sessions.map((s) => [s.sessionID, s] as const))
  const gateOpen = snapshot.gate?.open === true
  const out: Detection[] = []
  for (const s of snapshot.sessions) {
    const acts = snapshot.actions.filter((a) => a.sessionID === s.sessionID)
    const hits = [
      ...busyHits(s, acts, o, now),
      ...jobHits(s, byID, acts, o, now),
      ...pendingHits(s, acts, o, now),
      ...drainHits(s, acts, o, now),
      ...mcpHits(s, o, now),
      ...terminalHits(s, acts, o, now),
    ]
    for (const hit of hits) out.push(decide(s, hit, acts, o, now, gateOpen))
  }
  return out
}

/** Plugin-visible events the fold reads (names as in OpenCode 2.6.6; see the probe in the report). */
export interface StuckEvent {
  type: string
  at: number
  sessionID: string
  /** Tool call id, permission request id, form id. */
  id?: string
  /** Tool call timeout, when the event carries one. */
  timeoutMs?: number
  tool?: string
  /** Terminal events: interruption reason. */
  reason?: string
}

const ACTIVITY_PREFIXES = ["session.step.", "session.text.", "session.reasoning.", "session.tool.input.", "session.tool.progress"]

/**
 * Folds events (any order; sorted by `at` here) into one evidence record per session. `marks` carries the
 * session API's busy mark (`session.get` time.busy, or `session.active`). Pure.
 */
export function foldSessions(events: StuckEvent[], marks: Record<string, boolean> = {}): SessionEvidence[] {
  const byID = new Map<string, SessionEvidence>()
  const get = (sessionID: string): SessionEvidence => {
    let s = byID.get(sessionID)
    if (!s) {
      s = {
        sessionID,
        rootID: sessionID,
        agent: "",
        marked: marks[sessionID] === true,
        pending: [],
        runningTools: [],
        childJobs: [],
        drainFailures: [],
        mcp: [],
      }
      byID.set(sessionID, s)
    }
    return s
  }
  for (const e of [...events].sort((a, b) => a.at - b.at)) {
    const s = get(e.sessionID)
    if (e.type === "session.execution.started") s.lastStartedAt = e.at
    else if (
      e.type === "session.execution.succeeded" ||
      e.type === "session.execution.failed" ||
      e.type === "session.execution.interrupted"
    ) {
      const type = e.type.slice("session.execution.".length) as Terminal["type"]
      s.lastTerminal = { type, at: e.at, ...(e.reason !== undefined ? { reason: e.reason } : {}) }
      if (type === "failed") s.drainFailures.push(e.at)
    } else if (e.type === "session.tool.called") {
      s.runningTools.push({
        callID: e.id ?? "",
        tool: e.tool ?? "",
        startedAt: e.at,
        ...(e.timeoutMs !== undefined ? { timeoutMs: e.timeoutMs } : {}),
      })
      s.lastActivityAt = e.at
    } else if (e.type === "session.tool.success" || e.type === "session.tool.failed" || e.type === "session.tool.durable") {
      s.runningTools = s.runningTools.filter((t) => t.callID !== e.id)
      s.lastActivityAt = e.at
    } else if (e.type === "permission.asked") {
      s.pending.push({ kind: "permission", id: e.id ?? "", since: e.at })
    } else if (e.type === "permission.replied") {
      s.pending = s.pending.filter((p) => !(p.kind === "permission" && p.id === e.id))
    } else if (e.type === "form.created") {
      s.pending.push({ kind: "form", id: e.id ?? "", since: e.at })
    } else if (e.type === "form.replied" || e.type === "form.cancelled") {
      s.pending = s.pending.filter((p) => !(p.kind === "form" && p.id === e.id))
    }
    if (ACTIVITY_PREFIXES.some((prefix) => e.type.startsWith(prefix))) s.lastActivityAt = e.at
  }
  for (const s of byID.values()) {
    const t = s.lastTerminal
    const startedAfter = s.lastStartedAt !== undefined && (t === undefined || s.lastStartedAt > t.at)
    s.busySince = startedAfter ? s.lastStartedAt : undefined
  }
  for (const [sessionID, marked] of Object.entries(marks)) if (marked) get(sessionID)
  return [...byID.values()]
}
