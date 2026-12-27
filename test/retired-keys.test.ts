/**
 * Retired and old settings (core/config.ts RETIRED_CONFIG_KEYS and OLD_CONFIG_KEYS, docs/CONFIG.md "Retired and old keys"):
 * a retired key changes nothing and is named by one notice per process; an old name still works, yields to the new one and
 * is marked on the page; the page's tables agree with the loader's.
 * Run: bun test/retired-keys.test.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parse } from "jsonc-parser"
import { loadApexConfig, OLD_CONFIG_KEYS, resetSensitiveConfigWarnings, RETIRED_CONFIG_KEYS } from "../core/config.js"
import { settingsSchemaEntries } from "../core/settings-schema.js"
import { isRetired, OLD_KEYS, RETIRED } from "../gui/settings-layout.js"
import { oldNote, overviewOf, type SettingRow } from "../gui/settings-model.js"

let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) failed++
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`)
}
const root = mkdtempSync(join(tmpdir(), "apex-retired-"))
const globalDir = join(root, "opencode")
mkdirSync(globalDir, { recursive: true })
const warnings: string[] = []
console.warn = (...args: unknown[]) => void warnings.push(args.join(" "))
const load = async (options: Record<string, unknown>, project = "project", env: Record<string, string> = {}) => {
  writeFileSync(join(globalDir, "opencode.json"), JSON.stringify({ plugins: [{ package: "opencode-apex", options }] }))
  return (await loadApexConfig({ projectDir: join(root, project), home: root, configDir: root, env, systemDir: null })).config
}
const strip = (config: unknown, paths: string[]) => {
  const copy = structuredClone(config) as any
  for (const path of paths) {
    const keys = path.split(".")
    const parent = keys.slice(0, -1).reduce((node, key) => node?.[key], copy)
    if (parent) delete parent[keys.at(-1)!]
  }
  return JSON.stringify(copy)
}

const DEAD = {
  plan: { minSteps: 9 },
  advisor: { learn: { nudge: { hidden: true }, recall: { embeddings: { dim: 768 } } } },
  tour: { model: "acme/x", demos: { cred: "off" } },
  extras: { credentialUse: { enabled: true, package: "x@1", secretInput: "url", urlAccess: "both", approvalMinutes: 1, approvalUses: 2 } },
}
const deadPaths = ["plan.minSteps", "advisor.learn.nudge.hidden", "advisor.learn.recall.embeddings.dim", "tour.model", "tour.demos.cred", ...Object.keys(DEAD.extras.credentialUse).map((key) => `extras.credentialUse.${key}`)]

console.log("retired")
{
  const plain = await load({})
  check("an empty config logs nothing", warnings.length === 0, warnings)
  await load({ cred: { kdbx: { enabled: true } } })
  check("nor does one that never wrote extras.credentialUse", warnings.length === 0, warnings)
  const config = await load(DEAD)
  check("one notice names every dead key", warnings.length === 1 && deadPaths.every((path) => warnings[0]!.includes(path)), warnings)
  check("and the rest of the config is what it was", strip(config, deadPaths) === strip(plain, deadPaths))
  await load(DEAD)
  await load(DEAD, "other")
  check("once per process: neither a reload nor another project repeats it", warnings.length === 1)
  resetSensitiveConfigWarnings()
  await load({ plan: { minSteps: 9 } })
  check("a single key reads right", warnings[1]!.includes("plan.minSteps does nothing"))
  check("all are in RETIRED_CONFIG_KEYS", deadPaths.every((path) => RETIRED_CONFIG_KEYS.some((key) => path === key || path.startsWith(`${key}.`))))
}

console.log("Hex tuning (2.4.42)")
{
  // What a 2.4.41 config could hold, and what the module left in the state folder.
  const HEX = { modules: { hexTuning: true }, hexTuning: { mode: "unsupervised", transcriber: "acme/whisper", model: ["acme/a", "acme/b"], minFailures: 4, maxAudioMinutesPerHour: 10, maxAudioMinutesPerDay: 60, extraSamples: "/samples", onBattery: true } }
  const kept = join(root, "state", "opencode", "apex", "hex-tuning")
  mkdirSync(kept, { recursive: true })
  writeFileSync(join(kept, "state.json"), '{"version":1}')
  resetSensitiveConfigWarnings()
  warnings.length = 0
  const env = { XDG_STATE_HOME: join(root, "state") }
  const plain = await load({}, "project", env)
  check("not written: no notice", warnings.length === 0, warnings)
  const config = await load(HEX, "project", env)
  check("the config loads and nothing else changes", strip(config, ["hexTuning", "modules.hexTuning"]) === strip(plain, ["hexTuning", "modules.hexTuning"]))
  check("one notice names both keys, where the state is and that it can be deleted", warnings.length === 1 && warnings[0]!.includes("modules.hexTuning, hexTuning are retired") && warnings[0]!.includes(kept) && /you can delete it/.test(warnings[0]!) && /stay in Hex/.test(warnings[0]!), warnings)
  await load(HEX, "other", env)
  await load(HEX, "project", env)
  check("once per process", warnings.length === 1, warnings)
  check("the state is left as it was", readFileSync(join(kept, "state.json"), "utf8") === '{"version":1}')
  await load({ modules: { hexTuning: false } }, "project", env)
  check("the module key alone reads right", warnings.length === 2 && warnings[1]!.includes("modules.hexTuning is retired"), warnings)
}

console.log("old names")
{
  warnings.length = 0
  const old = await load({ voice: { call: { brain: { enabled: false, model: "acme/old" } } } })
  check("they still work, with no notice", old.voice.call.mode === "direct" && old.voice.call.butler.model === "acme/old" && warnings.length === 0, warnings)
  const both = await load({ voice: { call: { brain: { enabled: false, model: "acme/old" }, mode: "butler", butler: { model: "acme/new" } } } })
  check("the new key wins", both.voice.call.mode === "butler" && both.voice.call.butler.model === "acme/new")
}

console.log("the page")
{
  const rows = settingsSchemaEntries() as unknown as SettingRow[]
  const paths = rows.map((row) => row.path)
  check("old names: the page's table equals the loader's", JSON.stringify(OLD_KEYS) === JSON.stringify(OLD_CONFIG_KEYS))
  check("each names a key that exists", Object.entries(OLD_KEYS).every(([key, to]) => paths.includes(key) && paths.some((path) => path === to || path.startsWith(`${to}.`))))
  check("an old name is not called retired", Object.keys(OLD_KEYS).every((path) => !isRetired(path) && !RETIRED.has(path)))
  check("it is marked in both languages", oldNote("voice.call.brain.model", "en")!.includes("voice.call.butler.model") && oldNote("voice.call.brain.model", "es")!.includes("nombre antiguo") && oldNote("plan.bar", "en") === undefined)
  const listed = (path: string) => !(path in OLD_KEYS) && RETIRED_CONFIG_KEYS.some((key) => path === key || path.startsWith(`${key}.`))
  const deprecatedModule = (path: string) => path === "modules.browser" || path.startsWith("browser.")
  const differ = paths.filter((path) => !deprecatedModule(path) && isRetired(path) !== listed(path))
  check("retired on the page = retired in the loader", differ.length === 0, differ)
  const set = (path: string) => ({ ...rows.find((row) => row.path === path)!, value: "x", origin: "opencode.json (global)" })
  const retired = (path: string) => overviewOf([set(path)], undefined, undefined, "en").warnings.some((item) => item.id === "retired")
  check("the overview warns about a retired key, not about an old name", retired("plan.minSteps") && !retired("voice.call.brain.model"))
}

console.log("published texts")
{
  // The template the README tells people to copy must not teach a key or a tool that does nothing any more.
  const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8")
  const template = parse(read("opencode-apex.jsonc"), [], { allowTrailingComma: true }) as Record<string, unknown>
  const at = (path: string) => path.split(".").reduce<any>((node, key) => node?.[key], template)
  // modules.browser is deprecated, not dead: the template shows it off.
  const dead = RETIRED_CONFIG_KEYS.filter((path) => path !== "modules.browser" && at(path) !== undefined)
  check("opencode-apex.jsonc sets no retired key", Object.keys(template).length > 5 && dead.length === 0, dead)
  const gone = /subscription|deliverAs|apex_(un)?subscribe|events\.routing/i
  check("nor explains event subscriptions, not even in a comment", !gone.test(read("opencode-apex.jsonc")))
  const tool = /name: "apex_callback_endpoint",[\s\S]*?DEPRECATED_TOOL/.exec(read("events.ts"))?.[0] ?? ""
  check("the description of apex_callback_endpoint does not either", tool.length > 0 && !gone.test(tool), tool)
  check("package.json does not announce a dictation apex no longer has", !(JSON.parse(read("package.json")).keywords as string[]).includes("dictation"))
}

rmSync(root, { recursive: true, force: true })
console.log(failed === 0 ? "\nall ok" : `\n${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
