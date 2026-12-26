/**
 * Workbench catalogues (gui/workbench-text.ts, gui/wb-memory-text.ts, gui/wb-proposals-text.ts): English and Spanish have
 * the same keys, the same {placeholders} per key, no empty text, and Spanish is really translated.
 * Run: bun test/ui-text-workbench.test.ts
 */
import { EN as WB_EN, ES as WB_ES } from "../gui/workbench-text.js"
import { EN as MEM_EN, ES as MEM_ES } from "../gui/wb-memory-text.js"
import { EN as PRO_EN, ES as PRO_ES } from "../gui/wb-proposals-text.js"

let failed = 0
function check(name: string, ok: boolean, detail?: unknown): void {
  if (!ok) failed++
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${!ok && detail !== undefined ? ` :: ${String(detail)}` : ""}`)
}

const placeholders = (text: string): string => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",")

const catalogues: [string, Record<string, string>, Record<string, string>][] = [
  ["workbench-text", WB_EN, WB_ES],
  ["wb-memory-text", MEM_EN, MEM_ES],
  ["wb-proposals-text", PRO_EN, PRO_ES],
]

for (const [name, en, es] of catalogues) {
  const enKeys = Object.keys(en).sort()
  const esKeys = Object.keys(es).sort()
  check(`${name}: same keys`, enKeys.join("|") === esKeys.join("|"), [...enKeys.filter((k) => !(k in es)), ...esKeys.filter((k) => !(k in en))].join(","))
  const wrong = enKeys.filter((k) => k in es && placeholders(en[k] as string) !== placeholders(es[k] as string))
  check(`${name}: same placeholders per key`, wrong.length === 0, wrong.join(","))
  const empty = enKeys.filter((k) => (en[k] ?? "").trim() === "" || (es[k] ?? "").trim() === "")
  check(`${name}: no empty text`, empty.length === 0, empty.join(","))
  const plural = enKeys.filter((k) => k.endsWith(".one") && !(`${k.slice(0, -4)}.other` in en))
  check(`${name}: every .one has an .other`, plural.length === 0, plural.join(","))
  const same = enKeys.filter((k) => en[k] === es[k])
  check(`${name}: Spanish differs from English for at least 80 % of keys`, same.length <= enKeys.length * 0.2, `${same.length}/${enKeys.length}: ${same.join(",")}`)
  const english = enKeys.filter((k) => /\b(the|and|could not|failed)\b/i.test(es[k] ?? "") && !/\{/.test(es[k] ?? "") && en[k] === es[k])
  check(`${name}: no English sentence left in Spanish`, english.length === 0, english.join(","))
}

if (failed > 0) {
  console.log(`${failed} failed`)
  process.exit(1)
}
console.log("all passed")
