/**
 * 2.5.1 machines flag, through the two registrations (host-flags.ts and machines.ts) with fakes: the watch end to end, the stale read,
 * a second process, the gate turning false while the watch waits, the bridge order, the idle wiring in mode "off", /apex-flags undo
 * and view in mode "off", CI, host 2.6, and the texts. Temporary directories only.
 * Run: bun test/machines-flag-wiring.test.ts   (fake contexts, no OpenCode)
 */
import { Effect, Queue, Scope, Stream } from "effect"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
// The automatic write is refused when CI is set, and most of this file is about that write: run as outside CI whatever
// the runner sets (GitHub Actions sets CI=true). The CI block below sets the variable itself.
delete process.env.CI
const { createHostFlags } = await import(`${APEX}/core/host-flags.ts`)
const { register: registerHostFlags, anyBusy } = await import(`${APEX}/host-flags.ts`)
const { register: registerMachines, FLAG_OFF_NOTICE } = await import(`${APEX}/machines.ts`)
const hostFlag = await import(`${APEX}/core/host-flag.ts`)
const { EN: FLAG_EN, ES: FLAG_ES } = await import(`${APEX}/core/text/flags-text.ts`)

let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (!ok) failed++
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || detail === "" ? "" : ` ${JSON.stringify(detail)}`}`)
}
const base = mkdtempSync(join(tmpdir(), "apex-machines-wiring-"))
const docs = (...experimental: Record<string, unknown>[]) => ({ data: experimental.map((item) => ({ type: "document", info: { experimental: item } })) })
const readingOf = (entries?: unknown) => hostFlag.flagReading("machines", undefined, entries ?? docs({}))

/** One fake OpenCode context: what the registrations use, and what they record. */
function makeCtx(version = "2.7.0") {
  const added: any[] = []
  const commands: any[] = []
  const hooks: Record<string, any[]> = {}
  const prompts: string[] = []
  const ctx: any = {
    app: { version },
    location: { directory: base },
    command: { transform: (fn: any) => Effect.sync(() => fn({ add: (c: any) => commands.push(c) })) },
    event: { subscribe: () => Stream.empty },
    skill: { transform: () => Effect.void },
    tool: { transform: (fn: any) => Effect.sync(() => fn({ add: (def: any) => added.push(def) })), reload: () => Effect.void },
    session: {
      get: () => Effect.sync(() => ({})),
      hook: (name: string, fn: any) => Effect.sync(() => ((hooks[name] ??= []).push(fn))),
      prompt: (input: any) => Effect.sync(() => void prompts.push(String(input.text))),
    },
  }
  return { ctx, added, commands, hooks, prompts }
}

/** A service that records every call (the idle wiring test). */
function recordingService(over: Record<string, (arg?: any) => any> = {}) {
  const calls: [string, any][] = []
  const answer: Record<string, (arg?: any) => any> = {
    view: () => ({ file: "", lines: [], obsolete: [] }),
    apply: () => ({ written: false, code: "nothing", changes: [] }),
    undo: () => ({ written: false, code: "nothing", changes: [], left: [] }),
    announced: () => false,
    once: () => true,
    readState: () => ({ version: 1, file: "", createdBlock: false, flags: {} }),
    ...over,
  }
  const service: any = new Proxy({}, { get: (_t, name: string) => async (arg?: any) => (calls.push([name, arg]), answer[name]?.(arg)) })
  return { service, calls }
}

/** Reads the machines flag from a list of answers (the last one repeats). */
const readerOf = (...answers: unknown[]) => {
  let i = 0
  return { read: async () => answers[Math.min(i++, answers.length - 1)] as any }
}

/** Runs the registrations in one scope, lets the body run inside it, then closes it (the watch fibers end with the scope). */
async function inScope(parts: { host?: any; machines?: any }, during: () => Promise<void>) {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        if (parts.host) yield* registerHostFlags(parts.host.ctx, parts.host.input)
        if (parts.machines) yield* registerMachines(parts.machines.ctx, parts.machines.options)
        yield* Effect.promise(during)
      }) as Effect.Effect<void, never, never>,
    ),
  )
}

const hostInput = (service: any, reader: any, extra: Record<string, unknown> = {}) => ({ mode: "off", modules: () => ({ machines: true, plan: true }), service, reader, graceMs: 5, ...extra })
const machinesOptions = (flag: (fresh?: boolean) => Promise<string>, extra: Record<string, unknown> = {}) => ({
  config: undefined,
  configDir: base,
  confirmDestroy: true,
  retryMs: [0, 5, 5, 5],
  flagPollMs: 5,
  manager: () => ({}) as any,
  flag,
  ...extra,
})
const shownNotice = (warns: string[]) => warns.filter((line) => line.includes(FLAG_OFF_NOTICE)).length
const captureWarn = () => {
  const warns: string[] = []
  const original = console.warn
  console.warn = (...args: unknown[]) => void warns.push(args.join(" "))
  return { warns, restore: () => (console.warn = original) }
}
const flagSeq = (...answers: string[]) => {
  let i = 0
  return async () => answers[Math.min(i++, answers.length - 1)] as any
}
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

console.log("The bridge exists once the host flags module has registered (machines registers after it)")
{
  check("before any registration: no bridge in this process", hostFlag.hasMachinesFlagBridge() === false)
  const { ctx } = makeCtx()
  const { service } = recordingService()
  await inScope({ host: { ctx, input: hostInput(service, readerOf(readingOf())) } }, async () => {})
  check("after the host flags module: the bridge is installed", hostFlag.hasMachinesFlagBridge() === true)
}

console.log("/apex-flags undo and view work with hostFlags.mode off; apply does not")
{
  const file = join(base, "undo-off", "opencode.json")
  mkdirSync(join(base, "undo-off"), { recursive: true })
  writeFileSync(file, "{}\n")
  const service = createHostFlags({ globalDir: join(base, "undo-off"), stateFile: join(base, "undo-off", "state.json"), env: () => undefined, hostVersion: () => "2.7.0", modules: () => ({ machines: true }) })
  await service.apply({ automatic: true, only: ["machines"] })
  const { ctx, commands, prompts } = makeCtx()
  await inScope({ host: { ctx, input: { mode: "off", modules: () => ({ machines: true }), service, reader: readerOf(readingOf()) } } }, async () => {
    const run = async (arg: string) => Effect.runPromise(commands[0].execute({ prompt: "/apex-flags " + arg, sessionID: "s1" }))
    await run("undo")
    check("undo in mode off gives back what apex wrote", !JSON.parse(readFileSync(file, "utf-8")).experimental?.machines, readFileSync(file, "utf-8"))
    await run("view")
    check("view in mode off shows the table", String(prompts.at(-1)).includes("mode off") && String(prompts.at(-1)).includes("machines"), prompts.at(-1))
    await run("apply")
    check("apply in mode off says how to turn the mode on, and writes nothing", String(prompts.at(-1)).includes("hostFlags.mode") && !JSON.parse(readFileSync(file, "utf-8")).experimental, prompts.at(-1))
  })
}

console.log("Watch end to end: wanted, settled, fresh on: the tools without a restart; a stale off right after the write: no notice")
{
  const cap = captureWarn()
  try {
    const a = makeCtx()
    await inScope({ machines: { ctx: a.ctx, options: machinesOptions(flagSeq("off", "on"), { flagSettled: async () => "written" }) } }, () => sleep(80))
    check("wanted, written, fresh on: six tools added", a.added.length === 6, a.added.map((item) => item.name))
    check("wanted and written: no flag-off notice", shownNotice(cap.warns) === 0)
    const b = makeCtx()
    await inScope({ machines: { ctx: b.ctx, options: machinesOptions(flagSeq("off", "off", "on"), { flagSettled: async () => "written" }) } }, () => sleep(120))
    check("a stale off right after the write, on on a later read: six tools, no notice", b.added.length === 6 && shownNotice(cap.warns) === 0, { tools: b.added.length, notices: shownNotice(cap.warns) })
  } finally {
    cap.restore()
  }
}

console.log("A second process gets nothing while the flag is on: settled written, no notice, no message")
{
  hostFlag.resetMachinesFlagOutcome()
  const { ctx, prompts } = makeCtx()
  // The file already holds the key (another process wrote it): apex's own apply does nothing and the file says so.
  const { service, calls } = recordingService({ apply: () => ({ written: false, code: "nothing", changes: [] }), machinesInFile: () => true })

  let hook: any
  ctx.session.hook = (name: string, fn: any) => Effect.sync(() => { if (name === "experimental.idle") hook = fn })
  await inScope({ host: { ctx, input: hostInput(service, readerOf(readingOf(), readingOf(docs({ machines: true })))) } }, async () => {
    await Effect.runPromise(hook({ sessionID: "s1" }))
    await sleep(60)
  })
  const outcome = await Promise.race([hostFlag.machinesFlagSettled(), sleep(200).then(() => "timeout")])
  check("the second process settles as written", outcome === "written", { outcome, calls: calls.map((c) => c[0]) })
  check("no message and no notice from the second process", prompts.length === 0)
}

console.log("The gate turns false while the watch waits: the watch is told, re-reads, gives the notice once, and does not hang")
{
  hostFlag.resetMachinesFlagOutcome()
  const cap = captureWarn()
  try {
    const m = makeCtx()
    const h = makeCtx()
    const { service } = recordingService()
    let hook: any
    h.ctx.session.hook = (name: string, fn: any) => Effect.sync(() => { if (name === "experimental.idle") hook = fn })
    const started = Date.now()
    await inScope(
      { machines: { ctx: m.ctx, options: machinesOptions(flagSeq("off"), { flagSettled: hostFlag.machinesFlagSettled }) }, host: { ctx: h.ctx, input: hostInput(service, readerOf(readingOf(docs({ machines: false })))) } },
      async () => {
        await Effect.runPromise(hook({ sessionID: "s1" }))
        await sleep(150)
      },
    )
    check("the gate turned false: the watch ends with one notice and does not wait forever", shownNotice(cap.warns) === 1 && Date.now() - started < 3000, { notices: shownNotice(cap.warns), ms: Date.now() - started })
  } finally {
    cap.restore()
  }
}

console.log("Idle wiring in mode off reaches only the machines path")
{
  hostFlag.resetMachinesFlagOutcome()
  const { ctx } = makeCtx()
  const { service, calls } = recordingService()
  let hook: any
  ctx.session.hook = (name: string, fn: any) => Effect.sync(() => { if (name === "experimental.idle") hook = fn })
  await inScope({ host: { ctx, input: hostInput(service, readerOf(readingOf())) } }, async () => {
    await Effect.runPromise(hook({ sessionID: "s1" }))
    await sleep(60)
  })
  const names = calls.map((c) => c[0])
  check("mode off, module on: only readState and an automatic machines-only apply", names.every((n) => ["readState", "apply", "machinesInFile"].includes(n)) && names.includes("apply") && calls.filter((c) => c[0] === "apply").every((c) => c[1]?.automatic === true && c[1]?.only?.join() === "machines"), names)
}
{
  hostFlag.resetMachinesFlagOutcome()
  const { ctx } = makeCtx()
  const { service, calls } = recordingService()
  let hook: any
  ctx.session.hook = (name: string, fn: any) => Effect.sync(() => { if (name === "experimental.idle") hook = fn })
  await inScope({ host: { ctx, input: hostInput(service, readerOf(readingOf()), { modules: () => ({ machines: false }) }) } }, async () => {
    await Effect.runPromise(hook({ sessionID: "s1" }))
    await sleep(60)
  })
  check("mode off, module off, nothing of apex's in the file: only readState", calls.map((c) => c[0]).join() === "readState", calls.map((c) => c[0]))
}

console.log("CI set to any value, and host 2.6: no automatic write")
{
  const previous = process.env.CI
  for (const [label, ci, version] of [["CI=false", "false", "2.7.0"], ["host 2.6.6", undefined, "2.6.6"]] as const) {
    hostFlag.resetMachinesFlagOutcome()
    if (ci === undefined) delete process.env.CI
    else process.env.CI = ci
    const { ctx } = makeCtx(version)
    const { service, calls } = recordingService()
    let hook: any
    ctx.session.hook = (name: string, fn: any) => Effect.sync(() => { if (name === "experimental.idle") hook = fn })
    await inScope({ host: { ctx, input: hostInput(service, readerOf(readingOf())) } }, async () => {
      await Effect.runPromise(hook({ sessionID: "s1" }))
      await sleep(60)
    })
    check(label + ": no apply", !calls.some((c) => c[0] === "apply"), calls.map((c) => c[0]))
  }
  if (previous === undefined) delete process.env.CI
  else process.env.CI = previous
}

console.log("The texts: the notice names what is apex's and what waits for a restart; the mode-off text says what still works")
{
  check("EN notice: apex's tools now, OpenCode's after a restart, how to undo", /apex's machine tools/.test(FLAG_EN.machinesWritten) && /restart/.test(FLAG_EN.machinesWritten) && FLAG_EN.machinesWritten.includes("/apex-flags undo"))
  check("ES notice: the same facts in Spanish", /herramientas de máquinas de apex/.test(FLAG_ES.machinesWritten) && /reiniciar/.test(FLAG_ES.machinesWritten) && /unos segundos/.test(FLAG_ES.machinesWritten) && FLAG_ES.machinesWritten.includes("/apex-flags undo"))
  check("EN and ES mode-off text: view and undo still work", FLAG_EN.modeOff.includes("/apex-flags undo") && FLAG_ES.modeOff.includes("/apex-flags undo"))
}

console.log("The watch waits for apex's attempt with no timer: written after the old budget gives the tools and no notice; refused gives the notice")
{
  hostFlag.resetMachinesFlagOutcome()
  const cap = captureWarn()
  try {
    const a = makeCtx()
    await inScope({ machines: { ctx: a.ctx, options: machinesOptions(flagSeq("off", "on"), { flagSettled: () => new Promise<"written">((done) => setTimeout(() => done("written"), 200)) }) } }, () => sleep(330))
    check("written after 200 ms, more than the 15 ms budget: six tools added", a.added.length === 6, a.added.length)
    check("written late: no flag-off notice", shownNotice(cap.warns) === 0, shownNotice(cap.warns))
    const b = makeCtx()
    await inScope({ machines: { ctx: b.ctx, options: machinesOptions(flagSeq("off"), { flagSettled: () => new Promise<"refused">((done) => setTimeout(() => done("refused"), 200)) }) } }, () => sleep(330))
    // The notice is handed over at the next idle (personNotice), so the idle hooks run here, twice: it arrives once.
    const idleOnce = async () => { for (const hook of b.hooks["experimental.idle"] ?? []) await Effect.runPromise(hook({ sessionID: "s1" })).catch(() => undefined) }
    await idleOnce()
    const first = b.prompts.length
    await idleOnce()
    check("refused late: the notice reaches the person at an idle, once; no tools", first >= 1 && b.prompts.length === first && b.added.length === 0, { prompts: b.prompts.length, first, tools: b.added.length })
  } finally {
    cap.restore()
  }
}

console.log("An execution that continues after its session's idle hook is busy again: no automatic write during its steps, the write at the next real idle")
{
  hostFlag.resetMachinesFlagOutcome()
  const c = makeCtx()
  let idle: any
  const queue = Effect.runSync(Queue.unbounded<unknown>())
  const feed = (event: unknown) => Effect.runSync(Queue.offer(queue, event))
  c.ctx.event.subscribe = () => Stream.fromQueue(queue)
  c.ctx.session.hook = (name: string, fn: any) => Effect.sync(() => { if (name === "experimental.idle") idle = fn })
  // Every tick that is not skipped reads the flag: the reader says "unknown" (unreadable), so nothing is written or settled.
  let reads = 0
  const reader = { read: async () => { reads++; return { ...readingOf(), known: false, state: "unknown" } } }
  const { service } = recordingService()
  const ev = (type: string, sessionID: string) => ({ type, data: { sessionID } })
  await inScope({ host: { ctx: c.ctx, input: hostInput(service, reader) } }, async () => {
    await sleep(20)
    feed(ev("session.execution.started", "s1"))
    await Effect.runPromise(idle({ sessionID: "s1" }))
    await sleep(20)
    const afterS1Idle = reads
    feed(ev("session.step.started", "s1"))
    await sleep(20)
    await Effect.runPromise(idle({ sessionID: "s2" }))
    await sleep(20)
    check("s1 continues after its idle hook: s2's idle tick is skipped (no read, no write)", reads === afterS1Idle, { afterS1Idle, reads })
    feed(ev("session.step.ended", "s1"))
    await sleep(20)
    await Effect.runPromise(idle({ sessionID: "s2" }))
    await sleep(20)
    check("still busy after a step ended: skipped again", reads === afterS1Idle, { afterS1Idle, reads })
    const dir = join(base, "busy-apply")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "opencode.json"), "{}\n")
    const real = createHostFlags({ globalDir: dir, stateFile: join(dir, "state.json"), env: () => undefined, hostVersion: () => "2.7.0", modules: () => ({ machines: true }), busy: () => anyBusy() })
    const during = await real.apply({ automatic: true, only: ["machines"] })
    check("apply's busy check uses the same rule: busy while s1 continues", during.code === "busy" && !JSON.parse(readFileSync(join(dir, "opencode.json"), "utf-8")).experimental, during.code)
    feed(ev("session.execution.succeeded", "s1"))
    await sleep(20)
    await Effect.runPromise(idle({ sessionID: "s2" }))
    await sleep(20)
    check("s1 ended: the next real idle tick reads the flag again", reads === afterS1Idle + 1, { reads })
    const after = await real.apply({ automatic: true, only: ["machines"] })
    check("s1 ended: apply's busy check lets the write through", after.code !== "busy", after.code)
  })
  check("no session left busy after the block", anyBusy() === false)
}

console.log("An unreadable config at an idle does not settle refused: the next idle asks again")
{
  hostFlag.resetMachinesFlagOutcome()
  const c = makeCtx()
  let idle: any
  c.ctx.session.hook = (name: string, fn: any) => Effect.sync(() => { if (name === "experimental.idle") idle = fn })
  let readable = false
  const reader = { read: async () => (readable ? readingOf() : { ...readingOf(), known: false, state: "unknown" }) }
  const { service, calls } = recordingService({ apply: () => ({ written: true, code: "written", changes: [], file: "x" }) })
  await inScope({ host: { ctx: c.ctx, input: hostInput(service, reader) } }, async () => {
    await Effect.runPromise(idle({ sessionID: "s1" }))
    await sleep(30)
    check("unreadable config: nothing settled and nothing asked", !hostFlag.machinesFlagDone() && !calls.some((call) => call[0] === "apply"), calls.map((call) => call[0]))
    readable = true
    await Effect.runPromise(idle({ sessionID: "s1" }))
    await sleep(30)
    check("readable at the next idle: the write is asked", calls.some((call) => call[0] === "apply"), calls.map((call) => call[0]))
  })
}

console.log("Gate: B's first idle, with A's key in the file and A's ownership record: settled written, no refusal (server off or on)")
for (const serverState of ["off", "on"] as const) {
  hostFlag.resetMachinesFlagOutcome()
  const cap = captureWarn()
  try {
    const dir = mkdtempSync(join(base, "gate-"))
    writeFileSync(join(dir, "opencode.json"), JSON.stringify({ experimental: { machines: true } }, null, 2))
    const stateFile = join(dir, "state.json")
    writeFileSync(stateFile, JSON.stringify({ version: 1, file: join(dir, "opencode.json"), createdBlock: false, flags: { machines: true } }))
    const service = createHostFlags({ globalDir: dir, stateFile, env: () => undefined, hostVersion: () => "2.7.0", modules: () => ({ machines: true }), busy: () => anyBusy() })
    const c = makeCtx()
    let idle: any
    c.ctx.session.hook = (name: string, fn: any) => Effect.sync(() => { if (name === "experimental.idle") idle = fn })
    const reader = { read: async () => (serverState === "on" ? readingOf(docs({ machines: true })) : readingOf()) }
    await inScope({ host: { ctx: c.ctx, input: hostInput(service, reader) } }, async () => {
      await Effect.runPromise(idle({ sessionID: "s1" }))
      await sleep(40)
    })
    const outcome = await Promise.race([hostFlag.machinesFlagSettled(), sleep(100).then(() => "timeout")])
    check("server " + serverState + ": the first idle settles written", outcome === "written", outcome)
    check("server " + serverState + ": no refusal warning", !cap.warns.some((line) => /was not written|refused/.test(line)), cap.warns)
  } finally {
    cap.restore()
  }
}

console.log("Watch: refused while a fresh read shows on, or the file has the key: six tools, no off notice; really off: the notice")
{
  hostFlag.resetMachinesFlagOutcome()
  // The notice is said once per process (personNotice's shared cell): this block starts with a clean one.
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("apex.automations.notices.v1")]
  const cap = captureWarn()
  try {
    const a = makeCtx()
    await inScope({ machines: { ctx: a.ctx, options: machinesOptions(flagSeq("off", "on"), { flagSettled: async () => "refused" }) } }, () => sleep(100))
    check("refused, fresh read on: six tools added", a.added.length === 6, a.added.length)
    const b = makeCtx()
    await inScope({ machines: { ctx: b.ctx, options: machinesOptions(flagSeq("off", "off", "on"), { flagSettled: async () => "refused", flagInFile: async () => true }) } }, () => sleep(100))
    check("refused, the file has the key: six tools added", b.added.length === 6, b.added.length)
    check("refused with the flag on: no off notice", shownNotice(cap.warns) === 0 && shownNotice(cap.warns) === 0, shownNotice(cap.warns))
    const c = makeCtx()
    await inScope({ machines: { ctx: c.ctx, options: machinesOptions(flagSeq("off"), { flagSettled: async () => "refused" }) } }, async () => {
      await sleep(60)
      for (const hook of c.hooks["experimental.idle"] ?? []) await Effect.runPromise(hook({ sessionID: "s1" })).catch(() => undefined)
    })
    check("refused with the flag really off: the notice reaches the person, no tools", c.prompts.length >= 1 && c.added.length === 0, { prompts: c.prompts.length, tools: c.added.length })
  } finally {
    cap.restore()
  }
}

console.log("The person sets experimental.machines: true by hand after start, before the first idle: no off notice, tools added")
{
  hostFlag.resetMachinesFlagOutcome()
  const cap = captureWarn()
  try {
    const h = makeCtx()
    const m = makeCtx()
    let idle: any
    h.ctx.session.hook = (name: string, fn: any) => Effect.sync(() => { if (name === "experimental.idle") idle = fn })
    const { service } = recordingService()
    await inScope(
      { machines: { ctx: m.ctx, options: machinesOptions(flagSeq("off", "on"), { flagSettled: hostFlag.machinesFlagSettled }) }, host: { ctx: h.ctx, input: hostInput(service, readerOf(readingOf(docs({ machines: true })))) } },
      async () => {
        await sleep(20)
        await Effect.runPromise(idle({ sessionID: "s1" }))
        await sleep(120)
      },
    )
    check("set by hand: six tools added", m.added.length === 6, m.added.length)
    check("set by hand: no off notice", shownNotice(cap.warns) === 0 && m.prompts.length === 0, { notices: shownNotice(cap.warns), prompts: m.prompts.length })
  } finally {
    cap.restore()
  }
}

console.log("Grace: a step inside the grace means no write at that idle hook; with no event inside the grace the write happens")
{
  hostFlag.resetMachinesFlagOutcome()
  const c = makeCtx()
  const queue = Effect.runSync(Queue.unbounded<unknown>())
  const feed = (event: unknown) => Effect.runSync(Queue.offer(queue, event))
  c.ctx.event.subscribe = () => Stream.fromQueue(queue)
  let idle: any
  c.ctx.session.hook = (name: string, fn: any) => Effect.sync(() => { if (name === "experimental.idle") idle = fn })
  const { service, calls } = recordingService({ apply: () => ({ written: false, code: "nothing", changes: [] }) })
  const ev = (type: string, sessionID: string) => ({ type, data: { sessionID } })
  await inScope({ host: { ctx: c.ctx, input: hostInput(service, readerOf(readingOf()), { graceMs: 60 }) } }, async () => {
    await sleep(20)
    feed(ev("session.execution.started", "s1"))
    await sleep(10)
    await Effect.runPromise(idle({ sessionID: "s1" }))
    await sleep(10)
    feed(ev("session.step.started", "s1"))
    await sleep(120)
    check("a step inside the grace: no automatic write at that idle hook", !calls.some((call) => call[0] === "apply"), calls.map((call) => call[0]))
    feed(ev("session.execution.succeeded", "s1"))
    await sleep(10)
    await Effect.runPromise(idle({ sessionID: "s2" }))
    await sleep(120)
    check("no event inside the grace: the write is asked", calls.some((call) => call[0] === "apply"), calls.map((call) => call[0]))
  })
}

console.log(failed === 0 ? "all checks passed" : `${failed} check(s) failed`)
process.exit(failed === 0 ? 0 : 1)
