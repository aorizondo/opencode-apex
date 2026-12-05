/**
 * Patrones de URL de bases de datos: se tapan las que llevan credenciales, no una dirección suelta.
 * Ejecutar: bun test/patterns.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { compilePatterns, DEFAULT_BUNDLES } = await import(`${APEX}/core/patterns.ts`)
const { createRedactEngine } = await import(`${APEX}/core/redact.ts`)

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

const engine = createRedactEngine({
  patterns: compilePatterns([...DEFAULT_BUNDLES], [], "low"),
  allowlist: [],
  prefix: "[SECRET:",
  suffix: "]",
  key: Buffer.alloc(32, 3),
  mode: "strict",
})
const red = (text: string) => engine.redactText(text, "test")

console.log("\nURLs de bases de datos")
const plain = [
  "postgres://db.internal:5432",
  "postgresql://db.internal:5432/app",
  "mongodb+srv://cluster0.example.net/app?retryWrites=true",
  "mysql://localhost:3306/shop",
  "redis://cache:6379/0",
  "rediss://cache.example.com:6380",
]
for (const url of plain) check(`sin credenciales, intacta: ${url}`, red(`connect to ${url} now`) === `connect to ${url} now`, red(url))

const secret = [
  ["postgres://app:s3cr3t-pass@db.internal:5432/app", "s3cr3t-pass"],
  ["postgresql://db.internal/app?sslmode=require&password=qwerty12345", "qwerty12345"],
  ["mongodb+srv://admin:Mongo-Pass-99@cluster0.example.net/app", "Mongo-Pass-99"],
  ["mysql://root:toor-secret@localhost:3306/shop", "toor-secret"],
  ["redis://:redis-pass-77@cache:6379/0", "redis-pass-77"],
] as const
for (const [url, pass] of secret) {
  const out = red(`DATABASE_URL ${url}`)
  check(`con credenciales, tapada: ${url.split("://")[0]}`, !out.includes(pass) && out.includes("[SECRET:"), out)
}

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
