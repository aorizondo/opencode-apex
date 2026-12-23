/**
 * Fan-out from Code Mode (2.4.13, swarm.fanout.*): the pure parts of core/fanout-core.ts and apex_agent / apex_return of
 * core/fanout.ts over a fake host. No server, no model.
 * Ejecutar: bun test/fanout.test.ts
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Fiber, PubSub, Stream } from "effect"
import type { Scope } from "effect"

const TMP = mkdtempSync(join(tmpdir(), "apex-fanout-"))
process.env.XDG_STATE_HOME = join(TMP, "state")

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const core: any = await import(`${APEX}/core/fanout-core.ts`)
const { registerFanout, recordedAnswer }: any = await import(`${APEX}/core/fanout.ts`)
const { isFanoutChild, wasFanoutAnswered }: any = await import(`${APEX}/core/fanout-registry.ts`)
const { Result }: any = await import("effect")

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.error(`  ✗ ${name}`, detail === undefined ? "" : JSON.stringify(detail))
  }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
console.log("\n1. settings")
{
  const off = core.resolveFanout(undefined)
  check("a config without fanout is off", off.enabled === false)
  check("defaults: 4 at once, 30 an hour, 15 minutes, queue", off.maxConcurrent === 4 && off.maxPerHour === 30 && off.deadlineMs === 15 * 60_000 && off.overflow === "queue")
  check("defaults: llm 60 an hour, workers 10 idle minutes, both on", off.llm.enabled && off.llm.maxPerHour === 60 && off.workers.enabled && off.workers.idleMs === 10 * 60_000)
  const set = core.resolveFanout({ enabled: true, maxConcurrent: 99, maxPerHour: 0, deadlineMinutes: 1000, overflow: "fail", llm: { enabled: false }, workers: { idleMinutes: 3 } })
  check("enabled is read, the numbers are clamped", set.enabled && set.maxConcurrent === 16 && set.maxPerHour === 1 && set.deadlineMs === 240 * 60_000 && set.overflow === "fail")
  check("sub-switches", set.llm.enabled === false && set.workers.enabled === true && set.workers.idleMs === 3 * 60_000)
  check("a value that is not a number falls back", core.resolveFanout({ enabled: true, maxConcurrent: "x" as never }).maxConcurrent === 4)
}

// ---------------------------------------------------------------------------
console.log("\n2. limiter")
{
  let now = 1_000_000
  const limiter = new core.FanoutLimiter({ maxConcurrent: 2, maxPerHour: 5, overflow: "queue", now: () => now })
  const a = await limiter.acquire("r")
  const b = await limiter.acquire("r")
  check("two fit", a.ok && b.ok)
  let third: any
  void limiter.acquire("r").then((value: any) => (third = value))
  await sleep(10)
  check("the third waits for a slot", third === undefined && limiter.stats("r").queued === 1)
  a.lease.release()
  await sleep(10)
  check("it starts when one is released", third?.ok === true && limiter.stats("r").running === 2)
  a.lease.release()
  check("release twice gives back one slot", limiter.stats("r").running === 2)
  const other = await limiter.acquire("other")
  check("roots are counted apart", other.ok)
  b.lease.release()
  third.lease.release()
  other.lease.release()
  // hourly: 3 starts so far for "r"; two more fit, the sixth does not
  const more = [await limiter.acquire("r"), await limiter.acquire("r")]
  more.forEach((m: any) => m.lease.release())
  const sixth = await limiter.acquire("r")
  check("the hourly cap refuses with a clear message", sixth.ok === false && /hourly limit/.test(sixth.message) && /maxPerHour 5/.test(sixth.message) && /UTC/.test(sixth.message), sixth)
  now += 61 * 60_000
  const later = await limiter.acquire("r")
  check("an hour later it starts again", later.ok)
  later.lease.release()

  const failing = new core.FanoutLimiter({ maxConcurrent: 1, maxPerHour: 10, overflow: "fail" })
  const one = await failing.acquire("r")
  const two = await failing.acquire("r")
  check("overflow fail: the second fails at once and says why", one.ok && two.ok === false && /concurrency limit/.test(two.message), two)

  const abortable = new core.FanoutLimiter({ maxConcurrent: 1, maxPerHour: 10, overflow: "queue" })
  const held = await abortable.acquire("r")
  const controller = new AbortController()
  const waiting = abortable.acquire("r", controller.signal)
  controller.abort()
  const aborted: any = await waiting
  check("a queued call that is aborted leaves the queue", aborted.ok === false && abortable.stats("r").queued === 0, aborted)
  held.lease.release()
  const after = await abortable.acquire("r")
  check("and its place is not lost", after.ok)

  const patient = new core.FanoutLimiter({ maxConcurrent: 1, maxPerHour: 10, overflow: "queue", queueWaitMs: 30 })
  await patient.acquire("r")
  const gaveUp: any = await patient.acquire("r")
  check("a queued call gives up after its wait", gaveUp.ok === false && /gave up waiting/.test(gaveUp.message), gaveUp)

  const draining = new core.FanoutLimiter({ maxConcurrent: 1, maxPerHour: 10, overflow: "queue" })
  await draining.acquire("r")
  const stuck = draining.acquire("r")
  draining.drain()
  check("drain fails what waits", ((await stuck) as any).ok === false)

  const cap = new core.HourlyCap({ maxPerHour: 2, label: "apex_llm", now: () => now })
  check("hourly cap: two pass, the third says when", cap.take("r").ok && cap.take("r").ok && /apex_llm calls/.test((cap.take("r") as any).message))
}

// ---------------------------------------------------------------------------
console.log("\n3. schemas")
{
  const compiled = core.compileSchema({ type: "object", properties: { n: { type: "integer", minimum: 1 }, tags: { type: "array", items: { type: "string" } } }, required: ["n"], additionalProperties: false })
  check("an object schema compiles as it is", Result.isSuccess(compiled) && compiled.success.wrapped === false)
  const good = core.checkAnswer(compiled.success, { n: 2, tags: ["a"] })
  check("a valid answer passes", Result.isSuccess(good) && (good.success as any).n === 2)
  const missing = core.checkAnswer(compiled.success, { tags: [] })
  check("a missing key is named", Result.isFailure(missing) && /n: Missing key/.test(missing.failure), missing)
  const low = core.checkAnswer(compiled.success, { n: 0 })
  check("a range is named", Result.isFailure(low) && /n: Expected a value greater than or equal to 1/.test(low.failure), low)
  const list = core.compileSchema({ type: "array", items: { type: "string" } })
  check("a non-object root is wrapped as { value }", Result.isSuccess(list) && list.success.wrapped && (list.success.json as any).properties.value.type === "array")
  const unwrapped = core.checkAnswer(list.success, { value: ["x"] })
  check("and the answer is unwrapped", Result.isSuccess(unwrapped) && JSON.stringify(unwrapped.success) === '["x"]')
  const wrong = core.checkAnswer(list.success, { value: [1] })
  check("a path in a wrapped answer starts under the value", Result.isFailure(wrong) && /\[0\]/.test(wrong.failure) && !/value/.test(wrong.failure), wrong)
  check("a schema that is not an object is refused", Result.isFailure(core.compileSchema("x")))
  check("retries: default 1, capped at 3, floor 0", core.retriesOf(undefined) === 1 && core.retriesOf(9) === 3 && core.retriesOf(-2) === 0 && core.retriesOf(2) === 2)
}

// ---------------------------------------------------------------------------
console.log("\n4. roles, models, the child's text")
{
  const roles = ["explore", "researcher", "fixer", "oracle", "git-ops", "observer"]
  check("a swarm subagent is fine", core.roleProblem("fixer", roles) === undefined)
  check("build is refused as primary", /primary agent/.test(core.roleProblem("build", roles)))
  check("a custom agent is refused", /not custom agents/.test(core.roleProblem("my-agent", roles)))
  check("no role says what to pass", /Pass role/.test(core.roleProblem(undefined, roles)))
  const catalog = new Map([["p/big", ["high", "low"]], ["p/small", []], ["q/other", []]])
  const roleModel = { providerID: "q", id: "other" }
  check("no model: the role's", core.chooseModel({ requested: undefined, roleModel, catalog, blocks: {} }).model === roleModel)
  const asked = core.chooseModel({ requested: "p/big#high", roleModel, catalog, blocks: {} })
  check("a model asked for is used", asked.ok && asked.model.id === "big" && asked.model.variant === "high" && asked.notice === undefined, asked)
  const gone = core.chooseModel({ requested: "p/nope", roleModel, catalog, blocks: {} })
  check("a model that is not in the catalogue is an error", gone.ok === false && /not in the catalogue/.test(gone.message), gone)
  const noVariant = core.chooseModel({ requested: "p/big#max", roleModel, catalog, blocks: {} })
  check("a variant it lacks is an error that lists the ones it has", noVariant.ok === false && /has no variant "max"/.test(noVariant.message) && /high, low/.test(noVariant.message), noVariant)
  check("not provider/model is an error", core.chooseModel({ requested: "big", roleModel, catalog, blocks: {} }).ok === false)
  const blocked = core.chooseModel({ requested: "p/big#high", roleModel, catalog, blocks: { p: Date.now() + 60_000 } })
  check("a quota-blocked provider: the role's model, and the answer says so", blocked.ok && blocked.model === roleModel && /out of quota until \d\d:\d\d UTC/.test(blocked.notice) && /q\/other/.test(blocked.notice), blocked)
  check("a block that ended no longer counts", core.chooseModel({ requested: "p/big", roleModel, catalog, blocks: { p: Date.now() - 1 } }).model.id === "big")
  const text = core.childPrompt("[step 2] Do it", false)
  check("the task comes first, unchanged (the plan reads its [step N] line)", text.startsWith("[step 2] Do it\n"))
  check("a structured child is told to call apex_return, a plain one to answer in text", core.childPrompt("x", true).includes("apex_return") && !core.childPrompt("x", false).includes("apex_return"))
  const messages = [
    { type: "user", id: "u1" },
    { type: "assistant", id: "a1", content: [{ type: "text", text: "old" }] },
    { type: "assistant", id: "a2", content: [{ type: "text", text: " new " }, { type: "tool" }] },
  ]
  check("the last assistant text", core.lastReplyText(messages)?.text === "new")
  check("only after a message", core.lastReplyText(messages, "a2") === undefined && core.lastReplyText(messages, "a1")?.text === "new")
  check("an error is carried", core.lastReplyText([{ type: "assistant", id: "a", content: [], error: { type: "x" } }])?.error?.type === "x")
  const compiled = core.compileSchema({ type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] }).success
  const tool = (state: any) => ({ type: "assistant", id: "m", content: [{ type: "tool", name: "apex_return", state }] })
  check("recordedAnswer: a completed valid call", recordedAnswer([tool({ status: "completed", input: { ok: true } })], undefined, compiled)?.value?.ok === true)
  check("recordedAnswer: an invalid or unfinished one is not an answer", recordedAnswer([tool({ status: "completed", input: { ok: 1 } })], undefined, compiled) === undefined && recordedAnswer([tool({ status: "error", input: { ok: true } })], undefined, compiled) === undefined)
}

// ---------------------------------------------------------------------------
console.log("\n5. apex_agent over a fake host")

interface Fake {
  ctx: any
  tools: Record<string, any>
  hooks: Record<string, any[] | undefined>
  sessions: Map<string, any>
  messages: Map<string, any[]>
  created: any[]
  prompts: Array<{ sessionID: string; text: string }>
  interrupted: string[]
  asserts: any[]
  publish: (event: any) => Promise<void>
  onPrompt: (fn: (sessionID: string, text: string, fake: Fake) => void) => void
  deny: { value: string | undefined }
  generated: any[]
  generateWith: (input: any) => string | Promise<string>
}

const makeFake = async (settings: Record<string, unknown> = {}, deps: Record<string, unknown> = {}, withoutGenerate = false) => {
  const hub = await Effect.runPromise(PubSub.unbounded<any>())
  const fake: Fake = {
    tools: {},
    hooks: {},
    sessions: new Map([["ses_root", { id: "ses_root", agent: "build", model: { providerID: "p", id: "orch" } }]]),
    messages: new Map(),
    created: [],
    prompts: [],
    interrupted: [],
    asserts: [],
    deny: { value: undefined },
    generated: [],
    generateWith: () => "ok",
    publish: (event) => Effect.runPromise(PubSub.publish(hub, event)).then(() => undefined),
    onPrompt: () => undefined,
    ctx: undefined as never,
  }
  let handler: (sessionID: string, text: string, f: Fake) => void = () => undefined
  fake.onPrompt = (fn) => (handler = fn)
  let n = 0
  fake.ctx = {
    location: { directory: TMP },
    tool: { transform: (fn: any) => Effect.sync(() => fn({ add: (t: any) => (fake.tools[t.name] = t) })) },
    session: {
      hook: (name: string, fn: any) => Effect.sync(() => void (fake.hooks[name] ??= []).push(fn)),
      get: ({ sessionID }: any) => (fake.sessions.has(sessionID) ? Effect.succeed(fake.sessions.get(sessionID)) : Effect.fail(new Error("no such session"))),
      create: (input: any) =>
        Effect.sync(() => {
          const id = `ses_child${++n}`
          const session = { id, ...input }
          fake.created.push(input)
          fake.sessions.set(id, session)
          return session
        }),
      prompt: ({ sessionID, text }: any) =>
        Effect.sync(() => {
          fake.prompts.push({ sessionID, text })
          setTimeout(() => handler(sessionID, text, fake), 5)
        }),
      context: ({ sessionID }: any) => Effect.succeed(fake.messages.get(sessionID) ?? []),
      interrupt: ({ sessionID }: any) => Effect.sync(() => (fake.interrupted.push(sessionID), { interrupted: true })),
    },
    permission: {
      assert: (input: any) => {
        fake.asserts.push(input)
        return fake.deny.value ? Effect.fail({ message: fake.deny.value }) : Effect.void
      },
    },
    event: { subscribe: () => Stream.fromPubSub(hub) },
    experimental: {
      generate: {
        text: (input: any) => {
          fake.generated.push(input)
          return Effect.promise(async () => ({ text: await fake.generateWith(input) }))
        },
      },
    },
  }
  if (withoutGenerate) delete fake.ctx.experimental
  const full = {
    settings: { ...core.resolveFanout({ enabled: true }), ...settings },
    roles: ["explore", "researcher", "fixer", "oracle", "git-ops", "observer"],
    fastModel: () => ({ providerID: "q", id: "fast-model" }),
    redact: (text: string) => text.replace(/SECRET-\w+/g, "[SECRET]"),
    roleModel: (role: string) => ({ providerID: "q", id: `${role}-model` }),
    catalog: () => new Map([["q/explore-model", []], ["p/big", ["high"]]]),
    blocks: () => ({}),
    ...deps,
  }
  const fiber = Effect.runFork(Effect.scoped(Effect.andThen(registerFanout(fake.ctx, full), Effect.never)) as Effect.Effect<never, never, never>)
  await sleep(40)
  return { fake, stop: () => Effect.runPromise(Fiber.interrupt(fiber)) }
}

const ctxOf = (sessionID = "ses_root", agent = "build") => ({ sessionID, agent, messageID: "msg_1", id: "call_1" })
const call = (fake: Fake, input: any, context = ctxOf()) => Effect.runPromise(fake.tools.apex_agent.execute(input, context) as Effect.Effect<any, any>)
/** The child answers with text, then its run ends. */
const answerWith = (text: string) => (sessionID: string, _t: string, fake: Fake) => {
  fake.messages.set(sessionID, [{ type: "assistant", id: `a_${sessionID}`, content: [{ type: "text", text }] }])
  void fake.publish({ type: "session.execution.succeeded", data: { sessionID } })
}

{
  const { fake, stop } = await makeFake()
  check("registers apex_agent and apex_return", !!fake.tools.apex_agent && !!fake.tools.apex_return)
  check("apex_agent lists the roles and has an output schema", fake.tools.apex_agent.input.properties.role.enum.includes("fixer") && !!fake.tools.apex_agent.output)
  check("apex_return is not offered to code mode", fake.tools.apex_return.options?.codemode === false)

  fake.onPrompt(answerWith("PONG"))
  const out = await call(fake, { role: "explore", prompt: "[step 3] say pong", label: "ping" })
  check("the result carries the child's text, session, role and model", out.output.result === "PONG" && out.output.role === "explore" && out.output.model === "q/explore-model" && out.output.sessionID === "ses_child1", out)
  const made = fake.created[0]!
  check("the child is a child of the CALLER, with the role's agent and model", made.parentID === "ses_root" && made.agent === "explore" && made.model.id === "explore-model" && made.title === "ping", made)
  check("it is marked durably for the stuck watcher", made.metadata.apexFanout.kind === "agent" && made.metadata.apexFanout.role === "explore", made.metadata)
  check("and registered as a fan-out child", isFanoutChild("ses_child1"))
  check("the permission asked is `subagent` on the role, for the caller's own session and agent", fake.asserts.length === 1 && fake.asserts[0].action === "subagent" && fake.asserts[0].resources[0] === "explore" && fake.asserts[0].sessionID === "ses_root" && fake.asserts[0].agent === "build", fake.asserts)
  check("the brief starts with the task, so [step N] stays the first line", fake.prompts[0]!.text.startsWith("[step 3] say pong\n"), fake.prompts[0]?.text)
  check("a child with no schema is not given extra permissions beyond apex_return's", made.permissions.length === 1 && made.permissions[0].action === "apex_return")

  // lanes
  fake.deny.value = "⛔ apex.swarm: Subagents do not launch other agents."
  const before = fake.created.length
  const denied = await call(fake, { role: "fixer", prompt: "x" }, ctxOf("ses_root", "explore")).then(() => undefined, (error) => error)
  check("a caller the lanes deny gets the lane's message, and no child is made", String(denied?.message).includes("Subagent denied: fixer") && String(denied.message).includes("do not launch other agents") && fake.created.length === before, denied?.message)
  fake.deny.value = undefined
  const wrongRole = await call(fake, { role: "build", prompt: "x" }).then(() => undefined, (error) => error)
  check("build as a role is refused before any permission is asked", /primary agent/.test(String(wrongRole?.message)) && fake.asserts.length === 2)
  const custom = await call(fake, { role: "my-agent", prompt: "x" }).then(() => undefined, (error) => error)
  check("a custom agent is refused", /not custom agents/.test(String(custom?.message)))
  const empty = await call(fake, { role: "explore", prompt: "  " }).then(() => undefined, (error) => error)
  check("an empty prompt is refused", /non-empty prompt/.test(String(empty?.message)))
  const badSchema = await call(fake, { role: "explore", prompt: "x", schema: "nope" }).then(() => undefined, (error) => error)
  check("a schema that is not an object is refused", /schema must be a JSON Schema object/.test(String(badSchema?.message)))
  const missingModel = await call(fake, { role: "explore", prompt: "x", model: "p/nope" }).then(() => undefined, (error) => error)
  check("a model not in the catalogue is refused with the reason", /not in the catalogue/.test(String(missingModel?.message)))
  const asked = await call(fake, { role: "explore", prompt: "x", model: "p/big#high" })
  check("a model asked for is the child's", asked.output.model === "p/big#high" && fake.created.at(-1).model.id === "big", asked)

  // depth: a caller two generations down is refused
  fake.sessions.set("ses_kid", { id: "ses_kid", parentID: "ses_root", agent: "fixer" })
  fake.sessions.set("ses_grandkid", { id: "ses_grandkid", parentID: "ses_kid", agent: "fixer" })
  const deep = await call(fake, { role: "explore", prompt: "x" }, ctxOf("ses_grandkid", "fixer")).then(() => undefined, (error) => error)
  check("subagent_depth (default 2) is respected", /Subagent depth limit reached \(2\)/.test(String(deep?.message)), deep?.message)
  await stop()
}

{
  // quota
  const { fake, stop } = await makeFake({}, { blocks: () => ({ p: Date.now() + 5 * 60_000 }) })
  fake.onPrompt(answerWith("ok"))
  const out = await call(fake, { role: "explore", prompt: "x", model: "p/big#high" })
  check("a quota-blocked provider: the child runs on the role's model and the result says so", out.output.model === "q/explore-model" && /out of quota/.test(out.output.notice) && fake.created[0].model.id === "explore-model", out)
  await stop()
}

{
  // schema
  const { fake, stop } = await makeFake()
  const schema = { type: "object", properties: { n: { type: "integer", minimum: 100 } }, required: ["n"], additionalProperties: false }
  const execReturn = (sessionID: string, input: unknown): Promise<any> => Effect.runPromise(fake.tools.apex_return.execute(input, ctxOf(sessionID, "explore")) as Effect.Effect<any, any>).then((value) => ({ ok: value }), (error) => ({ error }))
  const seen: any[] = []
  fake.onPrompt(async (sessionID: string) => {
    // What the model would see in this turn: the context hook sets the tool's input to the schema.
    const event: any = { sessionID, tools: { apex_return: { description: "d", input: { type: "object" } } } }
    await Effect.runPromise(fake.hooks.context![0]!(event))
    seen.push(event.tools.apex_return?.input)
    seen.push((await execReturn(sessionID, { n: 5 })).error?.message)
    seen.push((await execReturn(sessionID, { n: 120 })).ok?.content)
    fake.messages.set(sessionID, [{ type: "assistant", id: "a1", content: [{ type: "text", text: "done" }] }])
    void fake.publish({ type: "session.execution.succeeded", data: { sessionID } })
  })
  const out = await call(fake, { role: "explore", prompt: "answer", schema, retries: 1 })
  check("a schema child gets the answer as a validated value", out.output.result.n === 120, out)
  check("it saw apex_return with the schema as input", seen[0]?.properties?.n?.minimum === 100, seen[0])
  check("an invalid answer goes back to the child with what to fix and how many corrections are left", /does not match/.test(seen[1]) && /n: Expected a value greater than or equal to 100/.test(seen[1]) && /correction 1 of 1/.test(seen[1]), seen[1])
  check("the valid one is recorded", /recorded/.test(seen[2]))
  check("the answer is marked as delivered", wasFanoutAnswered(out.output.sessionID))
  const gone: any = { sessionID: "ses_other", tools: { apex_return: { description: "d", input: {} }, shell: { description: "s", input: {} } } }
  await Effect.runPromise(fake.hooks.context![0]!(gone))
  check("any other session loses apex_return, and keeps its other tools", gone.tools.apex_return === undefined && gone.tools.shell !== undefined)
  const outside = await execReturn("ses_other", { n: 1 })
  check("apex_return outside a schema child is refused", /only works in an agent started by apex_agent/.test(outside.error?.message), outside)

  // corrections used up
  fake.onPrompt(async (sessionID: string) => {
    const first = await execReturn(sessionID, { n: 1 })
    const second = await execReturn(sessionID, { n: 2 })
    seen.push(first.error?.message, second.error?.message)
  })
  const exhausted = await call(fake, { role: "explore", prompt: "answer", schema, retries: 1 }).then(() => undefined, (error) => error)
  check("corrections used up: the call fails with the last errors", /did not match the schema after 1 correction/.test(String(exhausted?.message)) && /n: Expected a value greater than or equal to 100/.test(String(exhausted?.message)), exhausted?.message)
  check("and the child is told to stop", /corrections are used up/.test(seen.at(-1)))

  // the child ends without calling the tool: one reminder, then the answer
  let turns = 0
  fake.onPrompt(async (sessionID: string, text: string) => {
    turns++
    if (turns === 2) {
      check("the reminder names the tool", /ended without calling apex_return/.test(text), text)
      await execReturn(sessionID, { n: 200 })
    }
    fake.messages.set(sessionID, [{ type: "assistant", id: `a${turns}`, content: [{ type: "text", text: "no tool" }] }])
    void fake.publish({ type: "session.execution.succeeded", data: { sessionID } })
  })
  const reminded = await call(fake, { role: "explore", prompt: "answer", schema, retries: 1 })
  check("a child that forgot the tool is reminded once and its answer counts", reminded.output.result.n === 200 && turns === 2, reminded)
  turns = 0
  fake.onPrompt(async (sessionID: string) => {
    turns++
    fake.messages.set(sessionID, [{ type: "assistant", id: `b${turns}`, content: [{ type: "text", text: "still no tool" }] }])
    void fake.publish({ type: "session.execution.succeeded", data: { sessionID } })
  })
  const never = await call(fake, { role: "explore", prompt: "answer", schema, retries: 0 }).then(() => undefined, (error) => error)
  check("with no retries a forgetful child fails the call", /ended without a valid answer/.test(String(never?.message)) && turns === 1, never?.message)
  await stop()
}

{
  // a failed child, a child with an error reply
  const { fake, stop } = await makeFake()
  fake.onPrompt((sessionID: string) => void fake.publish({ type: "session.execution.failed", data: { sessionID, error: { type: "provider.quota" } } }))
  const failedCall = await call(fake, { role: "explore", prompt: "x" }).then(() => undefined, (error) => error)
  check("a failed child fails the call and says a quota failure moves the role", /failed \(provider.quota\)/.test(String(failedCall?.message)) && /another provider/.test(String(failedCall?.message)), failedCall?.message)
  fake.onPrompt((sessionID: string) => void fake.publish({ type: "session.execution.interrupted", data: { sessionID } }))
  const stopped = await call(fake, { role: "explore", prompt: "x" }).then(() => undefined, (error) => error)
  check("an interrupted child fails the call", /was interrupted/.test(String(stopped?.message)))
  await stop()
}

{
  // limits
  const { fake, stop } = await makeFake({ maxConcurrent: 1, maxPerHour: 3, overflow: "queue" })
  const order: string[] = []
  fake.onPrompt((sessionID: string) => {
    order.push(`start ${sessionID}`)
    setTimeout(() => {
      order.push(`end ${sessionID}`)
      answerWith("ok")(sessionID, "", fake)
    }, 60)
  })
  await Promise.all([call(fake, { role: "explore", prompt: "a" }), call(fake, { role: "explore", prompt: "b" })])
  check("over the concurrency limit the second call queues behind the first", order.join(",") === "start ses_child1,end ses_child1,start ses_child2,end ses_child2", order)
  await call(fake, { role: "explore", prompt: "c" })
  const over = await call(fake, { role: "explore", prompt: "d" }).then(() => undefined, (error) => error)
  check("over the hourly cap the call fails with when the slot opens", /hourly limit/.test(String(over?.message)) && /UTC/.test(String(over?.message)), over?.message)
  await stop()

  const failing = await makeFake({ maxConcurrent: 1, overflow: "fail" })
  failing.fake.onPrompt((sessionID: string) => setTimeout(() => answerWith("ok")(sessionID, "", failing.fake), 80))
  const first = call(failing.fake, { role: "explore", prompt: "a" })
  await sleep(20)
  const second = await call(failing.fake, { role: "explore", prompt: "b" }).then(() => undefined, (error) => error)
  check("overflow fail: the second call fails at once", /concurrency limit/.test(String(second?.message)), second?.message)
  await first
  await failing.stop()
}

{
  // abort, deadline, caller stopped, unload
  const { fake, stop } = await makeFake({ deadlineMs: 250 })
  fake.onPrompt(() => undefined) // the child never answers
  const slow = await call(fake, { role: "explore", prompt: "x" }).then(() => undefined, (error) => error)
  check("a child past its deadline fails the call and is stopped", /deadline/.test(String(slow?.message)) && fake.interrupted.includes("ses_child1"), { m: slow?.message, i: fake.interrupted })

  const fiber = Effect.runFork(fake.tools.apex_agent.execute({ role: "explore", prompt: "x" }, ctxOf()) as Effect.Effect<any, any>)
  await sleep(80)
  check("running", fake.prompts.length === 2)
  await Effect.runPromise(Fiber.interrupt(fiber))
  await sleep(50)
  check("a call that is aborted (the script stopped, the turn interrupted) stops its child", fake.interrupted.includes("ses_child2"), fake.interrupted)

  const again = Effect.runFork(fake.tools.apex_agent.execute({ role: "explore", prompt: "y" }, { ...ctxOf(), cancel: Effect.promise(() => sleep(60)) }) as Effect.Effect<any, any>)
  const result: any = await Effect.runPromise(Fiber.await(again))
  check("context.cancel (the person stops the call) stops the child too", fake.interrupted.includes("ses_child3") && result._tag === "Failure", fake.interrupted)

  const third = Effect.runFork(fake.tools.apex_agent.execute({ role: "explore", prompt: "z" }, ctxOf("ses_root")) as Effect.Effect<any, any>)
  await sleep(60)
  const before = fake.interrupted.length
  await fake.publish({ type: "session.execution.interrupted", data: { sessionID: "ses_root" } })
  await sleep(60)
  check("the caller's session being stopped stops its children", fake.interrupted.length > before && fake.interrupted.includes("ses_child4"), fake.interrupted)
  await Effect.runPromise(Fiber.interrupt(third))

  const fourth = Effect.runFork(fake.tools.apex_agent.execute({ role: "explore", prompt: "w" }, ctxOf()) as Effect.Effect<any, any>)
  await sleep(60)
  await stop()
  await sleep(30)
  check("unloading the plugin stops what is left", fake.interrupted.includes("ses_child5"), fake.interrupted)
  void fourth
}

// ---------------------------------------------------------------------------
console.log("\n6. apex_llm")
{
  const { fake, stop } = await makeFake({ llm: { enabled: true, maxPerHour: 3 } })
  const llm = (input: any, context = ctxOf()) => Effect.runPromise(fake.tools.apex_llm.execute(input, context) as Effect.Effect<any, any>)
  fake.generateWith = () => "HELLO"
  const plain = await llm({ prompt: "say hello, key SECRET-abc" })
  check("one generation: text result, on the fast tier by default", plain.output.result === "HELLO" && plain.output.model === "q/fast-model" && fake.generated[0].model.id === "fast-model", plain)
  check("the prompt went through the redactor", fake.generated[0].prompt === "say hello, key [SECRET]", fake.generated[0])
  check("it creates no session", fake.created.length === 0)
  fake.generateWith = () => 'Sure:\n```json\n{"n": 7}\n```'
  const schema = { type: "object", properties: { n: { type: "integer" } }, required: ["n"], additionalProperties: false }
  const structured = await llm({ prompt: "n", schema })
  check("a schema answer is read out of the text and validated", structured.output.result.n === 7 && fake.generated[1].prompt.includes('"required":["n"]'), structured)
  let calls = 0
  fake.generateWith = () => (++calls === 1 ? "no json here" : '{"n": 9}')
  const corrected = await llm({ prompt: "n", schema })
  check("an invalid answer is corrected once", corrected.output.result.n === 9 && calls === 2 && fake.generated.at(-1).prompt.includes("did not match"), corrected)
  const hourly = await llm({ prompt: "x" }).then(() => undefined, (error) => error)
  check("its own hourly cap says when it opens", /hourly limit/.test(String(hourly?.message)) && /apex_llm calls/.test(String(hourly?.message)), hourly?.message)
  await stop()

  const noRedact = await makeFake({}, { redact: () => undefined })
  const refused = await Effect.runPromise(noRedact.fake.tools.apex_llm.execute({ prompt: "x" }, ctxOf()) as Effect.Effect<any, any>).then(() => undefined, (error) => error)
  check("no redaction engine: nothing is sent", /nothing was sent/.test(String(refused?.message)) && noRedact.fake.generated.length === 0, refused?.message)
  await noRedact.stop()

  const blocked = await makeFake({}, { blocks: () => ({ p: Date.now() + 60_000 }) })
  const quota = await Effect.runPromise(blocked.fake.tools.apex_llm.execute({ prompt: "x", model: "p/big#high" }, ctxOf()) as Effect.Effect<any, any>)
  check("a quota-blocked provider: the fast tier's model, and the result says so", quota.output.model === "q/fast-model" && /out of quota/.test(quota.output.notice) && /The generation ran on q\/fast-model/.test(quota.output.notice), quota)
  await blocked.stop()

  const off = await makeFake({ llm: { enabled: false, maxPerHour: 5 } })
  check("llm.enabled false: no apex_llm", off.fake.tools.apex_llm === undefined)
  await off.stop()
  const noHost = await makeFake({}, {}, true)
  check("a host without experimental.generate.text: no apex_llm, the rest stays", noHost.fake.tools.apex_llm === undefined && !!noHost.fake.tools.apex_agent)
  await noHost.stop()
}

// ---------------------------------------------------------------------------
console.log("\n7. apex_worker")
{
  const { fake, stop } = await makeFake({ maxConcurrent: 2, workers: { enabled: true, idleMs: 300 } })
  const worker = (input: any, context = ctxOf()) => Effect.runPromise(fake.tools.apex_worker.execute(input, context) as Effect.Effect<any, any>)
  const replies: string[] = []
  fake.onPrompt((sessionID: string, text: string) => {
    replies.push(text)
    const so_far = (fake.messages.get(sessionID) ?? []).length
    fake.messages.set(sessionID, [...(fake.messages.get(sessionID) ?? []), { type: "assistant", id: `m${so_far}`, content: [{ type: "text", text: `answer ${so_far + 1}` }] }])
    void fake.publish({ type: "session.execution.succeeded", data: { sessionID } })
  })
  const started = await worker({ action: "start", role: "explore", label: "w", prompt: "first" })
  const id = started.output.worker
  check("start opens a child session of the caller, marked as a worker, and asks the first prompt", started.output.result === "answer 1" && fake.created[0].parentID === "ses_root" && fake.created[0].metadata.apexFanout.kind === "worker" && started.output.state === "open", started)
  const second = await worker({ action: "ask", worker: id, prompt: "second" })
  check("an ask goes to the SAME session (its context is kept)", second.output.result === "answer 2" && fake.prompts.every((p) => p.sessionID === id) && fake.created.length === 1, second)
  check("the lanes are asked at start, once", fake.asserts.length === 1 && fake.asserts[0].action === "subagent")
  const stranger = await worker({ action: "ask", worker: id, prompt: "x" }, ctxOf("ses_other")).then(() => undefined, (error) => error)
  check("another session cannot use it", /belongs to another session/.test(String(stranger?.message)), stranger?.message)
  const closed = await worker({ action: "close", worker: id })
  check("close ends it and stops its run", closed.output.state === "closed" && fake.interrupted.includes(id))
  const after = await worker({ action: "ask", worker: id, prompt: "x" }).then(() => undefined, (error) => error)
  check("an ask after close says there is no open worker", /no open worker/.test(String(after?.message)), after?.message)

  // idle close
  const idle = await worker({ action: "start", role: "explore" })
  await sleep(450)
  check("an idle worker closes by itself", fake.interrupted.includes(idle.output.worker))
  // caller's turn ended
  const kept = await Effect.runPromise(fake.tools.apex_worker.execute({ action: "start", role: "explore" }, ctxOf()) as Effect.Effect<any, any>)
  await sleep(60)
  const a = await worker({ action: "ask", worker: kept.output.worker, prompt: "keep alive" })
  void a
  // the caller's session being stopped closes the worker
  await fake.publish({ type: "session.execution.interrupted", data: { sessionID: "ses_root" } })
  await sleep(60)
  check("the caller being stopped closes its workers", fake.interrupted.includes(kept.output.worker))

  // stop: the ask in flight fails, the worker stays
  {
    const own = await makeFake({ workers: { enabled: true, idleMs: 60_000 } })
    const use = (input: any) => Effect.runPromise(own.fake.tools.apex_worker.execute(input, ctxOf()) as Effect.Effect<any, any>)
    const opened = (await use({ action: "start", role: "explore" })).output.worker
    own.fake.onPrompt(() => undefined)
    const running = use({ action: "ask", worker: opened, prompt: "long" }).then(() => undefined, (error) => error)
    await sleep(60)
    await use({ action: "stop", worker: opened })
    await own.fake.publish({ type: "session.execution.interrupted", data: { sessionID: opened } })
    check("stop: the ask in flight fails as interrupted", /interrupted/.test(String((await running)?.message)))
    own.fake.onPrompt(answerWith("still here"))
    const again = await use({ action: "ask", worker: opened, prompt: "again" }).catch((error) => error)
    check("and the worker stays open for the next ask", again?.output?.result === "still here", again?.message)

    // The backup poll must not take the end of an EARLIER run, moments before this prompt, for the end of this one.
    const session = own.fake.sessions.get(opened)
    session.time = { busy: Date.now() - 500, idle: Date.now() - 100 }
    own.fake.onPrompt((sessionID: string) => {
      setTimeout(() => {
        own.fake.messages.set(sessionID, [...(own.fake.messages.get(sessionID) ?? []), { type: "assistant", id: "late", content: [{ type: "text", text: "late" }] }])
        session.time = { busy: Date.now() - 50, idle: Date.now() }
      }, 3500)
    })
    const late = await use({ action: "ask", worker: opened, prompt: "slow, and its events are missed" }).catch((error) => error)
    check("the backup poll waits for this run, not the one before it", late?.output?.result === "late", late?.output ?? late?.message)

    // A child that answered but keeps running is stopped, so the next ask starts clean.
    own.fake.onPrompt((sessionID: string) => void Effect.runPromise(own.fake.tools.apex_return.execute({ ok: true }, ctxOf(sessionID, "explore")) as Effect.Effect<any, any>))
    const before = own.fake.interrupted.length
    const value = await use({ action: "ask", worker: opened, prompt: "structured", schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } }).catch((error) => error)
    check("an answered child that does not end its turn is stopped, and its answer kept", value?.output?.result?.ok === true && own.fake.interrupted.length === before + 1, value?.message)
    await own.stop()
  }

  // limits: one start counts once; an ask takes a slot only while it runs
  const limited = await makeFake({ maxConcurrent: 1, maxPerHour: 2, workers: { enabled: true, idleMs: 60_000 } })
  limited.fake.onPrompt((sessionID: string) => {
    limited.fake.messages.set(sessionID, [{ type: "assistant", id: `x${Math.random()}`, content: [{ type: "text", text: "ok" }] }])
    void limited.fake.publish({ type: "session.execution.succeeded", data: { sessionID } })
  })
  const call2 = (input: any) => Effect.runPromise(limited.fake.tools.apex_worker.execute(input, ctxOf()) as Effect.Effect<any, any>)
  const w1 = await call2({ action: "start", role: "explore" })
  for (let i = 0; i < 4; i++) await call2({ action: "ask", worker: w1.output.worker, prompt: `q${i}` })
  const second2 = await call2({ action: "start", role: "explore" }).then(() => undefined, (error) => error)
  check("one open worker per concurrency slot: another start says to close one", /already has 1 open workers/.test(String(second2?.message)), second2?.message)
  await call2({ action: "close", worker: w1.output.worker })
  const w3 = await call2({ action: "start", role: "explore" })
  const w4 = await call2({ action: "close", worker: w3.output.worker }).then(() => call2({ action: "start", role: "explore" })).then(() => undefined, (error) => error)
  check("the hourly cap counts starts: the third start in the hour is refused", /hourly limit/.test(String(w4?.message)), w4?.message)
  await limited.stop()

  const open = await Effect.runPromise(fake.tools.apex_worker.execute({ action: "start", role: "explore" }, ctxOf()) as Effect.Effect<any, any>)
  await stop()
  await sleep(30)
  check("unloading the plugin closes the workers", fake.interrupted.includes(open.output.worker))

  const none = await makeFake({ workers: { enabled: false, idleMs: 1000 } })
  check("workers.enabled false: no apex_worker", none.fake.tools.apex_worker === undefined)
  await none.stop()
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
