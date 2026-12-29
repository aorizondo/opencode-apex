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
  // Swarm children (sessions with a parent), 2.4.7. Events: OpenCode 2.6.6 session.inbox.*, session.compaction.*.
  "idle-no-report",
  "post-compaction-stall",
  "orphaned-children",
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
  /**
   * Swarm children (sessions with a parent) have their own, shorter thresholds: nobody is looking at them, and one
   * stalled child stalls the whole plan. Every default has its reason in docs/CONFIG.md.
   */
  childBusyWarnMin: number
  childBusyActMin: number
  childJobSilentMin: number
  /** idle-no-report: minutes a child may sit idle, run over, with no report in its parent's inbox. */
  childIdleMin: number
  /** post-compaction-stall: minutes after a compaction with no step, text or tool event. */
  postCompactionMin: number
  /** orphaned-children: minutes the orchestrator may sit idle with a child's report unread or a child stalled. */
  orphanMin: number
  /** Minutes between the child's own note and the next step (replaces `cooldownMin` for children). */
  childEscalateMin: number
  /** A session the person wrote in within this many minutes is never touched. */
  personQuietMin: number
  /** Ladder actions about one child per hour (its own rows, and job-silent rows targeting it). */
  childMaxActionsPerHour: number
  /** Ladder actions about all children together per hour. */
  childMaxActionsPerHourAll: number
  /** earned: the shadow ledger must earn unattended (`shadowGate`). open: acts at once, closes itself on false positives (`openGate`). */
  gate: "earned" | "open"
  gateWindowHours: number
  /** gate "open": false positives inside the window that close the gate. */
  gateCloseAtFalsePositives: number
  /** false: the watcher needs `workbench.enabled` (2.4.6 behaviour). true: the mode alone decides. Read by maintenance.ts only. */
  standalone: boolean
}

export const DEFAULT_STUCK_OPTIONS: StuckOptions = {
  mode: "unattended",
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
  childBusyWarnMin: 5,
  childBusyActMin: 10,
  childJobSilentMin: 15,
  childIdleMin: 4,
  postCompactionMin: 5,
  orphanMin: 10,
  childEscalateMin: 8,
  personQuietMin: 5,
  childMaxActionsPerHour: 2,
  childMaxActionsPerHourAll: 6,
  gate: "open",
  gateWindowHours: 24,
  gateCloseAtFalsePositives: 2,
  standalone: true,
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

/** Gate rows (mode "gate", signal "gate"): `result` "closed" (the watcher closed it) or "open" (the person reopened it, or the first start). */
export const GATE_MODE = "gate"
export const GATE_SIGNAL = "gate"
export const GATE_CLOSED = "closed"
export const GATE_REOPENED = "open"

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
  /** Which gate this is. Unset: "earned". */
  kind?: "earned" | "open"
  /** Gate "open" only: when and why it closed itself, until the person reopens it. */
  closed?: { at: number; falsePositives: number }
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

  // From here on: what the child rules read (2.4.7). All optional: a session without them is a root, as before.
  /** The session's parent (the session API's `parentID`): set for swarm children. */
  parentID?: string
  /** Never a swarm child, though it has a parent: apex helpers, Code Mode workers, automation runs (they finish without a report by design). */
  excluded?: boolean
  /** Archived, reverted, or its parent is gone, archived or reverted: no report is delivered and nothing is sent. */
  frozen?: boolean
  /** Running jobs this session owns (shells, Code Mode, media) or that run in a descendant, and busy descendants. */
  ownWork?: number
  /** The child is idle and OpenCode's own subagent job for it is still running: its report is held until its background work ends (`subagent_join`), or it is settling. */
  reportHeld?: boolean
  /** Sessions whose `parentID` is this one. */
  children?: string[]
  /** Execution spans, newest last (at most RUN_SPANS). `end` unset: running. */
  runs?: Array<{ start: number; end?: number }>
  /** Last `session.compaction.ended`. */
  lastCompactionEndedAt?: number
  /** Start of a compaction that has neither ended nor failed. */
  compactionRunningSince?: number
  /** `at` of the last `session.retry.scheduled`: the time of the next attempt. A backoff in progress while it is in the future. */
  retryUntil?: number
  /** Last retry scheduled (not an activity for the root rules: they must stay as in 2.4.6). */
  lastRetryAt?: number
  /** Times the person interrupted this session (an interruption of apex's own is not one: `FoldContext.own`). */
  personStops?: number[]
  /** Times the person wrote in this session. A prompt the parent's own subagent call sent is not one. */
  personPrompts?: number[]
  /** Times a revert was staged in this session: only a person's client does that. */
  reverts?: number[]
  /** Latest subagent report from this session, as a child, into its parent's inbox. */
  reportedAt?: number
  /** Subagent reports addressed to this session, as a parent. `deliveredAt` set: the session consumed it. */
  reports?: Array<{ inboxID: string; childID: string; at: number; deliveredAt?: number }>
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

/** Which note rung 1 sends; maintenance.ts words it. */
export type NoteKind = "default" | "child-busy" | "child-idle" | "child-compaction" | "orphan"

/** One child an orchestrator note names. */
export interface OrphanItem {
  childID: string
  agent: string
  state: "report-unread" | "no-report" | "stalled-after-compaction"
  /** How long the orchestrator has had to act on it. */
  sinceMs: number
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
  /** Rung 1: which note. */
  note?: NoteKind
  /** Rung 1: the session is idle, so the note must wake it (`resume: true`). */
  wake?: boolean
  /** orphaned-children: the children the note names. */
  items?: OrphanItem[]
}

interface Hit {
  signal: Signal
  start: number
  rung: Rung
  target?: string
  reason: string
  /** The session is a swarm child: its own cooldown and per-child caps apply. */
  child?: boolean
  /** The hit belongs to the swarm rules: the all-children cap counts it. */
  swarm?: boolean
  /** Whose per-child cap this counts against. Default: the detected session. */
  subject?: string
  note?: NoteKind
  wake?: boolean
  items?: OrphanItem[]
}

const executed = (a: ActionRecord) => a.wouldAct && (a.result === "ok" || a.result === "shadow")

const isDone = (acts: ActionRecord[], signal: Signal, rung: Rung, start: number, target?: string) =>
  acts.some((a) => executed(a) && a.signal === signal && a.rung === rung && a.at >= start && a.target === target)

/** First rung of the ladder not yet done in this episode. Undefined when the ladder is exhausted. */
function pick(acts: ActionRecord[], signal: Signal, start: number, target: string | undefined, ladder: Rung[]) {
  return ladder.find((rung) => !isDone(acts, signal, rung, start, target))
}

/** A swarm child: a session with a parent that is not a helper, a Code Mode worker or an automation run. */
const childOf = (s: SessionEvidence) => s.parentID !== undefined && s.excluded !== true

/** The person wrote in this session a moment ago: nothing of apex's goes in. */
const personActive = (s: SessionEvidence, o: StuckOptions, now: number) =>
  (s.personPrompts ?? []).some((t) => now - t < o.personQuietMin * MIN)

/**
 * The person stopped the last run on purpose. OpenCode 2.6.6 reports every interruption through the API as reason
 * "user" (execution.ts:362), apex's own included, so the fold tells them apart by the ledger (`FoldContext.own`).
 */
const personStopped = (s: SessionEvidence) => {
  const t = (s.personStops ?? []).at(-1)
  return t !== undefined && (s.lastStartedAt === undefined || t >= s.lastStartedAt)
}

/**
 * The child's run ended and its parent's inbox got the report (`session.inbox.enqueued` with source "subagent",
 * OpenCode session/subagent-completion.ts:105 and execution/subagent-report.ts:217): the orchestrator was told, whatever the report says.
 */
const handedOver = (s: SessionEvidence) => s.reportedAt !== undefined && s.lastStartedAt !== undefined && s.reportedAt >= s.lastStartedAt

/** A compaction that never ended is stale after this long (a crash lost its end event): it stops excusing silence. */
const COMPACTION_STALE_MIN = 30

const compactionRunning = (s: SessionEvidence, now: number) =>
  s.compactionRunningSince !== undefined && now - s.compactionRunningSince < COMPACTION_STALE_MIN * MIN

/** The compaction ended and nothing at all came after it (no step, text or tool): the child went quiet on it. */
const compactedLast = (s: SessionEvidence) => {
  const tc = s.lastCompactionEndedAt
  if (tc === undefined || s.lastStartedAt === undefined || tc < s.lastStartedAt) return false
  return !(s.lastActivityAt !== undefined && s.lastActivityAt > tc)
}

interface Stall {
  signal: "idle-no-report" | "post-compaction-stall"
  start: number
  /** The session is still marked busy (a compaction that was not followed by work); else it is idle. */
  busy: boolean
  reason: string
}

/**
 * Why a child counts as stalled, or undefined. The "never flag" list is here, each with the evidence that
 * recognises it (WORKBENCH.md D7, "Children"):
 *   waits for the person    permission, form or question pending (the API snapshot) · the person wrote in it (`personQuietMin`)
 *                           · the person stopped the run (`personStopped`)
 *   waits for a job or shell its own running jobs or busy descendants (`ownWork`) · OpenCode holds its report (`reportHeld`)
 *   retry with backoff      `session.retry.scheduled` named a next attempt still in the future (`retryUntil`)
 *   compaction in progress  `session.compaction.started` without an end, for less than COMPACTION_STALE_MIN
 *   finished                its report is in the parent's inbox (`handedOver`)
 *   not ours to touch       archived or reverted, parent gone, helper, Code Mode worker, automation (`frozen`, `excluded`)
 * A long model step still streaming is not idle: the session API says busy, and text, reasoning and tool-input
 * events keep `lastActivityAt` fresh (ACTIVITY_PREFIXES), so only the busy rule can see it, and only after silence.
 */
function childStall(s: SessionEvidence, o: StuckOptions, now: number): Stall | undefined {
  if (!childOf(s) || s.frozen === true || s.lastStartedAt === undefined) return undefined
  if (s.pending.length > 0 || (s.ownWork ?? 0) > 0) return undefined
  if (compactionRunning(s, now) || (s.retryUntil ?? 0) > now) return undefined
  if (personActive(s, o, now) || personStopped(s) || handedOver(s)) return undefined
  const tc = s.lastCompactionEndedAt
  if (s.busySince !== undefined) {
    // Busy: only the compaction case is judged here (the busy rule owns every other silence).
    if (!compactedLast(s) || tc === undefined || now - tc < o.postCompactionMin * MIN) return undefined
    return { signal: "post-compaction-stall", start: tc, busy: true, reason: `compacted ${Math.floor((now - tc) / MIN)} min ago and has not gone on with its task` }
  }
  const t = s.lastTerminal
  if (!t || t.at < s.lastStartedAt || t.reason === "shutdown") return undefined
  // The session API still says busy though the events say the run ended: a run we did not see start. Not idle.
  if (s.marked) return undefined
  // Idle and OpenCode still holds this child's report (its own background work is running, `subagent_join`): done is not idle.
  if (s.reportHeld === true) return undefined
  if (compactedLast(s) && tc !== undefined) {
    const start = Math.max(tc, t.at)
    if (now - start < o.postCompactionMin * MIN) return undefined
    return { signal: "post-compaction-stall", start, busy: false, reason: `compacted, then ${t.type === "succeeded" ? "stopped" : t.type} with no report (${Math.floor((now - start) / MIN)} min)` }
  }
  if (now - t.at < o.childIdleMin * MIN) return undefined
  return { signal: "idle-no-report", start: t.at, busy: false, reason: `idle ${Math.floor((now - t.at) / MIN)} min after its run ${t.type}, no report reached its parent` }
}

function busyHits(s: SessionEvidence, acts: ActionRecord[], o: StuckOptions, now: number): Hit[] {
  if (s.busySince === undefined) return []
  if (s.pending.length > 0) return []
  // Exclusion: a tool inside its own timeout (or with no known timeout) is working, not stuck.
  if (s.runningTools.some((t) => t.timeoutMs === undefined || now - t.startedAt < t.timeoutMs)) return []
  const child = childOf(s)
  let activity = s.lastActivityAt ?? 0
  // The person wrote in the last minutes, or stopped the session: never touched (roots and children alike).
  if (personActive(s, o, now) || personStopped(s)) return []
  if (child) {
    // Children only (a root keeps its 2.4.6 rule): a backoff in progress, a compaction running, or one that just ended
    // (the post-compaction rule owns that silence) are not a stuck step.
    if ((s.retryUntil ?? 0) > now || compactionRunning(s, now) || compactedLast(s)) return []
    activity = Math.max(activity, s.lastRetryAt ?? 0)
  }
  const start = Math.max(s.busySince, activity)
  const silent = now - start
  const warn = (child ? o.childBusyWarnMin : o.busyWarnMin) * MIN
  const act = (child ? o.childBusyActMin : o.busyActMin) * MIN
  let ladder: Rung[] = silent >= act ? [1, 2, 6] : silent >= warn ? [6] : []
  // A child with its own running shell, script or media job: an interrupt would cancel the subagent job that is doing the work.
  // Detection stays; the person is only told (rung 6).
  if (child && (s.ownWork ?? 0) > 0) ladder = ladder.filter((rung) => rung === 6)
  const rung = pick(acts, "busy-silent", start, undefined, ladder)
  if (rung === undefined) return []
  return [
    {
      signal: "busy-silent",
      start,
      rung,
      reason: `busy ${Math.floor(silent / MIN)} min with no step, text or tool event`,
      ...(child ? { child: true, swarm: true, note: "child-busy" as const } : {}),
    },
  ]
}

function jobHits(
  s: SessionEvidence,
  byID: Map<string, SessionEvidence>,
  acts: ActionRecord[],
  all: Map<string, ActionRecord[]>,
  o: StuckOptions,
  now: number,
): Hit[] {
  const out: Hit[] = []
  for (const job of s.childJobs) {
    if (!job.childSessionID) {
      // A shell, Code Mode script or media job: no report waits for it, and the watcher reads no output of it. Silence alone
      // never cancels it. A running tool of its owner is evidence it is alive (not reported); without evidence it is only
      // reported to the person (rung 6). A script may run with no tool call open, so "no evidence" is not "dead".
      if (s.runningTools.some((t) => t.timeoutMs === undefined || now - t.startedAt < t.timeoutMs)) continue
      const silent = now - job.startedAt
      if (silent < o.jobSilentMin * MIN) continue
      const rung = pick(acts, "job-silent", job.startedAt, job.jobID, [6])
      if (rung === undefined) continue
      out.push({
        signal: "job-silent",
        start: job.startedAt,
        rung,
        target: job.jobID,
        reason: `background job silent ${Math.floor(silent / MIN)} min, no child session, no tool running in its session: reported only`,
      })
      continue
    }
    // Exclusion: a child waiting for the person is not silent-stuck.
    if (byID.get(job.childSessionID)?.pending.length) continue
    // Exclusion: a child inside a tool with its own timeout (or with no known timeout) is working, not stuck (as busyHits).
    const child = byID.get(job.childSessionID)
    if (child?.runningTools.some((t) => t.timeoutMs === undefined || now - t.startedAt < t.timeoutMs)) continue
    // Exclusion: a child with its own running job (a shell, Code Mode script or media job, or a busy descendant) is working.
    if ((child?.ownWork ?? 0) > 0) continue
    const start = job.lastChildActivityAt ?? job.startedAt
    const silent = now - start
    // A child that is busy has its own, shorter threshold, and gets its own note first (its busy rule sends it).
    const live = child !== undefined && childOf(child) && child.busySince !== undefined
    if (live && ((child.retryUntil ?? 0) > now || compactionRunning(child, now) || personActive(child, o, now))) continue
    if (silent < (live ? o.childJobSilentMin : o.jobSilentMin) * MIN) continue
    let ladder: Rung[] = [3, 6]
    if (live && o.mode !== "supervised") {
      const note = (all.get(child.sessionID) ?? []).find((a) => executed(a) && a.rung === 1 && a.at >= start)
      // Not noted yet, or noted less than childEscalateMin ago: the cancel waits, the person is still told.
      if (!note || now - note.at < o.childEscalateMin * MIN) ladder = [6]
    }
    const rung = pick(acts, "job-silent", start, job.jobID, ladder)
    if (rung === undefined) continue
    out.push({
      signal: "job-silent",
      start,
      rung,
      target: job.jobID,
      reason: `child job silent ${Math.floor(silent / MIN)} min`,
      ...(live ? { swarm: true, subject: child.sessionID } : {}),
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

/** The child's own step: a note to it, then (a busy child) interrupt and resume, then the report. */
function stallHits(s: SessionEvidence, stall: Stall | undefined, acts: ActionRecord[]): Hit[] {
  if (!stall) return []
  const ladder: Rung[] = stall.busy ? [1, 2, 6] : [1, 6]
  const rung = pick(acts, stall.signal, stall.start, undefined, ladder)
  if (rung === undefined) return []
  return [
    {
      signal: stall.signal,
      start: stall.start,
      rung,
      reason: stall.reason,
      child: true,
      swarm: true,
      note: stall.signal === "idle-no-report" ? "child-idle" : "child-compaction",
      wake: !stall.busy,
    },
  ]
}

/**
 * The orchestrator is idle and has not reacted to its children: a report sits unread in its inbox
 * (`session.inbox.enqueued` without `session.inbox.delivered`), or a child stayed stalled after its own note.
 * Only then does the orchestrator get a note, and it names the children (maintenance.ts words it).
 * An orchestrator the person stopped, or is writing in, is left alone.
 */
function orphanHits(
  s: SessionEvidence,
  kids: SessionEvidence[] | undefined,
  stalls: Map<string, Stall>,
  all: Map<string, ActionRecord[]>,
  acts: ActionRecord[],
  o: StuckOptions,
  now: number,
): Hit[] {
  if (!kids || kids.length === 0 || s.frozen === true || s.excluded === true) return []
  if (s.marked || s.busySince !== undefined || s.pending.length > 0) return []
  const t = s.lastTerminal
  if (s.lastStartedAt === undefined || !t || t.at < s.lastStartedAt || t.reason === "shutdown") return []
  if (personActive(s, o, now) || personStopped(s)) return []
  const byKid = new Map(kids.map((k) => [k.sessionID, k] as const))
  const items: OrphanItem[] = []
  const seen = new Set<string>()
  for (const r of s.reports ?? []) {
    const kid = byKid.get(r.childID)
    if (!kid || kid.excluded === true || r.deliveredAt !== undefined || seen.has(r.childID)) continue
    const age = now - Math.max(r.at, t.at)
    if (age < o.orphanMin * MIN) continue
    seen.add(r.childID)
    items.push({ childID: r.childID, agent: kid.agent, state: "report-unread", sinceMs: age })
  }
  for (const kid of kids) {
    const stall = stalls.get(kid.sessionID)
    if (!stall || seen.has(kid.sessionID)) continue
    // The child's own note comes first; the orchestrator hears of it only when that did not help.
    const noted = (all.get(kid.sessionID) ?? []).find((a) => executed(a) && a.signal === stall.signal && a.rung === 1 && a.at >= stall.start)
    if (!noted || now - noted.at < o.childEscalateMin * MIN) continue
    const age = now - Math.max(noted.at, t.at)
    if (age < o.orphanMin * MIN) continue
    seen.add(kid.sessionID)
    items.push({ childID: kid.sessionID, agent: kid.agent, state: stall.signal === "idle-no-report" ? "no-report" : "stalled-after-compaction", sinceMs: now - stall.start })
  }
  if (items.length === 0) return []
  items.sort((a, b) => (a.childID < b.childID ? -1 : 1))
  const target = items.map((i) => i.childID).join(",")
  const rung = pick(acts, "orphaned-children", t.at, target, [1, 6])
  if (rung === undefined) return []
  return [
    {
      signal: "orphaned-children",
      start: t.at,
      rung,
      target,
      reason: `idle ${Math.floor((now - t.at) / MIN)} min with ${items.length} child(ren) it has not reacted to`,
      swarm: true,
      note: "orphan",
      wake: true,
      items,
    },
  ]
}

/** Who a ledger row is about: a job-silent row names the child through its job (the job id is the child's session id). */
const subjectOf = (a: ActionRecord) => (a.signal === "job-silent" && a.target ? a.target : a.sessionID)

const SWARM_SIGNALS: ReadonlySet<string> = new Set(["idle-no-report", "post-compaction-stall", "orphaned-children"])

interface DecideContext {
  all: ActionRecord[]
  childIDs: ReadonlySet<string>
}

/** Decides wouldAct and act for one hit: rate limit, cooldown and the rung policy. */
function decide(s: SessionEvidence, hit: Hit, acts: ActionRecord[], o: StuckOptions, now: number, gateOpen: boolean, dc: DecideContext): Detection {
  const ladder = acts.filter((a) => executed(a) && a.rung <= 3)
  const hourly = ladder.filter((a) => now - a.at < HOUR).length
  let wouldAct = true
  let reason = hit.reason
  const cool = (hit.child ? o.childEscalateMin : o.cooldownMin) * MIN
  if (hit.rung === 6 && (hit.child || hit.note === "orphan") && ladder.some((a) => now - a.at < cool)) {
    // The step after a note (the report to the person) waits as long as the next ladder rung would: the note may still work.
    wouldAct = false
    reason += "; cooldown after the last ladder action"
  } else if (hit.rung === 4 || hit.rung === 5) {
    wouldAct = false
    reason += "; the person approves this rung"
  } else if (hit.rung <= 3 && hourly >= o.maxActionsPerHour) {
    wouldAct = false
    reason += `; rate limit: ${hourly} ladder actions in the last hour`
  } else if (hit.rung <= 3 && ladder.some((a) => now - a.at < cool)) {
    wouldAct = false
    reason += "; cooldown after the last ladder action"
  } else if (hit.rung <= 3 && hit.swarm) {
    // The swarm caps, besides the per-session one above: per child, and all children together.
    const recent = dc.all.filter((a) => executed(a) && a.rung <= 3 && now - a.at < HOUR)
    const subject = hit.subject ?? s.sessionID
    const perChild = hit.child || hit.subject ? recent.filter((a) => subjectOf(a) === subject).length : 0
    const swarm = recent.filter((a) => SWARM_SIGNALS.has(a.signal) || dc.childIDs.has(subjectOf(a))).length
    if (perChild >= o.childMaxActionsPerHour) {
      wouldAct = false
      reason += `; per-child limit: ${perChild} actions on this child in the last hour`
    } else if (swarm >= o.childMaxActionsPerHourAll) {
      wouldAct = false
      reason += `; swarm limit: ${swarm} child actions in the last hour`
    }
  }
  // Unattended: rung 6 is only reported; rungs 1-3 need the gate, and rung 3 also 30 min of silence.
  const unattendedOk =
    hit.rung === 6 ||
    (gateOpen && hit.rung <= 3 && (hit.rung !== 3 || now - hit.start >= UNATTENDED_CANCEL_SILENT_MIN * MIN))
  if (wouldAct && o.mode === "unattended" && hit.rung <= 3 && !gateOpen)
    reason += o.gate === "open" ? "; unattended gate closed (false positives, reopen it with maint.gate)" : "; unattended gate closed (shadow ledger)"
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
    note: hit.note ?? "default",
    wake: hit.wake === true,
    ...(hit.items ? { items: hit.items } : {}),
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
  // One pass over the ledger rows, not one per session: the ledger grows, the sessions are many.
  const actsBy = new Map<string, ActionRecord[]>()
  for (const a of snapshot.actions) {
    const list = actsBy.get(a.sessionID)
    if (list) list.push(a)
    else actsBy.set(a.sessionID, [a])
  }
  const kids = new Map<string, SessionEvidence[]>()
  const childIDs = new Set<string>()
  const stalls = new Map<string, Stall>()
  for (const s of snapshot.sessions) {
    if (!childOf(s)) continue
    childIDs.add(s.sessionID)
    const list = kids.get(s.parentID!)
    if (list) list.push(s)
    else kids.set(s.parentID!, [s])
    const stall = childStall(s, o, now)
    if (stall) stalls.set(s.sessionID, stall)
  }
  const dc: DecideContext = { all: snapshot.actions, childIDs }
  const out: Detection[] = []
  for (const s of snapshot.sessions) {
    const acts = actsBy.get(s.sessionID) ?? []
    const stall = stalls.get(s.sessionID)
    const hits = [
      ...busyHits(s, acts, o, now),
      ...jobHits(s, byID, acts, actsBy, o, now),
      ...pendingHits(s, acts, o, now),
      ...drainHits(s, acts, o, now),
      ...mcpHits(s, o, now),
      ...terminalHits(s, acts, o, now),
      ...stallHits(s, stall, acts),
      ...orphanHits(s, kids.get(s.sessionID), stalls, actsBy, acts, o, now),
    ]
    for (const hit of hits) out.push(decide(s, hit, acts, o, now, gateOpen, dc))
  }
  return out
}

/** The ledger rows the watcher wrote for rungs 1-3, as the false-positive check reads them. */
export const FALSE_POSITIVE_WINDOW_MS = 2 * MIN
/** A row older than this is no longer checked: the person's reaction to it would be unrelated. */
const FALSE_POSITIVE_CHECK_MS = 15 * MIN

/**
 * Automatic false positives (gate "open"): an action the watcher took on its own (mode "unattended", rung 1-3, done)
 * that the person answered within FALSE_POSITIVE_WINDOW_MS by stopping the session, reverting it, or writing in it.
 * Rows that already have a verdict (the person's or an earlier automatic one) are skipped: the person's later
 * verdict replaces ours in the gate. Pure.
 */
export function detectFalsePositives<R extends GateRow>(
  rows: ReadonlyArray<R>,
  evidence: ReadonlyMap<string, SessionEvidence>,
  now: number,
): Array<{ row: R; why: string }> {
  const judged = new Set<string>()
  for (const r of rows) if (r.mode === REVIEW_MODE && r.reviewOf !== undefined) judged.add(detectionKey(r.sessionID, r.reviewOf, r.signal, r.rung, r.target))
  const out: Array<{ row: R; why: string }> = []
  for (const r of rows) {
    if (r.mode !== "unattended" || !r.wouldAct || r.result !== "ok" || r.rung > 3) continue
    if (now - r.at > FALSE_POSITIVE_CHECK_MS) continue
    if (judged.has(detectionKey(r.sessionID, r.at, r.signal, r.rung, r.target))) continue
    const ev = evidence.get(r.sessionID)
    if (!ev) continue
    const within = (t: number) => t > r.at && t - r.at <= FALSE_POSITIVE_WINDOW_MS
    const why = (ev.personStops ?? []).some(within)
      ? "the person stopped the session"
      : (ev.reverts ?? []).some(within)
        ? "the person reverted the session"
        : (ev.personPrompts ?? []).some(within)
          ? "the person wrote in the session"
          : undefined
    if (why) out.push({ row: r, why })
  }
  return out
}

/**
 * Gate "open": acts from the first day, closes itself. It closes when `gateCloseAtFalsePositives` of the
 * watcher's own actions inside the last `gateWindowHours` have a false-positive verdict (the person's `maint.review`
 * or an automatic one); a closed gate stays closed (the watcher falls back to supervised) until a "gate" row with
 * result "open" says the person reopened it. False positives from before the reopening do not count again.
 * Pure: rows in file order, so a later verdict of the same action replaces the earlier one.
 */
export function openGate(rows: ReadonlyArray<GateRow>, opts: GateOptions & Partial<Pick<StuckOptions, "gateWindowHours" | "gateCloseAtFalsePositives">> = {}, now: number): ShadowGate {
  const windowMs = (opts.gateWindowHours ?? DEFAULT_STUCK_OPTIONS.gateWindowHours) * HOUR
  const closeAt = opts.gateCloseAtFalsePositives ?? DEFAULT_STUCK_OPTIONS.gateCloseAtFalsePositives
  let closed: { at: number } | undefined
  let since = 0
  const verdicts = new Map<string, string>()
  for (const r of rows) {
    if (r.mode === GATE_MODE) {
      if (r.result === GATE_CLOSED) closed = { at: r.at }
      else if (r.result === GATE_REOPENED) {
        closed = undefined
        since = r.at
      }
    } else if (r.mode === REVIEW_MODE && r.reviewOf !== undefined) verdicts.set(detectionKey(r.sessionID, r.reviewOf, r.signal, r.rung, r.target), r.result)
  }
  let acted = 0
  let reviewed = 0
  let falsePositives = 0
  for (const r of rows) {
    if (r.mode !== "unattended" || !r.wouldAct || r.result !== "ok" || r.rung > 3 || r.at < since || now - r.at > windowMs) continue
    acted++
    const verdict = verdicts.get(detectionKey(r.sessionID, r.at, r.signal, r.rung, r.target))
    if (verdict === undefined) continue
    reviewed++
    if (verdict === FALSE_POSITIVE) falsePositives++
  }
  if (!closed && falsePositives >= closeAt) closed = { at: now }
  return { detections: acted, reviewed, falsePositives, open: closed === undefined, kind: "open", ...(closed ? { closed: { at: closed.at, falsePositives } } : {}) }
}

/** Plugin-visible events the fold reads (names as in OpenCode 2.6.6; see the probe in the report). */
export interface StuckEvent {
  type: string
  at: number
  sessionID: string
  /** Tool call id, permission request id, form id, inbox id. */
  id?: string
  /** Tool call timeout, when the event carries one. */
  timeoutMs?: number
  tool?: string
  /** Terminal events: interruption reason. */
  reason?: string
  /** `session.inbox.enqueued`: "user", "synthetic", "compaction" or "move". */
  itemType?: string
  /** `session.inbox.enqueued` of a subagent report: the child it reports. */
  childID?: string
  /** `session.inbox.enqueued` of a synthetic: `metadata.source`. */
  source?: string
  /** `session.retry.scheduled`: the time of the next attempt. */
  until?: number
}

const ACTIVITY_PREFIXES = ["session.step.", "session.text.", "session.reasoning.", "session.tool.input.", "session.tool.progress"]

/** Execution spans kept per session (the false-positive check and the parent-busy test need the last few). */
export const RUN_SPANS = 6
/** An interruption this close after apex's own interrupt (rung 2 or a job cancel) is apex's, not the person's. */
export const OWN_INTERRUPT_MS = 90_000

/** What the fold needs that the events do not say. */
export interface FoldContext {
  /** Executed ledger actions that interrupt a session (rung 2, or rung 3 on the child's job): the interruptions they cause are not the person's. */
  own?: ReadonlyArray<{ sessionID: string; at: number }>
  /** Session id → parent id, from the session list. */
  parents?: Readonly<Record<string, string>>
}

const busyAt = (runs: ReadonlyArray<{ start: number; end?: number }>, t: number) => runs.some((r) => r.start <= t && (r.end === undefined || t <= r.end))

/**
 * Folds events (any order; sorted by `at` here) into one evidence record per session. `marks` carries the
 * session API's busy mark (`session.get` time.busy, or `session.active`). Pure.
 */
export function foldSessions(events: StuckEvent[], marks: Record<string, boolean> = {}, ctx: FoldContext = {}): SessionEvidence[] {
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
        ...(ctx.parents?.[sessionID] !== undefined ? { parentID: ctx.parents[sessionID] } : {}),
      }
      byID.set(sessionID, s)
    }
    return s
  }
  const prompts = new Map<string, number[]>()
  for (const e of [...events].sort((a, b) => a.at - b.at)) {
    const s = get(e.sessionID)
    if (e.type === "session.execution.started") {
      s.lastStartedAt = e.at
      s.runs = [...(s.runs ?? []), { start: e.at }].slice(-RUN_SPANS)
    } else if (
      e.type === "session.execution.succeeded" ||
      e.type === "session.execution.failed" ||
      e.type === "session.execution.interrupted"
    ) {
      const type = e.type.slice("session.execution.".length) as Terminal["type"]
      s.lastTerminal = { type, at: e.at, ...(e.reason !== undefined ? { reason: e.reason } : {}) }
      if (type === "failed") s.drainFailures.push(e.at)
      const open = s.runs?.at(-1)
      if (open && open.end === undefined) open.end = e.at
      // Through the API every interruption says "user": the ones apex's own interrupt caused are not the person's.
      if (type === "interrupted" && e.reason === "user" && !(ctx.own ?? []).some((a) => a.sessionID === e.sessionID && e.at >= a.at && e.at - a.at <= OWN_INTERRUPT_MS))
        (s.personStops ??= []).push(e.at)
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
    } else if (e.type === "session.compaction.started") {
      s.compactionRunningSince = e.at
    } else if (e.type === "session.compaction.ended") {
      s.lastCompactionEndedAt = e.at
      s.compactionRunningSince = undefined
    } else if (e.type === "session.compaction.failed") {
      s.compactionRunningSince = undefined
    } else if (e.type === "session.retry.scheduled") {
      s.retryUntil = e.until ?? e.at
      s.lastRetryAt = e.at
    } else if (e.type === "session.revert.staged") {
      ;(s.reverts ??= []).push(e.at)
    } else if (e.type === "session.inbox.enqueued") {
      if (e.itemType === "user") prompts.set(e.sessionID, [...(prompts.get(e.sessionID) ?? []), e.at])
      else if (e.itemType === "synthetic" && e.source === "subagent" && e.childID && e.id) {
        ;(s.reports ??= []).push({ inboxID: e.id, childID: e.childID, at: e.at })
        const child = get(e.childID)
        child.reportedAt = Math.max(child.reportedAt ?? 0, e.at)
      }
    } else if (e.type === "session.inbox.delivered") {
      const report = s.reports?.find((r) => r.inboxID === e.id)
      if (report) report.deliveredAt = e.at
    }
    if (ACTIVITY_PREFIXES.some((prefix) => e.type.startsWith(prefix))) s.lastActivityAt = e.at
  }
  for (const s of byID.values()) {
    const t = s.lastTerminal
    const startedAfter = s.lastStartedAt !== undefined && (t === undefined || s.lastStartedAt > t.at)
    s.busySince = startedAfter ? s.lastStartedAt : undefined
  }
  // The person's prompts: a prompt in a child while its parent was running is the parent's own subagent call.
  for (const [sessionID, times] of prompts) {
    const s = get(sessionID)
    const parent = s.parentID !== undefined ? byID.get(s.parentID) : undefined
    const mine = times.filter((t) => !(parent?.runs && busyAt(parent.runs, t)))
    if (mine.length > 0) s.personPrompts = mine.slice(-10)
  }
  for (const [sessionID, marked] of Object.entries(marks)) if (marked) get(sessionID)
  return [...byID.values()]
}
