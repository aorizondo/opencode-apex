/**
 * docs/CONFIG.md lists every setting with its default. The "All settings" block is generated from the schema
 * (scripts/docs-config.ts), so this test fails when a key is added, removed or given another default, or its text,
 * type or scope changes, without the page being regenerated.
 * Fix: bun scripts/docs-config.ts --write
 * Run: bun test/docs-config.test.ts
 */

import { readFileSync } from "node:fs"

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { settingsSchemaEntries } = await import(`${ROOT}/core/settings-schema.ts`)
const { apexConfigSchema } = await import(`${ROOT}/core/config.ts`)
const { renderReference, currentReference, CONFIG_DOC } = await import(`${ROOT}/scripts/docs-config.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) passed++
  else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

const doc = readFileSync(CONFIG_DOC, "utf8")
const block = currentReference(doc)
check("CONFIG.md has the generated All settings block", block !== null)

const entries = settingsSchemaEntries() as { path: string; default: unknown; sensitive: boolean }[]
const rows = new Map<string, string>()
for (const line of (block ?? "").split("\n")) {
  const m = /^\| `([^`]+)` \| (.*?) \| .* \| (Global|Any) \| /.exec(line)
  if (m) rows.set(m[1]!, line)
}

const missing = entries.filter((entry) => !rows.has(entry.path)).map((entry) => entry.path)
check("every key of the schema is in CONFIG.md", missing.length === 0, missing.join(", "))
const extra = [...rows.keys()].filter((path) => !entries.some((entry) => entry.path === path))
check("CONFIG.md lists no key the schema lacks", extra.length === 0, extra.join(", "))

// Independent of the generator: a short default is written as JSON in its row.
const wrong: string[] = []
const parsedDefaults = apexConfigSchema.parse({}) as Record<string, unknown>
for (const entry of entries) {
  if (entry.path.startsWith("modules.") || entry.default === null || entry.default === "") continue
  const json = JSON.stringify(entry.default)
  if (json.length > 60) continue
  const row = rows.get(entry.path)
  if (row !== undefined && !row.includes(`\`${json}\``)) wrong.push(`${entry.path} (${json})`)
}
check("each short default in CONFIG.md equals the schema default", wrong.length === 0, wrong.join(", "))
void parsedDefaults

const globalWrong = entries.filter((entry) => rows.get(entry.path) !== undefined && rows.get(entry.path)!.includes("| Global |") !== entry.sensitive).map((entry) => entry.path)
check("global-only keys are marked as such", globalWrong.length === 0, globalWrong.join(", "))

const expected = renderReference()
check("the block equals the generated reference", block === expected, "run: bun scripts/docs-config.ts --write")

console.log(`\n${passed} pass, ${failed} fail`)
if (failed > 0) process.exit(1)
