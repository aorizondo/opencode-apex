/**
 * The words of the terminal screens (client/tui-text.ts, client/tui-wb-text.ts): English and Spanish have the same keys
 * and the same `{placeholders}` per key, no text is empty, Spanish differs from English for at least 80% of the keys,
 * plurals come in `.one` / `.other` pairs, and `say` reads Spanish for es* and English for everything else.
 * Run: timeout 120 bun test/ui-text-tui.test.ts
 */
import { EN as MAIN_EN, ES as MAIN_ES, say as mainSay } from "../client/tui-text.js"
import { EN as WB_EN, ES as WB_ES, say as wbSay } from "../client/tui-wb-text.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.error(`  ✗ ${name}`, detail ?? "")
  }
}

const placeholders = (text: string): string => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort().join(",")

for (const [name, EN, ES] of [
  ["tui-text", MAIN_EN, MAIN_ES],
  ["tui-wb-text", WB_EN, WB_ES],
] as const) {
  console.log(name)
  const en = EN as Record<string, string>
  const es = ES as Record<string, string>
  const keys = Object.keys(en)
  check("same keys in English and Spanish", JSON.stringify(keys.slice().sort()) === JSON.stringify(Object.keys(es).sort()), keys.filter((key) => !(key in es)))
  check("no empty text", keys.every((key) => en[key]!.trim() !== "" && (es[key] ?? "").trim() !== ""), keys.filter((key) => en[key]!.trim() === "" || (es[key] ?? "").trim() === ""))
  check("same placeholders per key", keys.every((key) => placeholders(en[key]!) === placeholders(es[key] ?? "")), keys.filter((key) => placeholders(en[key]!) !== placeholders(es[key] ?? "")))
  const same = keys.filter((key) => en[key] === es[key])
  check(`Spanish differs from English for at least 80% of the keys (${keys.length - same.length} of ${keys.length})`, keys.length - same.length >= keys.length * 0.8, same)
  const bases = new Set(keys.filter((key) => /\.(one|other)$/.test(key)).map((key) => key.replace(/\.(one|other)$/, "")))
  check("every plural has .one and .other", [...bases].every((base) => `${base}.one` in en && `${base}.other` in en), [...bases])
  check("Spanish texts carry no stray English markers", keys.every((key) => !/\b(the|and|workbench)\b/i.test(es[key] ?? "") || key.includes("experimental")), keys.filter((key) => /\b(the|and)\b/i.test(es[key] ?? "")))
}

console.log("say")
check("Spanish locales read Spanish", mainSay("es_CU.UTF-8", "wb.back") === "Volver" && wbSay("es-ES", "tab.models") === "Modelos")
check("other languages and empty read English", mainSay("fr_FR.UTF-8", "wb.back") === "Back" && mainSay("", "wb.back") === "Back" && wbSay(undefined, "tab.models") === "Models")
check("placeholders are filled", mainSay("en", "cred.add", { name: "github" }) === "Add credential · github")

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
