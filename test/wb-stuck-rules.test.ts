/**
 * Stuck-agent rules (core/stuck-rules.ts) and the maintenance ledger (core/maint-ledger.ts), on synthetic
 * event sequences: every rule, exclusion, mode, rate limit, idempotence, interrupted handling, and the
 * ses_d88368 drain-loop pattern. Nothing here touches the real OpenCode or the real apex state directory.
 * Run: bun test/wb-stuck-rules.test.ts
 */

import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  DEFAULT_STUCK_OPTIONS,
  FALSE_POSITIVE,
  REVIEW_MODE,
  TRUE_POSITIVE,
  detect,
  foldSessions,
  resolveOptions,
  shadowGate,
  type Detection,
  type GateRow,
  type SessionEvidence,
  type ShadowGate,
  type StuckEvent,
} from "../core/stuck-rules.js"
import { appendEntry, entryOf, readEntries, validateEntry, LINE_MAX_BYTES, type MaintEntry } from "../core/maint-ledger.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.error(`  ✗ ${name}`, detail ?? "")
  }
}

const MIN = 60_000
const NOW = Date.UTC(2026, 11, 20, 10, 0, 0)
/** Timestamp `m` minutes before NOW. */
const ago = (m: number) => NOW - m * MIN

type Rec = Parameters<typeof detect>[0]["actions"][number]
const ev = (type: string, m: number, sessionID: string, extra: Partial<StuckEvent> = {}): StuckEvent => ({
  type,
  at: ago(m),
  sessionID,
  ...extra,
})
const act = (sessionID: string, signal: string, rung: number, m: number, result = "ok", target?: string): Rec => ({
  sessionID,
  signal,
  rung,
  at: ago(m),
  wouldAct: true,
  result,
  ...(target !== undefined ? { target } : {}),
})
/** A gate that passes: the unattended tests below check the rules, the gate has its own section. */
const OPEN: ShadowGate = { detections: 50, reviewed: 50, falsePositives: 0, open: true }
const CLOSED: ShadowGate = { detections: 10, reviewed: 0, falsePositives: 0, open: false }
/** `gate: null` runs with no gate at all (closed). */
const run = (sessions: SessionEvidence[], actions: Rec[] = [], opts: Partial<typeof DEFAULT_STUCK_OPTIONS> = {}, gate: ShadowGate | null = OPEN) =>
  detect({ sessions, actions, gate: gate ?? undefined }, opts, NOW)
const only = (out: Detection[], signal: string) => out.filter((d) => d.signal === signal)
const base = (sessionID: string, extra: Partial<SessionEvidence> = {}): SessionEvidence => ({
  sessionID,
  rootID: sessionID,
  agent: "build",
  marked: false,
  pending: [],
  runningTools: [],
  childJobs: [],
  drainFailures: [],
  mcp: [],
  ...extra,
})
const fold = (events: StuckEvent[], marks: Record<string, boolean> = {}) => foldSessions(events, marks)

console.log("\n-- options and modes --")
check("defaults match WORKBENCH §3 W0 (mode, gate and standalone as of 2.5.0-beta.1)", DEFAULT_STUCK_OPTIONS.busyWarnMin === 10 && DEFAULT_STUCK_OPTIONS.busyActMin === 20 &&
  DEFAULT_STUCK_OPTIONS.jobSilentMin === 30 && DEFAULT_STUCK_OPTIONS.pendingMin === 5 && DEFAULT_STUCK_OPTIONS.drainMax === 3 &&
  DEFAULT_STUCK_OPTIONS.drainWindowMin === 30 && DEFAULT_STUCK_OPTIONS.mcpRetrySec === 60 &&
  DEFAULT_STUCK_OPTIONS.maxActionsPerHour === 2 && DEFAULT_STUCK_OPTIONS.mode === "unattended" && DEFAULT_STUCK_OPTIONS.gate === "open" && DEFAULT_STUCK_OPTIONS.standalone === true)
check("unknown mode reads as shadow", resolveOptions({ mode: "yolo" as never }).mode === "shadow")

const silentBusy = fold([ev("session.execution.started", 25, "ses_a")])
check("mode off returns nothing", run(silentBusy, [], { mode: "off" }).length === 0)

console.log("\n-- busy-silent --")
{
  const warn = fold([ev("session.execution.started", 12, "ses_w")])
  const out = only(run(warn, [], { mode: "shadow" }), "busy-silent")
  check("warn at 12 min: rung 6, wouldAct, not acted in shadow", out.length === 1 && out[0]?.rung === 6 && out[0]?.wouldAct === true && out[0]?.act === false, out)
  check("warn in unattended: report acts", only(run(warn, [], { mode: "unattended" }), "busy-silent")[0]?.act === true)
  check("sinceMs is the silence, not the total", out[0]?.sinceMs === 12 * MIN, out[0]?.sinceMs)

  check("5 min silent: no detection", only(run(fold([ev("session.execution.started", 5, "ses_n")])), "busy-silent").length === 0)
  check("activity 3 min ago resets the clock", only(run(fold([ev("session.execution.started", 25, "ses_r"), ev("session.step.ended", 3, "ses_r")])), "busy-silent").length === 0)
}
{
  const act20 = fold([ev("session.execution.started", 25, "ses_a")])
  const shadow = only(run(act20, [], { mode: "shadow" }), "busy-silent")[0]
  check("25 min silent: nudge (rung 1), wouldAct", shadow?.rung === 1 && shadow?.wouldAct === true && shadow?.act === false, shadow)
  check("supervised: nudge needs the person (wouldAct, not act)", only(run(act20, [], { mode: "supervised" }), "busy-silent")[0]?.act === false)
  check("unattended: nudge acts", only(run(act20, [], { mode: "unattended" }), "busy-silent")[0]?.act === true)
}

console.log("\n-- exclusions: pending human input and running tools --")
{
  const pend = fold([ev("session.execution.started", 25, "ses_p"), ev("permission.asked", 8, "ses_p", { id: "perm_1" })])
  const out = run(pend, [], { mode: "unattended" })
  check("pending permission excludes busy-silent", only(out, "busy-silent").length === 0)
  const notify = only(out, "pending-human")
  check("pending permission 8 min: notify (rung 6), never a ladder rung", notify.length === 1 && notify[0]?.rung === 6 && notify[0]?.act === true, notify)
  check("pending human never yields rungs 1-3", out.every((d) => d.rung > 3 || d.signal !== "pending-human"))

  const young = fold([ev("session.execution.started", 25, "ses_y"), ev("permission.asked", 3, "ses_y", { id: "perm_2" })])
  check("pending under 5 min: no notice", only(run(young), "pending-human").length === 0)

  const replied = fold([
    ev("session.execution.started", 25, "ses_q"),
    ev("permission.asked", 8, "ses_q", { id: "perm_3" }),
    ev("permission.replied", 7, "ses_q", { id: "perm_3" }),
  ])
  check("replied permission clears the exclusion", only(run(replied), "busy-silent")[0]?.rung === 1)

  const formed = fold([ev("session.execution.started", 25, "ses_f"), ev("form.created", 9, "ses_f", { id: "form_1" })])
  const fout = run(formed, [], { mode: "unattended" })
  check("pending form excludes busy-silent and notifies", only(fout, "busy-silent").length === 0 && only(fout, "pending-human")[0]?.rung === 6)
}
{
  const tool = (timeoutMs?: number) =>
    fold([
      ev("session.execution.started", 25, "ses_t"),
      ev("session.tool.called", 24, "ses_t", { id: "call_1", tool: "bash", ...(timeoutMs !== undefined ? { timeoutMs } : {}) }),
    ])
  check("tool within its timeout: excluded", only(run(tool(60 * MIN)), "busy-silent").length === 0)
  check("tool with no known timeout: excluded", only(run(tool()), "busy-silent").length === 0)
  check("tool past its timeout: counts as silent", only(run(tool(10 * MIN)), "busy-silent")[0]?.rung === 1)
  const done = fold([
    ev("session.execution.started", 25, "ses_t"),
    ev("session.tool.called", 24, "ses_t", { id: "call_2", tool: "bash", timeoutMs: 60 * MIN }),
    ev("session.tool.success", 22, "ses_t", { id: "call_2" }),
  ])
  check("tool success clears the running tool", only(run(done), "busy-silent")[0]?.rung === 1)
}

console.log("\n-- ladder, cooldown and idempotence --")
{
  const s = fold([ev("session.execution.started", 40, "ses_l")])
  check("rung 1 done at 21 min: rung 2 is offered after cooldown", only(run(s, [act("ses_l", "busy-silent", 1, 21)]), "busy-silent")[0]?.rung === 2 &&
    only(run(s, [act("ses_l", "busy-silent", 1, 21)]), "busy-silent")[0]?.wouldAct === true)
  const cool = only(run(s, [act("ses_l", "busy-silent", 1, 5)]), "busy-silent")[0]
  check("rung 1 five min ago: rung 2 blocked by cooldown", cool?.rung === 2 && cool?.wouldAct === false && cool?.reason.includes("cooldown") === true, cool)
  const both = only(run(s, [act("ses_l", "busy-silent", 1, 30), act("ses_l", "busy-silent", 2, 15)]), "busy-silent")[0]
  check("rungs 1 and 2 done: report (rung 6), never a repeat", both?.rung === 6 && both?.wouldAct === true, both)
  const repeat = only(run(s, [act("ses_l", "busy-silent", 1, 30), act("ses_l", "busy-silent", 2, 15), act("ses_l", "busy-silent", 6, 12)]), "busy-silent")
  check("report done: nothing more for this episode", repeat.length === 0, repeat)
  const pending = only(run(s, [act("ses_l", "busy-silent", 1, 30, "pending")]), "busy-silent")[0]
  check("a 'pending' row does not advance the ladder", pending?.rung === 1, pending)
  const shadowRow = only(run(s, [act("ses_l", "busy-silent", 1, 30, "shadow")]), "busy-silent")[0]
  check("a 'shadow' row counts as done (simulated ladder)", shadowRow?.rung === 2 && shadowRow?.wouldAct === true, shadowRow)
  const errored = only(run(s, [act("ses_l", "busy-silent", 1, 30, "error: timeout")]), "busy-silent")[0]
  check("an error row does not count as done", errored?.rung === 1)
  const otherSession = only(run(s, [act("ses_other", "busy-silent", 1, 30)]), "busy-silent")[0]
  check("another session's rows do not count", otherSession?.rung === 1)
}
{
  const s = fold([ev("session.execution.started", 40, "ses_rl")])
  const limited = only(
    run(s, [act("ses_rl", "busy-silent", 1, 35), act("ses_rl", "job-silent", 3, 25, "ok", "job_1")]),
    "busy-silent",
  )[0]
  check("rate limit: 2 ladder actions in the hour block rung 2", limited?.rung === 2 && limited?.wouldAct === false && limited?.reason.includes("rate limit") === true, limited)
  const report = only(run(s, [act("ses_rl", "busy-silent", 1, 35), act("ses_rl", "busy-silent", 2, 25)]), "busy-silent")[0]
  check("rate limit does not block the report (rung 6)", report?.rung === 6 && report?.wouldAct === true, report)
  const s2 = fold([ev("session.execution.started", 150, "ses_old")])
  const oldActs = only(run(s2, [act("ses_old", "busy-silent", 1, 100), act("ses_old", "job-silent", 3, 80, "ok", "job_1")]), "busy-silent")[0]
  check("actions older than an hour do not count", oldActs?.rung === 2 && oldActs?.wouldAct === true, oldActs)
}

console.log("\n-- job-silent --")
{
  const child = base("ses_c")
  const parent = base("ses_jp", { childJobs: [{ jobID: "job_1", childSessionID: "ses_c", startedAt: ago(35) }] })
  const out = run([parent, child], [], { mode: "unattended" })
  const j = only(out, "job-silent")[0]
  check("job silent 35 min: rung 3 (job.cancel), target job_1", j?.rung === 3 && j?.target === "job_1" && j?.wouldAct === true && j?.act === true, j)
  check("job-silent in shadow: not acted", only(run([parent, child], [], { mode: "shadow" }), "job-silent")[0]?.act === false)
  const jobDone = only(run([parent, child], [act("ses_jp", "job-silent", 3, 5, "ok", "job_1")]), "job-silent")[0]
  check("job cancelled: next is the report", jobDone?.rung === 6 && jobDone?.target === "job_1", jobDone)

  const young = base("ses_jp", { childJobs: [{ jobID: "job_2", childSessionID: "ses_c", startedAt: ago(20) }] })
  check("job silent 20 min: no detection", only(run([young, child]), "job-silent").length === 0)
  const chatty = base("ses_jp", { childJobs: [{ jobID: "job_3", childSessionID: "ses_c", startedAt: ago(90), lastChildActivityAt: ago(2) }] })
  check("child message 2 min ago: no detection", only(run([chatty, child]), "job-silent").length === 0)
  const waiting = base("ses_w", { pending: [{ kind: "permission", id: "p", since: ago(20) }] })
  const waitingJob = base("ses_jp", { childJobs: [{ jobID: "job_4", childSessionID: "ses_w", startedAt: ago(50) }] })
  check("child waiting for the person: excluded", only(run([waitingJob, waiting]), "job-silent").length === 0)

  // A child inside a legitimate long tool is working, not silent-stuck (unattended rung 3 would cancel a 40 min build).
  const parentOf = (childID: string, startedMin: number) =>
    base("ses_jp", { childJobs: [{ jobID: "job_b", childSessionID: childID, startedAt: ago(startedMin) }] })
  const buildingChild = (timeoutMs: number | undefined) =>
    base("ses_bd", {
      runningTools: [{ callID: "b1", tool: "bash", startedAt: ago(40), ...(timeoutMs !== undefined ? { timeoutMs } : {}) }],
    })
  check(
    "child in a 40 min tool inside its 60 min timeout: not stuck",
    only(run([parentOf("ses_bd", 45), buildingChild(60 * MIN)], [], { mode: "unattended" }), "job-silent").length === 0,
  )
  check(
    "child in a tool with no known timeout: not stuck",
    only(run([parentOf("ses_bd", 45), buildingChild(undefined)], [], { mode: "unattended" }), "job-silent").length === 0,
  )
  const overdue = only(run([parentOf("ses_bd", 45), buildingChild(10 * MIN)], [], { mode: "unattended" }), "job-silent")[0]
  check("child tool past its 10 min timeout: stuck, rung 3 acts", overdue?.rung === 3 && overdue.act === true, overdue)
  const idleChild = only(run([parentOf("ses_idle", 45), base("ses_idle")], [], { mode: "unattended" }), "job-silent")[0]
  check("truly stuck child (no running tool) still detected: rung 3 acts", idleChild?.rung === 3 && idleChild.act === true, idleChild)
}

console.log("\n-- job-silent for a job with no child session (shell, Code Mode script, media) --")
{
  // OpenCode lists a shell, Code Mode or media job with no childSessionID: only a subagent job has one (schema/src/job.ts:58-94,
  // core/src/job/list.ts:38-60). Its silence is measured from its start; the watcher reads no output of it.
  const scriptOwner = (extra: Partial<SessionEvidence> = {}, startedMin = 35) =>
    base("ses_sc", { childJobs: [{ jobID: "job_sc", startedAt: ago(startedMin) }], ...extra })
  const noEvidence = only(run([scriptOwner()], [], { mode: "unattended" }), "job-silent")[0]
  check("script silent 35 min, no evidence: reported at rung 6, never a cancel", noEvidence?.rung === 6 && noEvidence.target === "job_sc" && noEvidence.act === true, noEvidence)
  check("script silent 90 min, open gate, unattended: still rung 6 only", only(run([scriptOwner({}, 90)], [], { mode: "unattended" }), "job-silent").every((d) => d.rung === 6))
  check("script silent 35 min in supervised: a cancel is never proposed", only(run([scriptOwner()], [], { mode: "supervised" }), "job-silent").every((d) => d.rung === 6))
  const running = scriptOwner({ runningTools: [{ callID: "c1", tool: "execute", startedAt: ago(35) }] })
  check("script whose owner still runs its execute tool: not reported", only(run([running], [], { mode: "unattended" }), "job-silent").length === 0)
  const young = only(run([scriptOwner({}, 20)], [], { mode: "unattended" }), "job-silent")
  check("script silent 20 min (under jobSilentMin): not reported", young.length === 0)
  // A subagent child with its own running shell or Code Mode script is working, not silent.
  const kid = base("ses_kw", { parentID: "ses_kp", marked: true, busySince: ago(60), ownWork: 1 })
  const kidParent = base("ses_kp", { childJobs: [{ jobID: "job_kw", childSessionID: "ses_kw", startedAt: ago(45) }] })
  check("child with its own running job, silent 45 min: not reported", only(run([kidParent, kid], [], { mode: "unattended" }), "job-silent").length === 0)
  const kidIdle = base("ses_kw", { parentID: "ses_kp", marked: true, busySince: ago(60), ownWork: 0 })
  check("child busy and silent with no job of its own: still reported", only(run([kidParent, kidIdle], [], { mode: "unattended" }), "job-silent").length === 1)
}

console.log("\n-- drain-loop (ses_d88368 pattern: started/failed pairs, malformed history) --")
{
  const events: StuckEvent[] = []
  for (let i = 0; i < 8; i++) {
    events.push(ev("session.execution.started", 14 - i, "ses_d88368a12ffe1aoxIkZRl3aHRo"))
    events.push(ev("session.execution.failed", 14 - i - 20 / 60, "ses_d88368a12ffe1aoxIkZRl3aHRo"))
  }
  events.push(ev("session.execution.started", 1, "ses_d88368a12ffe1aoxIkZRl3aHRo"))
  const sessions = fold(events)
  const out = run(sessions, [], { mode: "unattended" })
  const drain = only(out, "drain-loop")
  check("8 failures in 15 min: drain-loop, rung 6, notify", drain.length === 1 && drain[0]?.rung === 6 && drain[0]?.act === true, drain)
  check("drain loop never offers an interrupt (rung 2)", out.every((d) => !(d.signal === "drain-loop" && d.rung <= 3)))
  check("no busy-silent while the retry is fresh", only(out, "busy-silent").length === 0)
  const reported = only(run(sessions, [act("ses_d88368a12ffe1aoxIkZRl3aHRo", "drain-loop", 6, 2)], { mode: "unattended" }), "drain-loop")
  check("drain loop reported once per window", reported.length === 0)
  const two = fold([
    ev("session.execution.failed", 10, "ses_two"),
    ev("session.execution.failed", 5, "ses_two"),
  ])
  check("two failures: not a loop", only(run(two), "drain-loop").length === 0)
  const old = fold([
    ev("session.execution.failed", 50, "ses_old"),
    ev("session.execution.failed", 45, "ses_old"),
    ev("session.execution.failed", 40, "ses_old"),
  ])
  check("failures older than the window do not count", only(run(old), "drain-loop").length === 0)
}

console.log("\n-- interrupted and failed: busy after terminal --")
{
  const interrupted = fold([ev("session.execution.started", 30, "ses_i"), ev("session.execution.interrupted", 12, "ses_i", {})], { ses_i: true })
  const out = run(interrupted, [], { mode: "unattended" })
  const bat = only(out, "busy-after-terminal")
  check("interrupted 12 min ago, still marked busy: report", bat.length === 1 && bat[0]?.rung === 6 && bat[0]?.act === true, bat)
  check("no busy-silent after a terminal", only(out, "busy-silent").length === 0)
  check("interrupted and not marked busy: nothing", only(run(fold([ev("session.execution.started", 30, "ses_u"), ev("session.execution.interrupted", 12, "ses_u")])), "busy-after-terminal").length === 0)
  const fresh = fold([ev("session.execution.started", 30, "ses_k"), ev("session.execution.interrupted", 5, "ses_k")], { ses_k: true })
  check("interrupted 5 min ago: not yet", only(run(fresh), "busy-after-terminal").length === 0)
  const restarted = fold(
    [ev("session.execution.started", 30, "ses_s"), ev("session.execution.failed", 15, "ses_s"), ev("session.execution.started", 12, "ses_s")],
    { ses_s: true },
  )
  check("a new start after the failure: not a stale busy mark", only(run(restarted), "busy-after-terminal").length === 0)
  const failed = fold([ev("session.execution.started", 30, "ses_fail"), ev("session.execution.failed", 12, "ses_fail")], { ses_fail: true })
  check("failed 12 min ago, still marked busy: report", only(run(failed), "busy-after-terminal")[0]?.rung === 6)
  const shut = fold(
    [ev("session.execution.started", 30, "ses_sd"), ev("session.execution.interrupted", 12, "ses_sd", { reason: "shutdown" })],
    { ses_sd: true },
  )
  check("shutdown interrupt keeps the busy mark on purpose: no report", only(run(shut), "busy-after-terminal").length === 0)
  const user = fold(
    [ev("session.execution.started", 30, "ses_ud"), ev("session.execution.interrupted", 12, "ses_ud", { reason: "user" })],
    { ses_ud: true },
  )
  check("user interrupt still marked busy: report", only(run(user), "busy-after-terminal")[0]?.rung === 6)
}

console.log("\n-- mcp-retry --")
{
  const m = base("ses_mcp", { mcp: [{ server: "github", failingSince: NOW - 90_000 }] })
  const out = run([m], [], { mode: "unattended" })
  const r = only(out, "mcp-retry")[0]
  check("MCP failing 90 s: rung 4, never automatic", r?.rung === 4 && r?.wouldAct === false && r?.act === false && r?.target === "github", r)
  const quick = run([base("ses_mcp2", { mcp: [{ server: "x", failingSince: NOW - 30_000 }] })])
  check("MCP failing 30 s: nothing", only(quick, "mcp-retry").length === 0)
}

console.log("\n-- global invariants --")
{
  const all = run(
    [
      fold([ev("session.execution.started", 40, "ses_g1"), ev("permission.asked", 9, "ses_g1", { id: "pp" })]),
      fold([ev("session.execution.started", 40, "ses_g2")]),
    ].flat(),
    [],
    { mode: "unattended" },
  )
  check("rung 5 is never produced", all.every((d) => d.rung !== 5))
  check("rungs 4 and 5 never act unattended", all.every((d) => !(d.act && (d.rung === 4 || d.rung === 5))))
  check("shadow never acts", run(fold([ev("session.execution.started", 40, "ses_sh")]), [], { mode: "shadow" }).every((d) => d.act === false))
}

console.log("\n-- fold --")
{
  const f = fold([
    ev("session.execution.started", 20, "ses_f1"),
    ev("session.tool.called", 19, "ses_f1", { id: "c1", tool: "bash" }),
    ev("session.tool.success", 18, "ses_f1", { id: "c1" }),
    ev("session.execution.failed", 17, "ses_f1"),
    ev("permission.asked", 16, "ses_f1", { id: "pa" }),
    ev("permission.replied", 15, "ses_f1", { id: "pa" }),
  ], { ses_f2: true })
  const s1 = f.find((s) => s.sessionID === "ses_f1")
  const s2 = f.find((s) => s.sessionID === "ses_f2")
  check("fold: tool cleared, permission cleared, failure recorded", s1?.runningTools.length === 0 && s1?.pending.length === 0 && s1?.drainFailures.length === 1)
  check("fold: no busySince after a terminal", s1?.busySince === undefined && s1?.lastTerminal?.type === "failed")
  check("fold: marks create a session with no events", s2?.marked === true)
  const unsorted = fold([ev("session.execution.started", 1, "ses_u2"), ev("session.execution.failed", 5, "ses_u2")])
  check("fold: events are sorted by time (start after the failure stays busy)", unsorted[0]?.busySince === ago(1) && unsorted[0]?.lastTerminal?.at === ago(5))
}

console.log("\n-- ledger --")
{
  const dir = mkdtempSync(join(tmpdir(), "apex-maint-"))
  const d: Detection = {
    sessionID: "ses_L",
    rootID: "ses_L",
    agent: "build",
    signal: "busy-silent",
    sinceMs: 25 * MIN,
    rung: 1,
    next: "nudge",
    wouldAct: true,
    act: false,
    reason: "x",
  }
  const e1: MaintEntry = entryOf(d, "shadow", "shadow", NOW)
  check("entryOf fills action and mode", e1.action === "nudge" && e1.mode === "shadow" && e1.wouldAct === true && e1.rung === 1)
  appendEntry(dir, e1)
  appendEntry(dir, { ...e1, at: Date.UTC(2027, 0, 3, 1, 0, 0), rung: 2, action: "interrupt", result: "ok" })
  appendEntry(dir, { ...e1, rung: 6, action: "report", result: "ok", target: "perm_9" })
  const files = readdirSync(join(dir, "maint")).sort()
  check("ledger files are per UTC month", files.join(",") === "ledger-2026-12.jsonl,ledger-2027-01.jsonl", files)
  const rows = readEntries(dir)
  check("read returns oldest month first, file order within a month", rows.map((r) => r.rung).join() === "1,6,2" && rows[1]?.target === "perm_9", rows)
  const before = readFileSync(join(dir, "maint", "ledger-2026-12.jsonl"), "utf8")
  appendEntry(dir, { ...e1, result: "ok" })
  const after = readFileSync(join(dir, "maint", "ledger-2026-12.jsonl"), "utf8")
  check("append never rewrites earlier lines", after.startsWith(before) && after.length > before.length)

  let rejected = 0
  for (const bad of [{ ...e1, rung: 7 }, { ...e1, signal: "nope" }, { ...e1, sessionID: "" }, { ...e1, at: Number.NaN }, { ...e1, wouldAct: "yes" as never }]) {
    try {
      validateEntry(bad as MaintEntry)
    } catch {
      rejected++
    }
  }
  check("invalid entries are rejected", rejected === 5, rejected)
  let oversize = false
  try {
    appendEntry(dir, { ...e1, result: "x".repeat(LINE_MAX_BYTES) })
  } catch {
    oversize = true
  }
  check("an oversized line is rejected, nothing written", oversize && readEntries(dir).length === 4)

  writeFileSync(join(dir, "maint", "ledger-2026-12.jsonl"), `${readFileSync(join(dir, "maint", "ledger-2026-12.jsonl"), "utf8")}{"at":`, "utf8")
  check("a truncated tail line is skipped", readEntries(dir).length === 4)
  check("a missing directory reads as empty", readEntries(join(dir, "absent")).length === 0 && !existsSync(join(dir, "absent")))
}

console.log("\n-- unattended: shadow gate --")
{
  // Shadow detections (distinct sessionID+at+signal+rung+target) and their reviews; a review row is mode "review", reviewOf = at.
  const shadowRow = (at: number, extra: Partial<GateRow> = {}): GateRow => ({
    mode: "shadow",
    result: "shadow",
    sessionID: "ses_g",
    at,
    signal: "busy-silent",
    rung: 1,
    wouldAct: true,
    ...extra,
  })
  const reviewRow = (of: number, verdict: string, extra: Partial<GateRow> = {}): GateRow => ({
    mode: REVIEW_MODE,
    result: verdict,
    sessionID: "ses_g",
    at: NOW,
    reviewOf: of,
    signal: "busy-silent",
    rung: 1,
    wouldAct: false,
    ...extra,
  })
  const gateRows = (reviewed: number, fp: number, unreviewed = 0) => {
    const rows: GateRow[] = []
    for (let i = 0; i < reviewed + unreviewed; i++) rows.push(shadowRow(NOW - (i + 1) * 1000))
    for (let i = 0; i < reviewed; i++) rows.push(reviewRow(NOW - (i + 1) * 1000, i < fp ? FALSE_POSITIVE : TRUE_POSITIVE))
    return rows
  }
  check("gate: 60 unreviewed detections is closed", !shadowGate(gateRows(0, 0, 60)).open)
  check("gate: 60 unreviewed counts detections, not reviews", shadowGate(gateRows(0, 0, 60)).detections === 60 && shadowGate(gateRows(0, 0, 60)).reviewed === 0)
  check("gate: 49 reviewed is closed", !shadowGate(gateRows(49, 0)).open)
  check("gate: 50 reviewed, no false positive, is open", shadowGate(gateRows(50, 0)).open)
  check("gate: 50 reviewed with 1 false positive is open", shadowGate(gateRows(50, 1)).open)
  check("gate: 50 reviewed with 2 false positives is closed", !shadowGate(gateRows(50, 2)).open)
  const replaced: GateRow[] = [
    shadowRow(NOW - 5000, { sessionID: "ses_r" }),
    reviewRow(NOW - 5000, FALSE_POSITIVE, { sessionID: "ses_r", at: NOW }),
    reviewRow(NOW - 5000, TRUE_POSITIVE, { sessionID: "ses_r", at: NOW + 1 }),
  ]
  const latest = shadowGate(replaced, { unattendedMinDetections: 1 })
  check("gate: a second review replaces the first", latest.reviewed === 1 && latest.falsePositives === 0, latest)
  check("gate: limits are config keys", shadowGate(gateRows(10, 0), { unattendedMinDetections: 10 }).open)

  // Only rows rungs 1-3 would act on count: rungs 4-6, suppressed rows, pending-human and report rows do not open the gate.
  const deep = (rung: number, extra: Partial<GateRow> = {}) => Array.from({ length: 50 }, (_, i) => shadowRow(NOW - (i + 1) * 1000, { rung, ...extra }))
  check("gate: rungs 4, 5 and 6 do not count", shadowGate(deep(4)).detections === 0 && shadowGate(deep(5)).detections === 0 && shadowGate(deep(6)).detections === 0)
  check("gate: suppressed rows (wouldAct false) do not count", shadowGate(deep(1, { wouldAct: false, result: "suppressed" })).detections === 0)
  check("gate: pending-human reports never open rungs 1-3", !shadowGate(deep(6, { signal: "pending-human" }), { unattendedMinDetections: 1 }).open)
  check("gate: non-shadow modes do not count", shadowGate(deep(1, { mode: "unattended" })).detections === 0)
  check("gate: 50 counted rungs 1-3 detections are counted (control)", shadowGate(deep(3, { signal: "job-silent", target: "j" })).detections === 50)
  // One tick can record several detections at the same `at`: each is its own detection, and a review judges only its own.
  const tick: GateRow[] = [
    shadowRow(NOW - 9000),
    shadowRow(NOW - 9000, { signal: "job-silent", rung: 3, target: "job_1" }),
    reviewRow(NOW - 9000, FALSE_POSITIVE),
  ]
  const tickGate = shadowGate(tick, { unattendedMinDetections: 1 })
  check("gate: two detections in one tick count as two", tickGate.detections === 2, tickGate)
  check("gate: a review judges only its own detection of the tick", tickGate.reviewed === 1 && tickGate.falsePositives === 1, tickGate)

  const silent25 = fold([ev("session.execution.started", 25, "ses_gt")])
  const closed = only(run(silent25, [], { mode: "unattended" }, CLOSED), "busy-silent")[0]
  check("closed gate: nudge is detected, wouldAct, not acted", closed?.rung === 1 && closed.wouldAct === true && closed.act === false && /gate closed/.test(closed.reason), closed)
  check("closed gate: missing gate is closed", only(run(silent25, [], { mode: "unattended" }, null), "busy-silent")[0]?.act === false)
  check("closed gate: supervised unaffected", only(run(silent25, [], { mode: "supervised" }, CLOSED), "busy-silent")[0]?.act === false)

  const act20 = fold([ev("session.execution.started", 21, "ses_gu")])
  const opened = only(run(act20, [], { mode: "unattended" }), "busy-silent")[0]
  check("open gate: nudge acts", opened?.rung === 1 && opened.act === true)

  const closedWarn = run(fold([ev("session.execution.started", 12, "ses_gw")]), [], { mode: "unattended" }, CLOSED)
  check("closed gate: report (rung 6) still reported", only(closedWarn, "busy-silent")[0]?.rung === 6 && only(closedWarn, "busy-silent")[0]?.act === true)

  // A subagent job: its child session is known (a job with no child session is never cancelled for silence alone).
  const sessions = (ago: number) =>
    [base("ses_jp", { childJobs: [{ jobID: "jp", childSessionID: "ses_jc", startedAt: NOW - ago * MIN }] }), base("ses_jc")]
  const j25 = only(run(sessions(25), [], { mode: "unattended", jobSilentMin: 20 }), "job-silent")[0]
  check("rung 3 at 25 min silent: not acted, even with jobSilentMin 20", j25?.rung === 3 && j25.act === false, j25)
  const j40 = only(run(sessions(40), [], { mode: "unattended", jobSilentMin: 20 }), "job-silent")[0]
  check("rung 3 at 40 min silent with open gate: acts", j40?.rung === 3 && j40.act === true, j40)
  const j40closed = only(run(sessions(40), [], { mode: "unattended" }, CLOSED), "job-silent")[0]
  check("rung 3 with closed gate: not acted", j40closed?.act === false)

  const mcp = run([base("ses_mg", { mcp: [{ server: "github", failingSince: NOW - 90_000 }] })], [], { mode: "unattended" })
  check("rung 4 never acts unattended, gate or not", only(mcp, "mcp-retry")[0]?.act === false)
  const drain = run([base("ses_dg", { drainFailures: [ago(1), ago(2), ago(3)] })], [], { mode: "unattended" }, CLOSED)
  check("rung 6 drain report acts with a closed gate", only(drain, "drain-loop")[0]?.act === true)
  const pendingOut = run([base("ses_pg", { marked: true, busySince: ago(20), pending: [{ kind: "permission", id: "pp", since: ago(8) }] })], [], { mode: "unattended" }, CLOSED)
  check("rung 6 pending notice acts with a closed gate", only(pendingOut, "pending-human")[0]?.act === true)
  check("closed gate: no rung 1-3 act anywhere", pendingOut.concat(drain, mcp, closedWarn).every((d) => !(d.act && d.rung <= 3)))

  // An interrupted execution (rung 2 ran, the turn ended `interrupted`) does not re-arm the ladder: the rate limit and cooldown hold.
  const interruptedNow = fold([ev("session.execution.started", 40, "ses_gi"), ev("session.execution.interrupted", 11, "ses_gi", { reason: "user" })], { ses_gi: true })
  const afterInterrupt = run(interruptedNow, [act("ses_gi", "busy-silent", 2, 2)], { mode: "unattended" })
  check("interrupted: rung 2 inside cooldown is not acted", only(afterInterrupt, "busy-after-terminal")[0]?.rung === 6 && !afterInterrupt.some((d) => d.act && d.rung <= 3))
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
