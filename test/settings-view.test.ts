/**
 * The pure rules of the apex settings page's values (gui/settings-view.ts): a long value is shortened in the middle and
 * gets a View that opens the whole value below its row; the toggle reads View while it is shut and Hide while it is open;
 * the read-only badge is said once when every row of a scope is read-only; and the words of those toggles exist in both
 * languages. Run: bun test/settings-view.test.ts
 */
import { capRows, middleCut, needsView, PREVIEW_CHARS, isEmptyValue, readOnlyBadge, scopeAllReadOnly, SEARCH_ROW_CAP, viewLines, viewState, viewToggle, wholeText } from "../gui/settings-view.js"
import { word } from "../gui/settings-text.js"
import { autonomyOptions } from "../gui/settings-model.js"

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

console.log("shortening")
{
  const path = "/tmp/apex-web-serve-sURah8/creds/store.json"
  const cut = middleCut(path)
  check("a long path is cut in the middle, keeping its start and its end", cut.length === PREVIEW_CHARS && cut.startsWith("/tmp/apex") && cut.endsWith("store.json") && cut.includes("…"), cut)
  check("a short value is not cut", middleCut("activo") === "activo")
  check("a value that does not fit its column needs a View, a short one does not", needsView(path) && !needsView("activo") && needsView("a\nb"))
  check("the whole value is the string as it is, or indented JSON", wholeText("abc") === "abc" && wholeText({ a: [1] }) === '{\n  "a": [\n    1\n  ]\n}')
  check("the view area draws one line per line of the value", viewLines("a\nb").length === 2)
  check("an empty object or list says empty, a value with keys does not", isEmptyValue({}) && isEmptyValue([]) && !isEmptyValue({ a: 1 }) && !isEmptyValue("") && !isEmptyValue(null))
}

console.log("View and Hide")
{
  check("a toggle reads view while shut and hide while open", viewToggle(false) === "view" && viewToggle(true) === "hide")
  check("the words are View and Hide in English, Ver and Ocultar in Spanish", word("en", "view") === "View" && word("en", "hide") === "Hide" && word("es", "view") === "Ver" && word("es", "hide") === "Ocultar")
  const long = { viewable: true, long: true }
  check("a long value that is shut has a View and no area", JSON.stringify(viewState({ ...long, open: false })) === JSON.stringify({ link: "view", area: false }))
  check("a long value that is open has a Hide that closes it, and the whole value is the area", JSON.stringify(viewState({ ...long, open: true })) === JSON.stringify({ link: "hide", area: true }))
  check("a short value has no link while shut, but a Hide once open", viewState({ viewable: true, long: false, open: false }).link === null && viewState({ viewable: true, long: false, open: true }).link === "hide")
  check("a secret never gets a View, even when long", viewState({ viewable: false, long: true, open: true }).link === null && viewState({ viewable: false, long: true, open: true }).area === false)
}

console.log("read-only said once")
{
  check("a row of a scope that is only partly read-only says read-only", readOnlyBadge(true, false) === true)
  check("a row of a scope where every row is read-only leaves the badge to the scope's notice", readOnlyBadge(true, true) === false)
  check("a writable row never has the badge", readOnlyBadge(false, false) === false)
  check("every row read-only: the scope is read-only, with at least one row", scopeAllReadOnly([true, true]) && !scopeAllReadOnly([true, false]) && !scopeAllReadOnly([]))
}

console.log("choice labels fit the control")
{
  // A closed choice shows its label on one line in a 220 px control at 13 px: about 26 characters at most.
  for (const locale of ["en", "es"] as const) {
    const labels = autonomyOptions(locale).map((option) => option.label)
    check(`the autonomy levels fit the control in ${locale}`, labels.every((label) => label.length <= 26), labels)
  }
  check("the Spanish autonomy levels are Spanish", autonomyOptions("es").map((option) => option.label).join("|") === "Sin fijar|Manual|Supervisado|Desatendido")
}

console.log("search row cap")
{
  const rowsOf = (count: number, prefix: string) => Array.from({ length: count }, (_, i) => `${prefix}${i}`)
  const views = [
    { id: "a", common: rowsOf(30, "a"), advanced: rowsOf(10, "b") },
    { id: "c", common: rowsOf(30, "c"), advanced: [] as string[] },
  ]
  const before = JSON.stringify(views)
  const capped = capRows(views, SEARCH_ROW_CAP)
  const shown = capped.views.reduce((sum, view) => sum + view.common.length + view.advanced.length, 0)
  check("the cap draws at most SEARCH_ROW_CAP rows", shown <= SEARCH_ROW_CAP && shown === 40, shown)
  check("the rest is counted", capped.hidden === 30, capped.hidden)
  check("the inputs are not changed", JSON.stringify(views) === before)
  check("the order is kept: the first group's common keys come first", capped.views[0]!.common[0] === "a0" && capped.views[1]!.common.length === 0, capped.views)
  check("nothing is hidden under the cap", capRows(views, 100).hidden === 0)
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)