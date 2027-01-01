/**
 * The general `autonomy` setting (core/autonomy-table.ts, core/autonomy.ts, docs/AUTONOMY.md): the whole table, who wins
 * between the general level, a function's own key and the config layers, that nothing changes without it, that a
 * repository can neither set nor raise it, and what the settings page and apex_stats report.
 * Run: bun test/autonomy.test.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { apexConfigSchema, isSensitiveConfigPath, loadApexConfig, resetSensitiveConfigWarnings, type ApexConfig } from "../core/config.js"
import { AUTONOMY_LEVELS, AUTONOMY_NOT_COVERED, AUTONOMY_TABLE } from "../core/autonomy-table.js"
import { autonomyActive, withAutonomy } from "../core/autonomy.js"
import { autonomyState } from "../core/module-state.js"
import { createSettings } from "../core/settings.js"
import { settingEntry } from "../core/settings-schema.js"
import { tourScript } from "../core/tour-script.js"
import { autonomyLines, autonomyOptions, autonomyViewOf, isChanged, stagedChanges, type SettingRow } from "../gui/settings-model.js"
import { autonomyOf } from "../gui/wb-proposals-model.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) passed++
  else failed++
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`)
}
const at = (node: unknown, path: string): unknown => path.split(".").reduce<any>((value, key) => value?.[key], node)
const nest = (path: string, value: unknown): Record<string, any> => path.split(".").reduceRight<any>((inner, key) => ({ [key]: inner }), value)
const run = (written: Record<string, unknown>) => withAutonomy(apexConfigSchema.parse(written) as ApexConfig, { merged: written })
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

console.log("the table")
{
  // Written out by hand on purpose: a change of the table must be a decision, not a side effect.
  const expected: Record<string, [string, string, string]> = {
    "workbench.autonomy": ["manual", "supervised", "unattended"],
    "maintenance.stuck.mode": ["shadow", "supervised", "unattended"],
    "advisor.learn.autoApply": ["off", "off", "quoted"],
    "hostFlags.mode": ["off", "off", "off"],
  }
  check("it lists exactly these functions", same(AUTONOMY_TABLE.map((row) => row.path), Object.keys(expected)))
  AUTONOMY_LEVELS.forEach((level, index) => {
    const { config } = run({ autonomy: level })
    for (const [path, values] of Object.entries(expected)) check(`${level}: ${path} = ${values[index]}`, at(config, path) === values[index], at(config, path))
  })
  for (const row of AUTONOMY_TABLE) {
    const entry = settingEntry(row.path)
    check(`${row.path}: a real enum key, every value valid, global only, a reason in both languages`, entry?.type === "enum" && Object.values(row.values).every((value) => entry.values!.includes(value)) && isSensitiveConfigPath(row.path) && row.reason.en.length > 20 && row.reason.es.length > 20)
  }
  check("what is left out names real keys that are not in the table", Object.keys(AUTONOMY_NOT_COVERED).every((path) => settingEntry(path) !== undefined && !AUTONOMY_TABLE.some((row) => row.path === path)))
}

console.log("nothing changes without it")
{
  for (const written of [
    {},
    { workbench: { enabled: true, autonomy: "unattended" }, maintenance: { stuck: { mode: "off", gate: "open" } }, advisor: { learn: { autoApply: true } }, hostFlags: { mode: "manage" }, swarm: { safeDefaults: true } },
  ]) {
    const config = apexConfigSchema.parse(written) as ApexConfig
    const out = withAutonomy(config, { merged: written })
    check(`${same(written, {}) ? "an empty config" : "a 2.4.41 config"}: the very same object comes back`, out.config === config && !out.functions.some((item) => item.source === "general"))
    check("and the level reads unset", autonomyState(out.config, out.functions).level === "unset")
  }
  check("a failed load (no raw layers) changes nothing", withAutonomy(apexConfigSchema.parse({}) as ApexConfig, undefined).config.workbench.autonomy === "supervised")
}

console.log("the gate is not a level: every level leaves it alone")
{
  check("the gate is in the left-out list with its reason, not in the table", AUTONOMY_NOT_COVERED["maintenance.stuck.gate"] !== undefined && !AUTONOMY_TABLE.some((row) => row.path === "maintenance.stuck.gate"))
  const none = run({}).config.maintenance.stuck.gate
  check("nothing written: the gate keeps its own default (open)", none === "open", none)
  for (const level of AUTONOMY_LEVELS) {
    const out = run({ autonomy: level })
    check(`${level}: the gate is still open, and no function reports it as general`, out.config.maintenance.stuck.gate === none && !out.functions.some((item) => item.path === "maintenance.stuck.gate" || item.source === "general" && item.path.startsWith("maintenance.stuck.gate")))
    check(`${level}: a gate written as earned stays earned`, run({ autonomy: level, maintenance: { stuck: { gate: "earned" } } }).config.maintenance.stuck.gate === "earned")
    check(`${level}: the watcher's mode still follows the level`, out.config.maintenance.stuck.mode === { manual: "shadow", supervised: "supervised", unattended: "unattended" }[level])
  }
}

console.log("the function's own key wins")
{
  for (const row of AUTONOMY_TABLE) {
    for (const value of settingEntry(row.path)!.values!) {
      const ok = AUTONOMY_LEVELS.every((level) => {
        const out = run({ autonomy: level, ...nest(row.path, value) })
        return at(out.config, row.path) === value && out.functions.find((item) => item.path === row.path)!.source === "own"
      })
      check(`${row.path}: ${value} stays under every level`, ok)
    }
  }
  check("unattended alone never switches unattended learning on; only its own key reaches wiki", run({ autonomy: "unattended" }).config.advisor.learn!.autoApply === "quoted" && run({ autonomy: "unattended", advisor: { learn: { autoApply: "wiki" } } }).config.advisor.learn!.autoApply === "wiki")
  check("an old boolean is a written key too", run({ autonomy: "unattended", advisor: { learn: { autoApply: false } } }).config.advisor.learn!.autoApply === "off")
  check("a key written with its default value still wins", run({ autonomy: "unattended", workbench: { autonomy: "supervised" } }).config.workbench.autonomy === "supervised")
}

console.log("it only touches the keys of the table")
{
  for (const level of AUTONOMY_LEVELS) {
    const before = apexConfigSchema.parse({ autonomy: level }) as ApexConfig
    const after = structuredClone(run({ autonomy: level }).config) as any
    for (const row of AUTONOMY_TABLE) {
      const keys = row.path.split(".")
      const parent = at(after, keys.slice(0, -1).join(".")) as any
      parent[keys.at(-1)!] = at(before, row.path)
    }
    check(`${level}: every other key is as it was (no module, no permission)`, same(after, before))
  }
  const { config, functions } = run({ autonomy: "unattended" })
  const state = autonomyState(config, functions)
  check("unattended does not switch on host flags; workbench and watcher are on by default in 2.5 and stay on", !state.functions["hostFlags.mode"]!.on && state.functions["workbench.autonomy"]!.on && state.functions["maintenance.stuck.mode"]!.on)
  check("host flags say they need their own key", state.functions["hostFlags.mode"]!.needsOwnKey === "manage")
  check("the watcher runs with the workbench, or standalone", autonomyActive(run({ workbench: { enabled: true } }).config)["maintenance.stuck.mode"] === true && autonomyActive(run({ maintenance: { stuck: { standalone: true } } }).config)["maintenance.stuck.mode"] === true)
}

const root = mkdtempSync(join(tmpdir(), "apex-autonomy-"))
const home = join(root, "home")
const configDir = join(home, "cfg")
const project = join(root, "project")
const globalDir = join(configDir, "opencode")
const globalFile = join(globalDir, "opencode.json")
const personalFile = join(globalDir, "project", "prj_demo", "apex.jsonc")
const repoFiles = [join(project, ".opencode", "apex.jsonc"), join(project, ".opencode", "opencode-apex.jsonc")]
const repoEntry = join(project, "opencode.json")
const write = (file: string, value: unknown) => (mkdirSync(dirname(file), { recursive: true }), writeFileSync(file, JSON.stringify(value)))
const entry = (options: unknown) => ({ plugins: [{ package: "opencode-apex", options }] })
const clean = () => [globalFile, personalFile, repoEntry, ...repoFiles].forEach((file) => rmSync(file, { force: true }))
const input = { projectDir: project, home, configDir, env: {}, systemDir: null, projectId: "prj_demo" }
const warnings: string[] = []
console.warn = (...args: unknown[]) => void warnings.push(args.join(" "))
const load = async (options?: Record<string, unknown>) => {
  resetSensitiveConfigWarnings()
  const loaded = await loadApexConfig({ ...input, ...(options ? { options } : {}) })
  return withAutonomy(loaded.config, loaded.raw)
}
mkdirSync(project, { recursive: true })

console.log("layers")
{
  write(globalFile, entry({ autonomy: "manual" }))
  check("the global config sets it", (await load()).config.workbench.autonomy === "manual")
  write(personalFile, { autonomy: "unattended" })
  check("the personal file wins over the global one", (await load()).config.workbench.autonomy === "unattended")
  write(globalFile, entry({ autonomy: "manual", workbench: { autonomy: "supervised" } }))
  const mixed = await load()
  check("a function's key in the global config wins over a general level in the personal file", mixed.config.workbench.autonomy === "supervised" && mixed.config.maintenance.stuck.mode === "unattended")
  clean()
}

console.log("a repository cannot set or raise it")
{
  const hostile = { autonomy: "unattended", workbench: { autonomy: "unattended" }, maintenance: { stuck: { mode: "unattended", gate: "open" } }, advisor: { learn: { autoApply: "wiki" } }, hostFlags: { mode: "manage" } }
  const plain = (await load()).config
  const places: [string, () => void][] = [
    ["opencode.json of the project", () => write(repoEntry, entry(hostile))],
    ["apex.jsonc of the repository", () => write(repoFiles[0]!, hostile)],
    ["the old opencode-apex.jsonc", () => write(repoFiles[1]!, hostile)],
  ]
  for (const [name, put] of places) {
    clean()
    put()
    warnings.length = 0
    const out = await load()
    check(`${name}: nothing counts`, same(out.config, plain) && out.config.autonomy === undefined)
    check(`${name}: one warning names the key`, warnings.filter((text) => text.includes('"autonomy" from')).length === 1, warnings)
    write(globalFile, entry({ autonomy: "manual" }))
    const lowered = await load()
    check(`${name}: it cannot raise the person's manual`, AUTONOMY_TABLE.every((row) => at(lowered.config, row.path) === at(run({ autonomy: "manual" }).config, row.path)))
  }
  clean()
  check("options OpenCode hands over and apex cannot place do not count either", (await load(hostile)).config.autonomy === undefined)
}

console.log("settings page")
{
  const memory = new Map<string, unknown>()
  const jobs: (() => Promise<void>)[] = []
  const settings = createSettings({ ...input, storage: { get: async (key) => memory.get(key), set: async (key, value) => void memory.set(key, value) }, schedule: (job) => void jobs.push(job) })
  const get = async () => (await settings.get({ scope: "global" })) as { entries: SettingRow[] }
  const row = (reply: { entries: SettingRow[] }, path: string) => reply.entries.find((item) => item.path === path)!

  write(globalFile, entry({ workbench: { enabled: true } }))
  const none = await get()
  check("not set: every row is as before", autonomyViewOf(none)!.level === null && row(none, "workbench.autonomy").value === "supervised" && row(none, "workbench.autonomy").origin === "default")
  check("it is the first row of all", none.entries[0]!.path === "autonomy")

  write(globalFile, entry({ autonomy: "manual", workbench: { enabled: true }, advisor: { learn: { autoApply: "wiki" } } }))
  const reply = await get()
  const view = autonomyViewOf(reply)!
  check("the reply lists every function with the value the plugin would load", view.level === "manual" && same(view.functions.map((item) => item.path), AUTONOMY_TABLE.map((item) => item.path)))
  const governed = row(reply, "workbench.autonomy")
  check("a row the general level fills in shows its value and says so", governed.value === "manual" && governed.origin === "autonomy" && !isChanged(governed))
  check("the proposals tab reads the value in force", autonomyOf(reply as never) === "manual")
  check("choosing the default for it is a change; clearing it is not", stagedChanges([governed], new Map([[governed.path, "supervised"]]), new Map(), new Map()).changes.length === 1 && stagedChanges([governed], new Map([[governed.path, null]]), new Map(), new Map()).changes.length === 0)
  for (const locale of ["en", "es"] as const) {
    const lines = autonomyLines(view, locale)
    const own = lines.find((item) => item.path === "advisor.learn.autoApply")!
    check(`${locale}: each line has a title, a value, a source and a reason`, lines.every((item) => item.title !== item.path && item.value !== "" && item.note !== "" && item.reason !== ""))
    check(`${locale}: an own key says where it is written`, own.value === "wiki" && own.note.includes("global"), own.note)
    check(`${locale}: a function that is off says so`, lines.find((item) => item.path === "hostFlags.mode")!.note.includes(locale === "es" ? "apagada" : "is off"))
    check(`${locale}: four choices, the first one unset`, same(autonomyOptions(locale).map((item) => item.value), ["", ...AUTONOMY_LEVELS]))
  }

  const asked = (await settings.set({ scope: "global", changes: [{ path: "autonomy", value: "unattended" }, { path: "workbench.autonomy", value: "supervised" }] })) as any
  check("it asks to confirm, from the values in force", asked.status === "pending" && asked.pending.changes[0].from === "manual" && asked.pending.changes[1].from === "manual", asked)
  await settings.confirm({ pendingID: asked.pending.pendingID, nonce: asked.pending.nonce })
  for (const job of jobs) await job()
  const after = await load()
  check("confirmed: it is written and in force", after.config.autonomy === "unattended" && after.config.workbench.autonomy === "supervised" && after.config.maintenance.stuck.mode === "unattended")
  check("the project scope refuses it", ((await settings.set({ scope: "project", changes: [{ path: "autonomy", value: "manual" }] })) as any).code === "sensitive-project")
  clean()
}

console.log("the plugin uses it")
{
  const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8")
  const applied = source.indexOf("withAutonomy(withSafeSettings(loaded.config, loaded.raw), loaded.raw)")
  check("index.ts applies it before any module reads the config", applied > 0 && applied < source.indexOf("workbenchInstance(validatedConfig)") && !/withSafeSettings\(/.test(source.slice(applied + 60)))
}

console.log("tour")
{
  const script = tourScript({ mode: "repeat", step: "config", version: "x" })
  check("the config step tells the model to show level, value and source", ["`autonomy`", "`own`", "`general`", "`needsOwnKey`"].every((word) => script.includes(word)))
}

rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} ✓ · ${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)
