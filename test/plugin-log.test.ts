/** core/plugin-log.ts: sin contexto cae a la consola; nunca lanza. */
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { pluginLog } = await import(`${APEX}/core/plugin-log.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`)
  }
}

const original = console.warn
let seen = ""
console.warn = (text: string) => void (seen = text)
pluginLog("warn", "[apex.test] hola")
console.warn = original
check("sin contexto capturado: va a la consola", seen === "[apex.test] hola")
let threw = false
try {
  pluginLog("info", undefined as unknown as string)
} catch {
  threw = true
}
check("nunca lanza", !threw)

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
