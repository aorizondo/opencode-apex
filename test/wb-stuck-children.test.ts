/**
 * Swarm-child stuck rules (core/stuck-rules.ts, 2.4.7): idle-no-report, post-compaction-stall, orphaned-children,
 * the child thresholds of the busy rule, the caps, the open gate and the automatic false positives. Each rule is
 * tested both ways, including every "never flag" case: a permission or form, a background job or shell, a retry
 * with backoff, a long step still streaming, a compaction in progress, the person writing in or stopping the
 * session, a report that was handed in, a report OpenCode holds, a helper or a frozen session. Pure: events in,
 * detections out. Nothing here touches OpenCode or the real apex state directory.
 * Run: bun test/wb-stuck-children.test.ts
 */

import {
  DEFAULT_STUCK_OPTIONS,
  FALSE_POSITIVE,
  GATE_CLOSED,
  GATE_MODE,
  GATE_REOPENED,
  GATE_SIGNAL,
  REVIEW_MODE,
  TRUE_POSITIVE,
  detect,
  detectFalsePositives,
  foldSessions,
  openGate,
  type Detection,
  type GateRow,
  type SessionEvidence,
  type StuckEvent,
  type StuckOptions,
} from "../core/stuck-rules.js"
import { toStuckEvent } from "../maintenance.js"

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
const NOW = Date.UTC(2026, 11, 22, 10, 0, 0)
const ago = (m: number) => NOW - m * MIN
type Rec = Parameters<typeof detect>[0]["actions"][number]

const ev = (type: string, m: number, sessionID: string, extra: Partial<StuckEvent> = {}): StuckEvent => ({ type, at: ago(m), sessionID, ...extra })
const started = (id: string, m: number) => ev("session.execution.started", m, id)
const ended = (id: string, m: number, type: "succeeded" | "failed" | "interrupted" = "succeeded", reason?: string) =>
  ev(`session.execution.${type}`, m, id, reason ? { reason } : {})
const report = (parent: string, child: string, m: number, inboxID = `inb_${child}_${m}`) =>
  ev("session.inbox.enqueued", m, parent, { id: inboxID, itemType: "synthetic", source: "subagent", childID: child })
const delivered = (parent: string, inboxID: string, m: number) => ev("session.inbox.delivered", m, parent, { id: inboxID })
const userPrompt = (id: string, m: number) => ev("session.inbox.enqueued", m, id, { id: `inb_u_${id}_${m}`, itemType: "user" })

interface Setup {
  events: StuckEvent[]
  marks?: Record<string, boolean>
  /** Patches over the folded evidence: what the watcher adds from the session list and the job list. */
  patch?: Record<string, Partial<SessionEvidence>>
  actions?: Rec[]
  own?: Array<{ sessionID: string; at: number }>
  options?: Partial<StuckOptions>
  gateOpen?: boolean
}

/** Evidence as the watcher builds it: events folded with the parent map, marks, then the list/job facts. */
function run(s: Setup): Detection[] {
  const parents: Record<string, string> = { kid: "boss", kid2: "boss" }
  const evidence = foldSessions(s.events, s.marks ?? {}, { parents, own: s.own ?? [] })
  for (const e of evidence) {
    if (!s.marks?.[e.sessionID]) e.busySince = undefined
    Object.assign(e, s.patch?.[e.sessionID] ?? {})
  }
  return detect({ sessions: evidence, actions: s.actions ?? [], gate: { detections: 0, reviewed: 0, falsePositives: 0, open: s.gateOpen === true } }, { mode: "shadow", ...s.options }, NOW)
}
const of = (ds: Detection[], signal: string, sessionID?: string) => ds.filter((d) => d.signal === signal && (sessionID === undefined || d.sessionID === sessionID))

/** A child whose run ended `m` minutes ago, with the parent's run before it. */
const finishedChild = (m: number, extra: StuckEvent[] = []): StuckEvent[] => [started("boss", 40), started("kid", 30), ended("kid", m), ...extra]

console.log("\n-- fold: the events the child rules read --")
{
  const e1 = toStuckEvent("session.inbox.enqueued", { sessionID: "boss", inboxID: "inb_1", item: { type: "synthetic", payload: { text: "SECRET", metadata: { source: "subagent", childID: "kid", agent: "fixer", state: "completed" } } } }, 5)
  check("toStuckEvent: a subagent report keeps its inbox id, source and child, never the text", e1?.id === "inb_1" && e1.itemType === "synthetic" && e1.source === "subagent" && e1.childID === "kid" && !JSON.stringify(e1).includes("SECRET"), e1)
  const e2 = toStuckEvent("session.inbox.enqueued", { sessionID: "kid", inboxID: "inb_2", item: { type: "user", payload: { text: "private words" } } }, 5)
  check("toStuckEvent: a user prompt keeps only its type", e2?.itemType === "user" && !JSON.stringify(e2).includes("private"), e2)
  const e3 = toStuckEvent("session.retry.scheduled", { sessionID: "kid", at: 12345, attempt: 1 }, 5)
  check("toStuckEvent: a retry keeps the time of the next attempt", e3?.until === 12345, e3)
  check("toStuckEvent: compaction and revert pass, compaction.delta does not", toStuckEvent("session.compaction.ended", { sessionID: "k" }, 1) !== undefined && toStuckEvent("session.revert.staged", { sessionID: "k" }, 1) !== undefined && toStuckEvent("session.compaction.delta", { sessionID: "k" }, 1) === undefined)
  check("toStuckEvent: an unrelated inbox event type is ignored", toStuckEvent("session.inbox.cancelled", { sessionID: "k" }, 1) === undefined)

  const evidence = foldSessions([started("boss", 20), report("boss", "kid", 10, "inb_a"), delivered("boss", "inb_a", 9), ev("session.compaction.started", 8, "kid"), ev("session.compaction.ended", 7, "kid"), ev("session.retry.scheduled", 6, "kid", { until: NOW + MIN })], {}, { parents: { kid: "boss" } })
  const boss = evidence.find((s) => s.sessionID === "boss")!
  const kid = evidence.find((s) => s.sessionID === "kid")!
  check("fold: the report is listed on the parent, with its delivery", boss.reports?.length === 1 && boss.reports[0]?.deliveredAt === ago(9), boss.reports)
  check("fold: the child knows when it reported", kid.reportedAt === ago(10), kid.reportedAt)
  check("fold: compaction end, no running compaction, retry time", kid.lastCompactionEndedAt === ago(7) && kid.compactionRunningSince === undefined && kid.retryUntil === NOW + MIN)
  check("fold: a retry is not activity (the root rule stays as in 2.4.6)", kid.lastActivityAt === undefined, kid.lastActivityAt)
  const open = foldSessions([ev("session.compaction.started", 3, "k")], {})[0]!
  check("fold: a compaction without end is running", open.compactionRunningSince === ago(3))
}

console.log("\n-- fold: the person is told from apex and from the parent --")
{
  const stop = (own: Array<{ sessionID: string; at: number }>) => foldSessions([started("kid", 10), ended("kid", 5, "interrupted", "user")], {}, { parents: { kid: "boss" }, own }).find((s) => s.sessionID === "kid")!
  check("a user interruption with no action of apex's is the person's", stop([]).personStops?.length === 1)
  check("an interruption within 90 s of apex's own interrupt is not", stop([{ sessionID: "kid", at: ago(5) - 30_000 }]).personStops === undefined)
  check("an interruption long after apex's interrupt is the person's", stop([{ sessionID: "kid", at: ago(5) - 5 * MIN }]).personStops?.length === 1)
  check("an interruption of another session's cancel is the person's", stop([{ sessionID: "other", at: ago(5) - 1000 }]).personStops?.length === 1)
  const shutdown = foldSessions([started("kid", 10), ended("kid", 5, "interrupted", "shutdown")], {}).find((s) => s.sessionID === "kid")!
  check("a shutdown is nobody's stop", shutdown.personStops === undefined)
  const asParent = foldSessions([started("boss", 10), userPrompt("kid", 6), ended("boss", 5)], {}, { parents: { kid: "boss" } }).find((s) => s.sessionID === "kid")!
  check("a prompt in a child while its parent runs is the parent's subagent call", asParent.personPrompts === undefined, asParent.personPrompts)
  const person = foldSessions([started("boss", 10), ended("boss", 8), userPrompt("kid", 6)], {}, { parents: { kid: "boss" } }).find((s) => s.sessionID === "kid")!
  check("a prompt in a child while its parent is idle is the person's", person.personPrompts?.length === 1)
  const root = foldSessions([started("boss", 10), userPrompt("boss", 6)], {}).find((s) => s.sessionID === "boss")!
  check("a prompt in a root session is the person's", root.personPrompts?.length === 1)
}

console.log("\n-- idle-no-report --")
{
  const idle = run({ events: finishedChild(6) })
  const hit = of(idle, "idle-no-report", "kid")[0]
  check("child idle 6 min after its run, no report: flagged, rung 1, a note that wakes it", hit?.rung === 1 && hit.note === "child-idle" && hit.wake === true && hit.target === undefined, idle)
  check("the child's own note is the first step, not the orchestrator's", of(idle, "orphaned-children").length === 0)
  check("a failed run with no report is flagged too", of(run({ events: [started("boss", 40), started("kid", 30), ended("kid", 6, "failed")] }), "idle-no-report", "kid").length === 1)
  check("a run interrupted by something other than the person (no reason) is flagged", of(run({ events: [started("boss", 40), started("kid", 30), ended("kid", 6, "interrupted")] }), "idle-no-report", "kid").length === 1)
  check("apex's own interrupt is not the person's: still flagged when no report came", of(run({ events: finishedChild(6).slice(0, 2).concat(ended("kid", 6, "interrupted", "user")), own: [{ sessionID: "kid", at: ago(6) - 5000 }] }), "idle-no-report", "kid").length === 1)

  check("not flagged: under childIdleMin (4 min)", of(run({ events: finishedChild(3) }), "idle-no-report").length === 0)
  check("not flagged: its report is in the parent's inbox", of(run({ events: finishedChild(6, [report("boss", "kid", 5.9)]) }), "idle-no-report").length === 0)
  check("not flagged: a report from an earlier run does not count for this one", of(run({ events: [started("boss", 60), started("kid", 50), ended("kid", 45), report("boss", "kid", 44), started("kid", 20), ended("kid", 6)] }), "idle-no-report", "kid").length === 1)
  check("not flagged: the person stopped it (an interruption nobody at apex made)", of(run({ events: [started("boss", 40), started("kid", 30), ended("kid", 6, "interrupted", "user")] }), "idle-no-report").length === 0)
  check("not flagged: the person stopped it, and the orchestrator is not noted either", of(run({ events: [started("boss", 40), ended("boss", 30), started("kid", 29), ended("kid", 20, "interrupted", "user")] }), "orphaned-children").length === 0)
  check("not flagged: shutdown (the next start resumes it)", of(run({ events: [started("boss", 40), started("kid", 30), ended("kid", 6, "interrupted", "shutdown")] }), "idle-no-report").length === 0)
  check("not flagged: OpenCode holds its report (subagent_join, a job still running)", of(run({ events: finishedChild(6), patch: { kid: { reportHeld: true } } }), "idle-no-report").length === 0)
  check("not flagged: it still owns a running job or shell, or a busy descendant", of(run({ events: finishedChild(6), patch: { kid: { ownWork: 1 } } }), "idle-no-report").length === 0)
  check("not flagged: marked busy by the session API", of(run({ events: finishedChild(6), marks: { kid: true }, patch: {} }), "idle-no-report").length === 0)
  check("not flagged: a permission or form is pending", of(run({ events: finishedChild(6), patch: { kid: { pending: [{ kind: "permission", id: "p1", since: ago(6) }] } } }), "idle-no-report").length === 0)
  check("not flagged: retry with backoff, next attempt still ahead", of(run({ events: finishedChild(6, [ev("session.retry.scheduled", 6, "kid", { until: NOW + 2 * MIN })]) }), "idle-no-report").length === 0)
  check("flagged again: the backoff is over and nothing came of it", of(run({ events: finishedChild(6, [ev("session.retry.scheduled", 6, "kid", { until: NOW - MIN })]) }), "idle-no-report").length === 1)
  check("not flagged: a compaction is running", of(run({ events: finishedChild(6, [ev("session.compaction.started", 1, "kid")]) }), "idle-no-report").length === 0)
  check("not flagged: the person wrote in it 2 min ago", of(run({ events: [started("boss", 40), ended("boss", 30), started("kid", 20), ended("kid", 6), userPrompt("kid", 2)] }), "idle-no-report").length === 0)
  check("flagged: the person wrote in it, but 7 min ago (past personQuietMin)", of(run({ events: [started("boss", 40), ended("boss", 30), started("kid", 20), ended("kid", 8), userPrompt("kid", 7)] }), "idle-no-report").length === 1)
  check("not flagged: archived, reverted, or its parent is gone (frozen)", of(run({ events: finishedChild(6), patch: { kid: { frozen: true } } }), "idle-no-report").length === 0)
  check("not flagged: a helper, Code Mode worker or automation run (excluded)", of(run({ events: finishedChild(6), patch: { kid: { excluded: true } } }), "idle-no-report").length === 0)
  check("not flagged: a root session (no parent) is never a child", of(run({ events: [started("solo", 30), ended("solo", 6)] }), "idle-no-report").length === 0)
  check("not flagged: no run ever seen (nothing to say)", of(run({ events: [ev("session.text.started", 2, "kid")] }), "idle-no-report").length === 0)
  check("the thresholds are the config's: childIdleMin 10 holds a 6 min idle child", of(run({ events: finishedChild(6), options: { childIdleMin: 10 } }), "idle-no-report").length === 0)
}

console.log("\n-- post-compaction-stall --")
{
  const idleAfter = [started("boss", 40), ended("boss", 35), started("kid", 30), ev("session.compaction.ended", 8, "kid"), ended("kid", 7)]
  const d = of(run({ events: idleAfter }), "post-compaction-stall", "kid")[0]
  check("compacted, then the run ended with no report, 7 min: flagged, a note that wakes it", d?.rung === 1 && d.note === "child-compaction" && d.wake === true, d)
  check("…and it is the compaction rule, not idle-no-report, that names it", of(run({ events: idleAfter }), "idle-no-report").length === 0)
  const busy = [started("boss", 40), ended("boss", 35), started("kid", 30), ev("session.step.ended", 9, "kid"), ev("session.compaction.ended", 6, "kid")]
  const b = run({ events: busy, marks: { kid: true } })
  const bd = of(b, "post-compaction-stall", "kid")[0]
  check("compacted 6 min ago and still busy with nothing after: flagged, note does not wake (it is running)", bd?.rung === 1 && bd.wake === false && bd.note === "child-compaction", b)
  check("…and the busy rule does not say it a second time", of(b, "busy-silent", "kid").length === 0, b)
  const later = run({ events: busy, marks: { kid: true }, actions: [{ sessionID: "kid", signal: "post-compaction-stall", rung: 1, at: ago(1), wouldAct: true, result: "shadow" }], options: { childEscalateMin: 0.5 } })
  check("busy ladder: after the note, the interrupt-and-resume comes next", of(later, "post-compaction-stall", "kid")[0]?.rung === 2, later)

  check("not flagged: it went on (a step after the compaction)", of(run({ events: [...idleAfter.slice(0, 3), ev("session.step.started", 7.5, "kid"), idleAfter[3]!] }), "post-compaction-stall").length === 0)
  check("not flagged: under postCompactionMin (5 min)", of(run({ events: [started("boss", 40), started("kid", 30), ev("session.compaction.ended", 4, "kid"), ended("kid", 3)] }), "post-compaction-stall").length === 0)
  check("not flagged: it finished — its report is in the parent's inbox", of(run({ events: [...idleAfter, report("boss", "kid", 6.9)] }), "post-compaction-stall").length === 0)
  check("not flagged: a new compaction is running", of(run({ events: [...idleAfter, ev("session.compaction.started", 2, "kid")] }), "post-compaction-stall").length === 0)
  check("flagged again: a compaction that never ended is stale after 30 min", of(run({ events: [started("boss", 90), started("kid", 80), ev("session.compaction.ended", 70, "kid"), ended("kid", 69), ev("session.compaction.started", 45, "kid")] }), "post-compaction-stall").length === 1)
  check("not flagged: compaction before the last run started (it went on)", of(run({ events: [started("boss", 60), ev("session.compaction.ended", 50, "kid"), started("kid", 45), ended("kid", 7)] }), "post-compaction-stall").length === 0)
  check("not flagged: a retry backoff is ahead", of(run({ events: [...idleAfter, ev("session.retry.scheduled", 7, "kid", { until: NOW + MIN })] }), "post-compaction-stall").length === 0)
  check("not flagged: the person wrote in it", of(run({ events: [...idleAfter, userPrompt("kid", 1)] }), "post-compaction-stall").length === 0)
  check("not flagged: the person stopped it after the compaction", of(run({ events: [started("boss", 40), started("kid", 30), ev("session.compaction.ended", 8, "kid"), ended("kid", 7, "interrupted", "user")] }), "post-compaction-stall").length === 0)
  check("not flagged: it owns running work, or OpenCode holds its report", of(run({ events: idleAfter, patch: { kid: { ownWork: 1 } } }), "post-compaction-stall").length === 0 && of(run({ events: idleAfter, patch: { kid: { reportHeld: true } } }), "post-compaction-stall").length === 0)
  check("not flagged: a permission is pending (busy)", of(run({ events: busy, marks: { kid: true }, patch: { kid: { pending: [{ kind: "form", id: "f", since: ago(5) }] } } }), "post-compaction-stall").length === 0)
  check("not flagged: frozen or excluded", of(run({ events: idleAfter, patch: { kid: { frozen: true } } }), "post-compaction-stall").length === 0 && of(run({ events: idleAfter, patch: { kid: { excluded: true } } }), "post-compaction-stall").length === 0)
}

console.log("\n-- the busy rule for a child: its own thresholds, and what it never flags --")
{
  const silent = (m: number, extra: StuckEvent[] = []): StuckEvent[] => [started("boss", m + 5), ended("boss", m + 4.5), started("kid", m + 4), ev("session.step.started", m, "kid"), ...extra]
  const child = run({ events: silent(11), marks: { kid: true } })
  check("child busy 11 min with no event: the note first (rung 1, child text)", of(child, "busy-silent", "kid")[0]?.rung === 1 && of(child, "busy-silent", "kid")[0]?.note === "child-busy", child)
  const rootRun = run({ events: [started("solo", 16), ev("session.step.started", 11, "solo")], marks: { solo: true } })
  check("a root session silent 11 min is only reported, as in 2.4.6 (rung 6, no note)", of(rootRun, "busy-silent", "solo")[0]?.rung === 6, rootRun)
  check("a child busy 6 min is reported (childBusyWarnMin 5)", of(run({ events: silent(6), marks: { kid: true } }), "busy-silent", "kid")[0]?.rung === 6)
  check("a child busy 4 min is fine", of(run({ events: silent(4), marks: { kid: true } }), "busy-silent").length === 0)
  check("never: a step still streaming (text events keep arriving)", of(run({ events: silent(11, [ev("session.text.delta", 1, "kid")]), marks: { kid: true } }), "busy-silent").length === 0)
  check("never: a tool still running (a shell, a wait: no known timeout)", of(run({ events: silent(11, [ev("session.tool.called", 10, "kid", { id: "c1", tool: "shell" })]), marks: { kid: true } }), "busy-silent").length === 0)
  check("never: a permission or form pending", of(run({ events: silent(11), marks: { kid: true }, patch: { kid: { pending: [{ kind: "permission", id: "p", since: ago(9) }] } } }), "busy-silent").length === 0)
  check("never: a retry with backoff still ahead", of(run({ events: silent(11, [ev("session.retry.scheduled", 10, "kid", { until: NOW + MIN })]), marks: { kid: true } }), "busy-silent").length === 0)
  check("a retry resets the clock for a child", of(run({ events: silent(11, [ev("session.retry.scheduled", 3, "kid", { until: NOW - MIN })]), marks: { kid: true } }), "busy-silent").length === 0)
  check("never: a compaction running", of(run({ events: silent(11, [ev("session.compaction.started", 2, "kid")]), marks: { kid: true } }), "busy-silent").length === 0)
  check("never: the person wrote in it a minute ago, or stopped it", of(run({ events: silent(11, [userPrompt("kid", 1)]), marks: { kid: true } }), "busy-silent").length === 0)
  const working = run({ events: silent(25), marks: { kid: true }, patch: { kid: { ownWork: 1 } } })
  check("a child with its own running shell or script, silent 25 min: only reported (rung 6), never interrupted", of(working, "busy-silent", "kid").length === 1 && of(working, "busy-silent", "kid")[0]?.rung === 6, working)
  const alone = run({ events: silent(25), marks: { kid: true } })
  check("the same child with no running work: the ladder runs (rung 1 first)", of(alone, "busy-silent", "kid")[0]?.rung === 1, alone)
  const rootWrote = run({ events: [started("solo", 40), ev("session.step.started", 30, "solo"), userPrompt("solo", 2)], marks: { solo: true } })
  check("a ROOT session the person wrote in 2 min ago is not judged busy-silent", of(rootWrote, "busy-silent", "solo").length === 0, rootWrote)
  const rootQuiet = run({ events: [started("solo", 40), ev("session.step.started", 30, "solo"), userPrompt("solo", 20)], marks: { solo: true } })
  check("a root session the person last wrote in 20 min ago is judged as before (30 min silent: rung 1)", of(rootQuiet, "busy-silent", "solo")[0]?.rung === 1, rootQuiet)
  check("a root session with a retry ahead is still judged as in 2.4.6 (unchanged)", of(run({ events: [started("solo", 30), ev("session.step.started", 25, "solo"), ev("session.retry.scheduled", 24, "solo", { until: NOW + MIN })], marks: { solo: true } }), "busy-silent", "solo").length === 1)
}

console.log("\n-- job-silent for a busy child: the child's note comes first --")
{
  const jobParent = (m: number): StuckEvent[] => [started("boss", 60), started("kid", m + 1), ev("session.step.started", m, "kid")]
  const evidence = (extra: Partial<SessionEvidence> = {}, o: Partial<StuckOptions> = {}, actions: Rec[] = []) => {
    const folded = foldSessions(jobParent(20), { kid: true, boss: true }, { parents: { kid: "boss" } })
    const boss = folded.find((s) => s.sessionID === "boss")!
    boss.childJobs.push({ jobID: "kid", childSessionID: "kid", startedAt: ago(25), lastChildActivityAt: ago(20) })
    Object.assign(folded.find((s) => s.sessionID === "kid")!, extra)
    return detect({ sessions: folded, actions }, { mode: "unattended", ...o }, NOW)
  }
  const first = evidence().filter((d) => d.signal === "job-silent")
  check("child busy and its job silent 20 min (past childJobSilentMin 15): not cancelled before the child had its note — reported only", first[0]?.rung === 6, first)
  const noted = evidence({}, {}, [{ sessionID: "kid", signal: "busy-silent", rung: 1, at: ago(12), wouldAct: true, result: "ok" }]).filter((d) => d.signal === "job-silent")
  check("after the child's note and childEscalateMin: the cancel is on the ladder", noted[0]?.rung === 3, noted)
  const fresh = evidence({}, {}, [{ sessionID: "kid", signal: "busy-silent", rung: 1, at: ago(3), wouldAct: true, result: "ok" }]).filter((d) => d.signal === "job-silent")
  check("a note only 3 min ago: the cancel still waits", fresh[0]?.rung === 6, fresh)
  const supervised = evidence({}, { mode: "supervised" }).filter((d) => d.signal === "job-silent")
  check("supervised: the cancel is proposed as before (the person decides)", supervised[0]?.rung === 3, supervised)
  const idleKid = (() => {
    const folded = foldSessions([started("boss", 60), started("kid", 40), ended("kid", 35)], { boss: true }, { parents: { kid: "boss" } })
    folded.find((s) => s.sessionID === "boss")!.childJobs.push({ jobID: "kid", childSessionID: "kid", startedAt: ago(40), lastChildActivityAt: ago(20) })
    return detect({ sessions: folded, actions: [] }, { mode: "unattended" }, NOW).filter((d) => d.signal === "job-silent")
  })()
  check("an idle (held) child's job keeps the 30 min threshold: 20 min is nothing", idleKid.length === 0, idleKid)
}

console.log("\n-- the ladder: the note, then the cooldown, then the report --")
{
  const first = of(run({ events: finishedChild(6) }), "idle-no-report", "kid")[0]!
  check("first pass: rung 1", first.rung === 1 && first.wouldAct)
  const after3 = of(run({ events: finishedChild(12), actions: [{ sessionID: "kid", signal: "idle-no-report", rung: 1, at: ago(3), wouldAct: true, result: "ok" }] }), "idle-no-report", "kid")[0]!
  check("3 min after the note: rung 6 is next but waits (child cooldown 8 min)", after3.rung === 6 && !after3.wouldAct && after3.reason.includes("cooldown"), after3)
  const after9 = of(run({ events: finishedChild(20), actions: [{ sessionID: "kid", signal: "idle-no-report", rung: 1, at: ago(9), wouldAct: true, result: "ok" }] }), "idle-no-report", "kid")[0]!
  check("9 min after the note: the report to the person", after9.rung === 6 && after9.wouldAct, after9)
  const gone = of(run({ events: finishedChild(30), actions: [{ sessionID: "kid", signal: "idle-no-report", rung: 1, at: ago(20), wouldAct: true, result: "ok" }, { sessionID: "kid", signal: "idle-no-report", rung: 6, at: ago(10), wouldAct: true, result: "ok" }] }), "idle-no-report", "kid")
  check("note and report both done: nothing more, ever, for that stall", gone.length === 0, gone)
  const pendingRow = of(run({ events: finishedChild(30), actions: [{ sessionID: "kid", signal: "idle-no-report", rung: 1, at: ago(20), wouldAct: true, result: "pending" }] }), "idle-no-report", "kid")[0]!
  check("a pending row (waiting for the person) does not advance the ladder", pendingRow.rung === 1, pendingRow)
  check("rungs 4 and 5 are never produced for the new rules", ![4, 5].includes(first.rung) && ![4, 5].includes(after9.rung))
}

console.log("\n-- orphaned-children --")
{
  const bossIdle = (m: number): StuckEvent[] => [started("boss", m + 20), ended("boss", m), started("kid", m + 15), ended("kid", m + 5)]
  const unread = run({ events: [...bossIdle(12), report("boss", "kid", 11)] })
  const o = of(unread, "orphaned-children", "boss")[0]
  check("orchestrator idle 12 min, a report unread in its inbox: one note, waking it, naming the child", o?.rung === 1 && o.wake === true && o.note === "orphan" && o.target === "kid" && o.items?.length === 1 && o.items[0]?.state === "report-unread", unread)
  check("…and the child itself is not nudged (it did report)", of(unread, "idle-no-report").length === 0)
  check("not flagged: the orchestrator consumed the report", of(run({ events: [...bossIdle(12), report("boss", "kid", 11, "i1"), delivered("boss", "i1", 10.5)] }), "orphaned-children").length === 0)
  check("not flagged: only 6 min idle (orphanMin 10)", of(run({ events: [...bossIdle(6), report("boss", "kid", 5)] }), "orphaned-children").length === 0)
  check("not flagged: the orchestrator is busy", of(run({ events: [...bossIdle(12), report("boss", "kid", 11), started("boss", 2)], marks: { boss: true } }), "orphaned-children").length === 0)
  check("not flagged: the person stopped the orchestrator", of(run({ events: [started("boss", 40), started("kid", 35), ended("kid", 30), report("boss", "kid", 29), ended("boss", 20, "interrupted", "user")] }), "orphaned-children").length === 0)
  check("not flagged: the person is writing in the orchestrator", of(run({ events: [...bossIdle(12), report("boss", "kid", 11), userPrompt("boss", 3)] }), "orphaned-children").length === 0)
  check("not flagged: the orchestrator's session is archived or reverted (frozen)", of(run({ events: [...bossIdle(12), report("boss", "kid", 11)], patch: { boss: { frozen: true } } }), "orphaned-children").length === 0)
  check("not flagged: the report is of a helper session", of(run({ events: [...bossIdle(12), report("boss", "kid", 11)], patch: { kid: { excluded: true } } }), "orphaned-children").length === 0)
  check("not flagged: a shutdown ended the orchestrator's run", of(run({ events: [started("boss", 30), started("kid", 25), ended("kid", 20), report("boss", "kid", 19), ended("boss", 12, "interrupted", "shutdown")] }), "orphaned-children").length === 0)

  const stalledNoted = (noteMin: number) => run({ events: [...bossIdle(15), ...[]], actions: [{ sessionID: "kid", signal: "idle-no-report", rung: 1, at: ago(noteMin), wouldAct: true, result: "ok" }] })
  check("a stalled child that was not noted yet: the orchestrator hears nothing (the child's note comes first)", of(run({ events: bossIdle(15) }), "orphaned-children").length === 0)
  check("noted 2 min ago: still nothing (childEscalateMin 8)", of(stalledNoted(2), "orphaned-children").length === 0)
  const orphan = of(stalledNoted(11), "orphaned-children", "boss")[0]
  check("noted 11 min ago and still stalled: the orchestrator gets one concrete note", orphan?.rung === 1 && orphan.items?.[0]?.childID === "kid" && orphan.items[0]?.state === "no-report", stalledNoted(11))
  check("two children are listed in one note, sorted", (() => {
    const two = run({ events: [started("boss", 40), ended("boss", 15), started("kid2", 35), ended("kid2", 20), report("boss", "kid2", 19), started("kid", 35), ended("kid", 20)], actions: [{ sessionID: "kid", signal: "idle-no-report", rung: 1, at: ago(12), wouldAct: true, result: "ok" }] })
    const d = of(two, "orphaned-children", "boss")[0]
    return d?.target === "kid,kid2" && d.items?.length === 2
  })())
  const done = of(run({ events: [...bossIdle(12), report("boss", "kid", 11)], actions: [{ sessionID: "boss", signal: "orphaned-children", rung: 1, at: ago(5), wouldAct: true, result: "ok", target: "kid" }] }), "orphaned-children", "boss")[0]!
  check("after the orchestrator's note: nothing repeats within the cooldown", done.rung === 6 && !done.wouldAct, done)
  check("a report about a session that is not this one's child is not listed", of(run({ events: [started("other", 40), ended("other", 12), started("kid", 35), ended("kid", 20), report("other", "kid", 19)] }), "orphaned-children", "other").length === 0)
}

console.log("\n-- caps: per child per hour, all children per hour, and the existing per-session cap --")
{
  const act = (sessionID: string, signal: string, rung: number, m: number, result = "ok", target?: string): Rec => ({ sessionID, signal, rung, at: ago(m), wouldAct: true, result, ...(target ? { target } : {}) })
  const a = (actions: Rec[], options: Partial<StuckOptions> = {}) => of(run({ events: finishedChild(30), actions, options: { maxActionsPerHour: 99, ...options } }), "idle-no-report", "kid")[0]!
  const one = a([act("kid", "busy-silent", 1, 40), act("kid", "busy-silent", 2, 30)])
  check("two actions on this child in the last hour: the per-child cap stops a third", !one.wouldAct && one.reason.includes("per-child limit"), one)
  check("a job-silent action on the child's job counts for the child", !a([act("boss", "job-silent", 3, 50, "ok", "kid"), act("kid", "busy-silent", 1, 30)]).wouldAct)
  check("actions older than an hour do not count", a([act("kid", "busy-silent", 1, 130), act("kid", "busy-silent", 2, 100)]).wouldAct)
  const all = a([act("x1", "idle-no-report", 1, 20), act("x2", "idle-no-report", 1, 21), act("x3", "post-compaction-stall", 1, 22), act("x4", "idle-no-report", 1, 23), act("x5", "idle-no-report", 1, 24), act("boss", "orphaned-children", 1, 25, "ok", "x1")])
  check("six child actions in the hour across children: the swarm cap stops a seventh", !all.wouldAct && all.reason.includes("swarm limit"), all)
  check("the swarm cap is the config's", a([act("x1", "idle-no-report", 1, 20), act("x2", "idle-no-report", 1, 21)], { childMaxActionsPerHourAll: 2 }).wouldAct === false)
  check("with the per-session cap at 1 the existing message still applies", a([act("kid", "busy-silent", 1, 40)], { maxActionsPerHour: 1 }).reason.includes("rate limit"))
  check("shadow rows count as done, so shadow simulates the caps", !a([act("kid", "busy-silent", 1, 40, "shadow"), act("kid", "busy-silent", 2, 30, "shadow")]).wouldAct)
  check("a cap of 0 stops every child action", !a([], { childMaxActionsPerHour: 0 }).wouldAct)
}

console.log("\n-- modes and the gate for the new rules --")
{
  const ds = (mode: StuckOptions["mode"], gateOpen: boolean) => of(run({ events: finishedChild(6), options: { mode }, gateOpen }), "idle-no-report", "kid")[0]!
  check("shadow: never acts", !ds("shadow", true).act && ds("shadow", true).wouldAct)
  check("supervised: rung 1 does not act (pending for the person)", !ds("supervised", true).act)
  check("unattended, gate closed: does not act, says why", !ds("unattended", false).act && ds("unattended", false).reason.includes("gate closed"))
  check("unattended, gate open: the child's note acts", ds("unattended", true).act)
  check("unattended with gate 'open' names its own closing in the reason", of(run({ events: finishedChild(6), options: { mode: "unattended", gate: "open" }, gateOpen: false }), "idle-no-report")[0]?.reason.includes("maint.gate") === true)
  const rung6 = of(run({ events: finishedChild(20), actions: [{ sessionID: "kid", signal: "idle-no-report", rung: 1, at: ago(12), wouldAct: true, result: "ok" }], options: { mode: "unattended" }, gateOpen: false }), "idle-no-report", "kid")[0]!
  check("unattended, gate closed: the report (rung 6) still goes out", rung6.rung === 6 && rung6.act)
}

console.log("\n-- the open gate: opens at once, closes itself on false positives, reopens by the person --")
{
  const T = NOW
  const action = (sessionID: string, at: number, extra: Partial<GateRow> = {}): GateRow => ({ mode: "unattended", result: "ok", sessionID, at, signal: "idle-no-report", rung: 1, wouldAct: true, ...extra })
  const verdict = (row: GateRow, result: string, at = row.at + 1000): GateRow => ({ mode: REVIEW_MODE, result, sessionID: row.sessionID, at, signal: row.signal, rung: row.rung, wouldAct: false, reviewOf: row.at })
  const gateRow = (result: string, at: number): GateRow => ({ mode: GATE_MODE, result, sessionID: "gate", at, signal: GATE_SIGNAL, rung: 6, wouldAct: false })
  check("no ledger at all: open from the first day", openGate([], {}, T).open === true && openGate([], {}, T).kind === "open")
  const a1 = action("s1", T - 60 * MIN)
  const a2 = action("s2", T - 50 * MIN)
  const a3 = action("s3", T - 40 * MIN)
  check("one false positive: still open (threshold 2)", openGate([a1, a2, verdict(a1, FALSE_POSITIVE)], {}, T).open === true)
  const closed = openGate([a1, a2, verdict(a1, FALSE_POSITIVE), verdict(a2, FALSE_POSITIVE)], {}, T)
  check("two false positives in the window: closed, with the count", closed.open === false && closed.closed?.falsePositives === 2 && closed.falsePositives === 2, closed)
  check("a later true-positive verdict of the same action replaces the false one", openGate([a1, a2, verdict(a1, FALSE_POSITIVE), verdict(a2, FALSE_POSITIVE), verdict(a2, TRUE_POSITIVE)], {}, T).open === true)
  check("false positives older than the window (24 h) do not count", openGate([action("o1", T - 30 * 60 * MIN), action("o2", T - 29 * 60 * MIN), verdict(action("o1", T - 30 * 60 * MIN), FALSE_POSITIVE), verdict(action("o2", T - 29 * 60 * MIN), FALSE_POSITIVE)], {}, T).open === true)
  check("shadow rows and gated rows are not actions", openGate([action("s1", T - MIN, { mode: "shadow", result: "shadow" }), action("s2", T - MIN, { result: "gated" })], {}, T).detections === 0)
  check("rung 6 reports are not actions that can be false positives", openGate([action("s1", T - MIN, { rung: 6 })], {}, T).detections === 0)
  check("the threshold is the config's (3)", openGate([a1, a2, a3, verdict(a1, FALSE_POSITIVE), verdict(a2, FALSE_POSITIVE)], { gateCloseAtFalsePositives: 3 }, T).open === true)
  check("a closed gate stays closed after its false positives age out of the window", openGate([a1, a2, verdict(a1, FALSE_POSITIVE), verdict(a2, FALSE_POSITIVE), gateRow(GATE_CLOSED, T - 25 * 60 * MIN)], {}, T).open === false)
  const reopened = openGate([a1, a2, verdict(a1, FALSE_POSITIVE), verdict(a2, FALSE_POSITIVE), gateRow(GATE_CLOSED, T - 30 * MIN), gateRow(GATE_REOPENED, T - 20 * MIN)], {}, T)
  check("reopened by the person: open again, and the old false positives do not close it again", reopened.open === true && reopened.falsePositives === 0, reopened)
  const b1 = action("b1", T - 10 * MIN)
  const b2 = action("b2", T - 9 * MIN)
  check("after reopening, new false positives count and can close it again", openGate([gateRow(GATE_REOPENED, T - 20 * MIN), b1, b2, verdict(b1, FALSE_POSITIVE), verdict(b2, FALSE_POSITIVE)], {}, T).open === false)
  check("a person's marks on actions count the same as automatic ones", openGate([a1, a2, { ...verdict(a1, FALSE_POSITIVE) }, { ...verdict(a2, FALSE_POSITIVE) }], {}, T).open === false)
}

console.log("\n-- automatic false positives: what the person does within 2 min after an action --")
{
  const T = NOW
  const row = (sessionID: string, m: number, extra: Partial<GateRow> = {}): GateRow => ({ mode: "unattended", result: "ok", sessionID, at: ago(m), signal: "idle-no-report", rung: 1, wouldAct: true, ...extra })
  const evidenceOf = (events: StuckEvent[], own: Array<{ sessionID: string; at: number }> = []) =>
    new Map(foldSessions(events, {}, { parents: { kid: "boss" }, own }).map((s) => [s.sessionID, s] as const))
  const fp = (rows: GateRow[], events: StuckEvent[], own: Array<{ sessionID: string; at: number }> = []) => detectFalsePositives(rows, evidenceOf(events, own), T)

  const wake = [started("kid", 4.9)]
  check("the person interrupts 1 min after our note: a false positive", fp([row("kid", 5)], [...wake, ended("kid", 4, "interrupted", "user")]).length === 1)
  check("…naming why", fp([row("kid", 5)], [...wake, ended("kid", 4, "interrupted", "user")])[0]?.why.includes("stopped") === true)
  check("the person interrupts 3 min after: not ours to blame (window 2 min)", fp([row("kid", 5)], [...wake, ended("kid", 2, "interrupted", "user")]).length === 0)
  check("an interruption before the action is not a reaction to it", fp([row("kid", 5)], [ended("kid", 6, "interrupted", "user")]).length === 0)
  check("apex's own interrupt (rung 2) is not the person's reaction", fp([row("kid", 5, { rung: 2, signal: "busy-silent" })], [ended("kid", 4.9, "interrupted", "user")], [{ sessionID: "kid", at: ago(5) }]).length === 0)
  check("the person reverts within 2 min: a false positive", fp([row("kid", 5)], [ev("session.revert.staged", 4, "kid")])[0]?.why.includes("reverted") === true)
  check("the person writes in the child within 2 min (its parent idle): a false positive", fp([row("kid", 5)], [started("boss", 10), ended("boss", 8), userPrompt("kid", 4)])[0]?.why.includes("wrote") === true)
  check("a prompt from the parent's own subagent call is not the person's", fp([row("kid", 5)], [started("boss", 10), userPrompt("kid", 4), ended("boss", 3)]).length === 0)
  check("a root session the person writes in", fp([row("boss", 5, { signal: "busy-silent" })], [userPrompt("boss", 4)]).length === 1)
  check("shadow rows and manual rows are never judged", fp([row("kid", 5, { mode: "shadow", result: "shadow" }), row("kid", 5, { mode: "manual" })], [ended("kid", 4, "interrupted", "user")]).length === 0)
  check("rung 6 reports are never judged", fp([row("kid", 5, { rung: 6 })], [ended("kid", 4, "interrupted", "user")]).length === 0)
  check("an action already judged (by the person or by us) is not judged again", fp([row("kid", 5), { mode: REVIEW_MODE, result: TRUE_POSITIVE, sessionID: "kid", at: ago(1), signal: "idle-no-report", rung: 1, wouldAct: false, reviewOf: ago(5) }], [ended("kid", 4, "interrupted", "user")]).length === 0)
  check("an action older than 15 min is no longer checked", fp([row("kid", 20)], [ended("kid", 19, "interrupted", "user")]).length === 0)
  check("a job-silent row about the parent session reads the parent's evidence", fp([row("boss", 5, { signal: "job-silent", rung: 3, target: "kid" })], [ended("boss", 4, "interrupted", "user")]).length === 1)
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
