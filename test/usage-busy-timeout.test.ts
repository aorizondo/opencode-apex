/**
 * Read connections to OpenCode's database wait for a lock (2.4.3): `openSource` sets busy_timeout, so a read that meets
 * a writer's lock waits for it instead of failing at once with SQLITE_BUSY. The writer is a child process holding an
 * exclusive lock for a moment (rollback-journal mode, where a writer does block readers).
 * Run: bun test/usage-busy-timeout.test.ts
 */
import { Database } from "bun:sqlite"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openSource } from "../core/usage-rollup.js"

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

const dir = mkdtempSync(join(tmpdir(), "usage-busy-"))
const path = join(dir, "opencode.db")
const seed = new Database(path)
seed.run("PRAGMA journal_mode = DELETE")
seed.run("CREATE TABLE t (x INTEGER)")
seed.run("INSERT INTO t VALUES (1)")
seed.close()

const source = openSource(path)
const timeout = (source.query("PRAGMA busy_timeout").get() as { timeout: number }).timeout
check("openSource sets a busy timeout", timeout >= 1000, timeout)
source.close()

// A child holds an exclusive lock for ~700 ms.
const child = Bun.spawn(
  [
    process.execPath,
    "-e",
    `const { Database } = require("bun:sqlite"); const db = new Database(${JSON.stringify(path)}); db.run("BEGIN EXCLUSIVE"); console.log("locked"); setTimeout(() => { db.run("COMMIT"); process.exit(0) }, 700)`,
  ],
  { stdout: "pipe" },
)
const reader = child.stdout.getReader()
await reader.read() // "locked"
const started = Date.now()
let answer: unknown
let error: unknown
try {
  const db = openSource(path)
  answer = db.query("SELECT COUNT(*) AS n FROM t").get()
  db.close()
} catch (e) {
  error = e
}
const waited = Date.now() - started
check("a read that meets the writer's lock waits and succeeds", (answer as { n?: number } | undefined)?.n === 1 && error === undefined, error ? String(error) : answer)
check("it did wait for the lock", waited >= 300, waited)
await child.exited

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
