/**
 * Machines module (experimental, docs/MACHINES.md): the flag asked in the background (unknown, on, off), the tools, the notice,
 * the destroy question, the abort, the prompt line per agent (also when an environment is added later), the canaries that
 * must not leave, the sensitive keys. A fake manager stands in for the library.
 * Run: bun test/machines-module.test.ts
 */
import { Effect } from "effect"
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { apexConfigSchema, isSensitiveConfigPath } = await import(`${APEX}/core/config.ts`)
const { MODULE_DEFAULTS, moduleStates } = await import(`${APEX}/core/module-state.ts`)
const { machinePromptLines, machineFailure, legacyMachinesFileNotice, ADVISOR_PROMPT_LINE, SEARCH_PROMPT_LINE } = await import(`${APEX}/core/machines-core.ts`)
const { register, MACHINE_WORKER, environmentCounter, machineLineFor, FLAG_RETRY_MS, FLAG_OFF_NOTICE, doorInputsOf, doorSettingsOf } = await import(`${APEX}/machines.ts`)
const { MachinesError } = await import(`${APEX}/machines/manager/index.ts`)

let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (!ok) failed++
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || detail === "" ? "" : ` ${JSON.stringify(detail)}`}`)
}

const CANARY_BINDING = "CANARY-BINDING-7f3a"
const CANARY_JOIN = "CANARY-JOIN-91bc"
const CANARY_PASSWORD = "CANARY-PASSWORD-22de"
const redact = (text: string) => text.split(CANARY_BINDING).join("[redacted]").split(CANARY_JOIN).join("[redacted]").split(CANARY_PASSWORD).join("[redacted]")

type Calls = { up: string[]; upProviders: unknown[]; suspend: string[]; destroy: string[]; updates: any[] }
const fakeManager = (opts: { leak?: boolean; busy?: boolean; hang?: boolean; rows?: object[]; updateError?: { code: string; message: string }; updateState?: string } = {}) => {
  const calls: Calls = { up: [], upProviders: [], suspend: [], destroy: [], updates: [] }
  const manager = {
    async list() {
      return opts.rows ?? [{ name: "build1", provider: "ssh-vm", phase: "connected", machine: "online", binding: { host: CANARY_BINDING, join: CANARY_JOIN } }]
    },
    async up(name: string, options: { provider?: string } = {}) {
      calls.up.push(name)
      calls.upProviders.push(options.provider)
      if (opts.busy) throw new MachinesError("busy", "build1 is busy: create by pid 1 on host since now")
      if (opts.hang) return new Promise(() => {})
      if (opts.leak) throw new MachinesError("step-failed", `step failed with ${CANARY_PASSWORD} and ${CANARY_JOIN}`, 1)
      return { name, provider: "ssh-vm", phase: "connected", binding: { host: CANARY_BINDING } }
    },
    async suspend(name: string) {
      calls.suspend.push(name)
    },
    async destroy(name: string) {
      calls.destroy.push(name)
    },
    async updateWorker(name: string, options: Record<string, unknown> = {}) {
      calls.updates.push({ name, ...options })
      if (opts.updateError) throw new MachinesError(opts.updateError.code as any, opts.updateError.message)
      return { machine: name, version: "0.2.0", state: opts.updateState ?? "downloading" }
    },
  }
  return { manager, calls }
}

/** The door as the module calls it: a fake that records, never a daemon. */
const fakeDoor = (opts: { ensureError?: string } = {}) => {
  const calls: string[] = []
  const view = (state: string) => ({ state, port: 4123, route: "https://door.example.test", restarts: 0, lastError: null, publicUrl: "https://door.example.test", token: "TOKEN-MUST-NOT-LEAK" })
  return {
    calls,
    port: {
      async status() {
        calls.push("status")
        return view("running")
      },
      async ensure() {
        calls.push("ensure")
        if (opts.ensureError) throw new Error(opts.ensureError)
        return view("running")
      },
      async start() {
        calls.push("start")
        return view("running")
      },
      async stop() {
        calls.push("stop")
        return view("stopped")
      },
      async rotate() {
        calls.push("rotate")
        return view("running")
      },
    },
  }
}
const doorOn = { enabled: true, open: false, fixed: "names", fixedNames: [], tokenInQuery: true }
const serverOn = { url: "http://127.0.0.1:4096" }

type Hook = (event: { agent: string; system: { push: (part: unknown) => void } }) => Effect.Effect<void>
const fakeCtx = () => {
  const added: any[] = []
  const skills: any[] = []
  const skillsTaken: string[] = []
  const hooks: Record<string, Hook[]> = {}
  let reloads = 0
  const ctx = {
    location: { directory: APEX },
    skill: {
      transform: (fn: (editor: { add: (def: any) => void; get: (id: string) => unknown }) => void) =>
        Effect.sync(() => fn({ add: (def: any) => skills.push(def), get: (id: string) => (skillsTaken.includes(id) ? { id } : undefined) })),
    },
    tool: {
      transform: (fn: (editor: { add: (def: any) => void }) => void) => Effect.sync(() => fn({ add: (def: any) => added.push(def) })),
      reload: () => Effect.sync(() => void reloads++),
    },
    session: {
      get: (input: { sessionID: string }) => Effect.sync(() => ({ parentID: input.sessionID === "child" ? "root" : undefined })),
      hook: (name: string, fn: Hook) => Effect.sync(() => ((hooks[name] ??= []).push(fn))),
    },
  }
  return { ctx, added, hooks, skills, skillsTaken, reloads: () => reloads }
}

/** A flag that answers the given sequence, then the last answer. */
const flagSeq = (...answers: string[]) => {
  let i = 0
  return async () => (answers[Math.min(i++, answers.length - 1)] ?? "unknown") as "on" | "off" | "unknown"
}
const flagOn = flagSeq("on")
const flagOff = flagSeq("off")

/** Registers, keeps the scope open while the background fiber asks the flag, then runs `during` (default: 40 ms). */
const runWith = async (ctx: any, options: Record<string, unknown>, during: () => Promise<void> = () => new Promise((r) => setTimeout(r, 40))) => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* register(ctx, { retryMs: [0, 5, 5], door: fakeDoor().port, version: "0.0.0-test", ...options } as any)
        yield* Effect.promise(during)
      }) as Effect.Effect<void, never, never>,
    ),
  )
}
const run = (ctx: any, options: Record<string, unknown>) => runWith(ctx, options)

const callTool = async (added: any[], name: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
  const def = added.find((item) => item.name === name)
  if (!def) return undefined
  const result = (await Effect.runPromise(def.execute(args, { sessionID: "s1", ...extra }))) as { output: any }
  return result.output
}

const linesFor = (hooks: Record<string, Hook[]>, agent: string): string[] => {
  const got: string[] = []
  for (const hook of hooks.context ?? []) Effect.runSync(hook({ agent, system: { push: (part: any) => got.push(String(part?.text ?? part?.content ?? JSON.stringify(part))) } }))
  return got
}

const dir = mkdtempSync(join(tmpdir(), "apex-machines-module-"))
// The retired file: it is in the config folder, and nothing reads it.
const file = join(dir, "apex-machines.json")
writeFileSync(file, "{}")
const example = join(dir, "example.json")
copyFileSync(join(APEX, "machines", "example.json"), example)
/** The `machines` block of a JSON file, with the schema's defaults filled in (as apex's config holds it). Undefined when missing. */
const blockOf = (path: string) => {
  try {
    return { providers: {}, environments: {}, ...JSON.parse(readFileSync(path, "utf8")) }
  } catch {
    return undefined
  }
}
const empty = join(dir, "empty.json")
writeFileSync(empty, JSON.stringify({ server: { url: "http://127.0.0.1:4096" }, providers: {}, environments: {} }))

// Notices first: the notice is said once per process, so the first off answer is the one that shows it.
console.log("Flag asked in the background")
{
  const warns: string[] = []
  const original = console.warn
  console.warn = (...args: unknown[]) => void warns.push(args.join(" "))
  try {
    const { ctx, added } = fakeCtx()
    await run(ctx, { config: blockOf(file), configDir: dir, confirmDestroy: true, flag: flagSeq("unknown", "unknown", "unknown"), bundledWorker: MACHINE_WORKER, manager: () => fakeManager().manager })
    check("unknown for the whole budget: no tool and no notice", added.length === 0 && warns.filter((line) => line.includes(FLAG_OFF_NOTICE)).length === 0)
    const { ctx: ctx2, added: added2 } = fakeCtx()
    await runWith(ctx2, { config: blockOf(file), configDir: dir, confirmDestroy: true, flag: flagSeq("unknown", "on"), bundledWorker: MACHINE_WORKER, manager: () => fakeManager().manager })
    check("unknown, then on: the six tools exist without a restart", added2.length === 6, added2.map((item) => item.name))
    const { ctx: ctx3 } = fakeCtx()
    await runWith(ctx3, { config: blockOf(file), configDir: dir, confirmDestroy: true, flag: flagSeq("unknown", "off"), bundledWorker: MACHINE_WORKER, manager: () => fakeManager().manager })
    const shown = warns.filter((line) => line.includes(FLAG_OFF_NOTICE)).length
    check("unknown, then off: exactly one notice", shown === 1, shown)
    const { ctx: ctx4 } = fakeCtx()
    await runWith(ctx4, { config: blockOf(file), configDir: dir, confirmDestroy: true, flag: flagSeq("off"), bundledWorker: MACHINE_WORKER, manager: () => fakeManager().manager })
    check("a second off in the process adds no second notice", warns.filter((line) => line.includes(FLAG_OFF_NOTICE)).length === 1)
  } finally {
    console.warn = original
  }
  const budget = (FLAG_RETRY_MS as number[]).reduce((sum: number, ms: number) => sum + ms, 0)
  check("the retry budget is about a minute", budget >= 55_000 && budget <= 70_000, budget)
}

console.log("Defaults and keys")
{
  const on = moduleStates(apexConfigSchema.parse({ modules: { machines: true } })).machines
  const off = moduleStates(apexConfigSchema.parse({})).machines
  check("apex_stats (moduleStates) shows the module: configured on, effective on", on.configured === true && on.effective === true, on)
  check("apex_stats shows it on by default (2.5.1)", off.configured === true && off.effective === true, off)
  const cfg = apexConfigSchema.parse({})
  check("modules.machines is on by default (2.5.1)", cfg.modules.machines === undefined && MODULE_DEFAULTS.machines === true)
  check("machines.confirmDestroy defaults to true", cfg.machines.confirmDestroy === true)
  check("machines.configFile defaults to empty", cfg.machines.configFile === "")
  check("modules.machines is sensitive", isSensitiveConfigPath("modules.machines"))
  check("machines.* is sensitive", isSensitiveConfigPath("machines.confirmDestroy") && isSensitiveConfigPath("machines.configFile"))
  check("the worker is unset by default and the door is off", cfg.machines.worker === undefined && cfg.machines.door.enabled === false)
  check("the retired file's notice names the file and where its content goes", legacyMachinesFileNotice("/cfg/apex-machines.json").includes("under \"machines\""))
}

console.log("Skill, and flag off: no tool")
{
  const { ctx, added, skills, skillsTaken } = fakeCtx()
  await run(ctx, { config: blockOf(example), configDir: dir, confirmDestroy: true, flag: flagOff, bundledWorker: MACHINE_WORKER, manager: () => fakeManager().manager })
  check("the skill is registered with the module on, flag or not", skills.length === 1 && skills[0].name === "apex-machines", skills.map((item) => item.name))
  {
    // A skill of the same id that the person (or OpenCode) has is not replaced (core/skills.ts).
    const taken = fakeCtx()
    taken.skillsTaken.push("apex-machines")
    const control = fakeCtx()
    for (const made of [taken, control]) await run(made.ctx, { config: { providers: {} }, configDir: dir, confirmDestroy: true, flag: flagOn, bundledWorker: MACHINE_WORKER, manager: () => fakeManager().manager, door: fakeDoor().port })
    check("a taken skill id is not replaced (and the same call adds it when free)", taken.skills.length === 0 && control.skills.length === 1, [taken.skills.length, control.skills.length])
  }
  check("flag off registers no tool", added.length === 0, added.map((item) => item.name))
}

console.log("Tools with the flag on")
{
  const { ctx, added, reloads } = fakeCtx()
  const { manager, calls } = fakeManager()
  await run(ctx, { config: blockOf(file), configDir: dir, confirmDestroy: true, flag: flagOn, bundledWorker: MACHINE_WORKER, manager: () => manager })
  const names = added.map((item) => item.name).sort()
  check("six tools registered", JSON.stringify(names) === JSON.stringify(["apex_machine_destroy", "apex_machine_door", "apex_machine_list", "apex_machine_suspend", "apex_machine_up", "apex_machine_update"]), names)
  check("OpenCode is asked to reload its tools", reloads() === 1, reloads())
  const list = await callTool(added, "apex_machine_list", {})
  check("list answers name, provider, phase and state", list.ok === true && list.machines[0].name === "build1" && list.machines[0].state === "online" && list.machines[0].phase === "connected")
  check("list has no binding value and no join string", !JSON.stringify(list).includes(CANARY_BINDING) && !JSON.stringify(list).includes(CANARY_JOIN))
  await callTool(added, "apex_machine_suspend", { name: "build1" })
  check("suspend reaches the manager", calls.suspend.join() === "build1")
  const bad = await callTool(added, "apex_machine_suspend", { name: "Not Valid!" })
  check("an invalid name is refused before the manager", bad.ok === false && bad.code === "invalid-name", bad)
}
{
  const { ctx, added } = fakeCtx()
  const rows = [{ name: "build2", provider: "p", phase: "unrecorded", machine: "absent", binding: { host: CANARY_BINDING } }, { name: "build3", provider: "p", phase: "creating", machine: "absent", binding: {} }]
  await run(ctx, { config: blockOf(file), configDir: dir, confirmDestroy: true, flag: flagOn, bundledWorker: MACHINE_WORKER, manager: () => fakeManager({ rows }).manager })
  const list = await callTool(added, "apex_machine_list", {})
  check("the phases unrecorded and creating reach the answer", list.machines.map((row: any) => row.phase).join() === "unrecorded,creating", list)
}

console.log("Abort and busy")
{
  const { ctx, added } = fakeCtx()
  await run(ctx, { config: blockOf(file), configDir: dir, confirmDestroy: true, flag: flagOn, bundledWorker: MACHINE_WORKER, manager: () => fakeManager({ hang: true }).manager })
  const controller = new AbortController()
  const pending = callTool(added, "apex_machine_up", { name: "build1" }, { signal: controller.signal })
  setTimeout(() => controller.abort(), 10)
  const out = await pending
  check("an aborted up stops waiting, with code aborted", out.ok === false && out.code === "aborted", out)
}
{
  const { ctx, added } = fakeCtx()
  await run(ctx, { config: blockOf(file), configDir: dir, confirmDestroy: true, flag: flagOn, bundledWorker: MACHINE_WORKER, manager: () => fakeManager({ busy: true }).manager })
  const out = await callTool(added, "apex_machine_up", { name: "build1" })
  check("busy reaches the answer with its code", out.ok === false && out.code === "busy", out)
}

console.log("Destroy")
{
  for (const [label, ui, confirm, expectCalled] of [
    ["no interface: not destroyed", undefined, true, false],
    ["keep: not destroyed", { askApproval: async () => ({ status: "answered", option: "keep" }) }, true, false],
    ["no answer (timeout): not destroyed", { askApproval: async () => ({ status: "timeout" }) }, true, false],
    ["destroy: destroyed", { askApproval: async () => ({ status: "answered", option: "destroy" }) }, true, true],
    ["confirmDestroy false: destroyed without asking", undefined, false, true],
  ] as const) {
    const { ctx, added } = fakeCtx()
    const { manager, calls } = fakeManager()
    let asked = 0
    const ui2 = ui && { askApproval: async (input: any) => (asked++, (ui as any).askApproval(input)) }
    await run(ctx, { config: blockOf(file), configDir: dir, confirmDestroy: confirm, flag: flagOn, bundledWorker: MACHINE_WORKER, manager: () => manager, ui: ui2 })
    await callTool(added, "apex_machine_destroy", { name: "build1" })
    check(label, calls.destroy.length === (expectCalled ? 1 : 0), { destroy: calls.destroy, asked })
    if (confirm === false) check("confirmDestroy false does not ask", asked === 0, asked)
  }
}

console.log("Output and errors")
{
  const { ctx, added } = fakeCtx()
  await run(ctx, { config: blockOf(file), configDir: dir, confirmDestroy: true, flag: flagOn, bundledWorker: MACHINE_WORKER, manager: () => fakeManager({ leak: true }).manager, redact })
  const out = await callTool(added, "apex_machine_up", { name: "build1" })
  const text = JSON.stringify(out)
  check("an error text is redacted: no password, no join string", !text.includes(CANARY_PASSWORD) && !text.includes(CANARY_JOIN), text)
  check("the library code is kept", out.ok === false && out.code === "step-failed", out)
}
{
  const { ctx, added } = fakeCtx()
  const missing = join(dir, "nope.json")
  await run(ctx, { config: blockOf(missing), configDir: dir, confirmDestroy: true, flag: flagOn, bundledWorker: MACHINE_WORKER })
  const out = await callTool(added, "apex_machine_list", {})
  check("list without a machines block says so", out.ok === false && String(out.message).includes("machines configuration"), out)
  check("the failure is a plain value", machineFailure(new Error("x"), redact).code === "error")
}

console.log("Prompt line per agent")
{
  const { ctx, hooks } = fakeCtx()
  await run(ctx, { config: blockOf(example), configDir: dir, confirmDestroy: true, flag: flagOn, bundledWorker: MACHINE_WORKER, manager: () => fakeManager().manager })
  check("the context hook is registered with the module", (hooks.context ?? []).length === 1)
  check("build gets the search line", linesFor(hooks, "build").join() === SEARCH_PROMPT_LINE, linesFor(hooks, "build"))
  check("explore, fixer, oracle, plan, researcher get the search line", ["explore", "fixer", "oracle", "plan", "researcher"].every((agent) => linesFor(hooks, agent).join() === SEARCH_PROMPT_LINE))
  check("apex's advisor gets the advisor line only", linesFor(hooks, "apex-advisor").join() === ADVISOR_PROMPT_LINE)
  check("librarian, runner and butler get nothing", ["apex-librarian", "apex-runner", "apex-call"].every((agent) => linesFor(hooks, agent).length === 0))
  check("the mapping is pure", machineLineFor("build") === SEARCH_PROMPT_LINE && machineLineFor("apex-advisor") === ADVISOR_PROMPT_LINE)
}
{
  const { ctx, hooks } = fakeCtx()
  await run(ctx, { config: blockOf(example), configDir: dir, confirmDestroy: true, flag: flagOff, bundledWorker: MACHINE_WORKER, manager: () => fakeManager().manager })
  check("flag off: the hook adds no line", linesFor(hooks, "build").length === 0)
}
{
  const { ctx, hooks } = fakeCtx()
  await run(ctx, { config: blockOf(empty), configDir: dir, confirmDestroy: true, flag: flagOn, bundledWorker: MACHINE_WORKER, manager: () => fakeManager().manager })
  check("no environment in the file: no line", linesFor(hooks, "build").length === 0)
}
check("environment counter: the block's environments, 0 without a block", environmentCounter({ providers: {}, environments: { a: { provider: "x" } } })() === 1 && environmentCounter(undefined)() === 0)
check("no prompt line without the module (pure check)", machinePromptLines({ enabled: false, environments: 1, advisor: false }).length === 0)
check("no prompt line with an environment count of 0", machinePromptLines({ enabled: true, environments: 0, advisor: false }).length === 0)

console.log("Destroy is asked on the root session")
{
  const asked: string[] = []
  const { ctx, added } = fakeCtx()
  const { manager, calls } = fakeManager()
  const ui = { askApproval: async (input: any) => (asked.push(input.sessionID), { status: "answered", option: "destroy" }) }
  await run(ctx, { config: blockOf(file), configDir: dir, confirmDestroy: true, flag: flagOn, bundledWorker: MACHINE_WORKER, manager: () => manager, ui })
  await callTool(added, "apex_machine_destroy", { name: "build1" }, { sessionID: "child" })
  check("a subagent's destroy is asked on its root session", asked[0] === "root" && calls.destroy.length === 1, { asked, destroyed: calls.destroy })
  const refused = await callTool(added, "apex_machine_destroy", { name: "build1" }, { sessionID: "" })
  check("a destroy with no session is refused with no-ui, nothing destroyed", refused?.code === "no-ui" && calls.destroy.length === 1, refused)
}
console.log("Provider override, update and door")
{
  const { ctx, added } = fakeCtx()
  const { manager, calls } = fakeManager()
  await run(ctx, { config: blockOf(file), configDir: dir, confirmDestroy: true, flag: flagOn, bundledWorker: MACHINE_WORKER, manager: () => manager })
  await callTool(added, "apex_machine_up", { name: "build1", provider: "ssh-vm" })
  check("up passes the provider of this start", calls.upProviders[0] === "ssh-vm", calls.upProviders)
  await callTool(added, "apex_machine_up", { name: "build1" })
  check("up without a provider passes none", calls.upProviders[1] === undefined, calls.upProviders)
}
{
  const { ctx, added } = fakeCtx()
  const { manager, calls } = fakeManager({ updateState: "up-to-date" })
  await run(ctx, { config: blockOf(file), configDir: dir, confirmDestroy: true, flag: flagOn, bundledWorker: MACHINE_WORKER, manager: () => manager })
  const one = await callTool(added, "apex_machine_update", { name: "build1", version: "0.2.1", force: true }, { agent: "build" })
  check("update one: version and force reach the manager", JSON.stringify(calls.updates[0]) === JSON.stringify({ name: "build1", version: "0.2.1", mode: "force" }), calls.updates)
  check("update answers up to date, with the words", one.ok === true && one.state === "up-to-date" && /already runs version/.test(one.message), one)
  const none = await callTool(added, "apex_machine_update", {})
  check("update with neither name nor all is a usage error", none.ok === false && none.code === "usage", none)
  const both = await callTool(added, "apex_machine_update", { name: "build1", all: true })
  check("update with a name and all is a usage error", both.ok === false && both.code === "usage", both)
}
for (const [code, message] of [["invalid-version", "bad version"], ["refused", "worker refuses"], ["offline", "no answer"]] as const) {
  const { ctx, added } = fakeCtx()
  await run(ctx, { config: blockOf(file), configDir: dir, confirmDestroy: true, flag: flagOn, bundledWorker: MACHINE_WORKER, manager: () => fakeManager({ updateError: { code, message } }).manager })
  const out = await callTool(added, "apex_machine_update", { name: "build1" })
  check(`update: ${code} reaches the answer with its code`, out.ok === false && out.code === code, out)
}
{
  const { ctx, added } = fakeCtx()
  const rows = [{ name: "build1", provider: "p", phase: "connected", machine: "online", binding: {} }, { name: "build2", provider: "p", phase: "suspended", machine: "absent", binding: {} }]
  const { manager, calls } = fakeManager({ rows })
  await run(ctx, { config: blockOf(file), configDir: dir, confirmDestroy: true, flag: flagOn, bundledWorker: MACHINE_WORKER, manager: () => manager })
  const out = await callTool(added, "apex_machine_update", { all: true })
  check("update all: only online machines are updated", calls.updates.length === 1 && calls.updates[0].name === "build1" && out.ok === true && out.updated === 1, { calls: calls.updates, out })
}
{
  const { ctx, added } = fakeCtx()
  const rows = [{ name: "build1", provider: "p", phase: "connected", machine: "online", binding: {} }]
  await run(ctx, { config: blockOf(file), configDir: dir, confirmDestroy: true, flag: flagOn, bundledWorker: MACHINE_WORKER, manager: () => fakeManager({ rows, updateError: { code: "offline", message: "no answer" } }).manager })
  const out = await callTool(added, "apex_machine_update", { all: true })
  check("update all: a failed machine is reported with its code, the call says not ok", out.ok === false && out.results[0].code === "offline", out)
}

console.log("The door")
{
  const door = fakeDoor()
  const { ctx, added } = fakeCtx()
  const off = { ...blockOf(file), server: serverOn, door: { ...doorOn, enabled: false } }
  await run(ctx, { config: off, configDir: dir, confirmDestroy: true, flag: flagOn, bundledWorker: MACHINE_WORKER, manager: () => fakeManager().manager, door: door.port })
  const st = await callTool(added, "apex_machine_door", { action: "status" }, { agent: "explore" })
  check("status answers for any agent", st.ok === true && st.state === "running", st)
  check("status never carries the token", !JSON.stringify(st).includes("TOKEN-MUST-NOT-LEAK"), st)
  check("status shows the fixed policy and open", st.fixed === "names" && st.open === false, st)
  const start = await callTool(added, "apex_machine_door", { action: "start" }, { agent: "build" })
  check("start is refused while machines.door.enabled is false", start.ok === false && start.code === "door-off" && !door.calls.includes("start"), start)
  check("the refusal says how to enable it and where the token is", /machines\.door\.enabled/.test(start.message) && /apex_cred_show/.test(start.message), start)
  check("no ensure at load while the door is off", !door.calls.includes("ensure"), door.calls)
  const stop = await callTool(added, "apex_machine_door", { action: "stop" }, { agent: "build" })
  check("stop is not gated by the switch", stop.ok === true && door.calls.includes("stop"), stop)
}
{
  const door = fakeDoor()
  const { ctx, added } = fakeCtx()
  await run(ctx, { config: { ...blockOf(file), server: serverOn, door: doorOn }, configDir: dir, confirmDestroy: true, flag: flagOn, bundledWorker: MACHINE_WORKER, manager: () => fakeManager().manager, door: door.port })
  check("enabled door: ensured once at load", door.calls.filter((call) => call === "ensure").length === 1, door.calls)
  const start = await callTool(added, "apex_machine_door", { action: "start" }, { agent: "build" })
  check("enabled door: start answers the view, without the token", start.ok === true && door.calls.includes("start") && !JSON.stringify(start).includes("TOKEN-MUST-NOT-LEAK"), start)
  const rot = await callTool(added, "apex_machine_door", { action: "rotate" }, { agent: "build" })
  check("enabled door: rotate reaches the door", rot.ok === true && door.calls.includes("rotate"), rot)
  const notBuild = await callTool(added, "apex_machine_door", { action: "rotate" }, { agent: "plan" })
  check("start and rotate are refused to any agent but build", notBuild.ok === false && notBuild.code === "not-allowed" && door.calls.filter((call) => call === "rotate").length === 1, notBuild)
  const usage = await callTool(added, "apex_machine_door", { action: "explode" }, { agent: "build" })
  check("an unknown door action is a usage error", usage.ok === false && usage.code === "usage", usage)
}
{
  const door = fakeDoor({ ensureError: "store is locked" })
  const { ctx, added } = fakeCtx()
  await run(ctx, { config: { ...blockOf(file), server: serverOn, door: doorOn }, configDir: dir, confirmDestroy: true, flag: flagOn, bundledWorker: MACHINE_WORKER, manager: () => fakeManager().manager, door: door.port })
  check("a door that fails at load does not stop the tools", added.length === 6 && door.calls.includes("ensure"), added.map((item) => item.name))
}
{
  const door = fakeDoor()
  const { ctx } = fakeCtx()
  await run(ctx, { config: { ...blockOf(file), server: serverOn, door: doorOn }, configDir: dir, confirmDestroy: true, flag: flagOff, bundledWorker: MACHINE_WORKER, manager: () => fakeManager().manager, door: door.port })
  check("flag off: the door is not ensured", !door.calls.includes("ensure"), door.calls)
}
{
  const settings = doorSettingsOf({ door: { enabled: true, fixed: "off", fixedNames: ["a"] } })
  check("door settings: fixed off, names kept, token in query by default", settings.enabled && settings.fixed === "off" && settings.fixedNames[0] === "a" && settings.tokenInQuery === true, settings)
  check("door settings default: off, names only", doorSettingsOf({}).enabled === false && doorSettingsOf({}).fixed === "names")
  const inputs = doorInputsOf({ config: { ...blockOf(file), server: serverOn, door: doorOn, environments: { build1: { provider: "p" } } }, configDir: dir, server: () => undefined, bundledWorker: MACHINE_WORKER, secretNames: ["SECRET_RECEIVER"] })
  check("door inputs: protected names are the secret receivers and the environments", inputs !== undefined && inputs.protectedNames.join() === "SECRET_RECEIVER,build1", inputs?.protectedNames)
  check("door inputs: no server address means no inputs", doorInputsOf({ config: blockOf(file), configDir: dir, server: () => undefined, bundledWorker: MACHINE_WORKER }) === undefined)
}

console.log(failed === 0 ? "\nall checks passed" : `\n${failed} check(s) failed`)
process.exit(failed === 0 ? 0 : 1)
