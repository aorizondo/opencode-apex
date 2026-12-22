/**
 * Recording for the workbench (WORKBENCH §2, W4): the swarm `open` line carries promptHash, briefTpl and
 * catalogFP; every recall decision writes one line; the holdout arm is deterministic per root; the ledger
 * audit reconciles the counts. No text is ever written: only hashes, ids and counts.
 * Run: bun test/wb-recording.test.ts
 */

import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// State (ledgers, stats) goes to a temp dir; set before the modules load.
const TMP = mkdtempSync(join(tmpdir(), "apex-wb-recording-"))
process.env.XDG_STATE_HOME = join(TMP, "state")

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const L = await import(`${APEX}/core/metrics-ledger.ts`)
const A = await import(`${APEX}/core/metrics-attempts.ts`)
const RL = await import(`${APEX}/core/recall-ledger.ts`)
const SWARM = await import(`${APEX}/swarm.ts`)
// Recording is part of the workbench (core/workbench-gate.ts): the switch is on for this whole file, set the way
// index.ts sets it for the instance that loaded last.
A.setAttemptRecording(() => true)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name} ${detail === undefined ? "" : JSON.stringify(detail)}`)
  }
}
const HEX12 = /^[0-9a-f]{12}$/

// --- Hashes ---------------------------------------------------------------------

console.log("\n## Hashes are stable and short")
const BRIEF = "[step 4] class=bounded-edit risk=medium min=60 — record the metrics for SECRET-BRIEF-TEXT"
check("promptHash: 12 hex, same text same hash", HEX12.test(L.fingerprint12("role prompt")) && L.fingerprint12("role prompt") === L.fingerprint12("role prompt"))
check("briefTpl: the same template for briefs that differ only in numbers and rationale", L.briefTemplate(BRIEF) === L.briefTemplate("[step 9] class=bounded-edit risk=medium min=20 — other words"))
check("catalogFP: same catalog in any order, same value", SWARM.catalogFingerprint(new Map([["p/a", ["high", "low"]], ["p/b", []]])) === SWARM.catalogFingerprint(new Map([["p/b", []], ["p/a", ["low", "high"]]])) && HEX12.test(SWARM.catalogFingerprint(new Map())))
check("catalogFP: a new model changes it", SWARM.catalogFingerprint(new Map([["p/a", ["high"]]])) !== SWARM.catalogFingerprint(new Map([["p/a", ["high"]], ["p/c", []]])))

// --- Open lines ------------------------------------------------------------------

console.log("\n## The open line carries the fields, and no brief text")
const dir = join(TMP, "ledger")
const tracker = new A.AttemptTracker(dir, 4242, () => Date.UTC(2026, 11, 20, 10, 0, 0))
const OPEN_INPUT = (stepID: number, brief?: string) => ({
  rootID: "ses_root",
  stepID,
  parentSessionID: "ses_root",
  goalVersion: 1,
  role: "fixer",
  briefLen: 120,
  line: { step: stepID, taskClass: "bounded-edit" as const, risk: "medium" as const, expectedMin: 60 },
  ...(brief !== undefined ? { brief } : {}),
})

A.setRoleFingerprints(undefined)
tracker.open(OPEN_INPUT(1, BRIEF))
const bare = L.readLedger(dir).find((line: { t: string; stepID?: number }) => line.t === "open" && line.stepID === 1) as Record<string, unknown>
check("no source: no promptHash or catalogFP, briefTpl still from the brief", bare.promptHash === undefined && bare.catalogFP === undefined && bare.briefTpl === L.briefTemplate(BRIEF))

A.setRoleFingerprints((role: string) => (role === "fixer" ? { promptHash: L.fingerprint12("FIXER-PROMPT"), catalogFP: "abc123def456" } : {}))
tracker.open(OPEN_INPUT(2, BRIEF))
const open2 = L.readLedger(dir).find((line: { t: string; stepID?: number }) => line.t === "open" && line.stepID === 2) as Record<string, unknown>
check("open carries promptHash, briefTpl and catalogFP", open2.promptHash === L.fingerprint12("FIXER-PROMPT") && open2.briefTpl === L.briefTemplate(BRIEF) && open2.catalogFP === "abc123def456", open2)
check("open keeps v 1 and the existing fields", open2.v === 1 && open2.briefLen === 120 && open2.taskClass === "bounded-edit" && open2.pid === 4242)
tracker.open({ ...OPEN_INPUT(3, BRIEF), role: "oracle" })
const open3 = L.readLedger(dir).find((line: { t: string; stepID?: number }) => line.t === "open" && line.stepID === 3) as Record<string, unknown>
check("a role without a fingerprint: no promptHash, catalogFP as the source gives it", open3.promptHash === undefined && open3.catalogFP === undefined && open3.briefTpl !== undefined)
A.setRoleFingerprints(() => {
  throw new Error("boom")
})
const origErr = console.error
console.error = () => {}
tracker.open(OPEN_INPUT(4, BRIEF))
console.error = origErr
const open4 = L.readLedger(dir).find((line: { t: string; stepID?: number }) => line.t === "open" && line.stepID === 4) as Record<string, unknown>
check("a failing source does not stop the open", open4 !== undefined && open4.promptHash === undefined && open4.briefTpl !== undefined)
A.setRoleFingerprints(undefined)

const raw = readFileSync(L.ledgerFile(dir, Date.UTC(2026, 11, 20)), "utf8")
check("the ledger never holds the brief text", !raw.includes("SECRET-BRIEF-TEXT") && !raw.includes("record the metrics"), raw.slice(0, 200))


// --- Holdout arm -----------------------------------------------------------------

console.log("\n## Holdout arm: deterministic per root")
const roots = Array.from({ length: 2000 }, (_, i) => `ses_root_${i}`)
check("armOf is stable: the same root, the same arm", roots.every((root) => RL.armOf(root, 10) === RL.armOf(root, 10)))
check("holdout 0: every root delivers", roots.every((root) => RL.armOf(root, 0) === "deliver"))
check("holdout 100: every root is held out", roots.every((root) => RL.armOf(root, 100) === "holdout"))
const held = roots.filter((root) => RL.armOf(root, 10) === "holdout").length
check("holdout 10: about 10 % of roots (5 to 15 % of 2000)", held >= 100 && held <= 300, held)
check("holdout 10: a held-out root stays held out at 20 % (nested cut)", roots.every((root) => RL.armOf(root, 10) !== "holdout" || RL.armOf(root, 20) === "holdout"))
check("out-of-range values clamp", RL.armOf("ses_x", -5) === "deliver" && RL.armOf("ses_x", 500) === "holdout" && RL.armOf("ses_x", Number.NaN) === "deliver")

// --- Recall lines ----------------------------------------------------------------

console.log("\n## One recall line per decision, IDs and hashes only")
const recallDir = join(TMP, "memory")
const at = Date.UTC(2026, 11, 20, 12, 0, 0)
const line = {
  at,
  sessionID: "ses_s1",
  rootID: "ses_root",
  kind: "prompt" as const,
  arm: "deliver" as const,
  ids: ["log/2026-12.md#2026-12-18 09:30", "b:0123456789ab"],
  chars: 180,
  queryHash: RL.queryHash("SECRET-QUERY-TEXT"),
  topScore: 2.5,
  latencyMs: 3,
  ranker: "lexical" as const,
}
check("appendRecall writes", RL.appendRecall(line, recallDir) === true)
RL.appendRecall({ ...line, arm: "holdout", ids: [], chars: 0, at: Date.UTC(2027, 0, 2) }, recallDir)
const files = readdirSync(recallDir).sort()
check("one file per UTC month: recall-AAAA-MM.jsonl", JSON.stringify(files) === JSON.stringify(["recall-2026-12.jsonl", "recall-2027-01.jsonl"]), files)
const parsed = RL.readRecallLedger(recallDir)
check("the line has exactly the documented keys", JSON.stringify(Object.keys(parsed[0]).sort()) === JSON.stringify(["arm", "at", "chars", "ids", "kind", "latencyMs", "queryHash", "ranker", "rootID", "sessionID", "topScore"]), Object.keys(parsed[0]))
check("queryHash is 12 hex of the query", parsed[0].queryHash === RL.queryHash("SECRET-QUERY-TEXT") && HEX12.test(parsed[0].queryHash))
check("an empty selection is logged: ids [] and chars 0", parsed[1]?.ids.length === 0 && parsed[1].chars === 0 && parsed[1].arm === "holdout")
const all = readFileSync(join(recallDir, files[0]!), "utf8")
check("no query or entry text in the file", !all.includes("SECRET-QUERY-TEXT") && !all.includes("Learn pass"))
const broken = join(recallDir, "recall-2026-12.jsonl")
writeFileSync(broken, `${readFileSync(broken, "utf8")}{"truncated":\n`)
check("a truncated line is skipped when reading", RL.readRecallLedger(recallDir).length === 2)
const blocked = join(TMP, "file-not-dir")
writeFileSync(blocked, "x")
const origErr2 = console.error
console.error = () => {}
const failedWrite = RL.appendRecall(line, join(blocked, "memory"))
console.error = origErr2
check("a write failure is logged and returns false (never throws)", failedWrite === false)

// --- Audit script ----------------------------------------------------------------

console.log("\n## Ledger audit reconciles the counts")
const stateHome = join(TMP, "audit-state")
const env = { ...process.env, XDG_STATE_HOME: stateHome }
const ledgerDir = join(stateHome, "opencode", "apex", "swarm")
mkdirSync(ledgerDir, { recursive: true })
const now = Date.now()
const base = Date.parse(`${new Date(now).toISOString().slice(0, 10)}T10:00:00Z`)
const fixture = [
  { t: "open", v: 1, at: base, attemptID: "r:1:1", rootID: "r", stepID: 1, goalVersion: 1, attempt: 1, pid: 1, briefLen: 10 },
  { t: "link", v: 1, at: base + 1, attemptID: "r:1:1", childSessionID: "ses_c1", role: "fixer" },
  { t: "close", v: 1, at: base + 2, attemptID: "r:1:1", outcome: "delivered", blockedMin: 0 },
  { t: "open", v: 1, at: base + 3, attemptID: "r:2:1", rootID: "r", stepID: 2, goalVersion: 1, attempt: 1, pid: 1, briefLen: 10 },
  { t: "open", v: 1, at: base + 4, attemptID: "r:3:1", rootID: "r", stepID: 3, goalVersion: 1, attempt: 1, pid: 1, briefLen: 10 },
  { t: "link", v: 1, at: base + 5, attemptID: "r:3:1", childSessionID: "ses_c3", role: "oracle" },
]
for (const row of fixture) L.appendLine(ledgerDir, row)
const day = new Date(now).toISOString().slice(0, 10)
writeFileSync(join(stateHome, "opencode", "apex-stats.json"), JSON.stringify({ version: 1, days: { [day]: { swarm: { attempts: 3 } } }, gauges: {}, seen: {} }))
const out = execFileSync("bun", [join(APEX, "scripts", "ledger-audit.ts"), "--days", "14"], { env, encoding: "utf8" })
check("audit: open lines 3, attempts 3, closed 1", /open lines\s+3\b/.test(out) && /attempts opened\s+3\b/.test(out) && /closed\s+1\b/.test(out), out)
check("audit: linked children 2, orphans no-child 1", /linked children\s+2\b/.test(out) && /orphans no-child\s+1\b/.test(out), out)
check("audit: stats agree with the opens (difference 0)", /stats swarm\.attempts\s+3\b/.test(out) && /open lines minus stats\s+0\b/.test(out), out)
check("audit: no rollup yet, child-missing not checked", /child-missing\s+not checked/.test(out) && !existsSync(join(stateHome, "opencode", "apex", "usage", "rollup.sqlite")))
check("audit: explains the three counts", out.includes("Why the attempt counts differ") && out.includes("apex_stats"))

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
