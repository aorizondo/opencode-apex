/**
 * The stuck watcher (maintenance.ts) on swarm children, 2.4.7: the three new rules through the real watcher with
 * fakes (session API, job list, clock, temp ledger), every mode, the note texts and who gets them, the guards that
 * keep a note away from a session the person writes in or stopped, the caps, the open gate closing itself and
 * staying closed across a restart, reopening, `standalone`, and the cost of a check on a large synthetic server.
 * No real session is touched and the real apex state directory is not written.
 * Run: bun test/wb-maint-children.test.ts
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Stream } from "effect"
import { createWatcher, engage, orphanNote, registerMaintenance, rowsOf, type NudgeRequest, type SessionRow, type WatcherDeps } from "../maintenance.js"
import { isSensitiveConfigPath } from "../core/config.js"
import { appendEntry, readEntries, type MaintEntry } from "../core/maint-ledger.js"
import { maintHandlers, reopenGate, reviewDetection } from "../core/wb-maint-rpc.js"
import { DEFAULT_STUCK_OPTIONS, FALSE_POSITIVE, GATE_CLOSED, GATE_MODE, REVIEW_MODE, TRUE_POSITIVE, resolveOptions, type StuckOptions } from "../core/stuck-rules.js"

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
const BASE = Date.UTC(2026, 11, 22, 10, 0, 0)
let clock = BASE
const ago = (m: number) => clock - m * MIN

type LogEvent = { type: string; created: number; data: Record<string, unknown> }
interface Fake {
  rows: SessionRow[]
  logs: Record<string, LogEvent[]>
  jobs: unknown[]
  /** What the server's own history and inbox of a session say. Undefined: that call fails. */
  messages: Record<string, unknown[] | undefined>
  inbox: Record<string, unknown[] | undefined>
  reads: string[]
  permissions: Record<string, Array<{ id: string; created?: number }>>
  notes: Array<{ id: string; request?: NudgeRequest }>
  interrupts: string[]
  cancels: string[]
  alerts: Array<Record<string, unknown>>
  out: Array<[string, string]>
}
const fakeState = (): Fake => ({ rows: [], logs: {}, jobs: [], messages: {}, inbox: {}, reads: [], permissions: {}, notes: [], interrupts: [], cancels: [], alerts: [], out: [] })

const log = (id: string, type: string, m: number, data: Record<string, unknown> = {}): LogEvent => ({ type, created: ago(m), data: { sessionID: id, ...data } })
const started = (id: string, m: number) => log(id, "session.execution.started", m)
const ended = (id: string, m: number, type = "succeeded", reason?: string) => log(id, `session.execution.${type}`, m, reason ? { reason } : {})
const report = (parent: string, child: string, m: number, inboxID = `inb_${child}`) =>
  log(parent, "session.inbox.enqueued", m, { inboxID, item: { type: "synthetic", delivery: "steer", payload: { text: "report", metadata: { source: "subagent", childID: child, agent: "fixer", state: "completed" } } } })
const prompt = (id: string, m: number) => log(id, "session.inbox.enqueued", m, { inboxID: `u_${id}_${m}`, item: { type: "user", payload: { text: "hello" } } })

/** The standard stalled swarm: `boss` idle `bossIdle` min, `kid` idle since `kidIdle` min with no report. */
function swarm(f: Fake, kidIdle = 8, bossIdle = 30): void {
  f.rows.push({ id: "boss", agent: "build", busy: false, updated: ago(bossIdle) }, { id: "kid", parentID: "boss", agent: "fixer", busy: false, updated: ago(kidIdle) })
  f.logs.boss = [started("boss", bossIdle + 10), ended("boss", bossIdle)]
  f.logs.kid = [started("kid", kidIdle + 12), ended("kid", kidIdle)]
}

function depsOf(f: Fake, options: Partial<StuckOptions>, ledgerDir: string): WatcherDeps {
  return {
    // The earned gate (2.4.6) is what most cases exercise; 2.5.0-beta.1 made `open` the default, so a case that wants it says so.
    options: resolveOptions({ gate: "earned", ...options }),
    now: () => clock,
    listSessions: async () => f.rows,
    permissionsOf: async (id) => f.permissions[id] ?? [],
    formsOf: async () => [],
    server: async (path, method) => {
      const logPath = /^\/api\/experimental\/session\/([^/]+)\/log$/.exec(path)
      if (logPath) return f.logs[decodeURIComponent(logPath[1] ?? "")] ?? []
      const kept = /^\/api\/session\/([^/]+)\/(message|inbox)(?:\?limit=100&order=desc)?$/.exec(path)
      if (kept) {
        f.reads.push(path)
        const store = kept[2] === "message" ? f.messages : f.inbox
        const id = decodeURIComponent(kept[1] ?? "")
        if (id in store && store[id] === undefined) throw new Error("unavailable")
        return { data: store[id] ?? [] }
      }
      if (path.startsWith("/api/experimental/job?")) return { data: f.jobs }
      if (/^\/api\/experimental\/job\/[^/]+\/cancel\?quiet=true$/.test(path)) {
        f.cancels.push(path)
        return undefined
      }
      throw new Error(`unexpected ${method} ${path}`)
    },
    nudge: async (id, request) => {
      f.notes.push({ id, ...(request ? { request } : {}) })
    },
    interrupt: async (id) => {
      f.interrupts.push(id)
      return true
    },
    ledgerDir,
    schedule: () => () => {},
    log: (level, text) => {
      f.out.push([level, text])
    },
    alert: (payload) => {
      f.alerts.push(payload)
    },
    describeChild: (_o, _r, childID) => (childID === "kid" ? 'step 3 "Add the endpoint"' : undefined),
  }
}

const newDir = () => mkdtempSync(join(tmpdir(), "apex-wbkids-"))
function open(f: Fake, options: Partial<StuckOptions>, dir = newDir()) {
  const watcher = createWatcher(depsOf(f, options, dir))
  const release = engage(watcher)
  return { watcher, release, dir }
}
const rowsIn = (dir: string) => readEntries(dir)
const bySignal = (dir: string, signal: string) => rowsIn(dir).filter((r) => r.signal === signal)

/** Shadow history so the earned gate opens (as wb-maint.test.ts does). */
function seedShadow(dir: string, reviewed: number): void {
  const base = (at: number, mode: string, result: string, reviewOf?: number): MaintEntry => ({ at, sessionID: "ses_seed", rootID: "ses_seed", agent: "build", signal: "busy-silent", rung: 1, action: "nudge", mode, wouldAct: mode === "shadow", result, ...(reviewOf !== undefined ? { reviewOf } : {}) })
  for (let i = 0; i < reviewed; i++) appendEntry(dir, base(BASE - (i + 1) * 1000, "shadow", "shadow"))
  for (let i = 0; i < reviewed; i++) appendEntry(dir, base(BASE + i, REVIEW_MODE, TRUE_POSITIVE, BASE - (i + 1) * 1000))
}

console.log("\n-- shadow: records, nothing is sent --")
{
  clock = BASE
  const f = fakeState()
  swarm(f)
  const s = open(f, { mode: "shadow" })
  await s.watcher.start()
  const row = bySignal(s.dir, "idle-no-report")[0]
  check("idle child, no report: a shadow row on the child, rung 1 nudge", row?.sessionID === "kid" && row.mode === "shadow" && row.result === "shadow" && row.rung === 1 && row.action === "nudge", rowsIn(s.dir))
  check("shadow: no note, no alert, no interrupt", f.notes.length === 0 && f.alerts.length === 0 && f.interrupts.length === 0)
  check("the orchestrator is not named (the child's note comes first)", bySignal(s.dir, "orphaned-children").length === 0)
  s.release()
}

console.log("\n-- a report event that was missed is looked up before anything is flagged --")
{
  const kept = (m: number, childID = "kid", id = "msg_r") => ({ id, type: "synthetic", time: { created: ago(m) }, metadata: { source: "subagent", childID, state: "completed" } })
  const queued = (m: number) => ({ id: "inb_q", type: "synthetic", time: { created: ago(m) }, payload: { text: "report", metadata: { source: "subagent", childID: "kid", state: "completed" } } })
  const run = async (set: (f: Fake) => void) => {
    clock = BASE
    const f = fakeState()
    swarm(f)
    set(f)
    const s = open(f, { mode: "shadow" })
    await s.watcher.start()
    const first = { kid: bySignal(s.dir, "idle-no-report").length, boss: bySignal(s.dir, "orphaned-children").length, reads: f.reads.length }
    clock = BASE + 31_000
    await s.watcher.tick()
    const again = f.reads.length - first.reads
    s.release()
    return { ...first, again }
  }
  const nothing = await run(() => undefined)
  check("neither history nor inbox has it: still flagged", nothing.kid === 1 && nothing.reads === 2, nothing)
  const read = await run((f) => (f.messages.boss = [kept(8)]))
  check("the parent's history has the report: not flagged, and not looked up again", read.kid === 0 && read.boss === 0 && read.again === 0, read)
  const waiting = await run((f) => (f.inbox.boss = [queued(8)]))
  check("the report waits in the parent's inbox: the child is not flagged", waiting.kid === 0, waiting)
  const old = await run((f) => (f.messages.boss = [kept(60)]))
  check("a report from an earlier run does not count", old.kid === 1, old)
  const other = await run((f) => (f.messages.boss = [kept(8, "kid2")]))
  check("another child's report does not count", other.kid === 1, other)
  const down = await run((f) => (f.messages.boss = undefined))
  check("the history cannot be read: unknown, not flagged", down.kid === 0 && down.boss === 0, down)
  const long = await run((f) => (f.messages.boss = Array.from({ length: 100 }, (_, i) => ({ id: `m${i}`, type: "assistant", time: { created: ago(1) } }))))
  check("the page does not reach back to the child's run: unknown, not flagged", long.kid === 0, long)
  const fine = await run((f) => f.logs.boss!.push(report("boss", "kid", 8)))
  check("with the event seen, the child is never looked up", fine.kid === 0 && fine.reads <= 2, fine)
}

console.log("\n-- supervised: pending for the person --")
{
  clock = BASE
  const f = fakeState()
  swarm(f)
  const s = open(f, { mode: "supervised" })
  await s.watcher.start()
  check("supervised: the child's note is pending, nothing is sent", bySignal(s.dir, "idle-no-report")[0]?.result === "pending" && f.notes.length === 0, rowsIn(s.dir))
  s.release()
}

console.log("\n-- unattended, earned gate: the child's own note, in its own session, silent and waking --")
{
  clock = BASE
  const f = fakeState()
  swarm(f)
  const dir = newDir()
  seedShadow(dir, 50)
  const s = open(f, { mode: "unattended" }, dir)
  await s.watcher.start()
  const note = f.notes.find((n) => n.id === "kid")
  check("the note goes to the CHILD, waking it (the session is idle)", f.notes.length === 1 && note?.request?.wake === true, f.notes)
  check("it asks for the report or a NEEDS block", /report/.test(note?.request?.text ?? "") && /NEEDS/.test(note?.request?.text ?? ""), note)
  check("recorded as ok on the child", bySignal(dir, "idle-no-report").some((r) => r.sessionID === "kid" && r.result === "ok" && r.mode === "unattended"))
  await s.watcher.tick()
  check("the next pass does not send it again", f.notes.length === 1)
  clock = BASE + 9 * MIN
  f.logs.kid = [...(f.logs.kid ?? [])]
  await s.watcher.tick()
  check("9 min later, still stalled: the report to the person goes out (rung 6), no second note to the child", f.notes.filter((n) => n.id === "kid").length === 1 && bySignal(dir, "idle-no-report").some((r) => r.rung === 6 && r.result === "ok") && f.alerts.some((a) => a.signal === "idle-no-report"), { rows: rowsIn(dir), alerts: f.alerts })
  s.release()
}

console.log("\n-- unattended, earned gate closed: it waits --")
{
  clock = BASE
  const f = fakeState()
  swarm(f)
  const s = open(f, { mode: "unattended" })
  await s.watcher.start()
  check("no reviewed shadow detections: gated, nothing sent", bySignal(s.dir, "idle-no-report")[0]?.result === "gated" && f.notes.length === 0, rowsIn(s.dir))
  s.release()
}

console.log("\n-- the orchestrator's note: concrete, only when it must decide --")
{
  clock = BASE
  const f = fakeState()
  swarm(f, 20, 25)
  const dir = newDir()
  seedShadow(dir, 50)
  // The child was already noted 12 min ago and did not answer.
  appendEntry(dir, { at: ago(12), sessionID: "kid", rootID: "boss", agent: "fixer", signal: "idle-no-report", rung: 1, action: "nudge", mode: "unattended", wouldAct: true, result: "ok" })
  const s = open(f, { mode: "unattended" }, dir)
  await s.watcher.start()
  const note = f.notes.find((n) => n.id === "boss")
  check("the child did not answer its note: the orchestrator is noted, waking it", note?.request?.wake === true, f.notes)
  check("the note names the child, its plan step, its state and since when", /fixer sessionID kid \(step 3 "Add the endpoint"\)/.test(note?.request?.text ?? "") && /no report arrived/.test(note?.request?.text ?? "") && /for 20 min/.test(note?.request?.text ?? ""), note?.request?.text)
  check("and says what it can do, not 'check your agents'", /answer it in its own session|re-delegate/.test(note?.request?.text ?? "") && !/check your agents/i.test(note?.request?.text ?? ""))
  check("recorded on the orchestrator with the child as target", bySignal(dir, "orphaned-children").some((r) => r.sessionID === "boss" && r.target === "kid" && r.result === "ok"), rowsIn(dir))
  s.release()

  const f2 = fakeState()
  swarm(f2, 3, 25)
  f2.logs.boss = [started("boss", 40), started("kid", 35), ended("kid", 20), report("boss", "kid", 19), ended("boss", 18)]
  f2.logs.kid = [started("kid", 35), ended("kid", 20)]
  const dir2 = newDir()
  seedShadow(dir2, 50)
  const s2 = open(f2, { mode: "unattended" }, dir2)
  await s2.watcher.start()
  const n2 = f2.notes.find((n) => n.id === "boss")
  check("a report sits unread in an idle orchestrator's inbox: it is noted (and the child, which did report, is not)", n2 !== undefined && !f2.notes.some((n) => n.id === "kid") && /report is unread/.test(n2.request?.text ?? ""), f2.notes)
  s2.release()

  check("orphanNote with no plan step: the agent and the id only", /- fixer sessionID kid: /.test(orphanNote([{ childID: "kid", agent: "fixer", state: "no-report", sinceMs: 5 * MIN }], () => undefined)))
}

console.log("\n-- never reaches a session the person writes in, nor wakes one the person stopped --")
{
  const noteSent = async (mutate: (f: Fake) => void, target = "kid"): Promise<{ sent: boolean; rows: MaintEntry[] }> => {
    clock = BASE
    const f = fakeState()
    swarm(f)
    mutate(f)
    const dir = newDir()
    seedShadow(dir, 50)
    const s = open(f, { mode: "unattended" }, dir)
    await s.watcher.start()
    s.release()
    return { sent: f.notes.some((n) => n.id === target), rows: rowsIn(dir) }
  }
  check("control: the same swarm without a guard gets its note", (await noteSent(() => {})).sent)
  check("the person wrote in the child 2 min ago: no note", !(await noteSent((f) => f.logs.boss && (f.logs.kid = [...f.logs.kid!, prompt("kid", 2)]))).sent)
  check("the person stopped the child (interrupted, reason user, no action of apex's): no note", !(await noteSent((f) => (f.logs.kid = [started("kid", 20), ended("kid", 8, "interrupted", "user")]))).sent)
  check("…but apex's own interrupt (a ledger row) is not the person's", await (async () => {
    clock = BASE
    const f = fakeState()
    swarm(f)
    f.logs.kid = [started("kid", 20), ended("kid", 8, "interrupted", "user")]
    const dir = newDir()
    seedShadow(dir, 50)
    appendEntry(dir, { at: ago(8) - 3000, sessionID: "kid", rootID: "boss", agent: "fixer", signal: "busy-silent", rung: 2, action: "interrupt", mode: "unattended", wouldAct: true, result: "ok" })
    const s = open(f, { mode: "unattended" }, dir)
    await s.watcher.start()
    s.release()
    return f.notes.some((n) => n.id === "kid")
  })())
  check("the child's parent session is archived: no note", !(await noteSent((f) => (f.rows[0]!.archived = true))).sent)
  check("the child is archived: no note", !(await noteSent((f) => (f.rows[1]!.archived = true))).sent)
  check("a revert is staged on the child: no note", !(await noteSent((f) => (f.rows[1]!.reverted = true))).sent)
  check("a helper session (marked by the session list): no note", !(await noteSent((f) => (f.rows[1]!.helper = true))).sent)
  const listed = rowsOf([
    { id: "a1", parentID: "p", agent: "apex-advisor", time: { updated: 1 } },
    { id: "a2", parentID: "p", agent: "fixer", metadata: { codemodeAgent: { childID: "a2", structured: false } }, time: { updated: 1 } },
    { id: "ses_aut_1", parentID: "p", agent: "fixer", time: { updated: 1 } },
    { id: "a4", parentID: "p", agent: "fixer", time: { updated: 1, archived: 5 }, revert: { messageID: "m" } },
    { id: "a5", parentID: "p", agent: "fixer", time: { updated: 1, busy: 2 } },
    { id: "a6", parentID: "p", agent: "explore", metadata: { apexFanout: { kind: "agent", role: "explore" } }, time: { updated: 1 } },
  ])
  check("the session list marks apex helpers, Code Mode workers and automation runs as helpers", listed.slice(0, 3).every((r) => r.helper === true), listed)
  check("a fan-out child (apex_agent, metadata.apexFanout) is a helper too: it never sends the native report, so it is never idle without one", listed[5]?.helper === true, listed[5])
  check("…reads archived and revert, and leaves an ordinary child alone", listed[3]?.archived === true && listed[3]?.reverted === true && listed[4]?.helper === undefined && listed[4]?.busy === true, listed)
  check("the child's parent is not in the session list: no note (unknown is never flagged)", !(await noteSent((f) => f.rows.shift())).sent)
  check("OpenCode still holds the child's report (a running subagent job for it): no note", !(await noteSent((f) => (f.jobs = [{ id: "kid", kind: "subagent", sessionID: "boss", childSessionID: "kid", status: "running", time: { started: ago(30) } }]))).sent)
  check("the child owns a running shell: no note", !(await noteSent((f) => (f.jobs = [{ id: "sh1", kind: "shell", sessionID: "kid", status: "running", time: { started: ago(30) } }]))).sent)
  check("a job of a sub-subagent below the child: no note", !(await noteSent((f) => {
    f.rows.push({ id: "grand", parentID: "kid", agent: "explore", busy: true, updated: ago(1) })
    f.logs.grand = [started("grand", 3)]
  })).sent)
  check("a retry with a backoff still ahead: no note", !(await noteSent((f) => (f.logs.kid = [...f.logs.kid!, log("kid", "session.retry.scheduled", 8, { at: clock + 5 * MIN })]))).sent)
  check("the child already handed in its report: no note", !(await noteSent((f) => (f.logs.boss = [...f.logs.boss!.slice(0, 1), report("boss", "kid", 7), f.logs.boss![1]!]))).sent)
  check("the person writes in the orchestrator: no note to it", !(await noteSent((f) => {
    swarm(fakeState())
    f.logs.boss = [started("boss", 40), ended("boss", 30), report("boss", "kid", 29), prompt("boss", 2)]
    f.logs.kid = [started("kid", 40), ended("kid", 35)]
  }, "boss")).sent)
  check("the person stopped the orchestrator: no note to it", !(await noteSent((f) => {
    f.logs.boss = [started("boss", 40), ended("boss", 30, "interrupted", "user"), report("boss", "kid", 29)]
    f.logs.kid = [started("kid", 40), ended("kid", 35)]
  }, "boss")).sent)
}

console.log("\n-- caps: per child, per hour, all children, besides the existing one --")
{
  clock = BASE
  const f = fakeState()
  swarm(f)
  const dir = newDir()
  seedShadow(dir, 50)
  for (const [m, rung] of [[40, 1], [30, 2]] as const)
    appendEntry(dir, { at: ago(m), sessionID: "kid", rootID: "boss", agent: "fixer", signal: "busy-silent", rung, action: rung === 1 ? "nudge" : "interrupt", mode: "unattended", wouldAct: true, result: "ok" })
  const s = open(f, { mode: "unattended", maxActionsPerHour: 99 }, dir)
  await s.watcher.start()
  check("two actions on the child in the hour: the third is not sent, recorded suppressed", f.notes.length === 0 && bySignal(dir, "idle-no-report")[0]?.result === "suppressed", rowsIn(dir).filter((r) => r.signal === "idle-no-report"))
  s.release()
}

console.log("\n-- gate 'open': acts from the first day --")
{
  clock = BASE
  const f = fakeState()
  swarm(f)
  const s = open(f, { mode: "unattended", gate: "open" })
  await s.watcher.start()
  check("no ledger, no review: the child is noted at once", f.notes.some((n) => n.id === "kid" && n.request?.wake === true), f.notes)
  const rows = rowsIn(s.dir)
  check("the action is in the ledger as an unattended ok row", rows.some((r) => r.signal === "idle-no-report" && r.mode === "unattended" && r.result === "ok"), rows)
  s.release()
}

console.log("\n-- gate 'open': the person answers right away, twice → it closes itself, says so once --")
{
  clock = BASE
  const f = fakeState()
  swarm(f)
  f.rows.push({ id: "boss2", agent: "build", busy: false, updated: ago(30) }, { id: "kid2", parentID: "boss2", agent: "fixer", busy: false, updated: ago(9) })
  f.logs.boss2 = [started("boss2", 40), ended("boss2", 30)]
  f.logs.kid2 = [started("kid2", 20), ended("kid2", 9)]
  const s = open(f, { mode: "unattended", gate: "open", childMaxActionsPerHourAll: 99 })
  await s.watcher.start()
  check("both children are noted", f.notes.filter((n) => n.request?.wake === true).length === 2, f.notes)
  // The person interrupts each one a minute after its note. The events arrive live.
  clock = BASE + 1 * MIN
  for (const id of ["kid", "kid2"]) {
    s.watcher.ingest({ type: "session.execution.started", data: { sessionID: id } })
    s.watcher.ingest({ type: "session.execution.interrupted", data: { sessionID: id, reason: "user" } })
  }
  clock = BASE + 2 * MIN
  await s.watcher.tick()
  const autos = rowsIn(s.dir).filter((r) => r.mode === REVIEW_MODE && r.by === "auto")
  check("two automatic false-positive reviews are written, copying the action's fields", autos.length === 2 && autos.every((r) => r.result === FALSE_POSITIVE && r.signal === "idle-no-report" && r.rung === 1 && r.reviewOf === BASE), autos)
  const gateRows = rowsIn(s.dir).filter((r) => r.mode === GATE_MODE)
  check("the gate closed itself: one gate row", gateRows.length === 1 && gateRows[0]?.result === GATE_CLOSED, gateRows)
  check("said so once: one alert and one log line", f.alerts.filter((a) => a.signal === "gate").length === 1 && f.out.filter(([l, t]) => l === "warn" && t.includes("gate closed itself") || t.includes("gate")).length >= 1, { alerts: f.alerts, out: f.out })
  await s.watcher.tick()
  await s.watcher.tick()
  check("…and does not say it again", f.alerts.filter((a) => a.signal === "gate").length === 1 && rowsIn(s.dir).filter((r) => r.mode === GATE_MODE).length === 1)
  s.release()

  // A third stalled child after the gate closed: unattended falls back to supervised (pending), nothing is sent.
  const f3 = fakeState()
  swarm(f3)
  f3.rows.push({ id: "boss3", agent: "build", busy: false, updated: ago(30) }, { id: "kid3", parentID: "boss3", agent: "fixer", busy: false, updated: ago(9) })
  f3.logs.boss3 = [started("boss3", 40), ended("boss3", 30)]
  f3.logs.kid3 = [started("kid3", 20), ended("kid3", 9)]
  clock = BASE + 3 * MIN
  const restarted = open(f3, { mode: "unattended", gate: "open" }, s.dir)
  await restarted.watcher.start()
  check("after a restart the gate is still closed (the ledger says so): no note is sent", f3.notes.length === 0, f3.notes)
  check("…the new detection waits as pending (supervised), not gated", rowsIn(s.dir).some((r) => r.sessionID === "kid3" && r.signal === "idle-no-report" && r.result === "pending"), rowsIn(s.dir).filter((r) => r.sessionID === "kid3"))
  check("…a restart does not announce the closing again", f3.alerts.filter((a) => a.signal === "gate").length === 0)
  restarted.release()

  // The person reopens it.
  const answer = reopenGate(s.dir, clock)
  check("maint.gate: reopens, and says it was closed", answer.status === "ok" && answer.wasClosed === true, answer)
  const f4 = fakeState()
  f4.rows.push({ id: "boss4", agent: "build", busy: false, updated: ago(30) }, { id: "kid4", parentID: "boss4", agent: "fixer", busy: false, updated: ago(9) })
  f4.logs.boss4 = [started("boss4", 40), ended("boss4", 30)]
  f4.logs.kid4 = [started("kid4", 20), ended("kid4", 9)]
  clock = BASE + 4 * MIN
  const reopened = open(f4, { mode: "unattended", gate: "open" }, s.dir)
  await reopened.watcher.start()
  check("reopened: the next stalled child is noted again, and the old false positives do not close it", f4.notes.some((n) => n.id === "kid4") && f4.alerts.filter((a) => a.signal === "gate").length === 0, { notes: f4.notes, rows: rowsIn(s.dir).filter((r) => r.mode === GATE_MODE) })
  reopened.release()
}

console.log("\n-- gate 'open': the person's own marks count (maint.review on an action) --")
{
  clock = BASE
  const dir = newDir()
  for (const [id, at] of [["a", BASE - 30 * MIN], ["b", BASE - 20 * MIN]] as const)
    appendEntry(dir, { at, sessionID: id, rootID: id, agent: "fixer", signal: "idle-no-report", rung: 1, action: "nudge", mode: "unattended", wouldAct: true, result: "ok" })
  const r1 = reviewDetection(dir, { sessionID: "a", at: BASE - 30 * MIN, verdict: FALSE_POSITIVE }, BASE)
  const r2 = reviewDetection(dir, { sessionID: "b", at: BASE - 20 * MIN, verdict: FALSE_POSITIVE }, BASE)
  check("maint.review accepts an action the watcher took, not only a shadow row", r1.status === "ok" && r2.status === "ok", [r1, r2])
  const f = fakeState()
  swarm(f)
  const s = open(f, { mode: "unattended", gate: "open" }, dir)
  await s.watcher.start()
  check("two false positives the person marked: the gate is closed from the first pass, nothing is sent", f.notes.length === 0 && rowsIn(dir).some((r) => r.mode === GATE_MODE && r.result === GATE_CLOSED), { notes: f.notes, rows: rowsIn(dir) })
  s.release()
  check("a shadow row is still reviewable as before", (() => {
    const d = newDir()
    appendEntry(d, { at: BASE, sessionID: "x", rootID: "x", agent: "", signal: "busy-silent", rung: 1, action: "nudge", mode: "shadow", wouldAct: true, result: "shadow" })
    return reviewDetection(d, { sessionID: "x", at: BASE, verdict: TRUE_POSITIVE }, BASE + 1).status === "ok"
  })())
  check("a gated row is not reviewable (the watcher did nothing)", (() => {
    const d = newDir()
    appendEntry(d, { at: BASE, sessionID: "x", rootID: "x", agent: "", signal: "busy-silent", rung: 1, action: "nudge", mode: "unattended", wouldAct: true, result: "gated" })
    return reviewDetection(d, { sessionID: "x", at: BASE, verdict: FALSE_POSITIVE }, BASE + 1).code === "not-found"
  })())
}

console.log("\n-- gate 'earned' (default): 2.4.6 behaviour, the open-gate machinery stays out of it --")
{
  clock = BASE
  const f = fakeState()
  swarm(f)
  const dir = newDir()
  for (const [id, at] of [["a", BASE - 30 * MIN], ["b", BASE - 20 * MIN]] as const) {
    appendEntry(dir, { at, sessionID: id, rootID: id, agent: "fixer", signal: "idle-no-report", rung: 1, action: "nudge", mode: "unattended", wouldAct: true, result: "ok" })
    reviewDetection(dir, { sessionID: id, at, verdict: FALSE_POSITIVE }, BASE)
  }
  const s = open(f, { mode: "unattended" }, dir)
  await s.watcher.start()
  check("earned: false positives write no gate row and no alert, whatever they number", !rowsIn(dir).some((r) => r.mode === GATE_MODE) && f.alerts.length === 0)
  check("the default is the open gate, standalone (2.5.0-beta.1; it was earned and workbench-bound)", DEFAULT_STUCK_OPTIONS.gate === "open" && DEFAULT_STUCK_OPTIONS.standalone === true)
  s.release()
}

console.log("\n-- the interrupt of the busy ladder reaches a busy child, and a root is unchanged --")
{
  clock = BASE
  const f = fakeState()
  f.rows.push({ id: "boss", agent: "build", busy: true, updated: ago(1) }, { id: "kid", parentID: "boss", agent: "fixer", busy: true, updated: ago(12) }, { id: "solo", agent: "build", busy: true, updated: ago(12) })
  f.logs.boss = [started("boss", 30), log("boss", "session.tool.called", 29, { callID: "t", tool: "subagent" })]
  f.logs.kid = [started("kid", 13), log("kid", "session.step.started", 12)]
  f.logs.solo = [started("solo", 13), log("solo", "session.step.started", 12)]
  const dir = newDir()
  seedShadow(dir, 50)
  const s = open(f, { mode: "unattended" }, dir)
  await s.watcher.start()
  check("a child silent 12 min is noted with the child text (no wake: it is running)", f.notes.some((n) => n.id === "kid" && n.request?.wake === false && /NEEDS/.test(n.request.text)), f.notes)
  check("a root silent 12 min is only reported, not nudged (2.4.6)", !f.notes.some((n) => n.id === "solo") && bySignal(dir, "busy-silent").some((r) => r.sessionID === "solo" && r.rung === 6), rowsIn(dir))
  s.release()
}

console.log("\n-- a restart: the ledger carries the ladder --")
{
  clock = BASE
  const f = fakeState()
  swarm(f)
  const dir = newDir()
  seedShadow(dir, 50)
  const first = open(f, { mode: "unattended" }, dir)
  await first.watcher.start()
  first.release()
  check("first watcher sent the child's note", f.notes.filter((n) => n.id === "kid").length === 1)
  clock = BASE + 1 * MIN
  const second = open(f, { mode: "unattended" }, dir)
  await second.watcher.start()
  check("a new watcher on the same ledger does not send it again", f.notes.filter((n) => n.id === "kid").length === 1, f.notes)
  second.release()
}

console.log("\n-- one watcher acts: two instances in one directory --")
{
  clock = BASE
  const f = fakeState()
  swarm(f)
  const dir = newDir()
  seedShadow(dir, 50)
  const a = createWatcher(depsOf(f, { mode: "unattended" }, dir))
  const b = createWatcher(depsOf(f, { mode: "unattended" }, dir))
  const releaseA = engage(a, "same-dir")
  const releaseB = engage(b, "same-dir")
  await a.start()
  await b.start()
  check("the replaced instance stays silent; one note in total", f.notes.filter((n) => n.id === "kid").length === 1, f.notes)
  releaseA()
  releaseB()
}

console.log("\n-- standalone: the mode alone decides --")
{
  const make = () => {
    let subscribed = 0
    const ctx = { location: { directory: `/tmp/apex-standalone-${Math.random()}` }, event: { subscribe: () => { subscribed++; return Stream.empty } }, session: { list: () => Effect.succeed([]) }, permission: { list: () => Effect.succeed([]) } }
    return { ctx, subscribed: () => subscribed }
  }
  const off = make()
  await Effect.runPromise(Effect.scoped(registerMaintenance(off.ctx as never, { stuck: { ...DEFAULT_STUCK_OPTIONS, mode: "shadow", standalone: false } } as never, () => false)))
  check("standalone false: workbench off, no watcher (as in 2.4.6)", off.subscribed() === 0)
  const on = make()
  await Effect.runPromise(Effect.scoped(registerMaintenance(on.ctx as never, { stuck: { ...DEFAULT_STUCK_OPTIONS, mode: "shadow", standalone: true } } as never, () => false)))
  check("standalone true: workbench off, the watcher runs from its mode", on.subscribed() === 1)
  const offMode = make()
  await Effect.runPromise(Effect.scoped(registerMaintenance(offMode.ctx as never, { stuck: { ...DEFAULT_STUCK_OPTIONS, mode: "off", standalone: true } } as never, () => false)))
  check("standalone true with mode off: nothing", offMode.subscribed() === 0)
  const withBench = make()
  await Effect.runPromise(Effect.scoped(registerMaintenance(withBench.ctx as never, { stuck: { ...DEFAULT_STUCK_OPTIONS, mode: "shadow" } } as never, () => true)))
  check("workbench on: it runs, as before", withBench.subscribed() === 1)
  check("every new key is global-config only (the whole maintenance.stuck block is sensitive)", ["standalone", "gate", "gateWindowHours", "gateCloseAtFalsePositives", "childIdleMin", "childMaxActionsPerHourAll", "personQuietMin"].every((key) => isSensitiveConfigPath(`maintenance.stuck.${key}`)))
  const handlers = maintHandlers("/tmp/none")
  check("maint.gate is a handler", typeof handlers["maint.gate"] === "function")
}

console.log("\n-- cost of one check on a large synthetic server --")
{
  clock = BASE
  const f = fakeState()
  // 200 sessions; one of them is the 3,700-message session (about 11k events); the rest add up to the event cap.
  f.rows.push({ id: "big", agent: "build", busy: true, updated: ago(1) })
  const bigEvents: LogEvent[] = [started("big", 59)]
  for (let i = 0; i < 3_700; i++) {
    const m = 59 - i / 70
    bigEvents.push(log("big", "session.step.started", m), log("big", "session.text.delta", m), log("big", "session.tool.called", m, { callID: `c${i}`, tool: "read" }), log("big", "session.tool.success", m, { callID: `c${i}` }))
  }
  f.logs.big = bigEvents
  for (let i = 0; i < 199; i++) {
    const id = `s${i}`
    f.rows.push({ id, ...(i % 2 === 0 ? { parentID: i === 0 ? "big" : `s${i - 1}` } : {}), agent: "fixer", busy: i % 10 === 0, updated: ago(5) })
    const evs: LogEvent[] = [started(id, 100)]
    for (let k = 0; k < 150; k++) evs.push(log(id, "session.text.delta", 90 - k / 5))
    f.logs[id] = i % 3 === 0 ? [...evs, ended(id, 6)] : evs
  }
  const dir = newDir()
  seedShadow(dir, 300)
  for (let i = 0; i < 4_000; i++)
    appendEntry(dir, { at: BASE - 2 * 60 * MIN - i, sessionID: `old${i % 50}`, rootID: "x", agent: "", signal: "busy-silent", rung: 6, action: "report", mode: "shadow", wouldAct: true, result: "shadow" })
  const s = open(f, { mode: "shadow" }, dir)
  await s.watcher.start()
  clock = BASE + MIN
  const t0 = performance.now()
  for (let i = 0; i < 5; i++) await s.watcher.tick()
  const per = (performance.now() - t0) / 5
  console.log(`    one check: ${per.toFixed(1)} ms (200 sessions, ${bigEvents.length + 199 * 150} events, 4,600 ledger rows)`)
  check("a check over a large synthetic server stays cheap (under 400 ms)", per < 400, per)
  s.release()
}

console.log("\n-- after a reload the past comes from the session list (OpenCode 2.6 keeps no durable events) --")
{
  const run = async (kid: Partial<SessionRow>, set: (f: Fake) => void = () => undefined) => {
    clock = BASE
    const f = fakeState()
    f.rows.push({ id: "boss", agent: "build", busy: false, updated: ago(30), lastRun: { start: ago(60), end: ago(30), outcome: "succeeded" } }, { id: "kid", parentID: "boss", agent: "fixer", busy: false, updated: ago(8), ...kid })
    set(f)
    const s = open(f, { mode: "shadow" })
    await s.watcher.start()
    const flagged = bySignal(s.dir, "idle-no-report").length
    const reads = f.reads.length
    clock = BASE + 31_000
    await s.watcher.tick()
    const again = f.reads.length - reads
    s.release()
    return { flagged, reads, again }
  }
  const ended = (outcome: "succeeded" | "failed" | "interrupted") => ({ lastRun: { start: ago(20), end: ago(8), outcome } })
  const lost = await run(ended("succeeded"))
  check("a child that ended with no report anywhere is seen, with no event at all", lost.flagged === 1, lost)
  check("and its parent is not read again on the next pass", lost.reads === 2 && lost.again === 0, lost)
  const done = await run(ended("succeeded"), (f) => (f.messages.boss = [{ id: "m", type: "synthetic", time: { created: ago(8) }, metadata: { source: "subagent", childID: "kid" } }]))
  check("its report in the history: not flagged", done.flagged === 0, done)
  const stopped = await run(ended("interrupted"))
  check("an interrupted one is taken as stopped by the person", stopped.flagged === 0 && stopped.reads === 0, stopped)
  const going = await run({ busy: true })
  check("one still running is unknown, not flagged", going.flagged === 0, going)
  const unknown = await run(ended("succeeded"), (f) => (f.messages.boss = undefined))
  check("no answer: not flagged, and not asked again right away", unknown.flagged === 0 && unknown.again === 0, unknown)
  const rows = rowsOf([{ id: "a", agent: "x", outcome: "failed", time: { busy: 1, idle: 5 } }, { id: "b", agent: "x", time: { busy: 9, idle: 5 } }])
  check("the last run is read from the list, only when it ended", rows[0]?.lastRun?.outcome === "failed" && rows[0].lastRun.end === 5 && rows[1]?.lastRun === undefined, rows)
}

console.log("\n-- busy means running now: OpenCode keeps time.busy after a run ends --")
{
  const row = (time: Record<string, unknown>) => rowsOf([{ id: "s", agent: "fixer", time }])[0]?.busy
  check("started and not ended: busy", row({ busy: 200 }) === true && row({ busy: 200, idle: 100 }) === true)
  check("ended after its last start: idle", row({ busy: 100, idle: 200 }) === false && row({ busy: 100, idle: 100 }) === false)
  check("never ran: idle", row({}) === false && row({ idle: 5 }) === false && row({ busy: null }) === false)
  check("the plugin's date objects read the same", row({ busy: { epochMilliseconds: 1 }, idle: { epochMilliseconds: 2 } }) === false && row({ busy: { epochMilliseconds: 3 }, idle: { epochMilliseconds: 2 } }) === true)
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
