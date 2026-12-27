/**
 * Memory move at scale (2.4.42): thousands of entries, time measured. The phase that holds the writers' lock must stay far
 * below the 10 s after which a lock is taken for stale.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const root = mkdtempSync(join(tmpdir(), "apex-scale-"))
process.env.XDG_STATE_HOME = join(root, "state")
process.env.XDG_DATA_HOME = join(root, "data")
process.env.XDG_CONFIG_HOME = join(root, "config")
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const F = await import(`${APEX}/test/helpers/memory-fixture.ts`)
const M = await import(`${APEX}/core/memory-move.ts`)
const R = await import(`${APEX}/core/wiki-recall.ts`)

let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ""}`)
  else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}
const N = Number(process.env.APEX_SCALE_ENTRIES ?? 5000)
const s = F.sides(root)
let t = Date.now()
F.seed(s.apex, N)
const files = Object.keys(F.tree(s.apex.wikiDir)).length
console.log(`\n## ${N} entities, ${files} files (fixture built in ${Date.now() - t} ms)`)

t = Date.now()
const dry = await M.moveMemory({ from: s.apex, to: s.opencode, dryRun: true })
const dryMs = Date.now() - t
check("dry run", dry.ok && dry.counts.copied === dry.counts.items, `${dryMs} ms, ${(dry.bytes / 1024).toFixed(0)} KB`)

let lockedAt = 0
let flippedAt = 0
t = Date.now()
const out = await M.moveMemory({ from: s.apex, to: s.opencode, dryRun: false, hook: (p: string) => { if (p === "locked") lockedAt = Date.now(); if (p === "flipped") flippedAt = Date.now() } })
const moveMs = Date.now() - t
const lockedMs = flippedAt - lockedAt
check("move apex → opencode", out.ok && out.counts.failed === 0, `${moveMs} ms in total, ${lockedMs} ms with the writers' lock held`)
check("the locked phase is far below the 10 s stale limit", lockedMs < 5000, `${lockedMs} ms`)
check("tree equal", JSON.stringify(Object.entries(F.tree(s.opencode.wikiDir)).sort()) === JSON.stringify(Object.entries(F.tree(s.apex.wikiDir)).sort()))

const queries = ["widget7 fact", "gadget3 second", "green tea Lisbon", "port 9090 deploy", "rotate keys"]
const now = F.BASE_TIME + 400 * 86_400_000
t = Date.now()
const a = queries.map((q) => JSON.stringify(R.searchRecall(s.apex.wikiDir, q, { now, limit: 5 }).map((e: { entry: { path: string }; score: number }) => [e.entry.path, Math.round(e.score * 1e6)])))
const recallMs = Date.now() - t
t = Date.now()
const b = queries.map((q) => JSON.stringify(R.searchRecall(s.opencode.wikiDir, q, { now, limit: 5 }).map((e: { entry: { path: string }; score: number }) => [e.entry.path, Math.round(e.score * 1e6)])))
const recall2Ms = Date.now() - t
check("recall identical on a big memory", JSON.stringify(a) === JSON.stringify(b) && a.every((r) => r !== "[]"), `index+5 queries: apex ${recallMs} ms, opencode ${recall2Ms} ms`)

t = Date.now()
const back = await M.moveMemory({ from: s.opencode, to: s.apex, dryRun: false })
check("move back", back.ok && back.counts.copied === 0 && back.counts.conflicts === 0, `${Date.now() - t} ms`)
t = Date.now()
const again = await M.moveMemory({ from: s.apex, to: s.opencode, dryRun: false })
// Only the learned skills are copied again: going back takes their copies out of OpenCode's folder.
check("and forth again (all identical but the skills: the cost of the check alone)", again.ok && again.counts.copied === Object.keys(F.tree(s.apex.skillsDir)).length, `${Date.now() - t} ms`)
t = Date.now()
const stats = M.sideStats(s.opencode)
check("status numbers", stats.entities >= N, `${Date.now() - t} ms: ${stats.entities} entities, ${stats.logs} logs, ${(stats.bytes / 1024 / 1024).toFixed(1)} MB`)
rmSync(root, { recursive: true, force: true })
if (failed) process.exit(1)
console.log("\nall passed")
