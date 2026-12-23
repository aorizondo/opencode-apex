/**
 * The redaction cache (core/redact.ts `cache`): the `context` hook sends the whole history again on every step, and
 * rescanning it blocked the server ~35 s per step in a 1,500-message session until the desktop app replaced it in a
 * loop (2.4.1). Cached text must redact exactly as a fresh scan, keep the same marker, and be dropped when the
 * pattern set changes (a new .kdbx entry). Engines without `cache` (the RPC ones) report findings on every call.
 * Run: bun test/redact-cache.test.ts
 */
import { createRedactEngine } from "../core/redact.js"
import type { PatternDefinition } from "../core/patterns.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`, detail ?? "")
  }
}

const TOKEN = `ghp_${"a1B2c3D4e5".repeat(3)}abcdef`
const SECRET = "kdbx-literal-value-123"
const github: PatternDefinition = { name: "github-pat", regex: /ghp_[A-Za-z0-9]{36}/, confidence: "high", source: "apex" }
const pad = " lorem ipsum".repeat(10)
const base = { allowlist: [], prefix: "[SECRET:", suffix: "]", key: Buffer.alloc(32, 7), mode: "strict" as const }

console.log("[cached text redacts like a fresh scan]")
{
  let scans = 0
  const extra: PatternDefinition[] = []
  const engine = createRedactEngine({
    ...base,
    cache: true,
    // A getter that builds new objects on every call, like activeCredPatterns().
    patterns: () => [github, ...extra.map((p) => ({ ...p, regex: new RegExp(p.regex.source, "g") }))],
    onFinding: () => scans++,
  })
  const text = `token ${TOKEN} and ${SECRET}${pad}`
  const first = engine.redactValue({ parts: [text] }, "messages") as { parts: [string] }
  const second = engine.redactValue({ parts: [text] }, "messages") as { parts: [string] }
  check("the token is hidden", !first.parts[0].includes(TOKEN), first.parts[0])
  check("the second step reuses the same marker", first.parts[0] === second.parts[0])
  check("the second step does not rescan", scans === 1, scans)
  check("short text is still redacted", !(engine.redactText(`x ${TOKEN}`) as string).includes(TOKEN))

  extra.push({ name: "cred:1", regex: new RegExp(SECRET), confidence: "high", source: "apex" })
  const third = engine.redactValue({ parts: [text] }, "messages") as { parts: [string] }
  check("a new pattern drops the cache: the new literal is hidden", !third.parts[0].includes(SECRET), third.parts[0])
  check("and the token is still hidden", !third.parts[0].includes(TOKEN))
  check("restoring the cached text gives the original back", engine.restoreText(third.parts[0]) === text)
}

console.log("[engines without cache report findings on every call]")
{
  let findings = 0
  const engine = createRedactEngine({ ...base, patterns: [github], onFinding: () => findings++ })
  const text = `token ${TOKEN}${pad}`
  engine.redactText(text)
  engine.redactText(text)
  check("two calls, two findings", findings === 2, findings)
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
