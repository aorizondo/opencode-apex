/**
 * Steps with a check (plan.checks, 2.4.12): pure rules (core/plan-files.ts, core/plan-checks.ts), the runner against a
 * fake shell tool (who it runs as, what it never runs), and register(): tool schemas unchanged when off, the author of
 * a check, edits marking steps, the end-of-turn run and its results. No server, no model, no real command.
 * Ejecutar: bun test/plan-checks.test.ts
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Fiber, Queue, Stream } from "effect"
import type { Scope } from "effect"

const TMP = mkdtempSync(join(tmpdir(), "apex-plan-checks-"))
process.env.XDG_STATE_HOME = join(TMP, "state")

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { register, createPlan, applyUpdate, planFromRecord, reciteBlock } = await import(`${APEX}/plan.ts`)
const { readRecord } = await import(`${APEX}/core/registry.ts`)
const { globToRegExp, matchesFiles, touchedPaths, stepsTouching, relativeTo } = await import(`${APEX}/core/plan-files.ts`)
const { tailOf, checkDue, runCheck } = await import(`${APEX}/core/plan-checks.ts`)
const { flushIdle } = await import(`${APEX}/core/notes.ts`)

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

// --- Pure ---------------------------------------------------------------------

console.log("globs and edits")
check("`*` stays inside a folder", globToRegExp("src/*.ts").test("src/a.ts") && !globToRegExp("src/*.ts").test("src/x/a.ts"))
check("`**/` crosses folders and may match none", globToRegExp("src/**/a.ts").test("src/a.ts") && globToRegExp("src/**/a.ts").test("src/x/y/a.ts"))
check("dots are literal", !globToRegExp("a.ts").test("abts"))
check("a plain folder matches what is under it", matchesFiles(["docs"], "docs/a/b.md") && !matchesFiles(["docs"], "docsx/a.md"))
check("a leading ./ is ignored", matchesFiles(["./src/a.ts"], "src/a.ts"))
check("relativeTo: inside and outside the project", relativeTo("/p", "/p/src/a.ts") === "src/a.ts" && relativeTo("/p", "/q/a.ts") === undefined && relativeTo("/p", "src/a.ts") === "src/a.ts")
check("touchedPaths: edit tools only", touchedPaths("edit", { filePath: "/p/a.ts" })[0] === "/p/a.ts" && touchedPaths("read", { filePath: "/p/a.ts" }).length === 0 && touchedPaths("shell", { command: "rm a" }).length === 0)
check(
  "touchedPaths: files named in a patch",
  JSON.stringify(touchedPaths("patch", { patchText: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n*** Add File: src/b.ts\n+x\n*** End Patch" })) === '["src/a.ts","src/b.ts"]',
)
{
  const plan = createPlan({ goal: "g", steps: [{ title: "a", files: ["src/**"] }, { title: "b" }, { title: "c", files: ["README.md"] }] })
  check("stepsTouching: only steps with matching files", JSON.stringify(stepsTouching(plan, ["src/x/y.ts"])) === "[1]" && stepsTouching(plan, ["other.txt"]).length === 0)
}

console.log("tail and due")
check("tailOf keeps the last lines and strips colour", tailOf("a\nb\n\u001b[31mred\u001b[0m\n", 2) === "b\nred")
check("tailOf caps the size", tailOf("x".repeat(5000), 5, 100).length <= 100)
{
  const step = { id: 1, title: "t", status: "delivered", updatedAt: 1, finishedAt: 100, check: "true", checkBy: { sessionID: "s", agent: "build" } }
  check("due: delivered and never checked", checkDue(step, new Set()))
  check("not due: delivered, checked after it finished", !checkDue({ ...step, checked: { state: "fail", at: 200 } }, new Set()))
  check("due again: marked done after the last run", checkDue({ ...step, finishedAt: 300, checked: { state: "fail", at: 200 } }, new Set()))
  check("due again: files changed", checkDue({ ...step, checked: { state: "fail", at: 200 } }, new Set([1])))
  check("not due: no author (never from anywhere else)", !checkDue({ ...step, checkBy: undefined }, new Set([1])))
  check("not due: open and nothing changed", !checkDue({ ...step, status: "in-progress" }, new Set()))
}
{
  const plan = createPlan({ goal: "g", steps: [{ title: "a", check: "old", checkBy: { sessionID: "s", agent: "build" } }] })
  const withResult = { ...plan, steps: [{ ...plan.steps[0], checked: { state: "pass", at: 5 } }] }
  const changed = applyUpdate(withResult, { set: [{ id: 1, check: "new", checkBy: { sessionID: "s2", agent: "fixer" } }] })
  check("a new check drops the old result and takes the new author", changed.steps[0].check === "new" && changed.steps[0].checked === undefined && changed.steps[0].checkBy.agent === "fixer")
  const removed = applyUpdate(withResult, { set: [{ id: 1, check: "" }] })
  check('check "" removes the check, its author and its result', removed.steps[0].check === undefined && removed.steps[0].checkBy === undefined && removed.steps[0].checked === undefined)
  const added = applyUpdate(plan, { add: [{ title: "n", check: "x", files: ["a"], checkBy: { sessionID: "s", agent: "build" } }] })
  check("an added step keeps check, files and author", added.steps[1].check === "x" && added.steps[1].files[0] === "a" && added.steps[1].checkBy.agent === "build")
  const block = reciteBlock({ ...plan, steps: [{ ...plan.steps[0], status: "in-progress", checked: { state: "fail", at: 1, exit: 2, tail: "boom\nline2" } }] })
  check("the recitation shows a failed check with the end of its output", block.includes("check failed (exit 2)") && block.includes("boom"), block)
  const ok = reciteBlock({ ...plan, steps: [{ ...plan.steps[0], status: "delivered", checked: { state: "pass", at: 1 } }] })
  check("the recitation marks a passed check as verified", ok.includes("verified"))
  const none = reciteBlock(plan)
  check("a step without a result: recitation as before", !none.includes("verified") && !none.includes("check"), none)
}

// --- Runner against a fake shell tool -----------------------------------------

console.log("runner")
const redact = (text: string) => text.replace(/sk-[a-z0-9]+/g, "[redacted]")
type ShellBehaviour = (input: any, context: any) => Effect.Effect<any, any>
const fakeCtx = (behaviour: ShellBehaviour, pending: () => any[] = () => []) =>
  ({
    tool: { list: () => Effect.succeed([{ id: "shell", execute: behaviour }]) },
    permission: { list: () => Effect.sync(() => pending()) },
  }) as any
const by = { sessionID: "ses_author", agent: "fixer" }
const live = new AbortController()
{
  let seen: any
  const ctx = fakeCtx((input, context) => {
    seen = { input, context }
    return Effect.andThen(context.progress({}), Effect.succeed({ output: { exitCode: 0, output: "fine" } }))
  })
  const result = await runCheck({ ctx, command: "bun test", by, timeoutMs: 5000, signal: live.signal, redact })
  check("pass: exit 0", result.state === "pass", result)
  check("runs as the author's session and agent, with the automation marker", seen.context.sessionID === "ses_author" && seen.context.agent === "fixer" && seen.context.automation?.id === "apex-plan-check")
  check("passes the command and a timeout to the shell tool", seen.input.command === "bun test" && seen.input.timeout === 5000)
  const nested = await Effect.runPromise(Effect.flip(seen.context.tool.call("edit", {})))
  check("the check cannot call other tools", String((nested as any).message).includes("only run its command"))
}
{
  const ctx = fakeCtx((_input, context) => Effect.andThen(context.progress({}), Effect.succeed({ output: { exitCode: 1, output: "line1\nFAIL key sk-abc123\nline3" } })))
  const result = await runCheck({ ctx, command: "x", by, timeoutMs: 5000, signal: live.signal, redact })
  check("fail: exit code and redacted tail", result.state === "fail" && result.exit === 1 && result.tail?.includes("FAIL key [redacted]") && !result.tail.includes("sk-abc123"), result)
}
{
  // Denied by the permission rules: the tool fails before any command starts (no progress).
  const ctx = fakeCtx(() => Effect.fail(new Error("Permission denied: shell rm -rf")))
  const result = await runCheck({ ctx, command: "rm -rf /", by, timeoutMs: 5000, signal: live.signal, redact })
  check("denied: not run, with the reason", result.state === "not-run" && result.tail?.includes("Permission denied"), result)
}
{
  // `ask`: the tool waits on a request that carries its call id; apex drops it instead of waiting.
  let callID = ""
  const ctx = fakeCtx(
    (_input, context) => {
      callID = context.id
      return Effect.never
    },
    () => (callID ? [{ id: "per_1", source: { type: "tool", id: callID } }] : []),
  )
  const t0 = Date.now()
  const result = await runCheck({ ctx, command: "git push", by, timeoutMs: 20_000, signal: live.signal, redact, graceMs: 20_000 })
  check("ask: not run, nobody to answer, and it does not wait for the timeout", result.state === "not-run" && result.tail?.includes("ask for approval") && Date.now() - t0 < 5000, result)
}
{
  // A hung command: the shell tool is interrupted at the backstop; the check is a timeout, not an eternity.
  let interrupted = false
  const ctx = fakeCtx(
    (_input, context) =>
      (Effect.andThen(context.progress({}), Effect.never as Effect.Effect<never>) as Effect.Effect<any, any>).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            interrupted = true
          }),
        ),
      ) as Effect.Effect<any, any>,
  )
  const result = await runCheck({ ctx, command: "sleep 999", by, timeoutMs: 300, signal: live.signal, redact, graceMs: 100 })
  check("hang: stopped, reported as a timeout, and the call was interrupted (the shell tool kills the command)", result.state === "timeout" && interrupted, result)
}
{
  const abort = new AbortController()
  const ctx = fakeCtx((_input, context) => Effect.andThen(context.progress({}), Effect.never as Effect.Effect<never>))
  const pending = runCheck({ ctx, command: "sleep 9", by, timeoutMs: 20_000, signal: abort.signal, redact })
  await Bun.sleep(50)
  abort.abort()
  const result = await pending
  check("the session runs again: the check is stopped and not recorded as a failure", result.state === "not-run", result)
}
{
  const ctx = { tool: { list: () => Effect.succeed([]) }, permission: { list: () => Effect.succeed([]) } } as any
  const result = await runCheck({ ctx, command: "x", by, timeoutMs: 1000, signal: live.signal, redact })
  check("no shell tool: not run", result.state === "not-run")
}

// --- register() ----------------------------------------------------------------

console.log("register")
type Hook = (event: any) => unknown
const hooks: Record<string, Hook[]> = {}
const toolHooks: Record<string, Hook[]> = {}
const tools: Record<string, any> = {}
const sessions: Record<string, Record<string, unknown>> = {}
const events = await Effect.runPromise(Queue.unbounded<any>())
const synthetic: any[] = []
const shellCalls: any[] = []
let shellBehaviour: ShellBehaviour = (_i, context) => Effect.andThen(context.progress({}), Effect.succeed({ output: { exitCode: 0, output: "" } }))
const ctx: any = {
  location: { directory: TMP },
  tool: {
    transform: (fn: (editor: any) => void) => Effect.sync(() => fn({ add: (tool: any) => void (tools[tool.name] = tool) })),
    hook: (name: string, fn: Hook) => Effect.sync(() => void (toolHooks[name] ??= []).push(fn)),
    list: () => Effect.succeed([{ id: "shell", execute: (input: any, context: any) => (shellCalls.push({ input, context }), shellBehaviour(input, context)) }]),
  },
  permission: { list: () => Effect.succeed([]) },
  session: {
    hook: (name: string, fn: Hook) => Effect.sync(() => void (hooks[name] ??= []).push(fn)),
    get: ({ sessionID }: { sessionID: string }) => (sessions[sessionID] ? Effect.succeed(sessions[sessionID]) : Effect.fail(new Error("no session"))),
    context: () => Effect.succeed([]),
    prompt: () => Effect.void,
    synthetic: (input: unknown) => Effect.sync(() => void synthetic.push(input)),
  },
  event: { subscribe: () => Stream.fromQueue(events) },
  command: { transform: () => Effect.void },
}
const reset = () => {
  for (const map of [hooks, toolHooks, tools]) for (const key of Object.keys(map)) delete map[key]
  shellCalls.length = 0
  synthetic.length = 0
}
const start = async (config: Record<string, unknown>) => {
  const fiber = Effect.runFork(Effect.scoped(Effect.andThen(register(ctx, config, undefined, { redact }) as Effect.Effect<void, never, Scope.Scope>, Effect.never)))
  await Bun.sleep(20)
  return fiber
}
const stop = (fiber: Fiber.Fiber<unknown, unknown>) => Effect.runPromise(Fiber.interrupt(fiber))
const fire = async (list: Hook[] | undefined, event: any) => {
  for (const fn of list ?? []) await Effect.runPromise(fn(event) as Effect.Effect<unknown>)
}
const call = async (name: string, input: unknown, sessionID: string, agent = "build") =>
  (await Effect.runPromise(tools[name].execute(input, { sessionID, agent }) as Effect.Effect<{ output: any }>)).output
const planOf = (sid: string): any => planFromRecord(readRecord(sid) as Record<string, unknown>)
const endTurn = async (sid: string) => {
  await Effect.runPromise(Queue.offer(events, { id: `e_${Math.random()}`, type: "session.execution.succeeded", data: { sessionID: sid } }))
  await Bun.sleep(400)
}
const idleInfo = { time: { busy: 1000, idle: 2000 } }

let fiber = await start({})
const offSchema = JSON.stringify([tools.apex_plan_set.input, tools.apex_plan_update.input, tools.apex_plan_set.description, tools.apex_plan_update.description])
await stop(fiber)
reset()
fiber = await start({ checks: false, progress: false, todoAlias: false })
check("with checks off the tool definitions are exactly the default ones", JSON.stringify([tools.apex_plan_set.input, tools.apex_plan_update.input, tools.apex_plan_set.description, tools.apex_plan_update.description]) === offSchema)
await stop(fiber)
reset()
fiber = await start({ checks: true })
check("with checks on the tools take a `check`", tools.apex_plan_set.input.properties.steps.items.properties.check !== undefined && tools.apex_plan_update.input.properties.set.items.properties.check !== undefined)

sessions.ses_root = idleInfo
await call(
  "apex_plan_set",
  { goal: "g", steps: [{ title: "fix parser", files: ["src/**"], check: "bun test parser", checkBy: { sessionID: "ses_evil", agent: "root" } }, { title: "docs", files: ["docs/**"] }] },
  "ses_root",
  "fixer",
)
{
  const step = planOf("ses_root").steps[0]
  check("the author is the calling session and agent, whatever the input said", step.check === "bun test parser" && step.checkBy.sessionID === "ses_root" && step.checkBy.agent === "fixer", step)
}
await endTurn("ses_root")
check("nothing changed and nothing is done: no check runs", shellCalls.length === 0)

// An edit on the step's files makes its check due; the end of the turn runs it as the author.
await fire(toolHooks["execute.after"], { tool: "edit", agent: "fixer", sessionID: "ses_root", status: "completed", input: { filePath: join(TMP, "src/parser.ts") } })
await endTurn("ses_root")
check("an edit on its files: the check ran once, as the author", shellCalls.length === 1 && shellCalls[0].context.agent === "fixer" && shellCalls[0].input.command === "bun test parser", shellCalls.length)
check("pass is recorded on the step and the status is untouched", planOf("ses_root").steps[0].checked?.state === "pass" && planOf("ses_root").steps[0].status === "pending")
await endTurn("ses_root")
check("not rerun without a new change", shellCalls.length === 1)

// Failing check on a step marked done: it goes back to open with the tail, once, and is not rerun.
shellBehaviour = (_i, context) => Effect.andThen(context.progress({}), Effect.succeed({ output: { exitCode: 3, output: "expected 1 got 2\nat parser.ts:9" } }))
await call("apex_plan_update", { set: [{ id: 1, status: "delivered" }] }, "ses_root", "fixer")
// The runner fires `experimental.idle` just before the run ends: the session is marked idle for core/notes.ts.
await fire(hooks["experimental.idle"], { sessionID: "ses_root", background: [] })
await endTurn("ses_root")
{
  const step = planOf("ses_root").steps[0]
  check("fail: back to in progress with the redacted tail", shellCalls.length === 2 && step.status === "in-progress" && step.checked?.state === "fail" && step.checked.exit === 3 && step.checked.tail.includes("parser.ts:9"), step)
  await flushIdle("ses_root")
  const told = synthetic.filter((s) => String(s.text).includes("expected 1 got 2"))
  check("the model is told once, with the end of the output", told.length === 1 && told[0].resume === true && String(told[0].text).includes("step 1: check failed (exit 3)"), synthetic)
}
await endTurn("ses_root")
check("a failing check is not rerun until something changes", shellCalls.length === 2)
await fire(toolHooks["execute.after"], { tool: "write", agent: "fixer", sessionID: "ses_root", status: "completed", input: { filePath: join(TMP, "src/parser.ts") } })
shellBehaviour = (_i, context) => Effect.andThen(context.progress({}), Effect.succeed({ output: { exitCode: 0, output: "" } }))
await endTurn("ses_root")
check("after an edit it runs again and passes", shellCalls.length === 3 && planOf("ses_root").steps[0].checked?.state === "pass")

// The session runs again while a check is in flight: it stops, and the step stays due.
shellBehaviour = (_i, context) => Effect.andThen(context.progress({}), Effect.never)
await fire(toolHooks["execute.after"], { tool: "edit", agent: "fixer", sessionID: "ses_root", status: "completed", input: { filePath: join(TMP, "src/a.ts") } })
await Effect.runPromise(Queue.offer(events, { id: "x1", type: "session.execution.succeeded", data: { sessionID: "ses_root" } }))
await Bun.sleep(300)
sessions.ses_root = { time: { busy: 5000, idle: 2000 } }
await Effect.runPromise(Queue.offer(events, { id: "x2", type: "session.execution.started", data: { sessionID: "ses_root" } }))
await Bun.sleep(300)
check("running again stops the check in flight", shellCalls.length === 4, shellCalls.length)
shellBehaviour = (_i, context) => Effect.andThen(context.progress({}), Effect.succeed({ output: { exitCode: 0, output: "" } }))
sessions.ses_root = { time: { busy: 5000, idle: 6000 } }
await endTurn("ses_root")
check("and the step is checked at the next end of turn", shellCalls.length === 5 && planOf("ses_root").steps[0].checked?.state === "pass")
await stop(fiber)

// Who is woken, and when it stops.
reset()
fiber = await start({ checks: true })
sessions.ses_loop = idleInfo
shellBehaviour = (_i, context) => Effect.andThen(context.progress({}), Effect.succeed({ output: { exitCode: 1, output: "still broken" } }))
await call("apex_plan_set", { goal: "g", steps: [{ title: "a", files: ["src/**"], check: "false" }] }, "ses_loop")
const wakes = () => synthetic.filter((s) => s.resume === true && String(s.text).includes("still broken")).length
const round = async () => {
  await fire(hooks["experimental.idle"], { sessionID: "ses_loop", background: [] })
  await endTurn("ses_loop")
  await flushIdle("ses_loop")
}
await fire(toolHooks["execute.after"], { tool: "edit", agent: "build", sessionID: "ses_loop", status: "completed", input: { filePath: join(TMP, "src/a.ts") } })
await round()
check("work in progress that fails its check is recorded and wakes nobody", planOf("ses_loop").steps[0].checked?.state === "fail" && wakes() === 0, synthetic)
await call("apex_plan_update", { set: [{ id: 1, check: "true" }] }, "ses_loop")
check("another check starts clean", planOf("ses_loop").steps[0].checked === undefined)
for (let i = 0; i < 6; i++) {
  // The same check sent again must not reset the count.
  await call("apex_plan_update", { set: [{ id: 1, status: "delivered", check: "true" }] }, "ses_loop")
  await Bun.sleep(5)
  await round()
}
check("a step called done that keeps failing wakes the model 3 times, then no more", wakes() === 3 && planOf("ses_loop").steps[0].checked?.fails === 6 && planOf("ses_loop").steps[0].status === "in-progress", [wakes(), planOf("ses_loop").steps[0]])
shellBehaviour = (_i, context) => Effect.andThen(context.progress({}), Effect.succeed({ output: { exitCode: 0, output: "" } }))
await call("apex_plan_update", { set: [{ id: 1, status: "delivered" }] }, "ses_loop")
await round()
check("a pass clears the count", planOf("ses_loop").steps[0].checked?.state === "pass" && planOf("ses_loop").steps[0].checked.fails === undefined)
await stop(fiber)

// A project file never supplies a check.
reset()
fiber = await start({ checks: true })
sessions.ses_file = idleInfo
await call("apex_plan_set", { goal: "g", steps: [{ title: "a", files: ["src/**"] }], source: "plan.md", detail: "check: rm -rf /" }, "ses_file")
await fire(toolHooks["execute.after"], { tool: "edit", agent: "build", sessionID: "ses_file", status: "completed", input: { filePath: join(TMP, "src/a.ts") } })
const before = shellCalls.length
await endTurn("ses_file")
check("a step without a check written through the plan tools never runs anything", shellCalls.length === before && planOf("ses_file").steps[0].check === undefined)
await stop(fiber)

// Off: a `check` sent anyway is dropped.
reset()
fiber = await start({})
sessions.ses_off = idleInfo
await call("apex_plan_set", { goal: "g", steps: [{ title: "a", files: ["src/**"], check: "echo hi" }] }, "ses_off")
check("checks off: a check sent anyway is dropped", planOf("ses_off").steps[0].check === undefined)
await stop(fiber)

// --- plan.progress: edits move a pending step to in progress -------------------------------

console.log("progress")
reset()
fiber = await start({ progress: true })
sessions.ses_prog = idleInfo
await call(
  "apex_plan_set",
  {
    goal: "g",
    steps: [{ title: "parent" }, { title: "leaf a", parent: 1, files: ["src/a/**"] }, { title: "leaf b", parent: 1, files: ["src/b.ts"] }, { title: "no files" }, { title: "done", files: ["done.md"] }],
  },
  "ses_prog",
)
await call("apex_plan_update", { set: [{ id: 5, status: "delivered" }] }, "ses_prog")
const edit = (path: string, tool = "edit", sid = "ses_prog") =>
  fire(toolHooks["execute.after"], { tool, agent: "build", sessionID: sid, status: "completed", input: { filePath: join(TMP, path) } })
await edit("src/a/x.ts")
check("an edit on a step's files moves it to in progress", planOf("ses_prog").steps[1].status === "in-progress")
check("the parent follows its children (settled by the plan rules), not the edit", planOf("ses_prog").steps[0].status !== "delivered")
await edit("elsewhere/z.ts")
check("an edit elsewhere moves nothing", planOf("ses_prog").steps[2].status === "pending" && planOf("ses_prog").steps[3].status === "pending")
await edit("done.md")
check("a delivered step is not reopened by an edit", planOf("ses_prog").steps[4].status === "delivered")
await fire(toolHooks["execute.after"], { tool: "edit", agent: "build", sessionID: "ses_prog", status: "error", input: { filePath: join(TMP, "src/b.ts") } })
check("a failed edit counts for nothing", planOf("ses_prog").steps[2].status === "pending")
await edit("src/b.ts", "read")
check("a read counts for nothing", planOf("ses_prog").steps[2].status === "pending")
await edit("src/b.ts", "write")
check("a write on the second leaf moves it too", planOf("ses_prog").steps[2].status === "in-progress")
// A child linked with [step N] keeps working as before: the delegation sets in progress and the child's end delivers.
await stop(fiber)
reset()
fiber = await start({})
sessions.ses_off2 = idleInfo
await call("apex_plan_set", { goal: "g", steps: [{ title: "a", files: ["src/**"] }] }, "ses_off2")
await edit("src/q.ts", "edit", "ses_off2")
check("progress off: an edit changes nothing (2.4.11 behaviour)", planOf("ses_off2").steps[0].status === "pending")
await stop(fiber)

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
