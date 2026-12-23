/**
 * `usage.failures` core (WORKBENCH W8): clusters by instruction hash, agent and tool; policy kept apart; rates
 * before and after a prompt change; messages cut to 60 chars with digits masked and secrets redacted.
 * Fixture OpenCode DB built here in a temp folder; the real DB is never opened by this file.
 * Run: bun test/wb-usage-failures.test.ts
 */

import { Database } from "bun:sqlite"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const F = (await import(`${APEX}/core/usage-failures.ts`)) as typeof import("../core/usage-failures")
const Q = (await import(`${APEX}/core/usage-query.ts`)) as typeof import("../core/usage-query")

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.error(`  ✗ ${name}`, detail ?? "")
  }
}

const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 20, 12)
const root = mkdtempSync(join(tmpdir(), "wb-usage-failures-"))
const sourcePath = join(root, "opencode.db")

// --- Fixture --------------------------------------------------------------------------

const src = new Database(sourcePath)
src.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, agent TEXT, time_created INTEGER NOT NULL)")
src.run("CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal))")
src.run("CREATE TABLE instruction_state (session_id TEXT PRIMARY KEY, epoch_start INTEGER NOT NULL, through_seq INTEGER NOT NULL, initial_values TEXT NOT NULL, current_values TEXT NOT NULL)")

const PROMPT_A = { "core/agent": "h1", "core/codemode": "h2" }
const PROMPT_B = { "core/agent": "h3", "core/codemode": "h2" }

const insSession = src.prepare("INSERT INTO session_v2 (id, agent, time_created) VALUES (?, ?, ?)")
const insState = src.prepare("INSERT INTO instruction_state (session_id, epoch_start, through_seq, initial_values, current_values) VALUES (?, 0, 0, ?, ?)")
const insPart = src.prepare("INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, 'tool', ?, ?, ?, ?)")

let ordinal = 0
function session(id: string, agent: string, created: number, values: Record<string, string> | null) {
  insSession.run(id, agent, created)
  if (values) insState.run(id, JSON.stringify(values), JSON.stringify(values))
}
function call(id: string, at: number, name: string, error?: { type: string; message: string }) {
  ordinal++
  const state = error ? { status: "error", error } : { status: "completed" }
  insPart.run(`m${ordinal}`, id, ordinal, `c${ordinal}`, at, at, JSON.stringify({ name, state }))
}
const OK = (id: string, at: number, n: number, name = "read") => {
  for (let i = 0; i < n; i++) call(id, at + i, name)
}
const MISUSE = (id: string, at: number) =>
  call(id, at, "edit", { type: "tool.execution", message: "Could not find oldString in /home/a/src/file.ts" })
const POLICY = (id: string, at: number, n: number) => {
  for (let i = 0; i < n; i++) call(id, at + i, "shell", { type: "permission.rejected", message: "⛔ apex.guard: explore no ejecuta comandos: usa glob" })
}

// Prompt A (before the change): three sessions, 2 misuse + 3 ok each. Rate 6/15 = 0.4.
for (const [i, daysAgo] of [10, 9, 8].entries()) {
  const id = `ses_a${i}`
  session(id, "build", NOW - daysAgo * DAY, PROMPT_A)
  MISUSE(id, NOW - daysAgo * DAY + 1000)
  MISUSE(id, NOW - daysAgo * DAY + 2000)
  OK(id, NOW - daysAgo * DAY + 3000, 3)
}
// Prompt B (after the change): b1 = 1 misuse + 3 ok + 3 policy; b2 = 1 env (secret + digits + long) + 4 ok.
// Rate 2/12 = 0.167. Policy is 3 calls and must not count in the rate.
session("ses_b1", "build", NOW - 3 * DAY, PROMPT_B)
MISUSE("ses_b1", NOW - 3 * DAY + 1000)
OK("ses_b1", NOW - 3 * DAY + 2000, 3)
POLICY("ses_b1", NOW - 3 * DAY + 3000, 3)
session("ses_b2", "build", NOW - 2 * DAY, PROMPT_B)
call("ses_b2", NOW - 2 * DAY + 1000, "read", {
  type: "tool.execution",
  message: "Search path does not exist: /home/a/token=abc123 and then a much longer tail of text that goes well beyond sixty characters ZZZ",
})
OK("ses_b2", NOW - 2 * DAY + 2000, 4)
// A session with no instruction row and a different agent: its own hash "(none)".
session("ses_x", "explore", NOW - 1 * DAY, null)
OK("ses_x", NOW - DAY + 1000, 2)
src.close()

const base = { sourceDb: sourcePath, now: NOW }

// --- 1. Pure helpers -------------------------------------------------------------------

console.log("helpers")
const long = "x".repeat(100) + " 123 token=secret99"
check("msg60: cut to 60 chars", F.msg60(long).length === 60)
check("msg60: digits masked", !/\d/.test(F.msg60("code 4242 at line 7")) && F.msg60("code 4242 at line 7").includes("####"))
check("msg60: secret pairs redacted", F.msg60("token=abc123 rest").startsWith("token=<redacted>"))
check("msg60: non-string is empty", F.msg60(undefined) === "")
// Tokens in failure samples (they reach every client and the model): masked before the cut.
const SAMPLES: [string, string, string][] = [
  ["Bearer header", "request failed authorization: Bearer abcdefghijklmnopqrstuvwxyzABCDEF", "abcdefghijklmnop"],
  ["sk- key", "bad key sk-abcdefghijklmnopqrstuvwxyzABCDEF used", "abcdefghijklmnop"],
  ["ghp_ token", "push refused ghp_abcdefghijklmnopqrstuvwxyzABCDEFGHIJ", "abcdefghijklmnop"],
  ["JWT", "token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhYmMifQ.signaturepartxyz", "eyJhbGciOiJIUzI1NiJ9"],
  ["URL password", "Unable to fetch https://user:hunter2pw@example.com/docs", "hunter2pw"],
  ["password= pair", "login failed password=hunter2x rest", "hunter2x"],
]
for (const [name, raw, secret] of SAMPLES) {
  const out = F.msg60(raw)
  check(`msg60: ${name} masked`, !out.includes(secret) && out.includes("<redacted>"), out)
}
check("msg60: URL keeps user and host", F.msg60("Unable to fetch https://user:hunter2pw@example.com/docs").includes("user:<redacted>@example.com"))
// The bare word "key" with a space is not a secret pair; api_key also counts with a space.
check("msg60: bare \"Missing key foo\" unchanged", F.msg60("Missing key foo") === "Missing key foo", F.msg60("Missing key foo"))
check("msg60: \"api key foo\" value masked", F.msg60("api key hunter2 rest") === "api key=<redacted> rest", F.msg60("api key hunter2 rest"))
// Pairs of the forms the first pass missed (the value must not survive; the keyword stays).
const PAIRS: [string, string, string][] = [
  ["access_token=", "refresh failed access_token=zz9abc1 end", "zz9abc1"],
  ["refresh_token=", "refresh_token=yy8def2 end", "yy8def2"],
  ["client_secret=", "oauth client_secret=cs7ghi3 end", "cs7ghi3"],
  ["api_key=", "api_key=ak6jkl4 end", "ak6jkl4"],
  ["apikey=", "apikey=ak5mno5 end", "ak5mno5"],
  ["secret=", "secret=sc4pqr6 end", "sc4pqr6"],
  ["Authorization: Bearer", "Authorization: Bearer ab1cd2ef3gh end", "ab1cd2ef3gh"],
  ["JSON password double quotes", '{"password": "pw9st u"}', "pw9st"],
  ["JSON token double quotes", '{"token": "tk8uvw1"}', "tk8uvw1"],
  ["JSON secret single quotes", "{'secret': 'sx7yza2'}", "sx7yza2"],
  ["upper-case keyword", "PASSWORD=UP6bcd3 end", "UP6bcd3"],
  ["mixed-case JSON key", '{"Token":"MX5efg4"}', "MX5efg4"],
  // camelCase keys and the extra keywords (oracle 171, S2).
  ["accessToken=", "refresh failed accessToken=ca1abc end", "ca1abc"],
  ["JSON refreshToken", '{"refreshToken":"rt2def"}', "rt2def"],
  ["clientSecret:", "oauth clientSecret: cs3ghi end", "cs3ghi"],
  ["privateKey=", "load privateKey=pk4jkl end", "pk4jkl"],
  ["sessionToken:", "sessionToken: st5mno end", "st5mno"],
  ["pwd=", "db pwd=pw6pqr end", "pw6pqr"],
  ["pass=", "ftp pass=ps7stu end", "ps7stu"],
  ["cookie=", "cookie=ck8vwx end", "ck8vwx"],
  ["credentials:", "credentials: cr9yza end", "cr9yza"],
  ["JSON value with escaped quote", '{"password": "a\\"b9cde"}', 'b9cde'],
]
for (const [name, raw, secret] of PAIRS) {
  const out = F.msg60(raw)
  check(`msg60: ${name} value masked`, !out.includes(secret) && out.includes("<redacted>"), out)
}
check("msg60: JSON key kept, value replaced", F.msg60('{"password": "pw9st"}').startsWith('{"password=<redacted>') || F.msg60('{"password": "pw9st"}').includes("password=<redacted>"), F.msg60('{"password": "pw9st"}'))
check("msg60: \"Missing token\" with no separator unchanged", F.msg60("Missing token foo") === "Missing token foo", F.msg60("Missing token foo"))
check("msg60: monkey=ape is not a key pair", F.msg60("monkey=ape") === "monkey=ape", F.msg60("monkey=ape"))
check("msg60: every cookie of a Cookie header masked", !/AAA|BBB/.test(F.msg60("Cookie: sid=AAA; csrf=BBB")), F.msg60("Cookie: sid=AAA; csrf=BBB"))
for (const plain of ["keyboard=us", "passage of time", "bypass=on", "turnkey=yes"]) {
  check(`msg60: "${plain}" unchanged`, F.msg60(plain) === plain, F.msg60(plain))
}
check("loadSessions is bounded like the usage worker (oracle 171, S4)", F.SESSIONS_CAP === 5000)
const h1 = F.instructionHash(PROMPT_A)
check("instructionHash: stable and key-order independent", h1 === F.instructionHash({ "core/codemode": "h2", "core/agent": "h1" }))
check("instructionHash: changes with a blob", h1 !== F.instructionHash(PROMPT_B))

// --- 2. by instruction: prompt change, rates, policy apart -------------------------------

console.log("by instruction")
const byInstr = F.usageFailures({ ...base, days: 14, by: "instruction" })
const hashA = F.instructionHash(PROMPT_A)
const hashB = F.instructionHash(PROMPT_B)
const clusterB = byInstr.clusters.find((c) => c.key === hashB && c.cls === "tool-misuse")
check("prompt change: cluster for the new hash exists", clusterB !== undefined, byInstr.clusters)
check("prompt change: rateBefore > rateAfter", (clusterB?.instruction?.rateBefore ?? -1) > (clusterB?.instruction?.rateAfter ?? 1), clusterB)
check("prompt change: rateBefore is the old hash's rate (6/15)", Math.abs((clusterB?.instruction?.rateBefore ?? -1) - 0.4) < 1e-9, clusterB?.instruction)
check("prompt change: rateAfter is the new hash's rate (2/12)", Math.abs((clusterB?.instruction?.rateAfter ?? -1) - 2 / 12) < 1e-9, clusterB?.instruction)
check("prompt change: changed key names the instruction", clusterB?.instruction?.key === "core/agent", clusterB?.instruction)
check("prompt change: changedAt is the first session with the hash", clusterB?.instruction?.changedAt === NOW - 3 * DAY, clusterB?.instruction)
const clusterA = byInstr.clusters.find((c) => c.key === hashA && c.cls === "tool-misuse")
check("first hash: no predecessor, rateBefore null", clusterA?.instruction?.rateBefore === null && clusterA?.instruction?.key === "(initial)", clusterA?.instruction)
check("policy: its own class, never merged with misuse", byInstr.clusters.some((c) => c.cls === "policy" && c.n === 3) && !byInstr.clusters.some((c) => c.cls === "policy" && c.key !== hashB))
check("policy: counted apart, not in failures", byInstr.policy === 3 && byInstr.failures === 8, { policy: byInstr.policy, failures: byInstr.failures })
check("no ok cluster", byInstr.clusters.every((c) => c.cls !== ("ok" as never)))
check("calls: all finished tool calls (15 A + 7 b1 + 5 b2 + 2 ses_x)", byInstr.calls === 29, byInstr.calls)
check("sessions without instruction row: hash (none), no instruction ref", byInstr.clusters.every((c) => c.key !== "(none)" || c.instruction === undefined))

// --- 3. Messages: 60 chars, masked, redacted ------------------------------------------

console.log("messages")
const env = byInstr.clusters.find((c) => c.cls === "env")
check("env cluster exists", env !== undefined, byInstr.clusters)
check("sample msg60 is at most 60 chars", (env?.sample.msg60.length ?? 99) <= 60, env?.sample)
check("sample msg60 has no digits", env !== undefined && !/\d/.test(env.sample.msg60), env?.sample)
check("sample msg60 redacts the secret", env?.sample.msg60.includes("token=<redacted>") === true, env?.sample)
check("sample msg60 drops the tail past 60 chars", env?.sample.msg60.includes("ZZZ") === false, env?.sample)

// --- 4. by agent and by tool ------------------------------------------------------------

console.log("by agent / by tool")
const byAgent = F.usageFailures({ ...base, days: 14, by: "agent" })
const buildMisuse = byAgent.clusters.find((c) => c.key === "build" && c.cls === "tool-misuse")
check("agent: build tool-misuse n=7", buildMisuse?.n === 7, byAgent.clusters)
check("agent: agents and tools listed", buildMisuse?.agents.join() === "build" && buildMisuse?.tools.join() === "edit", buildMisuse)
check("agent: explore has no failure cluster", !byAgent.clusters.some((c) => c.key === "explore"))
check("agent: no instruction ref outside by instruction", byAgent.clusters.every((c) => c.instruction === undefined))

const byTool = F.usageFailures({ ...base, days: 14, by: "tool" })
check("tool: edit tool-misuse n=7", byTool.clusters.some((c) => c.key === "edit" && c.cls === "tool-misuse" && c.n === 7), byTool.clusters)
check("tool: shell policy kept as its own cluster", byTool.clusters.some((c) => c.key === "shell" && c.cls === "policy" && c.n === 3))
check("tool: clusters sorted by n desc", byTool.clusters.every((c, i, all) => i === 0 || all[i - 1]!.n >= c.n))

// --- 5. Window and validation -----------------------------------------------------------

console.log("window and validation")
const tiny = F.usageFailures({ ...base, days: 1, by: "tool" })
check("window: one day keeps only recent calls (ses_x)", tiny.calls === 2 && tiny.from === NOW - DAY, tiny)
for (const [name, input] of [
  ["days 0", { days: 0, by: "tool" }],
  ["days 1.5", { days: 1.5, by: "tool" }],
  ["by unknown", { days: 14, by: "model" }],
] as const) {
  let code = "none"
  try {
    F.usageFailures({ ...base, ...(input as object) } as never)
  } catch (error) {
    code = (error as { code?: string }).code ?? "other"
  }
  check(`validation: ${name} → bad-input`, code === "bad-input", code)
}
check("UsageError reused from usage-query", new Q.UsageError("bad-input", "x").code === "bad-input")

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
