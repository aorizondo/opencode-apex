/**
 * The catalogues of the live output, plan and credential screens (gui/live-output-text.ts, plan-text.ts, cred-text.ts):
 * same keys and placeholders in English and Spanish, nothing empty, Spanish really translated.
 * Run: bun test/ui-text-live-plan-cred.test.ts
 */
import * as live from "../gui/live-output-text.js"
import * as plan from "../gui/plan-text.js"
import * as cred from "../gui/cred-text.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`)
  }
}

const holders = (text: string): string => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",")

for (const [name, cat] of Object.entries({ "live-output": live, plan, cred })) {
  console.log(name)
  const en = cat.EN as Record<string, string>
  const es = cat.ES as Record<string, string>
  const keys = Object.keys(en)
  check("same keys", keys.sort().join("|") === Object.keys(es).sort().join("|"))
  check("no empty text", keys.every((k) => en[k]!.trim() !== "" && es[k]!.trim() !== ""), keys.filter((k) => !en[k]!.trim() || !es[k]!.trim()))
  check("same placeholders per key", keys.every((k) => holders(en[k]!) === holders(es[k]!)), keys.filter((k) => holders(en[k]!) !== holders(es[k]!)))
  const same = keys.filter((k) => en[k] === es[k])
  check("Spanish differs from English for at least 80% of keys", (keys.length - same.length) / keys.length >= 0.8, same)
  check("no internal names or debug words in English", keys.every((k) => !/rpc|apex-ui|workbench\.enabled|no answer|\.enabled/i.test(en[k]!)), keys.filter((k) => /rpc|apex-ui|\.enabled|no answer/i.test(en[k]!)))
  const say = cat.say as (locale: string, key: never, vars?: Record<string, string | number>) => string
  const first = keys[0]! as never
  check("English for other languages, Spanish for es*", say("fr-FR", first) === en[first as string] && say("es_CU.UTF-8", first) === es[first as string])
}

console.log(`\n${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
