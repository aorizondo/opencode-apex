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
import { MAINT_ACTIONS, maintHandlers } from "../core/wb-maint-rpc.js"
import { readEntries } from "../core/maint-ledger.js"
import { DEFAULT_STUCK_OPTIONS, resolveOptions, type StuckOptions } from "../core/stuck-rules.js"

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
  cancels: string[]
  calls: string[]
  alerts: Array<Record<string, unknown>>
  out: Array<[string, string]>
  listCalls: number
}

function fakeState(): Fake {
  return { rows: [], logs: {}, jobs: [], permissions: {}, forms: {}, nudges: [], interrupts: [], cancels: [], calls: [], alerts: [], out: [], listCalls: 0 }
}

/** A busy session that started `startedMin` minutes ago and has said nothing since. */
function busy(f: Fake, id: string, startedMin: number): void {
  f.rows.push({ id, agent: "build", busy: true, updated: ago(startedMin) })
  f.logs[id] = [{ type: "session.execution.started", created: ago(startedMin), data: { sessionID: id } }]
}

function depsOf(f: Fake, options: Partial<StuckOptions>, ledgerDir: string): WatcherDeps {
  return {
    options: resolveOptions(options),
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
  await s.watcher.start()
  check("job silent 40 min: quiet cancel of j1", f.cancels.length === 1 && f.cancels[0] === "/api/experimental/job/j1/cancel?quiet=true", f.cancels)
  check("job silent: recorded as ok with the job as target", rowsIn(s.dir).some((r) => r.signal === "job-silent" && r.rung === 3 && r.result === "ok" && r.target === "j1"))
  s.release()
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
