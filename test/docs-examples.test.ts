/**
 * Configuration examples in the documentation: every ```jsonc / ```json block that holds apex settings (an object whose
 * top-level keys are apex blocks such as `modules`, or the `options` of an `opencode-apex` plugin entry) must use keys
 * that exist and values the schema accepts. A block that is not valid JSON(C) or is not apex settings is skipped:
 * write it with another fence (```text) or make it valid.
 * Run: bun test/docs-examples.test.ts
 */

import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { parse, type ParseError } from "jsonc-parser"

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { apexConfigSchema } = await import(`${ROOT}/core/config.ts`)
const { settingsSchemaEntries } = await import(`${ROOT}/core/settings-schema.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) passed++
  else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

const paths: string[] = settingsSchemaEntries().map((entry: { path: string }) => entry.path)
const leaves = new Set(paths)
const blocks = new Set(paths.map((path) => path.split(".")[0]!))
// Top-level keys that are not leaves of the settings page but are accepted by the schema.
const EXTRA_TOP = new Set(["agents", "notifications"])

function unknownKeys(node: unknown, prefix: string, out: string[]): void {
  if (node === null || typeof node !== "object" || Array.isArray(node)) return
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    const path = prefix === "" ? key : `${prefix}.${key}`
    if (leaves.has(path)) continue
    if (paths.some((known) => known.startsWith(`${path}.`))) {
      unknownKeys(value, path, out)
      continue
    }
    if (prefix === "" && EXTRA_TOP.has(key)) continue
    out.push(path)
  }
}

function markdownFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (["node_modules", ".git", "research", "dist"].includes(name)) continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) markdownFiles(path, out)
    else if (name.endsWith(".md")) out.push(path)
  }
  return out
}

let validated = 0
for (const file of markdownFiles(ROOT)) {
  const rel = relative(ROOT, file)
  // History is not kept in step with the schema.
  if (rel === "CHANGELOG.md" || rel.startsWith("docs/design/") || rel.startsWith("docs/MIGRATION-2.0") || rel.startsWith("docs/MIGRATION-2.1")) continue
  const text = readFileSync(file, "utf8")
  for (const m of text.matchAll(/```(?:jsonc|json)\n([\s\S]*?)```/g)) {
    const errors: ParseError[] = []
    let value: unknown = parse(m[1]!, errors, { allowTrailingComma: true })
    if (errors.length > 0 || value === null || typeof value !== "object" || Array.isArray(value)) continue
    const line = text.slice(0, m.index).split("\n").length
    const where = `${rel}:${line}`
    let obj = value as Record<string, unknown>
    // opencode.json wrapper: { "plugins": [ { "package": "opencode-apex", "options": { … } } ] }
    if (Array.isArray(obj.plugins)) {
      const entry = (obj.plugins as unknown[]).find((p) => p !== null && typeof p === "object" && String((p as { package?: unknown }).package ?? "").startsWith("opencode-apex")) as { options?: unknown } | undefined
      if (!entry) continue
      obj = (entry.options ?? {}) as Record<string, unknown>
    }
    const keys = Object.keys(obj)
    if (keys.length === 0 || !keys.every((key) => blocks.has(key) || EXTRA_TOP.has(key) || key === "$schema")) continue
    validated++
    const bad: string[] = []
    unknownKeys(obj, "", bad)
    check(`known keys: ${where}`, bad.length === 0, `unknown: ${bad.join(", ")}`)
    const parsed = apexConfigSchema.safeParse(obj)
    check(`schema accepts: ${where}`, parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues.slice(0, 2)))
  }
}

check("the documentation has configuration examples", validated >= 10, `validated ${validated}`)
console.log(`\n${validated} examples checked; ${passed} pass, ${failed} fail`)
if (failed > 0) process.exit(1)
