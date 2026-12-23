/**
 * Notes dispatcher (core/notes.ts): now / next-turn / idle modes, one delivery across two
 * instances, and the call paths of the nudges and the pre-compaction dump (idle-compact.ts, advisor.ts).
 * Run: bun test/notes.test.ts
 */
import { Effect } from "effect"
import { readFileSync, readdirSync } from "node:fs"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const N = await import(`${APEX}/core/notes.ts`)
const SH = await import(`${APEX}/core/shadow.ts`)
const MEM = await import(`${APEX}/core/memory-track.ts`)
const IC = await import(`${APEX}/idle-compact.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name} ${detail === "" ? "" : JSON.stringify(detail)}`)
  }
}

const SID = "ses_root"

/** Fake context: records each synthetic message. `get` fails: the note goes out with its text as is. */
function fakeCtx() {
  const calls: any[] = []
  const ctx = {
    session: {
      get: () => Effect.fail(new Error("no model")),
      synthetic: (input: any) => Effect.sync(() => void calls.push(input)),
    },
  } as any
  return { ctx, calls }
}

const wakes = (calls: any[]) => calls.filter((c) => c.resume === true)

/** Context with registrable hooks: `fire` runs the registered ones for an event. */
function hookCtx() {
  const calls: any[] = []
  const hooks: Record<string, Array<(e: any) => unknown>> = {}
  const ctx = {
    session: {
      get: () => Effect.fail(new Error("no model")),
      synthetic: (input: any) => Effect.sync(() => void calls.push(input)),
      hook: (name: string, fn: (e: any) => unknown) => Effect.sync(() => void (hooks[name] ??= []).push(fn)),
    },
  } as any
  const fire = (name: string, event: any) => {
    for (const fn of hooks[name] ?? []) Effect.runSync(fn(event) as any)
  }
  return { ctx, calls, hooks, fire }
}

// Controlled timers: the idle timer does not wait 5 s; it is fired by hand.
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
let timers: Array<{ fn: () => void; ms: number; live: boolean }> = []
function captureTimers(): void {
  timers = []
  ;(globalThis as any).setTimeout = (fn: () => void, ms: number) => {
    const t = { fn, ms, live: true }
    timers.push(t)
    return t
  }
  ;(globalThis as any).clearTimeout = (t: any) => {
    if (t) t.live = false
  }
}
function restoreTimers(): void {
  globalThis.setTimeout = realSetTimeout
  globalThis.clearTimeout = realClearTimeout
}
const live = () => timers.filter((t) => t.live)
/** Fires the live timers and lets the promises run (real time, short). */
async function fireLive(): Promise<void> {
  const pending = live()
  for (const t of pending) {
    t.live = false
    t.fn()
  }
  await new Promise((resolve) => realSetTimeout(resolve, 20))
}

console.log("\n## next-turn: no wake, enters with the person's next message")
{
  N.resetNotesForTest()
  const a = fakeCtx()
  await N.sendNote(a.ctx, SID, { kind: "memory", text: "guarda X", mode: "next-turn" })
  check("queuing admits nothing", a.calls.length === 0, a.calls)
  await N.userTurn(a.ctx, SID)
  check("enters the person's message, without resume", a.calls.length === 1 && a.calls[0].resume === false, a.calls)
  check("carries the note with its shadow suffix", a.calls[0]?.text.includes("guarda X") && a.calls[0]?.text.endsWith(SH.SHADOW_SUFFIX), a.calls[0]?.text)
  await N.userTurn(a.ctx, SID)
  check("with no pending notes, the next message adds nothing", a.calls.length === 1, a.calls.length)

  await N.sendNote(a.ctx, SID, { kind: "hint", text: "uno", mode: "next-turn" })
  await N.sendNote(a.ctx, SID, { kind: "hint", text: "dos", mode: "next-turn" })
  await N.userTurn(a.ctx, SID)
  const last = a.calls[1]?.text ?? ""
  check("per kind, the last one wins", last.includes("dos") && !last.includes("uno"), last)
}

console.log("\n## idle: one wake with all the notes")
{
  N.resetNotesForTest()
  const a = fakeCtx()
  await N.sendNote(a.ctx, SID, { kind: "memory", text: "nota memoria", mode: "idle" })
  await N.sendNote(a.ctx, SID, { kind: "hint", text: "nota pista", mode: "idle" })
  check("queuing does not wake", a.calls.length === 0, a.calls.length)
  await N.flushIdle(SID)
  check("one message, with resume", a.calls.length === 1 && wakes(a.calls).length === 1, a.calls.length)
  const text: string = a.calls[0]?.text ?? ""
  check("carries both notes as lines", text.includes("[apex] notes:") && text.includes("- memory: nota memoria") && text.includes("- hint: nota pista"), text)
  check("one shadow suffix, not the wake one", text.split(SH.SHADOW_SUFFIX).length === 2 && !text.includes(SH.WAKE_SUFFIX), text)
  await N.flushIdle(SID)
  check("emptied: another expiry does not repeat it", a.calls.length === 1, a.calls.length)
}

console.log("\n## idle: the person writes before the deadline")
{
  N.resetNotesForTest()
  const a = fakeCtx()
  await N.sendNote(a.ctx, SID, { kind: "memory", text: "nota de antes", mode: "idle" })
  await N.userTurn(a.ctx, SID)
  check("does not wake", wakes(a.calls).length === 0, a.calls)
  check("the note moves to next-turn, without resume", a.calls.length === 1 && a.calls[0].resume === false && a.calls[0].text.includes("nota de antes"), a.calls)
  await N.flushIdle(SID)
  check("the cancelled timer does not wake later", wakes(a.calls).length === 0 && a.calls.length === 1, a.calls.length)
}

console.log("\n## Two plugin instances: each note is delivered once")
{
  N.resetNotesForTest()
  const a = fakeCtx()
  const b = fakeCtx()
  await N.sendNote(a.ctx, SID, { kind: "memory", text: "una vez", mode: "next-turn" })
  await Promise.all([N.userTurn(a.ctx, SID), N.userTurn(b.ctx, SID)])
  check("next-turn: a single delivery between the two", a.calls.length + b.calls.length === 1, [a.calls.length, b.calls.length])
  await N.sendNote(a.ctx, SID, { kind: "hint", text: "idle una vez", mode: "idle" })
  await Promise.all([N.flushIdle(SID), N.flushIdle(SID)])
  check("idle: a single wake between the two", a.calls.length + b.calls.length === 2 && wakes([...a.calls, ...b.calls]).length === 1, [a.calls.length, b.calls.length])
  N.resetNotesForTest()
}

console.log("\n## now: wakes when admitted")
{
  N.resetNotesForTest()
  const a = fakeCtx()
  await N.sendNote(a.ctx, SID, { kind: "memory", text: "ya", mode: "now" })
  check("resume:true when admitted", a.calls.length === 1 && a.calls[0].resume === true, a.calls)
  check("no description: Desktop and the TUI paint nothing", a.calls[0]?.description === undefined, a.calls[0])
}

console.log("\n## Pre-compaction dump: the wait stays open")
{
  N.resetNotesForTest()
  const a = fakeCtx()
  const done = IC.awaitDumpEnd(SID)
  const seen = { resolved: false }
  done.then(() => {
    seen.resolved = true
  })
  await N.sendNote(a.ctx, SID, { kind: "memory", text: MEM.dumpText("before-compact"), mode: "now" })
  await Promise.resolve()
  check("after admission, the wait stays open", seen.resolved === false && a.calls[0]?.resume === true, a.calls.length)
  IC.settleDumpWait(SID)
  await done
  check("the end of execution closes the wait", seen.resolved === true)
  IC.clearDumpWait(SID)
}

console.log("\n## After-compaction dump and nudge: no wake")
{
  N.resetNotesForTest()
  const a = fakeCtx()
  await N.sendNote(a.ctx, SID, { kind: "memory", text: MEM.dumpText("after-compact"), mode: "next-turn" })
  await N.sendNote(a.ctx, SID, { kind: "memory", text: MEM.nudgeText({ turnsSince: 20, toolsSince: 3 }), mode: "next-turn" })
  await N.userTurn(a.ctx, SID)
  check("neither wakes", wakes(a.calls).length === 0 && a.calls.length === 1, a.calls.length)
  check("for kind memory the last one wins (the nudge)", a.calls[0]?.text.includes("turns") && !a.calls[0]?.text.includes("Pending memory"), a.calls[0]?.text)
  N.resetNotesForTest()
}

console.log("\n## Call paths (source code)")
{
  const advisor = readFileSync(`${APEX}/advisor.ts`, "utf8")
  const idle = readFileSync(`${APEX}/idle-compact.ts`, "utf8")
  check("nudge: next-turn, no description", advisor.includes(`{ kind: "memory", text, mode: "next-turn" }`))
  check("after-compaction dump: next-turn, no wakeAgent, no bubble", advisor.includes(`{ kind: "memory", text: dump, mode: "next-turn" }`) && !advisor.includes("wakeAgent") && !advisor.includes("dumpTextEs(\"after-compact\")"))
  check("hint and parallel note: next-turn", advisor.includes(`{ kind: "hint", text, mode: "next-turn" }`) && advisor.includes(`kind: "parallel", text, mode: "next-turn"`))
  check("pre-compaction dump: now, awaited (await done), no bubble", idle.includes(`{ kind: "memory", text, mode: "now" }`) && idle.includes("await done") && !idle.includes("sayHidden"))
}

console.log("\n## Hook registration: once per instance, and a single wake")
{
  N.resetNotesForTest()
  const h = hookCtx()
  Effect.runSync(N.registerNotes(h.ctx))
  Effect.runSync(N.registerNotes(h.ctx))
  check("two registrations in the same instance: one idle hook", (h.hooks["experimental.idle"] ?? []).length === 1, Object.keys(h.hooks))
  check("and one prompt hook", (h.hooks["prompt"] ?? []).length === 1)
  captureTimers()
  await N.sendNote(h.ctx, SID, { kind: "memory", text: "una", mode: "idle" })
  h.fire("experimental.idle", { sessionID: SID })
  check("idle: a single timer", live().length === 1 && live()[0]!.ms === N.IDLE_DEBOUNCE_MS, live().length)
  await fireLive()
  check("expires once: a single wake", wakes(h.calls).length === 1, h.calls.length)
  restoreTimers()
  N.resetNotesForTest()
}

console.log("\n## Plan + memory: a single wake, even if the plan queues after the idle hook")
{
  N.resetNotesForTest()
  captureTimers()
  const h = hookCtx()
  Effect.runSync(N.registerNotes(h.ctx))
  h.fire("experimental.idle", { sessionID: SID })
  check("idle with no notes: does not arm", live().length === 0)
  await N.sendNote(h.ctx, SID, { kind: "plan", text: "[apex · plan] 2 steps open", mode: "idle" })
  check("the plan queues after the idle hook: arms", live().length === 1)
  await N.sendNote(h.ctx, SID, { kind: "memory", text: "guarda X", mode: "idle" })
  check("memory joins without re-arming", live().length === 1)
  await fireLive()
  const text: string = h.calls[0]?.text ?? ""
  check("one message with resume", h.calls.length === 1 && wakes(h.calls).length === 1, h.calls.length)
  check("carries the plan and memory as lines", text.includes("- plan: [apex · plan] 2 steps open") && text.includes("- memory: guarda X"), text)
  check("one shadow suffix", text.split(SH.SHADOW_SUFFIX).length === 2 && !text.includes(SH.WAKE_SUFFIX), text)
  check("merged message: no description", h.calls[0]?.description === undefined, h.calls[0]?.description)
  restoreTimers()
  N.resetNotesForTest()
}

console.log("\n## Idle: a note queued while the session works waits for the next idle")
{
  N.resetNotesForTest()
  captureTimers()
  const h = hookCtx()
  Effect.runSync(N.registerNotes(h.ctx))
  await N.sendNote(h.ctx, SID, { kind: "hint", text: "antes de ociosa", mode: "idle" })
  check("no prior idle: does not arm", live().length === 0)
  h.fire("experimental.idle", { sessionID: SID })
  check("idle: arms", live().length === 1)
  await N.userTurn(h.ctx, SID)
  check("the person writes: cancels the timer", live().length === 0)
  await N.sendNote(h.ctx, SID, { kind: "memory", text: "mientras trabaja", mode: "idle" })
  check("queuing while the session works does not arm", live().length === 0)
  h.fire("experimental.idle", { sessionID: SID })
  check("the next idle arms", live().length === 1)
  restoreTimers()
  N.resetNotesForTest()
}

console.log("\n## apex's own prompts do not cancel the pending idle wake")
{
  N.resetNotesForTest()
  captureTimers()
  const h = hookCtx()
  Effect.runSync(N.registerNotes(h.ctx))
  await N.sendNote(h.ctx, SID, { kind: "plan", text: "[apex · plan] 1 step open", mode: "idle" })
  h.fire("experimental.idle", { sessionID: SID })
  check("idle note armed", live().length === 1, live().length)
  h.fire("prompt", { sessionID: SID, metadata: { apexHidden: true, apexDelivered: "note" } })
  check("sayHidden prompt (apexHidden) keeps the idle timer", live().length === 1, live().length)
  h.fire("prompt", { sessionID: SID, metadata: { apexDelivered: "event" } })
  check("event delivery (apexDelivered) keeps the idle timer", live().length === 1, live().length)
  await fireLive()
  check("the pending idle wake survives: one resume message", wakes(h.calls).length === 1 && h.calls.length === 1, h.calls.length)
  restoreTimers()
  N.resetNotesForTest()
}
{
  N.resetNotesForTest()
  captureTimers()
  const h = hookCtx()
  Effect.runSync(N.registerNotes(h.ctx))
  await N.sendNote(h.ctx, SID, { kind: "plan", text: "[apex · plan] 1 step open", mode: "idle" })
  h.fire("experimental.idle", { sessionID: SID })
  h.fire("prompt", { sessionID: SID })
  check("the person's own prompt still cancels the timer", live().length === 0, live().length)
  restoreTimers()
  N.resetNotesForTest()
}

console.log("\n## Idle sessions: forgotten after 24 h")
{
  N.resetNotesForTest()
  captureTimers()
  const h = hookCtx()
  Effect.runSync(N.registerNotes(h.ctx))
  const realNow = Date.now
  let now = 1_000_000
  Date.now = () => now
  try {
    h.fire("experimental.idle", { sessionID: "ses_old" })
    now += N.IDLE_SESSION_TTL_MS + 1
    h.fire("experimental.idle", { sessionID: "ses_new" })
    await N.sendNote(h.ctx, "ses_old", { kind: "plan", text: "old", mode: "idle" })
    check("idle longer than 24 h: the note does not arm", live().length === 0, live().length)
    await N.sendNote(h.ctx, "ses_new", { kind: "plan", text: "new", mode: "idle" })
    check("recent idle session still arms", live().length === 1, live().length)
  } finally {
    Date.now = realNow
  }
  restoreTimers()
  N.resetNotesForTest()
}

console.log("\n## Registration paths (source code)")
{
  const advisor = readFileSync(`${APEX}/advisor.ts`, "utf8")
  const index = readFileSync(`${APEX}/index.ts`, "utf8")
  // plan.ts is split into core/plan-*.ts (2.4.12): the close note lives in plan-tracking.ts.
  const plan = readdirSync(`${APEX}/core`)
    .filter((name) => /^plan-.*\.ts$/.test(name))
    .map((name) => readFileSync(`${APEX}/core/${name}`, "utf8"))
    .concat(readFileSync(`${APEX}/plan.ts`, "utf8"))
    .join("\n")
  check("registerNotes is called once, from index.ts", index.split("registerNotes(ctx)").length === 2 && !advisor.includes("registerNotes("))
  check("registerNotes: with plan or advisor", index.includes("if (planOn || moduleConfigs.advisor.enabled)"))
  check("plan close: sendNote in idle mode", plan.includes(`kind: "plan"`) && plan.includes(`mode: "idle"`) && !plan.includes("sessionID: sid as never,\n                text: await noteFor("))
  check("plan close: no person bubble for the reminder", !plan.includes("await sayHidden(ctx, sid,"))
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
