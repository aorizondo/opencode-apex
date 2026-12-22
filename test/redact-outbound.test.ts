/**
 * Redaction of text apex sends out (redact.ts register): with modules.redact off, no hook rewrites messages, but the
 * reply read aloud by a speech model and the credential titles still go through the engine (core/cred.ts
 * getCredRedactor), compiled on first use. Before 2.4.0 read-aloud with a speech model refused to run in that case.
 * Run: sh /tmp/opencode/build/t.sh test/redact-outbound.test.ts (isolated config, state and data dirs).
 */
import { Effect } from "effect"
import { register, createDefaultRedactConfig } from "../redact.js"
import { getCredRedactor, setCredRedactor } from "../core/cred.js"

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

console.log("[modules.redact off: outbound text is still redacted]")
{
  setCredRedactor(null)
  await Effect.runPromise(Effect.scoped(register({} as never, { ...createDefaultRedactConfig(), enabled: false })))
  const redact = getCredRedactor()
  check("a redactor is set although the module is off", typeof redact === "function")
  const out = redact?.(`Use ${TOKEN} to push.`) ?? ""
  check("a GitHub token never leaves in the text", !out.includes(TOKEN), out)
  check("the rest of the sentence stays", out.startsWith("Use ") && out.endsWith(" to push."), out)
  check("text with no secret is unchanged", redact?.("Hola, esto es una prueba.") === "Hola, esto es una prueba.")
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
