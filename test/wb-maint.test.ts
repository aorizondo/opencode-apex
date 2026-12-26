/**
 * Stuck-agent watcher (maintenance.ts) and the maint.* handlers (core/wb-maint-rpc.ts): backfill from the session
 * log, the three modes, the per-hour cap, owner exclusivity, maint.act validation, handler shapes, and nothing
 * visible to the person in shadow. Fakes only: a fake session API, a fake server, a fake clock, and a temp ledger
 * directory. No real session is touched and the real apex state directory is not written.
 * Run: bun test/wb-maint.test.ts
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Stream } from "effect"
import { createWatcher, engage, registerMaintenance, toStuckEvent, type SessionRow, type WatcherDeps } from "../maintenance.js"
import { historyFrom, MAINT_ACTIONS, maintHandlers, reviewDetection } from "../core/wb-maint-rpc.js"
import { appendEntry, readEntries, type MaintEntry } from "../core/maint-ledger.js"
import { DEFAULT_STUCK_OPTIONS, FALSE_POSITIVE, REVIEW_MODE, TRUE_POSITIVE, resolveOptions, shadowGate, type StuckOptions } from "../core/stuck-rules.js"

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
const BASE = Date.UTC(2026, 11, 20, 10, 0, 0)
let clock = BASE
const now = () => clock
const ago = (m: number) => clock - m * MIN

interface Fake {
  rows: SessionRow[]
  logs: Record<string, Array<{ type: string; created: number; data: Record<string, unknown> }>>
  jobs: unknown[]
  permissions: Record<string, Array<{ id: string; created?: number }>>
  forms: Record<string, Array<{ id: string }>>
  nudges: string[]
  interrupts: string[]
  /** What `session.interrupt` answers: `interrupted`. False = nothing was running. */
  interruptOk: boolean
  cancels: string[]
  calls: string[]
  alerts: Array<Record<string, unknown>>
  out: Array<[string, string]>
  listCalls: number
}

function fakeState(): Fake {
  return { rows: [], logs: {}, jobs: [], permissions: {}, forms: {}, nudges: [], interrupts: [], interruptOk: true, cancels: [], calls: [], alerts: [], out: [], listCalls: 0 }
}

/**
 * Shadow history in the ledger for the unattended gate. `reviewed` shadow detections get a review row (the first
 * `falsePositives` of them are false positives); `unreviewed` more get none. Session `ses_seed` only.
 */
function seedShadow(dir: string, reviewed: number, falsePositives = 0, unreviewed = 0): void {
  const base = (at: number, mode: string, result: string, reviewOf?: number): MaintEntry => ({
    at,
    sessionID: "ses_seed",
    rootID: "ses_seed",
    agent: "build",
    signal: "busy-silent",
    rung: 1,
    action: "nudge",
    mode,
    wouldAct: mode === "shadow",
    result,
    ...(reviewOf !== undefined ? { reviewOf } : {}),
  })
  for (let i = 0; i < reviewed + unreviewed; i++) appendEntry(dir, base(BASE - (i + 1) * 1000, "shadow", "shadow"))
  for (let i = 0; i < reviewed; i++)
    appendEntry(dir, base(BASE + i, REVIEW_MODE, i < falsePositives ? FALSE_POSITIVE : TRUE_POSITIVE, BASE - (i + 1) * 1000))
}

/** A busy session that started `startedMin` minutes ago and has said nothing since. */
function busy(f: Fake, id: string, startedMin: number): void {
  f.rows.push({ id, agent: "build", busy: true, updated: ago(startedMin) })
  f.logs[id] = [{ type: "session.execution.started", created: ago(startedMin), data: { sessionID: id } }]
}

function depsOf(f: Fake, options: Partial<StuckOptions>, ledgerDir: string): WatcherDeps {
  return {
    // The earned gate (2.4.6) is what most cases exercise; 2.5.0-beta.1 made `open` the default, so a case that wants it says so.
    options: resolveOptions({ gate: "earned", ...options }),
    now,
    listSessions: async () => {
      f.listCalls++
      return f.rows
    },
    permissionsOf: async (id) => f.permissions[id] ?? [],
    formsOf: async (id) => f.forms[id] ?? [],
    server: async (path, method) => {
      f.calls.push(`${method} ${path}`)
      const log = /^\/api\/experimental\/session\/([^/]+)\/log$/.exec(path)
      if (log) return f.logs[decodeURIComponent(log[1] ?? "")] ?? []
      if (path.startsWith("/api/experimental/job?")) return { data: f.jobs }
      if (/^\/api\/experimental\/job\/[^/]+\/cancel\?quiet=true$/.test(path)) {
        f.cancels.push(path)
        return undefined
      }
      throw new Error(`unexpected ${method} ${path}`)
    },
    nudge: async (id) => {
      f.nudges.push(id)
    },
    interrupt: async (id) => {
      f.interrupts.push(id)
      return f.interruptOk
    },
    ledgerDir,
    schedule: () => () => {},
    log: (level, text) => {
      f.out.push([level, text])
    },
    alert: (payload) => {
      f.alerts.push(payload)
    },
  }
}

/** A watcher with its own temp ledger, owning the server (engage) until `release` is called. */
function open(f: Fake, options: Partial<StuckOptions>) {
  const dir = mkdtempSync(join(tmpdir(), "apex-wbmaint-"))
  const watcher = createWatcher(depsOf(f, options, dir))
  const release = engage(watcher)
  return { watcher, release, dir }
}

type Answer = Record<string, unknown>
const handlers = maintHandlers()
const H = (method: string, input: unknown): Promise<Answer> => (handlers[method] as (i: unknown) => Promise<Answer>)(input)
const rowsIn = (dir: string) => readEntries(dir)

console.log("\n-- event filter --")
{
  const tool = toStuckEvent("session.tool.called", { sessionID: "s1", callID: "c1", tool: "bash" }, 5)
  check("tool called: kept, with its call id and tool", tool?.id === "c1" && tool?.tool === "bash" && tool?.sessionID === "s1", tool)
  check("permission asked: the request id is the id", toStuckEvent("permission.asked", { sessionID: "s1", requestID: "p1" }, 5)?.id === "p1")
  check("unrelated event: dropped", toStuckEvent("message.updated", { sessionID: "s1" }, 5) === undefined)
  check("watched event without a session: dropped", toStuckEvent("session.execution.failed", {}, 5) === undefined)
}

console.log("\n-- backfill from the session log (drain rule, shadow) --")
{
  clock = BASE
  const f = fakeState()
  f.rows.push({ id: "ses_d", agent: "build", busy: false, updated: ago(5) })
  f.logs["ses_d"] = [12, 8, 4].map((m) => ({ type: "session.execution.failed", created: ago(m), data: { sessionID: "ses_d" } }))
  const s = open(f, { mode: "shadow" })
  await s.watcher.start()
  const rows = rowsIn(s.dir)
  check("backfill: the session log is read for a recent session", f.calls.includes("GET /api/experimental/session/ses_d/log"), f.calls)
  check("backfill: three failures in the window give a shadow drain-loop row", rows.some((r) => r.signal === "drain-loop" && r.sessionID === "ses_d" && r.result === "shadow" && r.rung === 6), rows)
  s.release()
}

console.log("\n-- shadow: records only, nothing visible --")
{
  clock = BASE
  const f = fakeState()
  busy(f, "ses_a", 25)
  const s = open(f, { mode: "shadow" })
  await s.watcher.start()
  const first = rowsIn(s.dir).find((r) => r.signal === "busy-silent")
  check("shadow: 25 min silent gives a rung 1 shadow row", first?.rung === 1 && first?.result === "shadow" && first?.mode === "shadow", first)
  check("shadow: no nudge, no interrupt", f.nudges.length === 0 && f.interrupts.length === 0)
  check("shadow: no alert", f.alerts.length === 0)
  check("shadow: only the start line is logged", f.out.length === 1 && f.out[0]?.[0] === "info" && f.out[0]?.[1].includes("started"), f.out)
  clock = BASE + 15 * MIN
  await s.watcher.tick()
  check("shadow: the ladder advances in simulation (rung 2 after cooldown)", rowsIn(s.dir).some((r) => r.signal === "busy-silent" && r.rung === 2 && r.result === "shadow"))
  check("shadow: still no action and no warning", f.nudges.length === 0 && f.interrupts.length === 0 && f.cancels.length === 0 && f.out.every((line) => line[0] === "info"))
  const stuck = (await H("maint.stuck", {})) as Answer & { sessions: Array<Record<string, unknown>> }
  check("maint.stuck: mode shadow, sessions listed", stuck.mode === "shadow" && Array.isArray(stuck.sessions) && stuck.sessions.length > 0, stuck)
  const row = stuck.sessions[0] ?? {}
  check("maint.stuck: session shape", ["sessionID", "rootID", "agent", "signal", "sinceMs", "rung", "next", "auto", "wouldAct"].every((k) => k in row), row)
  const history = (await H("maint.history", { days: 7 })) as Answer & { rows: unknown[]; shadow: { detections: number; falsePositiveMarks: number } }
  check("maint.history: rows and shadow totals", Array.isArray(history.rows) && history.shadow.detections >= 2 && history.shadow.falsePositiveMarks === 0, history)
  s.release()
}

console.log("\n-- supervised: reports only --")
{
  clock = BASE
  const f = fakeState()
  busy(f, "ses_p", 25)
  busy(f, "ses_r", 12)
  const s = open(f, { mode: "supervised" })
  await s.watcher.start()
  const rows = rowsIn(s.dir)
  check("supervised: rung 1 waits for the person (pending row)", rows.some((r) => r.sessionID === "ses_p" && r.rung === 1 && r.result === "pending"), rows)
  check("supervised: no nudge", f.nudges.length === 0)
  check("supervised: rung 6 is reported once", f.alerts.length === 1 && f.alerts[0]?.sessionID === "ses_r" && f.alerts[0]?.rung === 6, f.alerts)
  check("supervised: the report is logged as a warning", f.out.some((line) => line[0] === "warn" && line[1].includes("ses_r")), f.out)
  s.release()
}

console.log("\n-- unattended: rungs 1-3 act, the ladder advances --")
{
  clock = BASE
  const f = fakeState()
  busy(f, "ses_a", 25)
  const s = open(f, { mode: "unattended" })
  seedShadow(s.dir, 50)
  await s.watcher.start()
  check("unattended: 25 min silent nudges once", f.nudges.length === 1 && f.nudges[0] === "ses_a", f.nudges)
  check("unattended: the nudge is recorded as ok", rowsIn(s.dir).some((r) => r.rung === 1 && r.result === "ok" && r.mode === "unattended"))
  clock = BASE + 15 * MIN
  await s.watcher.tick()
  check("unattended: rung 2 interrupts with resume (after cooldown)", f.interrupts.length === 1 && f.interrupts[0] === "ses_a", f.interrupts)
  check("unattended: rung 2 is recorded as ok", rowsIn(s.dir).some((r) => r.rung === 2 && r.result === "ok"))
  s.release()
}

console.log("\n-- per-hour cap --")
{
  clock = BASE
  const f = fakeState()
  busy(f, "ses_a", 25)
  const s = open(f, { mode: "unattended", maxActionsPerHour: 1 })
  seedShadow(s.dir, 50)
  await s.watcher.start()
  clock = BASE + 15 * MIN
  await s.watcher.tick()
  check("cap 1: the second ladder action is not run", f.interrupts.length === 0, f.interrupts)
  check("cap 1: the blocked action is recorded as suppressed", rowsIn(s.dir).some((r) => r.rung === 2 && r.result === "suppressed"), rowsIn(s.dir))
  s.release()
}

console.log("\n-- rung 3: quiet job cancel for a silent child job --")
{
  clock = BASE
  const f = fakeState()
  f.rows.push({ id: "ses_p", agent: "build", busy: false, updated: ago(40) })
  f.jobs = [{ id: "j1", sessionID: "ses_p", childSessionID: "ses_c", kind: "subagent", status: "running", time: { started: ago(40) } }]
  const s = open(f, { mode: "unattended" })
  seedShadow(s.dir, 50)
  await s.watcher.start()
  check("job silent 40 min: quiet cancel of j1", f.cancels.length === 1 && f.cancels[0] === "/api/experimental/job/j1/cancel?quiet=true", f.cancels)
  check("job silent: recorded as ok with the job as target", rowsIn(s.dir).some((r) => r.signal === "job-silent" && r.rung === 3 && r.result === "ok" && r.target === "j1"))
  s.release()
}

console.log("\n-- rung 3 on an OpenCode that cannot cancel quietly (before 2.6.4) --")
{
  clock = BASE
  const f = fakeState()
  f.rows.push({ id: "ses_p", agent: "build", busy: false, updated: ago(40) })
  f.jobs = [{ id: "j1", sessionID: "ses_p", childSessionID: "ses_c", kind: "subagent", status: "running", time: { started: ago(40) } }]
  const dir = mkdtempSync(join(tmpdir(), "apex-wbmaint-"))
  seedShadow(dir, 50)
  const watcher = createWatcher({ ...depsOf(f, { mode: "unattended" }, dir), quietCancel: false })
  const release = engage(watcher)
  await watcher.start()
  check("the cancel still goes out", f.cancels.length === 1, f.cancels)
  const notices = f.out.filter(([level, text]) => level === "warn" && text.includes("cannot cancel a job quietly"))
  check("one warning says the session also gets OpenCode's notice", notices.length === 1, f.out)
  release()
}

console.log("\n-- pending permission: notify, never answer --")
{
  clock = BASE
  const f = fakeState()
  busy(f, "ses_q", 25)
  f.permissions["ses_q"] = [{ id: "p1", created: ago(8) }]
  const s = open(f, { mode: "unattended" })
  await s.watcher.start()
  check("pending 8 min: one notice (rung 6), no nudge", f.alerts.length === 1 && f.alerts[0]?.signal === "pending-human" && f.nudges.length === 0, f.alerts)
  check("pending: busy-silent is excluded", !rowsIn(s.dir).some((r) => r.signal === "busy-silent"))
  s.release()
}

console.log("\n-- owner exclusivity --")
{
  clock = BASE
  const fa = fakeState()
  const fb = fakeState()
  busy(fa, "ses_a", 25)
  busy(fb, "ses_b", 25)
  const dirA = mkdtempSync(join(tmpdir(), "apex-wbmaint-"))
  const dirB = mkdtempSync(join(tmpdir(), "apex-wbmaint-"))
  const w1 = createWatcher(depsOf(fa, { mode: "unattended" }, dirA))
  const release1 = engage(w1)
  const w2 = createWatcher(depsOf(fb, { mode: "shadow" }, dirB))
  const release2 = engage(w2)
  await w1.tick()
  check("the first owner was stopped: it checks nothing", fa.listCalls === 0, fa.listCalls)
  await w2.tick()
  check("the second owner runs", fb.listCalls === 1, fb.listCalls)
  release1()
  check("an old release does not drop the current owner", ((await H("maint.stuck", {})) as Answer).mode === "shadow")
  release2()
  check("no owner: maint.stuck says off", ((await H("maint.stuck", {})) as Answer).mode === "off")
}

console.log("\n-- maint.act: validation and limits --")
{
  clock = BASE
  const f = fakeState()
  busy(f, "ses_a", 25)
  const s = open(f, { mode: "shadow" })
  await s.watcher.start()
  // No extra tick: in shadow a tick would simulate rung 2 and use up the cap (shadow rows count as done).
  clock = BASE + 15 * MIN
  check("the action list is the four person actions", MAINT_ACTIONS.join(",") === "nudge,interrupt,job-cancel,report")
  const bad = (await H("maint.act", { sessionID: "", action: "nudge" })) as Answer
  check("act: empty session id refused", bad.code === "invalid-input", bad)
  const rung4 = (await H("maint.act", { sessionID: "ses_a", action: "mcp-reconnect" })) as Answer
  check("act: rung 4 is not an action here", rung4.code === "invalid-input", rung4)
  const unknown = (await H("maint.act", { sessionID: "ses_nope", action: "nudge" })) as Answer
  check("act: a session the watcher does not see", unknown.code === "unknown-session", unknown)
  const noJob = (await H("maint.act", { sessionID: "ses_a", action: "job-cancel" })) as Answer
  check("act: job-cancel with no running job", noJob.code === "no-target", noJob)
  const report = (await H("maint.act", { sessionID: "ses_a", action: "report" })) as Answer
  check("act: report by the person runs and alerts", report.status === "ok" && f.alerts.length === 1 && String(f.alerts[0]?.reason).includes("maint.act"), f.alerts)
  const nudge = (await H("maint.act", { sessionID: "ses_a", action: "nudge" })) as Answer
  check("act: nudge runs in shadow mode too", nudge.status === "ok" && f.nudges.length === 1, nudge)
  check("act: the person's action is recorded as manual", rowsIn(s.dir).some((r) => r.mode === "manual" && r.result === "ok" && r.rung === 1))
  const capped = (await H("maint.act", { sessionID: "ses_a", action: "interrupt" })) as Answer
  check("act: rate limit per session (2 ladder actions in the hour)", capped.code === "rate-limited", capped)
  s.release()
  const gone = (await H("maint.act", { sessionID: "ses_a", action: "nudge" })) as Answer
  check("act: no watcher running", gone.code === "not-running", gone)
}

console.log("\n-- nothing visible in shadow, with every kind of detection --")
{
  clock = BASE
  const f = fakeState()
  busy(f, "ses_a", 25)
  f.rows.push({ id: "ses_d", agent: "build", busy: false, updated: ago(5) })
  f.logs["ses_d"] = [12, 8, 4].map((m) => ({ type: "session.execution.failed", created: ago(m), data: { sessionID: "ses_d" } }))
  f.rows.push({ id: "ses_p", agent: "build", busy: false, updated: ago(40) })
  f.jobs = [{ id: "j1", sessionID: "ses_p", childSessionID: "ses_c", kind: "subagent", status: "running", time: { started: ago(40) } }]
  busy(f, "ses_q", 25)
  f.permissions["ses_q"] = [{ id: "p1", created: ago(9) }]
  const s = open(f, { mode: "shadow" })
  await s.watcher.start()
  clock = BASE + 2 * MIN
  await s.watcher.tick()
  clock = BASE + 3 * MIN
  await s.watcher.tick()
  const rows = rowsIn(s.dir)
  const signals = new Set(rows.map((r) => r.signal))
  check("shadow: every kind recorded", ["busy-silent", "drain-loop", "job-silent", "pending-human"].every((k) => signals.has(k)), [...signals])
  check("shadow: every row is a shadow row", rows.length > 0 && rows.every((r) => r.mode === "shadow" && (r.result === "shadow" || r.result === "suppressed")), rows)
  check("shadow: no alert, no nudge, no interrupt, no cancel", f.alerts.length === 0 && f.nudges.length === 0 && f.interrupts.length === 0 && f.cancels.length === 0)
  check("shadow: no mutating request to the server", f.calls.every((c) => c.startsWith("GET ")), f.calls)
  check("shadow: one info line and nothing else, however many checks", f.out.length === 1 && f.out[0]?.[0] === "info", f.out)
  s.release()
}

console.log("\n-- unattended: the shadow gate decides whether rungs 1-3 act --")
{
  clock = BASE
  const f = fakeState()
  busy(f, "ses_a", 25)
  const s = open(f, { mode: "unattended" })
  await s.watcher.start()
  clock = BASE + 15 * MIN
  await s.watcher.tick()
  check("closed gate (no history): nothing acts", f.nudges.length === 0 && f.interrupts.length === 0 && f.cancels.length === 0, f)
  check("closed gate: the nudge is recorded as gated, not ok", rowsIn(s.dir).some((r) => r.rung === 1 && r.result === "gated" && r.mode === "unattended"), rowsIn(s.dir))
  const stuck = (await H("maint.stuck", {})) as Answer & { gate: { open: boolean; reviewed: number } }
  check("maint.stuck reports the gate", stuck.gate?.open === false && stuck.gate?.reviewed === 0, stuck)
  check("closed gate: maint.stuck says auto false", (stuck as unknown as { sessions: Array<{ auto: boolean; wouldAct: boolean }> }).sessions.every((x) => x.auto === false && x.wouldAct === true))
  s.release()
}

{
  clock = BASE
  const f = fakeState()
  busy(f, "ses_a", 25)
  const s = open(f, { mode: "unattended" })
  seedShadow(s.dir, 49)
  await s.watcher.start()
  check("49 shadow detections: gate closed, no nudge", f.nudges.length === 0, f.nudges)
  s.release()
}

{
  clock = BASE
  const f = fakeState()
  busy(f, "ses_a", 25)
  const s = open(f, { mode: "unattended" })
  seedShadow(s.dir, 50, 1)
  await s.watcher.start()
  check("50 detections + 1 false positive (1 per 50): gate open, nudge runs", f.nudges.length === 1, f.nudges)
  s.release()
}

{
  clock = BASE
  const f = fakeState()
  busy(f, "ses_a", 25)
  const s = open(f, { mode: "unattended" })
  seedShadow(s.dir, 50, 2)
  await s.watcher.start()
  check("50 detections + 2 false positives: gate closed, nothing acts", f.nudges.length === 0, f.nudges)
  s.release()
}

{
  clock = BASE
  const f = fakeState()
  busy(f, "ses_a", 25)
  busy(f, "ses_b", 25)
  const s = open(f, { mode: "unattended", maxActionsPerHour: 1 })
  seedShadow(s.dir, 50)
  await s.watcher.start()
  check("cap is per session: ses_a and ses_b are each nudged once", f.nudges.length === 2 && f.nudges.includes("ses_a") && f.nudges.includes("ses_b"), f.nudges)
  s.release()
}

{
  clock = BASE
  const f = fakeState()
  f.rows.push({ id: "ses_p2", agent: "build", busy: false, updated: ago(25) })
  f.jobs = [{ id: "j2", sessionID: "ses_p2", childSessionID: "ses_c2", kind: "subagent", status: "running", time: { started: ago(25) } }]
  const s = open(f, { mode: "unattended", jobSilentMin: 20 })
  seedShadow(s.dir, 50)
  await s.watcher.start()
  check("rung 3 at 25 min silent, jobSilentMin 20: no cancel (30 min rule)", f.cancels.length === 0, f.cancels)
  check("rung 3 too early is recorded as gated", rowsIn(s.dir).some((r) => r.signal === "job-silent" && r.rung === 3 && r.result === "gated"), rowsIn(s.dir))
  s.release()
}

{
  clock = BASE
  const f = fakeState()
  busy(f, "ses_a", 25)
  f.interruptOk = false
  const s = open(f, { mode: "unattended" })
  seedShadow(s.dir, 50)
  await s.watcher.start()
  clock = BASE + 15 * MIN
  await s.watcher.tick()
  const row = rowsIn(s.dir).find((r) => r.rung === 2)
  check("interrupted:false: rung 2 is called once and recorded as an error", f.interrupts.length === 1 && row?.result.startsWith("error:") === true, row)
  check("interrupted:false: not counted as an executed action (only the nudge is)", rowsIn(s.dir).filter((r) => r.sessionID === "ses_a" && r.rung <= 3 && (r.result === "ok" || r.result === "shadow")).length === 1, rowsIn(s.dir))
  s.release()
}

console.log("\n-- review: maint.review, the gate reads reviewed detections only --")
{
  clock = BASE
  const f = fakeState()
  busy(f, "ses_a", 25)
  const s = open(f, { mode: "unattended" })
  seedShadow(s.dir, 0, 0, 60)
  await s.watcher.start()
  check("60 unreviewed detections: gate closed, nothing acts", f.nudges.length === 0 && f.interrupts.length === 0, f)
  check("60 unreviewed detections: gate closed in history", historyFrom(s.dir, 7, BASE).gate.open === false && historyFrom(s.dir, 7, BASE).shadow.reviewed === 0)
  s.release()
}

{
  const dir = mkdtempSync(join(tmpdir(), "apex-review-"))
  const at = BASE - 5000
  appendEntry(dir, { at, sessionID: "ses_rv", rootID: "ses_rv", agent: "build", signal: "busy-silent", rung: 1, action: "nudge", mode: "shadow", wouldAct: true, result: "shadow" })
  const first = reviewDetection(dir, { sessionID: "ses_rv", at, verdict: FALSE_POSITIVE }, BASE)
  check("review: status ok, echoing the detection time", first.status === "ok" && first.reviewOf === at, first)
  const reviews = readEntries(dir).filter((r) => r.mode === REVIEW_MODE)
  check("review: a review row is written, linked by reviewOf", reviews.length === 1 && reviews[0]?.reviewOf === at && reviews[0]?.result === FALSE_POSITIVE && reviews[0]?.wouldAct === false, reviews)
  const second = reviewDetection(dir, { sessionID: "ses_rv", at, verdict: TRUE_POSITIVE }, BASE + 1)
  check("re-review: status ok, and the latest verdict counts", second.status === "ok" && shadowGate(readEntries(dir), { unattendedMinDetections: 1 }).falsePositives === 0)
  check("re-review: the first review is kept in the ledger (append-only)", readEntries(dir).filter((r) => r.mode === REVIEW_MODE).length === 2)
  const unknown = reviewDetection(dir, { sessionID: "ses_nope", at, verdict: FALSE_POSITIVE }, BASE)
  check("review: an unknown detection answers not-found", unknown.code === "not-found", unknown)
  const badVerdict = reviewDetection(dir, { sessionID: "ses_rv", at, verdict: "maybe" }, BASE)
  check("review: a bad verdict is refused", badVerdict.code === "invalid-input", badVerdict)
  const history = historyFrom(dir, 7, BASE, { unattendedMinDetections: 1 })
  check("history: reviewed, falsePositiveMarks and gate", history.shadow.reviewed === 1 && history.shadow.falsePositiveMarks === 0 && history.gate.open === true, history.shadow)
}

{
  const dir = mkdtempSync(join(tmpdir(), "apex-review-gate-"))
  seedShadow(dir, 50, 2)
  check("gate via history: 50 reviewed with 2 false positives is closed", historyFrom(dir, 7, BASE).gate.open === false)
  const reviewed = (await H("maint.review", { sessionID: "ses_nope", at: 1, verdict: FALSE_POSITIVE })) as Answer
  check("maint.review handler: unknown detection, not-found (writes nothing)", reviewed.code === "not-found", reviewed)
}

{
  // Two detections recorded by one tick: a review must name its own detection, and never judges the other one.
  const dir = mkdtempSync(join(tmpdir(), "apex-review-tick-"))
  const at = BASE - 9000
  const tickRow = (signal: string, rung: number, target?: string): MaintEntry => ({
    at,
    sessionID: "ses_tk",
    rootID: "ses_tk",
    agent: "build",
    signal,
    rung,
    action: "x",
    mode: "shadow",
    wouldAct: true,
    result: "shadow",
    ...(target !== undefined ? { target } : {}),
  })
  appendEntry(dir, tickRow("busy-silent", 1))
  appendEntry(dir, tickRow("job-silent", 3, "job_1"))
  const amb = reviewDetection(dir, { sessionID: "ses_tk", at, verdict: FALSE_POSITIVE }, BASE)
  check("tick: two detections and no signal: ambiguous, writes nothing", amb.code === "ambiguous" && readEntries(dir).every((r) => r.mode !== REVIEW_MODE), amb)
  const named = reviewDetection(dir, { sessionID: "ses_tk", at, verdict: FALSE_POSITIVE, signal: "job-silent", rung: 3, target: "job_1" }, BASE)
  check("tick: naming the detection reviews it", named.status === "ok" && named.signal === "job-silent", named)
  const reviews = readEntries(dir).filter((r) => r.mode === REVIEW_MODE)
  check("tick: the review row copies the named detection", reviews.length === 1 && reviews[0]?.target === "job_1" && reviews[0]?.rung === 3, reviews)
  const gate = shadowGate(readEntries(dir), { unattendedMinDetections: 1 })
  check("tick: the other detection stays unreviewed", gate.detections === 2 && gate.reviewed === 1 && gate.falsePositives === 1, gate)
  const absent = reviewDetection(dir, { sessionID: "ses_tk", at, verdict: TRUE_POSITIVE, signal: "drain-loop" }, BASE)
  check("tick: a named detection that does not exist: not-found", absent.code === "not-found", absent)
}

console.log("\n-- the bus is server-wide: another directory's events are never evidence --")
{
  clock = BASE
  const f = fakeState()
  busy(f, "ses_a", 25)
  const s = open(f, { mode: "shadow" })
  await s.watcher.start()
  // Session ses_foreign belongs to another directory: its session list never names it.
  s.watcher.ingest({ type: "session.execution.started", data: { sessionID: "ses_foreign" } })
  s.watcher.ingest({ type: "session.tool.called", data: { sessionID: "ses_foreign", callID: "c9", tool: "bash" } })
  s.watcher.ingest({ type: "permission.asked", data: { sessionID: "ses_foreign", requestID: "p9" } })
  s.watcher.ingest({ type: "session.execution.started", data: { sessionID: "ses_a" } })
  clock = BASE + 15 * MIN
  await s.watcher.tick()
  check("foreign events: no row names the other directory's session", rowsIn(s.dir).every((r) => r.sessionID !== "ses_foreign"), rowsIn(s.dir))
  check("foreign events: no alert for it", f.alerts.every((a) => a.sessionID !== "ses_foreign"), f.alerts)
  check("foreign events: the watcher does not see the session", ((await H("maint.act", { sessionID: "ses_foreign", action: "nudge" })) as Answer).code === "unknown-session")
  check("own events still count: ses_a has rows", rowsIn(s.dir).some((r) => r.sessionID === "ses_a"))
  s.release()
}

console.log("\n-- a session created since the last tick: its first events are kept, then owned --")
{
  clock = BASE
  const f = fakeState()
  busy(f, "ses_a", 25)
  const s = open(f, { mode: "shadow" })
  await s.watcher.start()
  // ses_new is not in the session list yet (it appears on the next tick): its failures wait, they are not lost.
  clock = BASE - 8 * MIN
  s.watcher.ingest({ type: "session.execution.failed", data: { sessionID: "ses_new" } })
  clock = BASE - 5 * MIN
  s.watcher.ingest({ type: "session.execution.failed", data: { sessionID: "ses_new" } })
  clock = BASE - 2 * MIN
  s.watcher.ingest({ type: "session.execution.failed", data: { sessionID: "ses_new" } })
  clock = BASE - 1 * MIN
  s.watcher.ingest({ type: "session.execution.failed", data: { sessionID: "ses_foreign" } })
  clock = BASE
  f.rows.push({ id: "ses_new", agent: "build", busy: false, updated: ago(1) })
  await s.watcher.tick()
  const row = rowsIn(s.dir).find((r) => r.sessionID === "ses_new" && r.signal === "drain-loop")
  check("held events: once the session is listed, its three failures give a drain-loop row", row?.rung === 6 && row?.result === "shadow", rowsIn(s.dir))
  check("held events: a session that never appears in the list stays out", rowsIn(s.dir).every((r) => r.sessionID !== "ses_foreign"))
  s.release()
}

console.log("\n-- registerMaintenance with mode off --")
{
  let subscribed = false
  const ctx = {
    location: { directory: "/tmp/apex-none" },
    event: {
      subscribe: () => {
        subscribed = true
        return Stream.empty
      },
    },
  }
  await Effect.runPromise(Effect.scoped(registerMaintenance(ctx as never, { stuck: { ...DEFAULT_STUCK_OPTIONS, mode: "off" } } as never)))
  check("mode off: no subscription and no watcher", !subscribed && ((await H("maint.stuck", {})) as Answer).mode === "off")
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
