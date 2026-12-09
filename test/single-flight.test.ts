/** core/single-flight.ts y core/memory-optout.ts. */
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { singleFlight } = await import(`${APEX}/core/single-flight.ts`)
const { ensureMemoryOptOut, MEMORY_OPT_OUT_FILE } = await import(`${APEX}/core/memory-optout.ts`)
const { mkdtempSync, readFileSync, writeFileSync } = await import("node:fs")
const { tmpdir } = await import("node:os")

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

console.log("## singleFlight")
let runs = 0
const slow = () => new Promise<string>((resolve) => setTimeout(() => resolve(`ses_${++runs}`), 20))
const results = await Promise.all(Array.from({ length: 8 }, () => singleFlight("advisor|r1|", slow)))
check("8 llamadas a la vez: una sola creación", runs === 1 && results.every((id) => id === "ses_1"))
const again = await singleFlight("advisor|r1|", slow)
check("terminada, la siguiente vuelve a ejecutar", runs === 2 && again === "ses_2")
const other = await Promise.all([singleFlight("advisor|r2|", slow), singleFlight("advisor|r3|", slow)])
check("claves distintas no se comparten", runs === 4 && other[0] !== other[1])
let threw = false
try {
  await singleFlight("bad", () => Promise.reject(new Error("x")))
} catch {
  threw = true
}
const after = await singleFlight("bad", async () => "ok")
check("un fallo se propaga y no deja la clave bloqueada", threw && after === "ok")

console.log("\n## ensureMemoryOptOut")
const dir = mkdtempSync(`${tmpdir()}/apex-optout-`)
ensureMemoryOptOut(dir)
const written = JSON.parse(readFileSync(`${dir}/${MEMORY_OPT_OUT_FILE}`, "utf8"))
check("escribe disabled y retainSessions:false", written.disabled === true && written.retainSessions === false)
writeFileSync(`${dir}/${MEMORY_OPT_OUT_FILE}`, "{\"disabled\":false}\n")
ensureMemoryOptOut(dir)
check("no pisa uno existente", readFileSync(`${dir}/${MEMORY_OPT_OUT_FILE}`, "utf8") === "{\"disabled\":false}\n")
let safe = true
try {
  ensureMemoryOptOut("/proc/no-se-puede/escribir")
} catch {
  safe = false
}
check("sin permiso: no lanza", safe)

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
