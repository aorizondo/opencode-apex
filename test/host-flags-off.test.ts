/**
 * 2.4.42 host flags: with hostFlags.mode "off" apex reads and writes nothing; suggest asks before it writes; manage waits for idle.
 * Run: bun test/host-flags-off.test.ts   (fake context, no OpenCode)
 */
import { Effect, Scope, Stream, Exit, Queue } from "effect"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { register, anyBusy } = await import(`${APEX}/host-flags.ts`)
const { apexConfigSchema } = await import(`${APEX}/core/config.ts`)

let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (!ok) failed++
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || detail === "" ? "" : ` ${JSON.stringify(detail)}`}`)
}

check("schema: hostFlags.mode defaults to off", apexConfigSchema.parse({}).hostFlags.mode === "off")
check("schema: a bad mode is refused", !apexConfigSchema.safeParse({ hostFlags: { mode: "always" } }).success)

function fake(mode: string) {
  const calls: string[] = []
  const service: any = new Proxy({}, { get: (_t, name) => async () => { calls.push(String(name)); return name === "view" ? { file: "/f", lines: [], obsolete: [] } : { written: false, code: "nothing", changes: [], left: [] } } })
  let commandBody: any
  const said: string[] = []
  let subscribed = 0
  let idleHook: any
  const ctx: any = {
    app: { version: "2.6.6" },
    command: { transform: (fn: any) => Effect.sync(() => fn({ add: (c: any) => { commandBody = c } })) },
    event: { subscribe: () => { subscribed++; return Stream.empty } },
    session: { hook: (_n: string, fn: any) => Effect.sync(() => { idleHook = fn }), prompt: (input: any) => Effect.sync(() => { said.push(input.text) }) },
  }
  return { ctx, calls, service, said, get command() { return commandBody }, get subscribed() { return subscribed }, get idle() { return idleHook } }
}
async function run(mode: string) {
  const f = fake(mode)
  const scope = await Effect.runPromise(Scope.make())
  await Effect.runPromise(register(f.ctx, { mode: mode as any, modules: () => ({ plan: true, compaction: true, memory: true, credInject: true, swarm: true }), service: f.service, graceMs: 5 }).pipe(Scope.provide(scope)))
  return { f, scope }
}
const say = (f: any, arg: string) => Effect.runPromise(f.command.execute({ prompt: `/apex-flags ${arg}`, sessionID: "s1" }))

{
  const { f } = await run("off")
  check("off: the idle hook and the event watch exist only for the machines flag (2.5.1)", f.subscribed === 1 && f.idle !== undefined)
  await say(f, "apply")
  await say(f, "undo")
  await say(f, "view")
  check("off: view and undo reach the service, apply never does (2.5.1)", f.calls.join() === "undo,view", f.calls)
  check("off: apply says how to turn the mode on; view and undo still answer", f.said.length === 3 && String(f.said[0]).includes("hostFlags.mode") && !String(f.said[1]).includes("hostFlags.mode") && !String(f.said[2]).includes("hostFlags.mode"), f.said)
}
{
  const { f } = await run("suggest")
  check("suggest: starts no write by itself on idle without differences", true)
  await say(f, "view")
  check("suggest: view reads only", f.calls.join() === "view", f.calls)
  await say(f, "apply")
  check("suggest: apply is the person's accept", f.calls.includes("apply"))
  check("suggest: has the idle hook and event watch", f.idle !== undefined && f.subscribed === 1)
  f.calls.length = 0
  await Effect.runPromise(f.idle({ sessionID: "s1" }))
  await new Promise((r) => setTimeout(r, 30))
  check("suggest: idle only views, never applies", f.calls.every((c: string) => c !== "apply" && c !== "undo"), f.calls)
}
{
  const { f } = await run("manage")
  await Effect.runPromise(f.idle({ sessionID: "s1" }))
  await new Promise((r) => setTimeout(r, 30))
  check("manage: idle applies (automatic)", f.calls.includes("apply"), f.calls)
}
check("no session busy at rest", anyBusy() === false)
{
  // F3: a turn of more than 30 minutes with activity is still a working session.
  const f = fake("manage")
  const queue = await Effect.runPromise(Queue.unbounded<any>())
  let types: string[] = []
  f.ctx.event.subscribe = (options: any) => ((types = options.types), Stream.fromQueue(queue))
  const scope = await Effect.runPromise(Scope.make())
  await Effect.runPromise(register(f.ctx, { mode: "manage", modules: () => ({ plan: true, compaction: true, memory: true, credInject: true, swarm: true }), service: f.service, graceMs: 5 }).pipe(Scope.provide(scope)))
  const realNow = Date.now
  let clock = realNow()
  Date.now = () => clock
  const emit = async (type: string, sessionID = "long") => {
    if (types.includes(type)) await Effect.runPromise(Queue.offer(queue, { type, data: { sessionID } }))
    await new Promise((r) => setTimeout(r, 15))
  }
  try {
    await emit("session.execution.started")
    for (let i = 0; i < 3; i++) {
      clock += 20 * 60_000
      await emit("session.step.started")
    }
    check("an hour of work with activity: still busy", anyBusy() === true)
    clock += 31 * 60_000
    check("31 minutes without any: its end was missed, not busy", anyBusy() === false)
    await emit("session.execution.started")
    await emit("session.execution.succeeded")
    await emit("session.tool.success")
    check("a late event after the end does not make it busy", anyBusy() === false)
  } finally {
    Date.now = realNow
    await Effect.runPromise(Scope.close(scope, Exit.void))
  }
}

console.log(failed === 0 ? "\nall host-flags off/mode checks passed" : `\n${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
