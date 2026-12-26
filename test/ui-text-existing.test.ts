// The older catalogues (voice call, read aloud, settings page): English and Spanish have the same keys and placeholders, nothing is
// empty, and Spanish is really Spanish (most texts differ). The newer catalogues have their own ui-text-*.test.ts.
import { EN as callEn, ES as callEs } from "../gui/call-text"
import { EN as voiceEn, ES as voiceEs } from "../gui/voice-text"
import { EN as setEn, ES as setEs, KEY_TEXT, GROUP_TEXT } from "../gui/settings-text"

let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) console.log(`  ✓ ${name}`)
  else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` ${JSON.stringify(detail)}` : ""}`)
  }
}
const holes = (text: string): string => (text.match(/(?<![$:])\{\w+\}/g) ?? []).sort().join(",")

function pair(name: string, en: Record<string, string>, es: Record<string, string>): void {
  console.log(`## ${name}`)
  const enKeys = Object.keys(en).sort()
  const esKeys = Object.keys(es).sort()
  check("same keys", JSON.stringify(enKeys) === JSON.stringify(esKeys), { onlyEn: enKeys.filter((k) => !(k in es)), onlyEs: esKeys.filter((k) => !(k in en)) })
  check("no empty text", [...Object.values(en), ...Object.values(es)].every((text) => text.trim() !== ""))
  check("same placeholders", enKeys.every((key) => holes(en[key] ?? "") === holes(es[key] ?? "")), enKeys.filter((key) => holes(en[key] ?? "") !== holes(es[key] ?? "")))
  const differing = enKeys.filter((key) => en[key] !== es[key]).length
  check("Spanish differs from English in most texts", differing / enKeys.length >= 0.7, { differing, total: enKeys.length })
}
pair("voice call controls", callEn, callEs)
pair("read aloud controls", voiceEn, voiceEs)
pair("settings page words", setEn as Record<string, string>, setEs as Record<string, string>)

console.log("## settings page: a title and a Spanish help for every key, a name and blurb for every group")
check("every key has en title, es title and es help", Object.entries(KEY_TEXT).every(([, row]) => row.every((text) => typeof text === "string" && text.trim() !== "")), Object.entries(KEY_TEXT).filter(([, row]) => row.some((text) => !text || text.trim() === "")).map(([key]) => key))
check("every group has en/es title and blurb", Object.entries(GROUP_TEXT).every(([, row]) => row.every((text) => text.trim() !== "")))

console.log(failed ? `\n${failed} failed` : "\nall ok")
if (failed) process.exit(1)
