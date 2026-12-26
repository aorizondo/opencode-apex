/**
 * `core/voice/engine.ts` — the two pure helpers of read-aloud: base64 and the language hint. No network and no keys.
 * (The clip checks and WAV wrapping of dictation went with dictation in 2.4.42.)
 *
 * Run: bun test/wb-voice.test.ts
 */

import { baseLang, bytesToBase64 } from "../core/voice/engine.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

console.log("\n## Base64")
check("base64: known value", bytesToBase64(new Uint8Array([72, 105])) === "SGk=")
const every = new Uint8Array(256).map((_, i) => i)
check("base64: round trip of all byte values", Array.from(Buffer.from(bytesToBase64(every), "base64")).join() === every.join())
check("base64: a view into a larger buffer", bytesToBase64(new Uint8Array([1, 72, 105, 2]).subarray(1, 3)) === "SGk=")

console.log("\n## Language hint")
check("lang: auto → undefined", baseLang("auto") === undefined && baseLang("") === undefined)
check("lang: es-ES → es", baseLang("es-ES") === "es")
check("lang: en → en", baseLang("en") === "en")

console.log(`\n${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
