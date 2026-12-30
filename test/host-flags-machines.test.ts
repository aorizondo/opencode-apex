/**
 * 2.5.1 machines flag: apex writes OpenCode's `experimental.machines` itself, only under the rules of docs/HOST-FLAGS.md ("The one
 * exception: machines"), once, at idle; removes its own value when the module is off; says so once. Temporary directories only.
 * Run: bun test/host-flags-machines.test.ts   (fake contexts, no OpenCode)
 */
import { Effect, Scope } from "effect"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { parse as parseJsonc } from "jsonc-parser"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { createHostFlags } = await import(`${APEX}/core/host-flags.ts`)
const { machinesGate } = await import(`${APEX}/core/host-flags.ts`)
const { flagReading, settleMachinesFlag, machinesFlagDone, machinesFlagSettled, installMachinesFlagBridge, machinesFlagBridge } = await import(`${APEX}/core/host-flag.ts`)
const { hostFlagModules } = await import(`${APEX}/host-flags.ts`)
const { MODULE_DEFAULTS } = await import(`${APEX}/core/module-state.ts`)
const { register: registerMachines, FLAG_OFF_NOTICE } = await import(`${APEX}/machines.ts`)

let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (!ok) failed++
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || detail === "" ? "" : ` ${JSON.stringify(detail)}`}`)
}

const base = mkdtempSync(join(tmpdir(), "apex-machines-flag-"))
let n = 0
function setup(opts: { files?: Record<string, string>; version?: string; env?: string; modules?: Record<string, boolean> } = {}) {
  const root = join(base, `c${++n}`)
  const globalDir = join(root, "cfg", "opencode")
  mkdirSync(globalDir, { recursive: true })
  // A global file exists by default: apex never creates one for the machines flag (2.5.1).
  for (const [name, text] of Object.entries(opts.files ?? { "opencode.json": "{}\n" })) writeFileSync(join(globalDir, name), text)
  const stateFile = join(root, "state", "apex-host-flags.json")
  const modules = { machines: true, ...(opts.modules ?? {}) }
  const service = createHostFlags({ globalDir, stateFile, env: () => opts.env, hostVersion: () => opts.version ?? "2.7.0", modules: () => modules })
  const file = join(globalDir, "opencode.json")
  return {
    service,
    stateFile,
    file,
    text: () => readFileSync(file, "utf-8"),
    json: () => JSON.parse(readFileSync(file, "utf-8")),
    only: () => service.apply({ automatic: true, only: ["machines"] }),
    gate: async (extra: { env?: string; entries?: unknown; ci?: boolean; version?: string } = {}) =>
      machinesGate({ reading: flagReading("machines", extra.env ?? opts.env, extra.entries ?? docs({})), ci: extra.ci === true, hostVersion: extra.version ?? opts.version ?? "2.7.0", state: await service.readState() }),
  }
}
const docs = (...experimental: Record<string, unknown>[]) => ({ data: experimental.map((item) => ({ type: "document", info: { experimental: item } })) })

console.log("Rule 1: on by default, a written false wins")
{
  check("MODULE_DEFAULTS.machines is true", MODULE_DEFAULTS.machines === true)
  check("no modules.machines written: the module is on", hostFlagModules({ modules: {} }, true).machines === true)
  check("modules.machines: false is off", hostFlagModules({ modules: { machines: false } }, true).machines === false)
}

console.log("Rule 2: each condition alone keeps apex from writing")
{
  const clear = setup()
  check("all conditions clear: the gate lets it through", (await clear.gate()) === undefined)
  const off = setup({ modules: { machines: false } })
  const r0 = await off.only()
  check("module off: nothing written, the file is byte-identical", !r0.written && off.text() === "{}\n", r0)
  for (const env of ["machines", "-machines", "all"]) {
    const t = setup({ env })
    check(`OPENCODE_FLAGS="${env}": gate says the environment decides`, (await t.gate()) === "OPENCODE_FLAGS decides")
    const r = await t.only()
    check(`OPENCODE_FLAGS="${env}": nothing written`, !r.written)
  }
  const doc = setup({ files: { "opencode.json": JSON.stringify({ experimental: { machines: false } }) } })
  check("a written false in the global file: gate refuses, planner keeps it", (await doc.gate({ entries: docs({ machines: false }) })) === "a config document sets experimental.machines")
  const project = docs({}, { machines: true })
  check("a project document sets it (any layer): gate refuses", (await clear.gate({ entries: project })) === "a config document sets experimental.machines")
  const all = docs({ all_flags: true })
  check("all_flags: true in a document: gate refuses", (await clear.gate({ entries: all })) === "a config document sets all_flags")
  const old = setup({ version: "2.2.0" })
  check("host too old for the flag: gate refuses and nothing is written", (await old.gate()) !== undefined && !(await old.only()).written)
  const unknown = setup({ version: "not-a-version" })
  check("host version unknown: gate refuses and nothing is written", (await unknown.gate()) !== undefined && !(await unknown.only()).written)
  check("CI set (any value): gate refuses", (await clear.gate({ ci: true })) === "CI is set (any value)")
  check("config unreadable: gate refuses (no entries)", machinesGate({ reading: flagReading("machines", undefined, undefined), ci: false, hostVersion: "2.7.0", state: await clear.service.readState() }) === "the OpenCode config cannot be read")
  const undone = setup()
  await undone.only()
  await undone.service.undo()
  check("undo: gate refuses (you undid it)", (await undone.gate()) === "you undid it")
  const deleted = setup()
  await deleted.only()
  writeFileSync(deleted.file, JSON.stringify({ model: "x" }))
  check("the person deleted the key apex wrote: gate refuses", (await deleted.gate()) === "you removed the key apex wrote")
  check("the person deleted it: apply writes nothing back", !(await deleted.only()).written && deleted.json().experimental === undefined)
}

console.log("Rule 3: one write to the global file, at most once")
{
  const t = setup({ files: { "opencode.json": JSON.stringify({ model: "m" }) } })
  const first = await t.only()
  check("writes experimental.machines: true", first.written && t.json().experimental.machines === true && t.json().model === "m", first)
  const text = t.text()
  const second = await t.only()
  check("a second run writes nothing and leaves the file as it was", !second.written && t.text() === text, second)
  check("the file is the global one only", first.file === t.file)
  const withProject = setup({ files: { "opencode.json": JSON.stringify({ model: "m" }) } })
  check("a project document that sets the flag makes the gate refuse", (await withProject.gate({ entries: docs({ model: "x" }, { machines: true }) })) !== undefined)
}

console.log("Rule 6: an unparsable file is refused: nothing written, no retry needed to be safe")
{
  const broken = `{ "experimental": { "media_blob": `
  const t6 = setup({ files: { "opencode.json": broken } })
  const r6 = await t6.only()
  check("unparsable file: not written, the file is untouched", !r6.written && t6.text() === broken && (r6.code === "refused" || r6.code === "error"), r6)
  check("unparsable file: nothing recorded as written", Object.keys((await t6.service.readState()).flags).length === 0)
}

console.log("Rule 4: recorded in the state file; undo removes exactly that key; no rewrite after undo")
{
  const t = setup({ files: { "opencode.json": JSON.stringify({ experimental: { media_blob: false } }) } })
  await t.only()
  const state = JSON.parse(readFileSync(t.stateFile, "utf-8"))
  check("the state file records machines with apex's value", state.flags.machines?.value === true)
  const u = await t.service.undo()
  check("undo removes the machines key only", u.written && t.json().experimental.media_blob === false && t.json().experimental.machines === undefined, t.json())
  check("undo remembers it as undone", JSON.parse(readFileSync(t.stateFile, "utf-8")).undone?.includes("machines") === true)
  const again = await t.only()
  check("after undo, automatic apply never writes it again", !again.written && t.json().experimental.machines === undefined, again)
}

console.log("Rule 7: module off removes apex's own value, never the person's")
{
  const t7 = setup()
  await t7.only()
  const off = createHostFlags({ globalDir: join(base, "c" + n, "cfg", "opencode"), stateFile: t7.stateFile, env: () => undefined, hostVersion: () => "2.7.0", modules: () => ({ machines: false }) })
  const removed = await off.apply({ automatic: true, only: ["machines"] })
  check("module off: apex's own key is removed at idle", removed.written && t7.json().experimental === undefined, removed)
  const mine = setup({ files: { "opencode.json": JSON.stringify({ experimental: { machines: false } }) } })
  const keepService = createHostFlags({ globalDir: join(base, "c" + n, "cfg", "opencode"), stateFile: mine.stateFile, env: () => undefined, hostVersion: () => "2.7.0", modules: () => ({ machines: false }) })
  const kept = await keepService.apply({ automatic: true, only: ["machines"] })
  check("module off: the person's own false is never touched", !kept.written && mine.json().experimental.machines === false, kept)
}

console.log("Rule 5: told once, remembered in the state file")
{
  const t = setup()
  check("first time: said", (await t.service.once("machines-written")) === true)
  check("second time: not said again", (await t.service.once("machines-written")) === false)
  const again = createHostFlags({ globalDir: join(base, "c" + n, "cfg", "opencode"), stateFile: t.stateFile, env: () => undefined, hostVersion: () => "2.7.0", modules: () => ({ machines: true }) })
  check("remembered across a new process (new service, same state file)", (await again.once("machines-written")) === false)
}

console.log("Rule 6 and 8: refused is settled once; the bridge and the outcome")
{
  check("nothing settled in this process yet", machinesFlagDone() === false)
  installMachinesFlagBridge({ wanted: async () => true, remember: async () => true })
  check("the bridge answers wanted", (await machinesFlagBridge().wanted()) === true)
  settleMachinesFlag("refused")
  settleMachinesFlag("written")
  check("settled once: refused stays, the second outcome is ignored", (await machinesFlagSettled()) === "refused" && machinesFlagDone())
}

console.log("Rule 5 and 8 in the machines module: notice only when apex is not about to write; enable after the write")
{
  const warns: string[] = []
  const original = console.warn
  console.warn = (...args: unknown[]) => void warns.push(args.join(" "))
  const added: any[] = []
  const hooks: Record<string, any[]> = {}
  const ctx: any = {
    location: { directory: base },
    skill: { transform: () => Effect.void },
    tool: { transform: (fn: any) => Effect.sync(() => fn({ add: (def: any) => added.push(def) })), reload: () => Effect.void },
    session: { get: () => Effect.sync(() => ({})), hook: (name: string, fn: any) => Effect.sync(() => ((hooks[name] ??= []).push(fn))) },
  }
  const run = (options: Record<string, unknown>) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      yield* registerMachines(ctx, { config: undefined, configDir: base, confirmDestroy: true, retryMs: [0, 5, 5], flagPollMs: 5, manager: () => ({}) as any, ...options } as any)
      yield* Effect.promise(() => new Promise((r) => setTimeout(r, 60)))
    }) as Effect.Effect<void, never, never>))
  const asked = (...answers: string[]) => { let i = 0; return async () => (answers[Math.min(i++, answers.length - 1)] ?? "unknown") as any }
  const shown = () => warns.filter((line) => line.includes(FLAG_OFF_NOTICE)).length
  // Once per process, as the state file's remember does.
  let firstTime = true
  const remember = async () => (firstTime ? ((firstTime = false), true) : false)
  try {
    await run({ flag: asked("off", "on"), flagSettled: async () => "written" })
    check("wanted and written: the tools appear without a restart (six)", added.length === 6, added.map((item) => item.name))
    check("wanted and written: no flag-off notice", shown() === 0, shown())
    await run({ flag: asked("off"), remember })
    check("no settle to wait for (not wanted, the test host): the notice shows", shown() === 1, shown())
    await run({ flag: asked("off"), flagSettled: async () => "refused", remember })
    check("wanted and refused: no second notice (the notice is once per process, it names the key)", shown() === 1, shown())
    check("a refused write leaves no tools behind", added.length === 6)
  } finally {
    console.warn = original
  }
}

console.log("Reading the flag: where a value comes from (OpenCode resolve order)")
{
  check("env on", flagReading("machines", "machines", undefined).source === "env")
  check("config true", flagReading("machines", undefined, docs({ machines: true })).state === "on")
  check("config false is off and documented", (() => { const r = flagReading("machines", undefined, docs({ machines: false })); return r.state === "off" && r.documented })())
  check("all_flags makes it on", flagReading("machines", undefined, docs({ all_flags: true })).source === "all_flags")
  check("nothing set: off, unset", (() => { const r = flagReading("machines", undefined, docs({})); return r.state === "off" && r.source === "unset" && !r.documented })())
}

console.log("Fixes 7-11 and the file the machines write touches")
{
  const d = setup()
  await d.only()
  writeFileSync(d.file, JSON.stringify({ model: "x" }))
  const u = await d.service.undo()
  check("fix 7: undo after the person deleted apex's key: the key is recorded as undone", (await d.service.readState()).undone?.includes("machines") === true, u)
  check("fix 7: an automatic apply does not write it back", !(await d.only()).written && d.json().experimental === undefined)

  check("fix 8: a failed machines module does not turn the flag's owner off", hostFlagModules({ modules: { machines: true } }, true, new Set(["machines"])).machines === true)
  check("fix 8: modules.machines false is off", hostFlagModules({ modules: { machines: false } }, true).machines === false)

  const pf = setup({ files: { "opencode.json": "{\n  // mine\n  \"experimental\": { \"machines\": false, },\n}\n" }, modules: { machines: false } })
  const pfBefore = pf.text()
  await pf.only()
  check("module off with the person's false: the FILE is byte-identical after apply", pf.text() === pfBefore)

  const ro = setup({ files: { "opencode.json": "{}\n" } })
  if (process.getuid?.() === 0) check("fix 9: read-only file (skipped: running as root ignores the mode)", true)
  else {
    chmodSync(ro.file, 0o444)
    const rr = await ro.only()
    check("fix 9: a read-only opencode.json is refused and not touched", !rr.written && rr.code === "refused" && ro.text() === "{}\n", rr)
    chmodSync(ro.file, 0o644)
  }

  const miss = setup({ files: {} })
  const mr = await miss.only()
  check("fix 10: no global file: refused and none created", !mr.written && mr.code === "refused" && !existsSync(miss.file), mr)

  const sl = setup({ files: {} })
  const target = join(sl.file, "..", "real.json")
  writeFileSync(target, "{}\n")
  symlinkSync(target, sl.file)
  const sr = await sl.only()
  check("a symlinked opencode.json: the key goes into the target and the link stays a link", sr.written && lstatSync(sl.file).isSymbolicLink() && JSON.parse(readFileSync(target, "utf-8")).experimental?.machines === true, sr)

  const jc = setup({ files: { "opencode.json": "{\n  // keep me\n  /* and me */\n  \"model\": \"m\", // trailing\n  \"experimental\": {\n    \"media_blob\": false,\n  },\n}\n" } })
  await jc.only()
  const jt = jc.text()
  const jp = parseJsonc(jt) as { experimental?: Record<string, unknown> }
  check("JSONC: comments and the trailing comma survive the machines write", jt.includes("// keep me") && jt.includes("/* and me */") && jt.includes("// trailing") && jp.experimental?.machines === true && jp.experimental?.media_blob === false, jt)

  const old = setup({ version: "2.6.6" })
  const or = await old.only()
  check("host 2.6.6: no automatic write", !or.written && old.json().experimental === undefined, or)

  const lp = setup({ files: { "opencode.json": "{}\n" } })
  const lr = await lp.service.apply({ automatic: true, only: ["machines"], loaded: ["/elsewhere/opencode.json"] })
  check("fix 11: a config file OpenCode does not load: refused", !lr.written && String(lr.message).includes("another file"), lr)
  const lok = await lp.service.apply({ automatic: true, only: ["machines"], loaded: [lp.file] })
  check("fix 11: the file OpenCode loads: written", lok.written, lok)
}

console.log("The loaded-document check: a symlinked global file, only opencode.jsonc, an empty paths list from the server")
{
  const make = (dir: string) => createHostFlags({ globalDir: dir, stateFile: join(dir, "state.json"), env: () => undefined, hostVersion: () => "2.7.0", modules: () => ({ machines: true }) })
  const linked = mkdtempSync(join(tmpdir(), "apex-loaded-link-"))
  writeFileSync(join(linked, "real.json"), "{}\n")
  symlinkSync(join(linked, "real.json"), join(linked, "opencode.json"))
  const viaLink = await make(linked).apply({ automatic: true, only: ["machines"], loaded: [join(linked, "opencode.json")] })
  check("symlinked global file, OpenCode loads the link: written through it, the link stays a link", viaLink.written && lstatSync(join(linked, "opencode.json")).isSymbolicLink() && JSON.parse(readFileSync(join(linked, "real.json"), "utf-8")).experimental?.machines === true, viaLink)

  const jsonc = mkdtempSync(join(tmpdir(), "apex-loaded-jsonc-"))
  writeFileSync(join(jsonc, "opencode.jsonc"), "{\n  // mine\n}\n")
  const onlyJsonc = make(jsonc)
  const notLoaded = await onlyJsonc.apply({ automatic: true, only: ["machines"], loaded: [join(jsonc, "opencode.json")] })
  check("only opencode.jsonc, OpenCode loads opencode.json: refused, and no opencode.json is created", !notLoaded.written && !existsSync(join(jsonc, "opencode.json")), notLoaded)
  const loadedJsonc = await onlyJsonc.apply({ automatic: true, only: ["machines"], loaded: [join(jsonc, "opencode.jsonc")] })
  check("only opencode.jsonc, OpenCode loads it: written there", loadedJsonc.written && readFileSync(join(jsonc, "opencode.jsonc"), "utf-8").includes("machines"), loadedJsonc)

  const none = mkdtempSync(join(tmpdir(), "apex-loaded-none-"))
  writeFileSync(join(none, "opencode.json"), "{}\n")
  const emptyPaths = await make(none).apply({ automatic: true, only: ["machines"], loaded: [] })
  check("an empty paths list from the server: the loaded check is skipped and the write is allowed", emptyPaths.written, emptyPaths)
}

console.log(failed === 0 ? "all checks passed" : `${failed} check(s) failed`)
process.exit(failed === 0 ? 0 : 1)
