/**
 * The pure logic of the apex settings page's search and folding (gui/settings-fold.ts, gui/settings-model.ts
 * filterRows and groupViews, gui/settings-layout.ts Machines group): query matching in English and Spanish whatever the
 * page language, which groups show and unfold under a query, the count of matches, the Machines group, and the fold
 * rules. Run: bun test/settings-fold.test.ts
 */
import { settingsSchemaEntries } from "../core/settings-schema.js"
import { COMMON, GROUPS, placeOf } from "../gui/settings-layout.js"
import { GROUP_TEXT, KEY_TEXT, helpOf } from "../gui/settings-text.js"
import { filterRows, groupViews, type SettingRow } from "../gui/settings-model.js"
import { advancedId, countWord, describedIn, flipFold, headerPress, isOpen, isSearching, joinIds, matchCount, parseIds, type FoldState } from "../gui/settings-fold.js"
import { readFileSync } from "node:fs"
import { word } from "../gui/settings-text.js"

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
const row = (path: string): SettingRow => rows.find((item) => item.path === path)!
const NONE: FoldState = { open: new Set(), closed: new Set() }
const allKeys = (views: ReturnType<typeof groupViews>) => views.flatMap((view) => [...view.common, ...view.advanced].map((item) => item.path))

console.log("query matching")
{
  const esTitle = groupViews(rows, { query: "colgar por silencio", locale: "en" }).flatMap((view) => [...view.common, ...view.advanced])
  check("a Spanish title finds its key on an English page", esTitle.length === 1 && esTitle[0]!.path === "voice.call.silenceSeconds", esTitle.map((item) => item.path))
  check("a Spanish help sentence finds its key on an English page", allKeys(groupViews(rows, { query: "sustituye los secretos", locale: "en" })).includes("redact.mode"))
  const english = row("redact.mode")
  const word = english.description.split(/\W+/).find((item) => item.length > 6)!
  check("an English help word finds its key on a Spanish page", filterRows([english], word, "es").length === 1, word)
  check("the key finds its row in either page language", filterRows(rows, "redact.mode", "es").some((item) => item.path === "redact.mode") && filterRows(rows, "redact.mode", "en").length === 1)
  check("a Spanish group title finds its group on an English page", groupViews(rows, { query: "Máquinas", locale: "en" }).some((view) => view.id === "machines"))
  check("an English group title finds its group on a Spanish page", groupViews(rows, { query: "Machines", locale: "es" }).some((view) => view.id === "machines"))
  check("every word of the query must match", groupViews(rows, { query: "machines zzzzqq" }).length === 0)
  check("an empty or blank query is not a search", !isSearching("") && !isSearching("   ") && isSearching("sig"))
  check("the help texts of the table exist in both languages for the query's keys", KEY_TEXT["redact.mode"]![2].length > 0 && helpOf(row("redact.mode"), "es") !== helpOf(row("redact.mode"), "en"))
}

console.log("groups under a query")
{
  const views = groupViews(rows, { query: "machines.door" })
  check("only groups with a match are listed", views.length === 1 && views[0]!.id === "machines", views.map((view) => view.id))
  check("only the matching keys are listed", allKeys(views).every((path) => path.startsWith("machines.door")) && allKeys(views).length > 0, allKeys(views))
  const none = groupViews(rows, { query: "zzzzqq" })
  check("no match: no group, and a count of zero", none.length === 0 && matchCount(none) === 0)
  const count = matchCount(groupViews(rows, { query: "machines" }))
  check("the count is the number of matching settings", count === filterRows(rows, "machines", "en").length, { count, rows: filterRows(rows, "machines", "en").length })
  check("a searching section is drawn open, folded or not", isOpen("automations", NONE, true) && isOpen("machines", NONE, true) && isOpen(advancedId("machines"), NONE, true))
  check("a group with no fold state is folded when not searching", !isOpen("machines", NONE, false))
  check("an Advanced part is folded when not searching or forced by only-changed", !isOpen(advancedId("machines"), NONE, false))
}

console.log("machines group")
{
  const machines = rows.filter((item) => item.path.startsWith("machines.") && item.path !== "machines.configFile")
  check("every machines key but the retired one is in the Machines group", machines.every((item) => placeOf(item.path) === "machines"), machines.filter((item) => placeOf(item.path) !== "machines").map((item) => item.path))
  check("the retired machines.configFile is not in the Machines group", placeOf("machines.configFile") === "advanced" && !COMMON.has("machines.configFile"))
  check("the module switch is an overview module, not a Machines key", placeOf("modules.machines") === "overview")
  check("the Machines group is the third group after Overview, agents and swarm", GROUPS.slice(1, 4).map((group) => group.id).join() === "agents,swarm,machines", GROUPS.map((group) => group.id))
  check("the Machines group has words in both languages", GROUP_TEXT.machines!.every((text) => text.length > 0))
  const common = [...COMMON].filter((path) => path.startsWith("machines."))
  check("the Machines keys shown without unfolding include confirm, door and server", ["machines.confirmDestroy", "machines.door.enabled", "machines.server.url"].every((path) => common.includes(path)), common)
  const view = groupViews(rows, {}).find((item) => item.id === "machines")!
  check("the Machines group shows at most 15 keys before its Advanced part", view.common.length > 0 && view.common.length <= 15, view.common.length)
  check("the Machines group has an Advanced part too", view.advanced.length > 0)
}

console.log("fold rules")
{
  check("overview and autonomy start open", isOpen("overview", NONE, false) && isOpen("autonomy", NONE, false))
  const closed = flipFold("overview", NONE)
  check("a press folds an open section", !isOpen("overview", closed, false))
  check("a second press opens it again", isOpen("overview", flipFold("overview", closed), false))
  const opened = flipFold("machines", NONE)
  check("a press opens a folded group", isOpen("machines", opened, false))
  check("the other sections keep their state", isOpen("automations", opened, false) === false && isOpen("overview", opened, false))
  check("clearing a search keeps the fold state the person left", !isOpen("machines", NONE, false) && isOpen("machines", opened, false))
  check("a press never changes the state the search reads", isOpen("machines", opened, true) && isOpen("machines", opened, false))
  const parsed = parseIds("overview,,machines,adv:machines")
  check("the stored list round-trips without empty ids", joinIds(parsed) === "overview,machines,adv:machines" && parseIds("").size === 0)
  check("every group id has a fold state the page can keep", GROUPS.every((group) => typeof group.id === "string" && !group.id.includes(",")))
}

console.log("plurals")
{
  check("countWord: exactly one takes the singular, zero and two and up the plural", countWord(1, "a", "b") === "a" && countWord(0, "a", "b") === "b" && countWord(2, "a", "b") === "b")
  check("the match count reads singular and plural in English", word("en", countWord(1, "matchOne", "matchMany"), { n: 1 }) === "1 setting matches" && word("en", countWord(3, "matchOne", "matchMany"), { n: 3 }) === "3 settings match")
  check("the match count reads singular and plural in Spanish", word("es", countWord(1, "matchOne", "matchMany"), { n: 1 }) === "1 ajuste coincide" && word("es", countWord(3, "matchOne", "matchMany"), { n: 3 }) === "3 ajustes coinciden")
  check("the changed count reads singular and plural in both languages", word("en", countWord(1, "changedOne", "changedCount"), { n: 1 }) === "1 changed" && word("en", countWord(2, "changedOne", "changedCount"), { n: 2 }) === "2 changed" && word("es", countWord(1, "changedOne", "changedCount"), { n: 1 }) === "1 con cambio" && word("es", countWord(2, "changedOne", "changedCount"), { n: 2 }) === "2 con cambios")
}

console.log("description by fold state")
{
  check("a folded card describes itself in its header, once", describedIn(false) === "header")
  check("an open card, or one a search draws open, describes itself as the first line of its body, never in the header", describedIn(true) === "body")
  check("the header of a folded card and of an open card are described in one place each", ["header", "body"].includes(describedIn(false)) && describedIn(false) !== describedIn(true))
}

console.log("count help")
{
  check("the count of one key reads singular in both languages", word("en", countWord(1, "keyOne", "keyMany"), { n: 1 }) === "1 setting" && word("es", countWord(1, "keyOne", "keyMany"), { n: 1 }) === "1 ajuste")
  check("the count of more keys reads plural in both languages", word("en", countWord(15, "keyOne", "keyMany"), { n: 15 }) === "15 settings" && word("es", countWord(15, "keyOne", "keyMany"), { n: 15 }) === "15 ajustes")
}

console.log("header press target")
{
  const press = headerPress({ searching: false })
  check("a fold header is pressable and focusable outside a search, with the header's hover and radius", press.pressable && press.focusable && press.role === "button" && press.hover === "surface-hover" && press.radius === 10)
  check("under a search a fold header is not pressable (the section is drawn open)", !headerPress({ searching: true }).pressable && !headerPress({ searching: true }).focusable)
  const source = readFileSync(new URL("../gui/settings.ts", import.meta.url), "utf8")
  const header = source.slice(source.indexOf("function foldHeader"), source.indexOf("function sectionCard"))
  check("the card and the Advanced part build their press target from the same call", header.includes("headerPress({ searching: p.searching })"), "headerPress call missing")
  const pressLines = header.split("\n").filter((line) => /press\.|onPress|hover|focusable|radius/.test(line))
  check("no press prop of a fold header depends on whether it is a part", pressLines.every((line) => !/\bpart\b/.test(line)), pressLines)
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)