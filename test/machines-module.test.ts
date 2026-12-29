/**
 * Machines module (experimental, docs/MACHINES.md): the flag asked in the background (unknown, on, off), the tools, the notice,
 * the destroy question, the abort, the prompt line per agent (also when an environment is added later), the canaries that
 * must not leave, the sensitive keys. A fake manager stands in for the library.
 * Run: bun test/machines-module.test.ts
 */
import { Effect } from "effect"
import { copyFileSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { apexConfigSchema, isSensitiveConfigPath } = await import(`${APEX}/core/config.ts`)
const { MODULE_DEFAULTS, moduleStates } = await import(`${APEX}/core/module-state.ts`)
const { machinesFilePath, machinePromptLines, machineFailure, MACHINES_FILE_NAME, ADVISOR_PROMPT_LINE, SEARCH_PROMPT_LINE } = await import(`${APEX}/core/machines-core.ts`)
const { register, MACHINE_WORKER, environmentCounter, machineLineFor, FLAG_RETRY_MS, FLAG_OFF_NOTICE } = await import(`${APEX}/machines.ts`)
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

type Calls = { up: string[]; suspend: string[]; destroy: string[] }
const fakeManager = (opts: { leak?: boolean; busy?: boolean; hang?: boolean; rows?: object[] } = {}) => {
  const calls: Calls = { up: [], suspend: [], destroy: [] }
  const manager = {
    async list() {
      return opts.rows ?? [{ name: "build1", provider: "ssh-vm", phase: "connected", machine: "online", binding: { host: CANARY_BINDING, join: CANARY_JOIN } }]
    },
    async up(name: string) {
      calls.up.push(name)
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
  }
  return { manager, calls }
}

type Hook = (event: { agent: string; system: { push: (part: unknown) => void } }) => Effect.Effect<void>
const fakeCtx = () => {
  const added: any[] = []
  const skills: any[] = []
  const hooks: Record<string, Hook[]> = {}
  let reloads = 0
  const ctx = {
    location: { directory: APEX },
    skill: {
      transform: (fn: (editor: { add: (def: any) => void }) => void) => Effect.sync(() => fn({ add: (def: any) => skills.push(def) })),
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
  return { ctx, added, hooks, skills, reloads: () => reloads }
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
        yield* register(ctx, { retryMs: [0, 5, 5], ...options } as any)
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
const file = join(dir, MACHINES_FILE_NAME)
writeFileSync(file, "{}")
const example = join(dir, "example.json")
copyFileSync(join(APEX, "machines", "example.json"), example)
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
    await run(ctx, { configFile: file, confirmDestroy: true, flag: flagSeq("unknown", "unknown", "unknown"), workerPath: MACHINE_WORKER, manager: () => fakeManager().manager })
    check("unknown for the whole budget: no tool and no notice", added.length === 0 && warns.filter((line) => line.includes(FLAG_OFF_NOTICE)).length === 0)
    const { ctx: ctx2, added: added2 } = fakeCtx()
    await runWith(ctx2, { configFile: file, confirmDestroy: true, flag: flagSeq("unknown", "on"), workerPath: MACHINE_WORKER, manager: () => fakeManager().manager })
    check("unknown, then on: the four tools exist without a restart", added2.length === 4, added2.map((item) => item.name))
    const { ctx: ctx3 } = fakeCtx()
    await runWith(ctx3, { configFile: file, confirmDestroy: true, flag: flagSeq("unknown", "off"), workerPath: MACHINE_WORKER, manager: () => fakeManager().manager })
    const shown = warns.filter((line) => line.includes(FLAG_OFF_NOTICE)).length
    check("unknown, then off: exactly one notice", shown === 1, shown)
    const { ctx: ctx4 } = fakeCtx()
    await runWith(ctx4, { configFile: file, confirmDestroy: true, flag: flagSeq("off"), workerPath: MACHINE_WORKER, manager: () => fakeManager().manager })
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
  check("apex_stats shows it off by default", off.configured === false && off.effective === false, off)
  const cfg = apexConfigSchema.parse({})
  check("modules.machines is off by default", cfg.modules.machines === undefined && MODULE_DEFAULTS.machines === false)
  check("machines.confirmDestroy defaults to true", cfg.machines.confirmDestroy === true)
  check("machines.configFile defaults to empty", cfg.machines.configFile === "")
  check("modules.machines is sensitive", isSensitiveConfigPath("modules.machines"))
  check("machines.* is sensitive", isSensitiveConfigPath("machines.confirmDestroy") && isSensitiveConfigPath("machines.configFile"))
  check("the machines file path defaults into the config folder", machinesFilePath("", "/cfg") === join("/cfg", MACHINES_FILE_NAME))
  check("a configured file path is kept", machinesFilePath("/x/m.json", "/cfg") === "/x/m.json")
}

console.log("Skill, and flag off: no tool")
{
  const { ctx, added, skills } = fakeCtx()
  await run(ctx, { configFile: example, confirmDestroy: true, flag: flagOff, workerPath: MACHINE_WORKER, manager: () => fakeManager().manager })
  check("the skill is registered with the module on, flag or not", skills.length === 1 && skills[0].name === "apex-machines", skills.map((item) => item.name))
  check("flag off registers no tool", added.length === 0, added.map((item) => item.name))
}

console.log("Tools with the flag on")
{
  const { ctx, added, reloads } = fakeCtx()
  const { manager, calls } = fakeManager()
  await run(ctx, { configFile: file, confirmDestroy: true, flag: flagOn, workerPath: MACHINE_WORKER, manager: () => manager })
  const names = added.map((item) => item.name).sort()
  check("four tools registered", JSON.stringify(names) === JSON.stringify(["apex_machine_destroy", "apex_machine_list", "apex_machine_suspend", "apex_machine_up"]), names)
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
  await run(ctx, { configFile: file, confirmDestroy: true, flag: flagOn, workerPath: MACHINE_WORKER, manager: () => fakeManager({ rows }).manager })
  const list = await callTool(added, "apex_machine_list", {})
  check("the phases unrecorded and creating reach the answer", list.machines.map((row: any) => row.phase).join() === "unrecorded,creating", list)
}

console.log("Abort and busy")
{
  const { ctx, added } = fakeCtx()
  await run(ctx, { configFile: file, confirmDestroy: true, flag: flagOn, workerPath: MACHINE_WORKER, manager: () => fakeManager({ hang: true }).manager })
  const controller = new AbortController()
  const pending = callTool(added, "apex_machine_up", { name: "build1" }, { signal: controller.signal })
  setTimeout(() => controller.abort(), 10)
  const out = await pending
  check("an aborted up stops waiting, with code aborted", out.ok === false && out.code === "aborted", out)
}
{
  const { ctx, added } = fakeCtx()
  await run(ctx, { configFile: file, confirmDestroy: true, flag: flagOn, workerPath: MACHINE_WORKER, manager: () => fakeManager({ busy: true }).manager })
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
    await run(ctx, { configFile: file, confirmDestroy: confirm, flag: flagOn, workerPath: MACHINE_WORKER, manager: () => manager, ui: ui2 })
    await callTool(added, "apex_machine_destroy", { name: "build1" })
    check(label, calls.destroy.length === (expectCalled ? 1 : 0), { destroy: calls.destroy, asked })
    if (confirm === false) check("confirmDestroy false does not ask", asked === 0, asked)
  }
}

console.log("Output and errors")
{
  const { ctx, added } = fakeCtx()
  await run(ctx, { configFile: file, confirmDestroy: true, flag: flagOn, workerPath: MACHINE_WORKER, manager: () => fakeManager({ leak: true }).manager, redact })
  const out = await callTool(added, "apex_machine_up", { name: "build1" })
  const text = JSON.stringify(out)
  check("an error text is redacted: no password, no join string", !text.includes(CANARY_PASSWORD) && !text.includes(CANARY_JOIN), text)
  check("the library code is kept", out.ok === false && out.code === "step-failed", out)
}
{
  const { ctx, added } = fakeCtx()
  const missing = join(dir, "nope.json")
  await run(ctx, { configFile: missing, confirmDestroy: true, flag: flagOn, workerPath: MACHINE_WORKER })
  const out = await callTool(added, "apex_machine_list", {})
  check("list without a file says where it looked", out.ok === false && String(out.message).includes(missing), out)
  check("the failure is a plain value", machineFailure(new Error("x"), redact).code === "error")
}

console.log("Prompt line per agent")
{
  const { ctx, hooks } = fakeCtx()
  await run(ctx, { configFile: example, confirmDestroy: true, flag: flagOn, workerPath: MACHINE_WORKER, manager: () => fakeManager().manager })
  check("the context hook is registered with the module", (hooks.context ?? []).length === 1)
  check("build gets the search line", linesFor(hooks, "build").join() === SEARCH_PROMPT_LINE, linesFor(hooks, "build"))
  check("explore, fixer, oracle, plan, researcher get the search line", ["explore", "fixer", "oracle", "plan", "researcher"].every((agent) => linesFor(hooks, agent).join() === SEARCH_PROMPT_LINE))
  check("apex's advisor gets the advisor line only", linesFor(hooks, "apex-advisor").join() === ADVISOR_PROMPT_LINE)
  check("librarian, runner and butler get nothing", ["apex-librarian", "apex-runner", "apex-call"].every((agent) => linesFor(hooks, agent).length === 0))
  check("the mapping is pure", machineLineFor("build") === SEARCH_PROMPT_LINE && machineLineFor("apex-advisor") === ADVISOR_PROMPT_LINE)
}
{
  const { ctx, hooks } = fakeCtx()
  await run(ctx, { configFile: example, confirmDestroy: true, flag: flagOff, workerPath: MACHINE_WORKER, manager: () => fakeManager().manager })
  check("flag off: the hook adds no line", linesFor(hooks, "build").length === 0)
}
{
  const { ctx, hooks } = fakeCtx()
  await run(ctx, { configFile: empty, confirmDestroy: true, flag: flagOn, workerPath: MACHINE_WORKER, manager: () => fakeManager().manager })
  check("no environment in the file: no line", linesFor(hooks, "build").length === 0)
}
{
  // An environment added later: the line appears without a restart (the mtime check reads the file again).
  const { ctx, hooks } = fakeCtx()
  const later = join(dir, "later.json")
  writeFileSync(later, JSON.stringify({ server: { url: "http://127.0.0.1:4096" }, providers: {}, environments: {} }))
  let before: string[] = []
  let after: string[] = []
  await runWith(ctx, { configFile: later, confirmDestroy: true, flag: flagOn, workerPath: MACHINE_WORKER, manager: () => fakeManager().manager }, async () => {
    await new Promise((r) => setTimeout(r, 40))
    before = linesFor(hooks, "build")
    copyFileSync(example, later)
    utimesSync(later, new Date(Date.now() + 5000), new Date(Date.now() + 5000))
    after = linesFor(hooks, "build")
  })
  check("no environment, then one added: the line appears", before.length === 0 && after.join() === SEARCH_PROMPT_LINE, { before, after })
  check("environment counter: 2 from the example, 0 when missing", environmentCounter(example)() === 2 && environmentCounter(join(dir, "nope.json"))() === 0)
}
check("no prompt line without the module (pure check)", machinePromptLines({ enabled: false, environments: 1, advisor: false }).length === 0)
check("no prompt line with an environment count of 0", machinePromptLines({ enabled: true, environments: 0, advisor: false }).length === 0)

console.log("Destroy is asked on the root session")
{
  const asked: string[] = []
  const { ctx, added } = fakeCtx()
  const { manager, calls } = fakeManager()
  const ui = { askApproval: async (input: any) => (asked.push(input.sessionID), { status: "answered", option: "destroy" }) }
  await run(ctx, { configFile: file, confirmDestroy: true, flag: flagOn, workerPath: MACHINE_WORKER, manager: () => manager, ui })
  await callTool(added, "apex_machine_destroy", { name: "build1" }, { sessionID: "child" })
  check("a subagent's destroy is asked on its root session", asked[0] === "root" && calls.destroy.length === 1, { asked, destroyed: calls.destroy })
  const refused = await callTool(added, "apex_machine_destroy", { name: "build1" }, { sessionID: "" })
  check("a destroy with no session is refused with no-ui, nothing destroyed", refused?.code === "no-ui" && calls.destroy.length === 1, refused)
}
console.log(failed === 0 ? "\nall checks passed" : `\n${failed} check(s) failed`)
process.exit(failed === 0 ? 0 : 1)
