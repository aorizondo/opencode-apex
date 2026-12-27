/**
 * `/apex-memory-store status | move | back | undo` (2.4.42): the person-facing side of core/memory-move.ts.
 * `migrate` (copy only, no switch) stays in memory-import.ts as in 2.4.41.
 */

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { memoryText, type MemoryLang } from "./memory-move-text.js"
import { movingNow, readPointer, type ResolvedStore, type StoreSide } from "./memory-home.js"
import { moveMemory, readJournal, readMoveRecord, sideStats, undoMove, type MoveReport, type MovePoint } from "./memory-move.js"
import { memorySyncDirectory } from "./memory-sync-cycle.js"
import { stateDirectory } from "./server-endpoint.js"
import { personSay, phrase } from "./speaking.js"
import { EN, ES, PHRASES_ES } from "./text/memory-text.js"

const say = personSay(EN, ES)
const told = (text: string): string => phrase(PHRASES_ES, text)

export interface StoreCommandContext {
  readonly apex: StoreSide
  readonly opencode: StoreSide
  /** What the loader decided at startup (the pointer may have changed since: it is read again). */
  readonly resolved: ResolvedStore
  readonly lang?: MemoryLang
  readonly stateBase?: string
  /** OpenCode's `home_memory` flag now. */
  readonly homeMemory?: () => Promise<"on" | "off" | "unknown">
  /** Prepares OpenCode's folders before a move into them. */
  readonly prepare?: (side: StoreSide) => void
  readonly hook?: (point: MovePoint) => void
  readonly waitMs?: number
}

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** Why a move cannot start right now, or undefined. Reads the sync lease and the journal: nothing is written. */
export function moveBlocker(base: string = stateDirectory()): string | undefined {
  try {
    const lease = JSON.parse(readFileSync(join(memorySyncDirectory(base), "sync.lease"), "utf8")) as { pid?: number; ts?: number }
    if (typeof lease.pid === "number" && typeof lease.ts === "number" && Date.now() - lease.ts < 600_000 && pidAlive(lease.pid)) return `a memory sync or another move is running (process ${lease.pid})`
  } catch {
    // no lease
  }
  return undefined
}

export function activeStore(ctx: StoreCommandContext): "apex" | "opencode" {
  return readPointer(ctx.stateBase)?.store ?? ctx.resolved.store
}

const side = (ctx: StoreCommandContext, store: "apex" | "opencode"): StoreSide => (store === "apex" ? ctx.apex : ctx.opencode)

function stats(ctx: StoreCommandContext, store: "apex" | "opencode") {
  const s = sideStats(side(ctx, store))
  return { entities: s.entities, logs: s.logs, orders: s.orders, history: s.history, skills: s.skills, kb: Math.ceil(s.bytes / 1024), conflicts: s.conflicts }
}

export async function statusText(ctx: StoreCommandContext): Promise<string> {
  const t = memoryText(ctx.lang)
  const base = ctx.stateBase ?? stateDirectory()
  const pointer = readPointer(base)
  const store = pointer?.store ?? ctx.resolved.store
  const source = pointer ? "pointer" : ctx.resolved.source
  const other = store === "apex" ? "opencode" : "apex"
  const out: string[] = [t.head]
  const active = side(ctx, store)
  out.push(t.where(store, active.wikiDir, t.sourceWord(source)))
  out.push(`  ${t.side(store, stats(ctx, store), active.wikiDir)}`)
  out.push(`  ${t.side(other, stats(ctx, other), side(ctx, other).wikiDir)}`)
  const record = readMoveRecord(base)
  if (record) out.push(t.lastMove(new Date(record.at).toISOString().slice(0, 16).replace("T", " "), `${record.from.store} → ${record.to.store}`, record.conflicts.length))
  const journal = readJournal(base)
  if (journal && !movingNow(base)) out.push(t.interrupted(journal.from.store, journal.to.store))
  const mismatch = pointer && ctx.resolved.mismatch ? ctx.resolved.mismatch : pointer && ctx.resolved.source === "config" && ctx.resolved.store !== pointer.store ? { wanted: ctx.resolved.store, actual: pointer.store } : ctx.resolved.mismatch
  if (mismatch) out.push(t.mismatch(mismatch.wanted, mismatch.actual))
  const blocker = moveBlocker(base)
  if (blocker) out.push(t.blocked(told(blocker)))
  else {
    const plan = await moveMemory({ from: active, to: side(ctx, other), dryRun: true, stateBase: base })
    const c = plan.counts
    out.push(plan.counts.items === 0 && plan.problems.length === 0 ? t.none : t.plan(other, { ...c, identical: c.identical + c.contained }))
    if (plan.problems.length > 0) out.push(t.blocked(plan.problems.slice(0, 3).map(told).join("; ")))
  }
  if (store === "opencode" && (await ctx.homeMemory?.()) === "on") out.push(t.flagOn)
  out.push(t.commands)
  return out.join("\n")
}

function reportText(ctx: StoreCommandContext, report: MoveReport, target: string): string {
  const t = memoryText(ctx.lang)
  const c = report.counts
  const lines: string[] = []
  if (report.dryRun) {
    lines.push(`${t.head} ${t.dryRun(report.direction, c, Math.ceil(report.bytes / 1024))}`)
    for (const r of report.merged.slice(0, 10)) lines.push(say("moveMerge", { file: r }))
    for (const r of report.conflicts.slice(0, 10)) lines.push(say("moveConflict", { file: r.rel }))
    for (const p of report.problems.slice(0, 5)) lines.push(say("moveProblem", { text: told(p) }))
    return lines.join("\n")
  }
  if (!report.ok) {
    lines.push(`${t.head} ${t.failed(report.direction)}`)
    for (const p of report.problems.slice(0, 10)) lines.push(`  - ${told(p)}`)
    lines.push(t.untouched)
    return lines.join("\n")
  }
  if (report.alreadyThere) return `${t.head} ${t.already(target)}`
  lines.push(`${t.head} ${t.done(report.direction, c, report.ms)}`)
  if (report.conflicts.length > 0) {
    lines.push(t.conflictList(report.conflicts.length))
    for (const r of report.conflicts.slice(0, 10)) lines.push(`  - ${r.rel} → ${r.copy}`)
  }
  if (report.skillsLeft.length > 0) lines.push(t.skillsLeft(report.skillsLeft))
  const pointer = readPointer(ctx.stateBase)
  if (pointer?.retired) lines.push(t.backup(pointer.retired.wikiDir))
  lines.push(t.reload)
  return lines.join("\n")
}

/** Words after the verb: only `--dry-run` is allowed. */
const flags = (words: string[]): { dryRun: boolean } | undefined => (words.every((w) => w === "--dry-run") ? { dryRun: words.includes("--dry-run") } : undefined)

export async function runMemoryStoreCommand(ctx: StoreCommandContext, words: string[]): Promise<string | undefined> {
  const t = memoryText(ctx.lang)
  const verb = words[0] ?? "status"
  const base = ctx.stateBase ?? stateDirectory()
  const move = async (target: "apex" | "opencode", dryRun: boolean): Promise<string> => {
    const current = activeStore(ctx)
    if (current === target) return `${t.head} ${t.already(target)}`
    const blocker = dryRun ? undefined : moveBlocker(base)
    if (blocker) return `${t.head} ${t.blocked(told(blocker))}`
    if (!dryRun) ctx.prepare?.(side(ctx, target))
    const report = await moveMemory({
      from: side(ctx, current),
      to: side(ctx, target),
      dryRun,
      stateBase: base,
      ...(ctx.hook ? { hook: ctx.hook } : {}),
      ...(ctx.waitMs !== undefined ? { waitMs: ctx.waitMs } : {}),
    })
    return reportText(ctx, report, target)
  }
  if (verb === "status") return words.length === 1 || words.length === 0 ? statusText(ctx) : undefined
  if (verb === "move") {
    const target = words[1]
    const f = flags(words.slice(2))
    if ((target !== "apex" && target !== "opencode") || !f) return undefined
    return move(target, f.dryRun)
  }
  if (verb === "back") {
    const f = flags(words.slice(1))
    return f ? move(activeStore(ctx) === "apex" ? "opencode" : "apex", f.dryRun) : undefined
  }
  if (verb === "undo" && words.length === 1) {
    const record = readMoveRecord(base)
    const pointer = readPointer(base)
    if (!record || !pointer || pointer.epoch !== record.epoch) return undefined
    const blocker = moveBlocker(base)
    if (blocker) return `${t.head} ${t.blocked(told(blocker))}`
    ctx.prepare?.(record.from)
    const report = await undoMove({ stateBase: base, dryRun: false, ...(ctx.hook ? { hook: ctx.hook } : {}), ...(ctx.waitMs !== undefined ? { waitMs: ctx.waitMs } : {}) })
    if (!report) return `${t.head} ${t.undoNone}`
    if (!report.ok) return reportText(ctx, report, record.from.store)
    const removed = Object.keys(record.created).filter((p) => !existsSync(p)).length
    return `${t.head} ${t.undone(removed)}\n${t.reload}`
  }
  return undefined
}
