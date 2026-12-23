/**
 * The usage store opens the OpenCode database the SERVER names (2.4.3), never the one in a request body: a path
 * from the body let any local client of the control port point the daemon at an arbitrary SQLite file.
 * Run: bun test/usage-server-dbpath.test.ts
 */
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

const root = mkdtempSync(join(tmpdir(), "usage-dbpath-"))
// The rollup goes under <state>/apex/usage: keep it out of the real state directory.
process.env.XDG_STATE_HOME = join(root, "state")

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const S = (await import(`${APEX}/daemon/usage.ts`)) as typeof import("../daemon/usage")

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

const NOW = Date.now()
const MODEL = { id: "m", providerID: "p" }
function makeSource(path: string, steps: number): string {
  mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path)
  db.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT, agent TEXT, model TEXT, time_created INTEGER NOT NULL);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal));
  `)
  db.prepare("INSERT INTO session_v2 (id, project_id, parent_id, directory, agent, model, time_created) VALUES (?, ?, ?, ?, ?, ?, ?)").run("s1", "P", null, "/w", "fixer", JSON.stringify(MODEL), NOW - 86_400_000)
  const message = db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
  for (let i = 0; i < steps; i++) {
    const created = NOW - 3_600_000 + i * 1000
    message.run(`m${i}`, "s1", "assistant", i, created, created, JSON.stringify({ agent: "fixer", model: MODEL, time: { created, completed: created + 500 }, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 }))
  }
  db.close()
  return path
}

const serverDb = makeSource(join(root, "server", "opencode.db"), 12)
const bodyDb = makeSource(join(root, "body", "opencode.db"), 30)

console.log("[the server decides the database]")
{
  process.env.APEX_USAGE_DB = serverDb
  const store = S.createUsageStore({ tickMs: 0 })
  const answer = await store.route("POST", "/workbench/usage/summary", { days: 14, config: { dbPath: bodyDb, rollupMinutes: 10 } })
  const steps = (answer?.body as { totals?: { steps?: number } })?.totals?.steps
  check("a dbPath in the body is ignored: the server's database answers (12 steps, not 30)", answer?.status === 200 && steps === 12, answer)
  const bad = await store.route("POST", "/workbench/usage/summary", { days: 14, config: { dbPath: 5 } })
  check("a dbPath that is not a string is still a 400", bad?.status === 400, bad)
  store.stop()
  delete process.env.APEX_USAGE_DB
}

console.log("[where the server reads it from]")
{
  const home = join(root, "home")
  const configDir = join(root, "cfg")
  mkdirSync(join(configDir, "opencode"), { recursive: true })
  mkdirSync(home, { recursive: true })
  const env = { XDG_CONFIG_HOME: configDir }
  check("nothing set: auto", (await S.serverDbPath(env, home)) === "auto")
  writeFileSync(join(configDir, "opencode", "opencode-apex.jsonc"), JSON.stringify({ usage: { dbPath: "/srv/global.db" } }))
  check("the global apex config", (await S.serverDbPath(env, home)) === "/srv/global.db")
  check("APEX_USAGE_DB wins", (await S.serverDbPath({ ...env, APEX_USAGE_DB: "/srv/env.db" }, home)) === "/srv/env.db")
  // A project file under the home directory is not a trusted source for this key.
  mkdirSync(join(home, ".opencode"), { recursive: true })
  writeFileSync(join(home, ".opencode", "opencode-apex.jsonc"), JSON.stringify({ usage: { dbPath: "/tmp/evil.db" } }))
  check("a project-level usage.dbPath is not taken", (await S.serverDbPath(env, home)) === "/srv/global.db")
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
