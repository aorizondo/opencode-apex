/** The language of apex's own short lines follows what the person speaks, and the drawer keeps a whole answer. */
import { CALL_LINE_MAX, initialState, reduce } from "../core/voice/call.js"
import { spokenLanguage } from "../core/voice/spoken.js"
let passed = 0, failed = 0
const check = (name: string, ok: boolean, extra?: unknown): void => { ok ? passed++ : failed++; console.log(`  ${ok ? "✓" : "✗"} ${name}`, ok ? "" : JSON.stringify(extra ?? "")) }
const cases: [string, string, string][] = [
  ["Can you speak English? From now on,", "es-ES", "en"], ["Tell me what sessions are open", "es", "en"], ["Ahora vamos a hablar español", "en", "es"], ["¿Cómo van las pruebas?", "en", "es"],
  ["Haz un commit y abre un pull request", "es", "es"], ["ok", "es", "es"], ["ok", "en", "en"], ["yes", "es", "es"], ["Quelle heure est-il ?", "fr", "fr"], ["La porte est la même", "fr", "fr"], ["The build is ready, right?", "en-GB", "en-GB"], ["", "es", "es"],
  ["Busca el error the file was not found", "es", "es"],
]
for (const [text, last, want] of cases) { const got = spokenLanguage(text, last); check(`"${text}" (${last}) → ${want}`, got === want, got) }
let s = initialState(); const long = "Una frase de la respuesta. ".repeat(60).trim()
s = reduce(s, { kind: "assistant-text", text: long } as never, 0)
check("an answer of 1600 characters is kept whole", s.said === long && CALL_LINE_MAX >= 4000, s.said.length)
console.log(`${passed} ✓ · ${failed} ✗`); process.exit(failed ? 1 : 0)
