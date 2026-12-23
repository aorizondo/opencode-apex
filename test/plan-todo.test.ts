/**
 * `todowrite` over the plan (plan.todoAlias, 2.4.12): the mapping rules of core/plan-todo.ts and the tool's
 * registration (off by default, not when OpenCode's own is there). No server, no model.
 * Ejecutar: bun test/plan-todo.test.ts
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Fiber, Queue, Stream } from "effect"
import type { Scope } from "effect"

const TMP = mkdtempSync(join(tmpdir(), "apex-plan-todo-"))
process.env.XDG_STATE_HOME = join(TMP, "state")

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { register, createPlan, patchStep, planFromRecord } = await import(`${APEX}/plan.ts`)
const { readRecord } = await import(`${APEX}/core/registry.ts`)
const { applyTodos, todosOf, parseTodos, summarizeTodos } = await import(`${APEX}/core/plan-todo.ts`)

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
const t = (content: string, status = "pending") => ({ content, status }) as any
const titles = (plan: any) => plan.steps.map((s: any) => `${s.id}:${s.title}:${s.status}`).join(" | ")

console.log("a new list")
{
  const plan = applyTodos(undefined, [t("Read the code", "completed"), t("Write the fix", "in_progress"), t("Run the tests")], 1000)!
  check("no plan: a new one with the list as steps and mapped statuses", titles(plan) === "1:Read the code:delivered | 2:Write the fix:in-progress | 3:Run the tests:pending", titles(plan))
  check("its goal is the step in progress", plan.goal === "Write the fix" && plan.active === true)
  check("an empty list with no plan stays empty", applyTodos(undefined, []) === undefined)
  check("parseTodos drops malformed items and defaults the status", JSON.stringify(parseTodos([{ content: " a ", status: "bogus" }, { content: "" }, 3, { content: "b", status: "completed" }])) === '[{"content":"a","status":"pending"},{"content":"b","status":"completed"}]')
}

console.log("onto an existing plan")
let base = createPlan(
  {
    goal: "Ship it",
    steps: [
      { title: "Design" },
      { title: "Build parser", parent: 1, files: ["src/parser/**"], check: "bun test parser", checkBy: { sessionID: "s", agent: "build" } },
      { title: "Build lexer", parent: 1 },
      { title: "Docs", dependsOn: [3] },
      { title: "Loose idea" },
    ],
  },
  1000,
)
base = { ...base, steps: base.steps.map((s: any) => (s.id === 2 ? { ...s, checked: { state: "pass", at: 5 }, verifiedNote: "bun test → ok" } : s)) }
{
  const next = applyTodos(base, [t("Design"), t("Build parser", "in_progress"), t("Build lexer"), t("Docs")], 2000)!
  const parser = next.steps.find((s: any) => s.title === "Build parser")
  check("matched by title: the status is taken", parser.status === "in-progress")
  check("the tree, files, check, author, result and notes stay", parser.parent === 1 && parser.files[0] === "src/parser/**" && parser.check === "bun test parser" && parser.checkBy.agent === "build" && parser.checked.state === "pass" && parser.verifiedNote === "bun test → ok")
  check("dependencies stay", next.steps.find((s: any) => s.title === "Docs").dependsOn[0] === 3)
  check("a plain pending step missing from the list is dropped", !next.steps.some((s: any) => s.title === "Loose idea"))
  check("steps with links are never dropped when missing", applyTodos(base, [t("Loose idea")], 2000)!.steps.length === 5 && applyTodos(base, [t("Loose idea")], 2000)!.steps.some((s: any) => s.title === "Build parser"))
  check("the version goes up", next.version === base.version + 1)
}
{
  const next = applyTodos(base, [t("design  "), t("BUILD PARSER."), t("Build lexer"), t("Docs"), t("Loose idea")], 2000)!
  check("case, spacing and end punctuation are ignored when matching", next.steps.length === 5 && next.steps.every((s: any) => s.id <= 5), titles(next))
}
{
  const next = applyTodos(base, [t("Design"), t("Build parser"), t("Build lexer"), t("Docs"), t("Loose idea"), t("Release notes", "in_progress"), t("Announce")], 2000)!
  const ids = next.steps.map((s: any) => s.title)
  check("new items are appended after the previous item's step, as roots", ids.indexOf("Release notes") === ids.indexOf("Loose idea") + 1 && ids.indexOf("Announce") === ids.indexOf("Release notes") + 1, ids)
  const added = next.steps.find((s: any) => s.title === "Release notes")
  check("new steps get fresh ids and no links", added.id === 6 && added.parent === undefined && added.status === "in-progress" && next.lastID === 7, JSON.stringify(added))
}
{
  const blocked = { ...base, steps: base.steps.map((s: any) => (s.id === 3 ? { ...s, status: "blocked", note: "user" } : s.id === 4 ? { ...s, status: "failed", note: "boom" } : s.id === 5 ? { ...s, status: "in-progress", childSessionID: "ses_kid" } : s)) }
  const next = applyTodos(blocked, [t("Design"), t("Build parser"), t("Build lexer", "pending"), t("Docs", "in_progress"), t("Loose idea", "pending")], 2000)!
  const by = (title: string) => next.steps.find((s: any) => s.title === title)
  check("a flat pending/in_progress never overrides NEEDS or failed", by("Build lexer").status === "blocked" && by("Docs").status === "failed")
  check("pending does not stop a step a child is working on", by("Loose idea").status === "in-progress")
  const done = applyTodos(blocked, [t("Build lexer", "completed"), t("Docs", "cancelled")], 2000)!
  check("completed and cancelled do override (the model decided)", done.steps.find((s: any) => s.title === "Build lexer").status === "delivered" && done.steps.find((s: any) => s.title === "Docs").status === "skipped")
}
{
  const next = applyTodos(base, [], 2000)!
  check("an empty list drops only plain steps", next.steps.length === 4 && !next.steps.some((s: any) => s.title === "Loose idea"))
  const finished = { ...base, active: false, steps: base.steps.map((s: any) => ({ ...s, status: "delivered" })) }
  const fresh = applyTodos(finished, [t("Another job")], 3000)!
  check("a finished plan is replaced by the new list", fresh.steps.length === 1 && fresh.steps[0].title === "Another job" && fresh.createdAt === 3000)
  const closed = { ...base, active: false, closedAt: 9, steps: base.steps.map((s: any) => (s.id === 5 ? { ...s, status: "delivered" } : s)) }
  const reopened = applyTodos(closed, [t("Design", "in_progress")], 3000)!
  check("open work reopens a closed plan", reopened.active === true && reopened.closedAt === undefined)
  const dupes = applyTodos(createPlan({ goal: "g", steps: [{ title: "Same" }, { title: "Same" }] }, 1), [t("Same", "completed"), t("Same")], 2)!
  check("duplicate titles match one step each, in order", dupes.steps.length === 2 && dupes.steps[0].status === "delivered" && dupes.steps[1].status === "pending")
}

console.log("back to a list")
{
  const flat = todosOf(base)
  check("the plan as a flat list in view order, with statuses mapped back", JSON.stringify(flat.map((x: any) => x.content)) === JSON.stringify(["Design", "Build parser", "Build lexer", "Docs", "Loose idea"]) && flat.every((x: any) => x.status === "pending"))
  const mixed = { ...base, steps: base.steps.map((s: any) => (s.id === 3 ? { ...s, status: "blocked" } : s.id === 5 ? { ...s, status: "skipped" } : s)) }
  check("blocked reads as pending, skipped as cancelled", todosOf(mixed)[2].status === "pending" && todosOf(mixed)[4].status === "cancelled")
  check("the summary matches the native wording", summarizeTodos([t("a", "completed"), t("b", "in_progress")]) === 'Todos updated: 1/2 completed, 1 in progress. In progress: "b"' && summarizeTodos([]) === "Todos cleared")
}

console.log("the tool")
type Hook = (event: any) => unknown
const tools: Record<string, any> = {}
const sessions: Record<string, Record<string, unknown>> = {}
const events = await Effect.runPromise(Queue.unbounded<any>())
let native = false
const ctx: any = {
  location: { directory: TMP },
  tool: {
    transform: (fn: (editor: any) => void) =>
      Effect.sync(() => fn({ get: (id: string) => (id === "todowrite" && native ? { id } : undefined), add: (tool: any) => void (tools[tool.name] = tool) })),
    hook: (_n: string, _fn: Hook) => Effect.void,
  },
  session: { hook: () => Effect.void, get: ({ sessionID }: any) => Effect.succeed(sessions[sessionID] ?? {}), context: () => Effect.succeed([]) },
  event: { subscribe: () => Stream.fromQueue(events) },
  command: { transform: () => Effect.void },
}
const start = async (config: Record<string, unknown>) => {
  for (const key of Object.keys(tools)) delete tools[key]
  const fiber = Effect.runFork(Effect.scoped(Effect.andThen(register(ctx, config, undefined, {}) as Effect.Effect<void, never, Scope.Scope>, Effect.never)))
  await Bun.sleep(20)
  return fiber
}
const stop = (fiber: Fiber.Fiber<unknown, unknown>) => Effect.runPromise(Fiber.interrupt(fiber))
const callTodo = async (todos: unknown, sessionID: string) =>
  (await Effect.runPromise(tools.todowrite.execute({ todos }, { sessionID, agent: "build" }) as Effect.Effect<any>)) as { output: any; content: string; metadata: any }
const planOf = (sid: string): any => planFromRecord(readRecord(sid) as Record<string, unknown>)

let fiber = await start({})
check("off by default: no todowrite tool", tools.todowrite === undefined)
await stop(fiber)
fiber = await start({ todoAlias: true })
check("on: registered with the native input shape", JSON.stringify(Object.keys(tools.todowrite.input.properties)) === '["todos"]' && JSON.stringify(Object.keys(tools.todowrite.input.properties.todos.items.properties)) === '["content","status"]' && tools.todowrite.input.properties.todos.items.properties.status.enum.join() === "pending,in_progress,completed,cancelled")
const first = await callTodo([t("One", "in_progress"), t("Two")], "ses_t1")
check("the call creates the session's plan and answers with the list and a summary", planOf("ses_t1").steps.length === 2 && first.output.todos.length === 2 && first.content.startsWith("Todos updated: 0/2 completed") && first.metadata.todos.length === 2, JSON.stringify(first))
const second = await callTodo([t("One", "completed"), t("Two", "in_progress")], "ses_t1")
check("a second call updates the same plan", planOf("ses_t1").steps[0].status === "delivered" && planOf("ses_t1").steps[1].status === "in-progress" && planOf("ses_t1").version === 2, second.content)
sessions.ses_kid = { parentID: "ses_t1" }
const kid = await callTodo([t("Kid's own thing", "in_progress")], "ses_kid")
check("a subagent's list never touches the plan of its root", planOf("ses_t1").steps.length === 2 && planOf("ses_t1").version === 2 && planOf("ses_kid") === undefined && kid.output.todos.length === 1, planOf("ses_t1"))
const cleared = await callTodo([], "ses_t2")
check("an empty list with no plan is Todos cleared", cleared.content === "Todos cleared" && planOf("ses_t2") === undefined)
await stop(fiber)
native = true
fiber = await start({ todoAlias: true })
check("OpenCode's own todowrite present: apex's is not registered", tools.todowrite === undefined)
await stop(fiber)

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
