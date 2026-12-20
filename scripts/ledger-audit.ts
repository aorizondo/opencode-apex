#!/usr/bin/env bun
/**
 * Ledger audit (WORKBENCH §2, W4): counts the swarm attempts of a window and checks their joins. Read-only.
 *
 *   bun scripts/ledger-audit.ts [--days N]        (default 14; the window is N UTC days, today included)
 *
 * Reads `<state>/opencode/apex/swarm/ledger-*.jsonl` and the daily counters in `<state>/opencode/apex-stats.json`.
 * When the usage rollup exists (`<state>/opencode/apex/usage/rollup.sqlite`), it also runs `usageAudit`, which adds
 * the children missing from the rollup; without it those are reported as not checked.
 */

import { existsSync } from "node:fs"
import { join } from "node:path"
import { stateDirectory } from "../core/server-endpoint.js"
import { ledgerDirectory, mergeAttempts, readLedger } from "../core/metrics-ledger.js"
import { readStats } from "../core/tour-stats.js"
import { usageAudit } from "../core/usage-query.js"

const DAY = 86_400_000

const args = process.argv.slice(2)
const flag = args.indexOf("--days")
const days = flag >= 0 ? Number(args[flag + 1]) : 14
if (!Number.isInteger(days) || days <= 0) {
  console.error("usage: bun scripts/ledger-audit.ts [--days N]")
  process.exit(2)
}

const now = Date.now()
const todayKey = new Date(now).toISOString().slice(0, 10)
const since = Date.parse(`${todayKey}T00:00:00Z`) - (days - 1) * DAY
const dayKeys = Array.from({ length: days }, (_, i) => new Date(since + i * DAY).toISOString().slice(0, 10))

const dir = ledgerDirectory()
const lines = readLedger(dir)

// Attempts whose `open` is in the window, joined as the plugin joins them (mergeAttempts).
const views = mergeAttempts(lines).filter((view) => view.open.at >= since)
const ids = new Set(views.map((view) => view.attemptID))
const openLines = lines.filter((line) => line.t === "open" && line.at >= since).length
const counts = { open: new Map<string, number>(), link: new Map<string, number>() }
const childAttempts = new Map<string, Set<string>>()
for (const line of lines) {
  if (!("attemptID" in line) || !ids.has(line.attemptID)) continue
  if (line.t === "open" || line.t === "link") counts[line.t].set(line.attemptID, (counts[line.t].get(line.attemptID) ?? 0) + 1)
  if (line.t === "link") {
    const set = childAttempts.get(line.childSessionID) ?? new Set<string>()
    set.add(line.attemptID)
    childAttempts.set(line.childSessionID, set)
  }
}

const closed = views.filter((view) => view.close).length
const linked = views.filter((view) => view.child !== undefined)
const linkedChildren = new Set(linked.map((view) => view.child)).size
const noChildOpen = views.filter((view) => view.child === undefined && !view.close).length
const closedNoChild = views.filter((view) => view.child === undefined && view.close).length
const dupes = {
  openTwice: [...counts.open.values()].filter((n) => n > 1).length,
  linkTwice: [...counts.link.values()].filter((n) => n > 1).length,
  childTwice: [...childAttempts.values()].filter((set) => set.size > 1).length,
}

// The daily counter (plan.ts bumps `swarm.attempts` once per open).
const statsDays = (readStats() as { days?: Record<string, Record<string, Record<string, number>>> }).days ?? {}
const statsAttempts = dayKeys.reduce((sum, key) => sum + (statsDays[key]?.swarm?.attempts ?? 0), 0)

const rollup = join(stateDirectory(), "apex", "usage", "rollup.sqlite")
let childMissing: string = "not checked (no usage rollup yet)"
if (existsSync(rollup)) {
  const audit = usageAudit({ rollupDb: rollup, ledgerDir: dir, days, now })
  childMissing = String(audit.orphans.filter((orphan) => orphan.kind === "child-missing").length)
}

console.log(`ledger-audit · window ${days} days (UTC ${dayKeys[0]} … ${dayKeys[dayKeys.length - 1]}) · ${dir}`)
console.log(`  open lines             ${openLines}`)
console.log(`  attempts opened        ${views.length}`)
console.log(`  closed                 ${closed}`)
console.log(`  linked children        ${linkedChildren}  (${linked.length} attempts)`)
console.log(`  orphans no-child       ${noChildOpen}  (open, no child, not closed)`)
console.log(`  closed without child   ${closedNoChild}`)
console.log(`  orphans child-missing  ${childMissing}`)
console.log(`  dupes open/link/child  ${dupes.openTwice}/${dupes.linkTwice}/${dupes.childTwice}`)
console.log(`  stats swarm.attempts   ${statsAttempts}  (apex-stats.json, same days)`)
console.log(`  open lines minus stats ${openLines - statsAttempts}`)
console.log(`  opened minus closed    ${views.length - closed}  (still running, or interrupted with no close)`)
console.log("")
console.log("Why the attempt counts differ (each counts something else):")
console.log("  ledger opens   one `open` line per delegation, written before the child exists (metrics-ledger, open).")
console.log("  closed         attempts with a `close` line: the figure of `/apex-swarm stats` (metrics-stats doneList).")
console.log("                 Opens still running or interrupted without a close are left out.")
console.log("  apex_stats     the daily counter `swarm.attempts` bumped at each open (plan.ts) and written to apex-stats.json.")
console.log("                 It is buffered and flushed on a timer, and it counts only while stats recording is on (tour-stats).")
console.log("  The 109 / 110 / 101 figures were read at different moments; this run is the reference: compare the lines above.")
