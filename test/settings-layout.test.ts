/**
 * Layout and words of the apex settings page (gui/settings-layout.ts, gui/settings-text.ts, gui/settings-model.ts):
 * every schema key has a group rule and a title and help in both languages, no key is missing or listed twice, the
 * common keys exist, the groups split into common and advanced, staged changes, the overview and the Spanish
 * and English search. Run: bun test/settings-layout.test.ts
 */
import { readFileSync } from "node:fs"
import { settingsSchemaEntries } from "../core/settings-schema.js"
import { COMMON, GROUPS, JSON_KEYS, LONG_TEXT_KEYS, CHAT_MODEL_KEYS, VOICE_MODEL_KEYS, MODULE_DEFAULT_ON, placeOf } from "../gui/settings-layout.js"
import { GROUP_TEXT, KEY_TEXT, helpOf, localeOf, titleOf, word } from "../gui/settings-text.js"
import {
  changeFor,
  draftOf,
  fieldKindOf,
  groupViews,
  isChanged,
  listItems,
  moduleState,
  overviewOf,
  rowLine,
  searchEntries,
  stagedChanges,
  untouchedDrafts,
  valueText,
  type SettingRow,
} from "../gui/settings-model.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name} ${detail === "" ? "" : JSON.stringify(detail)}`)
  }
}

const rows = (settingsSchemaEntries() as unknown as SettingRow[]).map((item) => ({ ...item, value: item.default, origin: "default" }))
const paths = new Set(rows.map((row) => row.path))
const row = (path: string): SettingRow => rows.find((item) => item.path === path)!
const asSet = (row: SettingRow, value: unknown, origin = "opencode.json (global)"): SettingRow => ({ ...row, value, origin })

console.log("layout")
{
  const none = rows.filter((item) => placeOf(item.path) === undefined).map((item) => item.path)
  check("every key has a group rule", none.length === 0, none)
  const views = groupViews(rows)
  const seen = views.flatMap((view) => [...view.common, ...view.advanced].map((item) => item.path))
  check("every key is in exactly one group, common or advanced", seen.length === rows.length && new Set(seen).size === rows.length, { seen: seen.length, rows: rows.length })
  check("groups come in GROUPS order", views.map((view) => view.id).join() === GROUPS.map((group) => group.id).join())
  check("every group has words in both languages", GROUPS.every((group) => GROUP_TEXT[group.id]?.every((text) => text.length > 0)))
  const advanced = views.find((view) => view.id === "advanced")!
  check("the retired group holds only retired or internal keys", advanced.advanced.every((item) => /^(browser\.|usage\.|machines\.configFile|modules\.browser|cred\.mobile\.allowTyped|advisor\.hints\.manyCallsThreshold|extras\.credentialUse\.|extras\.mcp|tour\.model|tour\.demos\.cred|advisor\.learn\.nudge\.hidden|advisor\.learn\.recall\.embeddings\.dim|(modules\.)?hexTuning$)/.test(item.path)), advanced.advanced.map((item) => item.path))
  check("COMMON names only real keys", [...COMMON].every((path) => paths.has(path)), [...COMMON].filter((path) => !paths.has(path)))
  check("layout tables name only real keys", [...JSON_KEYS, ...LONG_TEXT_KEYS, ...CHAT_MODEL_KEYS, ...VOICE_MODEL_KEYS].every((path) => paths.has(path)))
  check("module defaults name real modules", [...MODULE_DEFAULT_ON].every((name) => paths.has(`modules.${name}`)))
  check("no group shows more than 15 keys before its Advanced part", views.every((view) => view.common.length <= 15 || view.id === "overview"), views.map((view) => [view.id, view.common.length]))
  const overview = views.find((view) => view.id === "overview")!
  check("the overview lists every module as common", overview.advanced.length === 0 && overview.common.length > 10)
}

console.log("words")
{
  const missing = rows.filter((item) => !KEY_TEXT[item.path] || KEY_TEXT[item.path]!.some((text) => text.trim() === "")).map((item) => item.path)
  check("every key has an English title, a Spanish title and a Spanish help", missing.length === 0, missing)
  check("no table entry for a key that does not exist", Object.keys(KEY_TEXT).every((path) => paths.has(path)))
  check("every key has an English help (the schema description)", rows.every((item) => item.description.trim() !== ""))
  const long = rows.filter((item) => item.description.length > 170 || (KEY_TEXT[item.path]?.[2].length ?? 0) > 190).map((item) => item.path)
  check("helps are one short sentence or two", long.length === 0, long)
  check("helps carry no release tags", rows.every((item) => !/\(2\.\d+\.\d+\)/.test(item.description)))
  check("titles are short", rows.every((item) => titleOf(item.path, "en").length <= 40 && titleOf(item.path, "es").length <= 45))
  const titles = rows.map((item) => titleOf(item.path, "en"))
  check("no title is used by two keys of the same group", rows.every((item, index) => rows.findIndex((other, at) => titles[at] === titles[index] && placeOf(other.path) === placeOf(item.path)) === index), rows.filter((item, index) => rows.findIndex((other, at) => titles[at] === titles[index] && placeOf(other.path) === placeOf(item.path)) !== index).map((item) => item.path))
  check("locale tags: es and es-ES read Spanish, others English", localeOf("es") === "es" && localeOf("es-MX") === "es" && localeOf("fr") === "en" && localeOf(undefined) === "en")
  check("placeholders are filled", word("en", "changedOf", { n: 3, total: 288 }) === "3 of 288 settings" && word("es", "changedOf", { n: 3, total: 288 }) === "3 de 288 ajustes")
  check("a Spanish help comes from the table, English from the row", helpOf(row("grants.ttlDays"), "es") !== helpOf(row("grants.ttlDays"), "en"))
}

console.log("search, list and values")
{
  const es = searchEntries(rows, "es")
  check("search entries carry the Spanish title and keep the key searchable", es[0]!.title === titleOf(rows[0]!.path, "es") && es.every((entry) => entry.keywords!.includes(entry.id)))
  const byTitle = groupViews(rows, { query: "colgar por silencio", locale: "es" }).flatMap((view) => [...view.common, ...view.advanced])
  check("a Spanish title finds its key", byTitle.length === 1 && byTitle[0]!.path === "voice.call.silenceSeconds", byTitle.map((item) => item.path))
  check("the English title and the key find it in Spanish too", groupViews(rows, { query: "voice.call.silence" }).length === 1 && groupViews(rows, { query: "hang up on silence", locale: "es" }).length === 1)
  check("an empty search finds nothing", groupViews(rows, { query: "zzzzqq" }).length === 0)
  const changed = rows.map((item) => (item.path === "grants.ttlDays" ? asSet(item, 30) : item))
  const only = groupViews(changed, { onlyChanged: true }).flatMap((view) => [...view.common, ...view.advanced])
  check("only changed lists the keys that differ from their default", only.length === 1 && only[0]!.path === "grants.ttlDays")
  check("a key set to its default is not changed", !isChanged(asSet(row("grants.ttlDays"), 14)))
  check("a set secret counts as changed", isChanged({ ...row("redact.key"), value: { kind: "reference", reference: "env:K" } }))
  const items = listItems(rows, "", "en", false)
  check("the TUI list has a heading per group and every key", items.filter((item) => item.kind === "row").length === rows.length && items.filter((item) => item.kind === "group").length === groupViews(rows).length)
  check("a TUI line carries title and key", rowLine(row("grants.ttlDays")).startsWith("Grants last  ·  grants.ttlDays = 14"))
  check("module state: unset follows the default, set wins", moduleState({ path: "modules.swarm", value: null }).on && !moduleState({ path: "modules.memorySync", value: null }).on && !moduleState({ path: "modules.swarm", value: false }).on)
  check("numbers show their unit, booleans on/off", valueText(row("grants.ttlDays"), "en") === "14 days" && valueText(row("grants.ttlDays"), "es") === "14 días" && valueText(row("grants.enabled"), "es") === "activo")
}

console.log("controls")
{
  const kind = (path: string) => fieldKindOf(row(path), "global")
  check("switch, select, number, text", kind("grants.enabled") === "switch" && kind("guard.mode") === "select" && kind("grants.ttlDays") === "number")
  check("model keys get a picker", kind("swarm.tiers.fast") === "model" && kind("voice.tts.model") === "voice-model")
  check("prompts are multi-line, structured keys are JSON, string lists are lists", kind("voice.call.prompt") === "long" && kind("voice.call.tools.custom") === "json" && kind("agents") === "json" && kind("events.tools.allow") === "list")
  check("secrets are references, keyed secrets list entries", kind("cred.kdbx.password") === "secret" && kind("browser.headers") === "keyed")
  check("a union of choices is a select", kind("extras.credentialUse.enabled") === "select")
  check("a switch that means something else when not written is a list of choices, and says so", kind("voice.call.crossServer") === "select" && valueText(row("voice.call.crossServer"), "en") === "not set" && valueText({ ...row("voice.call.crossServer"), value: false }, "es") !== "sin fijar")
  check("sensitive keys are read-only in the project scope", fieldKindOf(row("guard.mode"), "project") === "readonly" && fieldKindOf(row("plan.bar"), "project") !== "readonly")
  const model = changeFor(row("swarm.tiers.fast"), "a/b, c/d")
  check("a model key takes a comma list as a fallback list", model.ok && JSON.stringify(model.change.value) === '["a/b","c/d"]')
  check("a model key takes one model as text", JSON.stringify((changeFor(row("swarm.tiers.fast"), "a/b") as any).change.value) === '"a/b"')
  check("JSON that does not parse is refused", !changeFor(row("agents"), "{nope").ok)
  check("a number beyond its limits is refused", !changeFor(row("voice.call.silenceSeconds"), "5000").ok)
}

console.log("module defaults")
{
  const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8")
  const on = new Set([...source.matchAll(/modules\?\.(\w+) \?\? (true|false)/g)].filter((m) => m[2] === "true").map((m) => m[1]!))
  check("the page shows as on exactly the modules index.ts turns on by default", on.size > 5 && on.size === MODULE_DEFAULT_ON.size && [...on].every((name) => MODULE_DEFAULT_ON.has(name)), [...on])
}

console.log("staged changes")
{
  const some = [row("grants.enabled"), row("grants.ttlDays"), row("voice.call.silenceSeconds"), row("cred.kdbx.password"), asSet(row("plan.minSteps"), 5), row("plan.bar")]
  const before = [row("grants.ttlDays"), row("advisor.conversationMessages")]
  const after = [{ ...before[0]!, value: 7, origin: "opencode.json (global)" }, { ...before[1]!, value: 9, origin: "opencode.json (global)" }]
  const drafts = new Map([["grants.ttlDays", draftOf(before[0]!)], ["advisor.conversationMessages", "6"]])
  check("the file changed: an untouched field takes the new value, a typed one stays", JSON.stringify(untouchedDrafts(before as never, after as never, drafts)) === '["grants.ttlDays"]')
  const none = stagedChanges(some, new Map(), new Map([["grants.ttlDays", "14"]]), new Map())
  check("text equal to the current value is not a change", none.changes.length === 0 && none.invalid.size === 0)
  const staged = stagedChanges(
    some,
    new Map<string, unknown>([["grants.enabled", false], ["plan.bar", false]]),
    new Map([["grants.ttlDays", "30"], ["voice.call.silenceSeconds", "abc"], ["cred.kdbx.password", "env:KEY"], ["plan.minSteps", ""]]),
    new Map([["x", { path: "browser.headers", key: ["X-Key"], value: "env:H" }]]),
  )
  const byPath = Object.fromEntries(staged.changes.map((change) => [change.path + (change.key ? `/${change.key.join()}` : ""), change.value]))
  check("choices, text, references, resets and entries are staged", byPath["grants.enabled"] === false && byPath["plan.bar"] === false && byPath["grants.ttlDays"] === 30 && byPath["cred.kdbx.password"] === "env:KEY" && byPath["plan.minSteps"] === null && byPath["browser.headers/X-Key"] === "env:H", byPath)
  check("refused text is reported and left out", staged.invalid.has("voice.call.silenceSeconds") && !("voice.call.silenceSeconds" in byPath))
  const reset = stagedChanges([row("grants.ttlDays")], new Map<string, unknown>([["grants.ttlDays", null]]), new Map(), new Map())
  check("resetting a key that is not set is not a change", reset.changes.length === 0)
}

console.log("overview")
{
  const view = overviewOf(
    [asSet(row("cred.mobile.allowTyped"), true), asSet(row("grants.ttlDays"), 30), row("plan.bar")],
    { project: { trust: { mode: "ask", state: "pending" } }, ignored: [{ layer: "repo", path: "a.b", reason: "sensitive" }], changedSinceLoad: true },
    { global: "/g/opencode-apex.jsonc", local: null },
    "en",
  )
  check("counts what differs from the default", view.changed === 2 && view.total === 3)
  check("warns about ignored keys, retired keys, repository trust, old files and file changes", ["ignored", "retired", "trust", "oldFiles", "reload"].every((id) => view.warnings.some((warning) => warning.id === id)), view.warnings.map((warning) => warning.id))
  const quiet = overviewOf([row("plan.bar")], { project: { trust: { mode: "always", state: "always" } } }, { global: null, local: null }, "es")
  check("no warnings when all is in order", quiet.warnings.length === 0)
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
