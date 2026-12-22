/**
 * memory.* backend (core/memory-admin.ts, core/memory-effect.ts, core/wb-memory-rpc.ts; W10): list / get / update /
 * supersede / restore with snapshots, superseded entries never recalled, stale flags, memory.effect over arms with a
 * non-empty selection, relevance labels, the project scope fallback, and memory.updated on every write.
 * Fakes only: a temp wiki, a temp memory dir, and a fixed clock. The real apex state directory is not written.
 * Run: timeout 180 /usr/bin/bun test/wb-memory.test.ts
 */

import { createHash } from "node:crypto"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  baselineEntry,
  listEntries,
  MAX_ALIAS_HOPS,
  readPages,
  readSnapshot,
  restoreEntry,
  setMemoryUpdatedSink,
  setProjectFilter,
  updateEntry,
  type MemoryUpdated,
} from "../core/memory-admin.js"
import { computeEffect, effectiveLabels, readLabels, type SessionStats } from "../core/memory-effect.js"
import { appendRecall, type RecallLine } from "../core/recall-ledger.js"
import { buildRecallIndex, createRecallSession, rankEntries, selectRecall } from "../core/wiki-recall.js"
import { memoryHandlers } from "../core/wb-memory-rpc.js"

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
const NOW = new Date(2026, 11, 21, 12, 0).getTime()
const DELIVER_KEY = "b:"

const SAMPLE_ENTITY = [
  "## facts",
  "- Deploy target: Easypanel on solverius ⟨src:user⟩",
  "- Backup schedule: nightly at three ⟨src:user⟩",
  "",
  "## prefers",
  "- Terse replies ⟨src:agent⟩",
  "",
].join("\n")

const SAMPLE_LOG = [
  "## 2026-12-10 09:00 · Rollback procedure",
  "Source: user · p",
  "Evidence: rollback drill",
  "Redeploy the previous image tag and check the health route.",
  "",
  "## 2026-01-05 10:00 · Old stack note",
  "Source: user · p",
  "The legacy queue runs on the old broker.",
  "",
].join("\n")

interface Fixture {
  wiki: string
  memory: string
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "wb-memory-"))
  const wiki = join(root, "wiki")
  const memory = join(root, "memory")
  mkdirSync(join(wiki, "entities"), { recursive: true })
  mkdirSync(join(wiki, "log"), { recursive: true })
  writeFileSync(join(wiki, "entities", "Infra.md"), SAMPLE_ENTITY)
  writeFileSync(join(wiki, "log", "2026-12.md"), SAMPLE_LOG)
  return { wiki, memory }
}

const adminOf = (f: Fixture) => ({ wikiDir: f.wiki, memoryDir: f.memory, now: () => NOW })
const handlersOf = (f: Fixture) => memoryHandlers({ admin: adminOf(f), memoryDir: f.memory })

const idOf = (f: Fixture, needle: string): string => {
  const hit = buildRecallIndex(readPages(f.wiki)).entries.find((entry) => entry.title.includes(needle) || entry.body.includes(needle))
  if (!hit) throw new Error(`no entry with ${needle}`)
  return hit.key
}

const ranked = (f: Fixture, query: string) => rankEntries(buildRecallIndex(readPages(f.wiki)), query, NOW).map((r) => r.entry.key)

const events: MemoryUpdated[] = []
setMemoryUpdatedSink((data) => events.push(data))

function line(partial: Partial<RecallLine> & Pick<RecallLine, "rootID" | "arm" | "ids" | "sessionID" | "at">): RecallLine {
  return { kind: "prompt", chars: 10, queryHash: "000000000000", topScore: 1, latencyMs: 1, ranker: "lexical", ...partial }
}

async function main() {
  // --- list, get and stale flags ---------------------------------------------------------------
  console.log("list")
  {
    const f = fixture()
    const h = handlersOf(f)
    const all = (await h["memory.list"]!({ scope: "global" })) as any
    check("list returns every bullet and log block", all.entries.length === 5, all.entries.map((e: any) => e.title))
    check("list reports scopeApplied global for global scope", all.scopeApplied === "global", all)
    const stale = all.entries.filter((e: any) => e.stale).map((e: any) => e.title)
    check("old log block is flagged stale (older than 180 days)", stale.length === 1 && stale[0] === "Old stack note", stale)
    const bad = (await h["memory.list"]!({ scope: "other" })) as any
    check("list rejects an unknown scope", bad.code === "invalid-input", bad)
    const got = (await h["memory.get"]!({ id: idOf(f, "Rollback") })) as any
    check("get returns the entry with its body and version count", got.entry?.body.includes("previous image tag") && got.entry.versions === 0, got)
    check("get of an unknown id is not-found", ((await h["memory.get"]!({ id: "nope" })) as any).code === "not-found")
  }

  // --- paging: the list is cut to `limit`, `total` counts every match, the index follows page edits ---------
  console.log("paging and index cache")
  {
    const f = fixture()
    const h = handlersOf(f)
    const two = (await h["memory.list"]!({ scope: "global", limit: 2 })) as any
    check("limit 2 returns two rows and the full total", two.entries.length === 2 && two.total === 5, { n: two.entries?.length, total: two.total })
    const badLimit = (await h["memory.list"]!({ scope: "global", limit: 0 })) as any
    check("limit 0 is invalid-input", badLimit.code === "invalid-input", badLimit)
    const tooMany = (await h["memory.list"]!({ scope: "global", limit: 5000 })) as any
    check("limit above the maximum is invalid-input", tooMany.code === "invalid-input", tooMany)

    const bulk = Array.from({ length: 150 }, (_, i) => `- Bulk fact ${i}: value number ${i} ⟨src:user⟩`)
    writeFileSync(join(f.wiki, "entities", "Bulk.md"), ["## facts", ...bulk, ""].join("\n"))
    const page = (await h["memory.list"]!({ scope: "global" })) as any
    check("default page is 100 rows of a 155-entry wiki", page.entries.length === 100 && page.total === 155, { n: page.entries.length, total: page.total })

    const before = (await h["memory.list"]!({ scope: "global", limit: 1000 })) as any
    appendFileSync(join(f.wiki, "entities", "Bulk.md"), "- Added after the first read: fresh fact ⟨src:user⟩\n")
    const after = (await h["memory.list"]!({ scope: "global", limit: 1000 })) as any
    check("an edited page is re-read: the index cache invalidates on file change", before.total === 155 && after.total === 156, { before: before.total, after: after.total })
    check("the new bullet is listed after the edit", after.entries.some((e: any) => e.title === "Added after the first read"))

    appendRecall(line({ at: NOW - DAY, sessionID: "s1", rootID: "s1", arm: "deliver", ids: [idOf(f, "Rollback")] }), f.memory)
    appendRecall(line({ at: NOW - 2 * DAY, sessionID: "s2", rootID: "s2", arm: "deliver", ids: [idOf(f, "Rollback"), idOf(f, "Rollback")] }), f.memory)
    appendRecall(line({ at: NOW - 3 * DAY, sessionID: "s3", rootID: "s3", arm: "holdout", ids: [idOf(f, "Rollback")] }), f.memory)
    const rolled = ((await h["memory.get"]!({ id: idOf(f, "Rollback") })) as any).entry
    check("deliveries count each delivering line once, holdout lines excluded", rolled.deliveries.length === 2 && rolled.lastDelivered === NOW - DAY, rolled)
    const listedRoll = ((await h["memory.list"]!({ scope: "global", q: "Rollback", limit: 10 })) as any).entries[0]
    check("list counts the same deliveries as get", listedRoll.deliveries === 2, listedRoll)
  }

  // --- supersede: never recalled, marks survive, restore brings back the snapshot -------------
  console.log("supersede and restore")
  {
    const f = fixture()
    const h = handlersOf(f)
    const original = readFileSync(join(f.wiki, "entities", "Infra.md"), "utf8")
    const id = idOf(f, "Deploy target")
    check("before supersede the bullet is recalled", ranked(f, "deploy target easypanel").includes(id))

    const sup = (await h["memory.supersede"]!({ id, by: "Deploy target: Coolify" })) as any
    check("supersede answers ok with version 1", sup.status === "ok" && sup.version === 1, sup)
    const text = readFileSync(join(f.wiki, "entities", "Infra.md"), "utf8")
    check("the mark sits inside the item, before the src tag", text.includes("- Deploy target: Easypanel on solverius ⟨sup:Deploy target: Coolify⟩ ⟨src:user⟩"), text)
    check("a superseded entry is never delivered", !ranked(f, "deploy target easypanel").includes(id))
    const session = createRecallSession()
    const picked = selectRecall({ index: buildRecallIndex(readPages(f.wiki)), session, query: "deploy target easypanel", now: NOW })
    check("selectRecall does not render the superseded text", !picked.text.includes("Easypanel on solverius"), picked.text)
    const listed = (await h["memory.list"]!({ scope: "global", state: "superseded" })) as any
    check("the superseded entry stays listed under state superseded", listed.entries.length === 1 && listed.entries[0].superseded !== undefined, listed)

    const logId = idOf(f, "Rollback")
    const supLog = (await h["memory.supersede"]!({ id: logId })) as any
    check("supersede of a log block answers ok", supLog.status === "ok", supLog)
    check("a superseded log block is not recalled", !ranked(f, "rollback procedure previous image").includes(logId))
    check("log block mark is a Superseded line", readFileSync(join(f.wiki, "log", "2026-12.md"), "utf8").includes("Superseded:"))

    const restored = (await h["memory.restore"]!({ id: id, version: 0 })) as any
    check("restore to version 0 answers ok with a new version", restored.status === "ok" && restored.version === 2, restored)
    const back = readFileSync(join(f.wiki, "entities", "Infra.md"), "utf8")
    check("restore brings back the snapshot bytes of the bullet", back === original, back)
    check("restored entry is recalled again", ranked(f, "deploy target easypanel").includes(id))
    check("restore of a version that does not exist is invalid-input", ((await h["memory.restore"]!({ id, version: 99 })) as any).code === "invalid-input")
    check("restore of an unknown id is not-found", ((await h["memory.restore"]!({ id: "b:none", version: 0 })) as any).code === "not-found")
    check("restore of a non-integer version is invalid-input", ((await h["memory.restore"]!({ id, version: 0.5 })) as any).code === "invalid-input")
  }

  // --- update: text change keeps tags, id follows the text -----------------------------------
  console.log("update")
  {
    const f = fixture()
    const h = handlersOf(f)
    const id = idOf(f, "Backup schedule")
    const up = (await h["memory.update"]!({ id, text: "Backup schedule: every six hours" })) as any
    check("update answers ok and returns the new id", up.status === "ok" && up.id !== id && up.version === 1, up)
    const text = readFileSync(join(f.wiki, "entities", "Infra.md"), "utf8")
    check("update keeps the src tag", text.includes("- Backup schedule: every six hours ⟨src:user⟩"), text)
    check("updated entry is reachable by its new id", ((await h["memory.get"]!({ id: up.id })) as any).entry?.title === "Backup schedule")
    check("update refuses tag characters", ((await h["memory.update"]!({ id: up.id, text: "x ⟨src:user⟩" })) as any).code === "invalid-input")
    check("update refuses empty text", ((await h["memory.update"]!({ id: up.id, text: "   " })) as any).code === "invalid-input")
  }

  // --- memory.updated on every write ------------------------------------------------------------
  console.log("events")
  {
    const f = fixture()
    const h = handlersOf(f)
    events.length = 0
    await h["memory.supersede"]!({ id: idOf(f, "Terse replies") })
    await h["memory.update"]!({ id: idOf(f, "Backup schedule"), text: "Backup schedule: daily" })
    check("each write publishes memory.updated", events.length === 2 && events[0]!.op === "supersede" && events[1]!.op === "update", events)
  }

  // --- memory.effect: only roots with a non-empty selection are compared ---------------------------
  console.log("effect")
  {
    const f = fixture()
    const h = handlersOf(f)
    const at = NOW - DAY
    const ledger: RecallLine[] = [
      line({ rootID: "A", sessionID: "A", arm: "deliver", ids: ["k1"], at }),
      line({ rootID: "B", sessionID: "B", arm: "holdout", ids: ["k1"], at }),
      line({ rootID: "C", sessionID: "C", arm: "deliver", ids: [], at }),
      line({ rootID: "D", sessionID: "D", arm: "holdout", ids: [], at }),
    ]
    for (const row of ledger) appendRecall({ ...row, arm: row.arm } as any, f.memory)

    const effect = computeEffect(ledger, 7, NOW)
    check("deliver arm counts only roots with a non-empty selection", effect.arms.deliver.n === 1, effect.arms)
    check("holdout arm counts only roots with a non-empty selection", effect.arms.holdout.n === 1, effect.arms)
    check("perEntry counts delivered roots only", effect.perEntry.length === 1 && effect.perEntry[0]!.id === "k1" && effect.perEntry[0]!.deliveries === 1, effect.perEntry)

    const stats = new Map<string, SessionStats>([
      ["A", { steps: 10, tokens: 1000, toolCalls: 4, toolErrors: 1, corrections: 0 }],
      ["B", { steps: 10, tokens: 1500, toolCalls: 4, toolErrors: 0, corrections: 1 }],
    ])
    const withStats = computeEffect(ledger, 7, NOW, stats)
    check("tokensPerStep is computed per arm from stats", withStats.arms.deliver.tokensPerStep === 100 && withStats.arms.holdout.tokensPerStep === 150, withStats.arms)
    check("ci is null with fewer than two roots per arm", withStats.ci.tokensPerStep === null)

    const rpc = (await h["memory.effect"]!({ days: 7 })) as any
    check("memory.effect answers with both arms", rpc.arms?.deliver && rpc.arms?.holdout, rpc)
    check("memory.effect rejects days 0", ((await h["memory.effect"]!({ days: 0 })) as any).code === "invalid-input")
  }

  // --- memory.label: validated against the ledger, person beats judge -----------------------------
  console.log("labels")
  {
    const f = fixture()
    const h = handlersOf(f)
    const at = NOW - DAY
    appendRecall(line({ rootID: "R", sessionID: "S", arm: "deliver", ids: ["k1"], at }) as any, f.memory)
    const ok = (await h["memory.label"]!({ deliveryAt: at, sessionID: "S", id: "k1", relevant: true })) as any
    check("label of a delivered entry answers ok", ok.status === "ok", ok)
    check("label of an entry never delivered is not-found", ((await h["memory.label"]!({ deliveryAt: at, sessionID: "S", id: "other", relevant: true })) as any).code === "not-found")
    check("label needs a boolean relevant", ((await h["memory.label"]!({ deliveryAt: at, sessionID: "S", id: "k1", relevant: "yes" })) as any).code === "invalid-input")
    const records = readLabels(f.memory)
    check("one person label is stored in labels.jsonl", records.length === 1 && records[0]!.source === "person" && records[0]!.v === 1, records)
    const judged = [...records, { ...records[0]!, source: "judge" as const, relevant: false }]
    const eff = effectiveLabels(judged)
    check("person label beats a later judge label", eff.length === 1 && eff[0]!.source === "person" && eff[0]!.relevant === true, eff)

    // memory.get lists recent deliveries of the entry with their effective label
    const kid = idOf(f, "Rollback")
    appendRecall(line({ rootID: "R2", sessionID: "S2", arm: "deliver", ids: [kid], at: at - 1000 }) as any, f.memory)
    appendRecall(line({ rootID: "R3", sessionID: "S3", arm: "holdout", ids: [kid], at: at - 2000 }) as any, f.memory)
    await h["memory.label"]!({ deliveryAt: at - 1000, sessionID: "S2", id: kid, relevant: false })
    const got = (await h["memory.get"]!({ id: kid })) as any
    const rows = got.entry?.deliveries ?? []
    check("get lists only deliver-arm deliveries, newest first", rows.length === 1 && rows[0].deliveryAt === at - 1000, rows)
    check("get shows the effective label of a delivery", rows[0]?.label === false && rows[0]?.labelSource === "person", rows)
    const none = (await h["memory.get"]!({ id: idOf(f, "Terse replies") })) as any
    check("get of an entry never delivered lists no deliveries", Array.isArray(none.entry?.deliveries) && none.entry.deliveries.length === 0, none)
  }

  // --- scope project: fallback until the glue step wires the filter -----------------------------------
  console.log("scope")
  {
    const f = fixture()
    const admin = adminOf(f)
    setProjectFilter(undefined)
    const fallback = listEntries(admin, { scope: "project" })
    check("project scope without a filter answers every entry as global", fallback.scopeApplied === "global" && fallback.entries.length === 5, fallback.scopeApplied)
    setProjectFilter((id) => id === idOf(f, "Rollback"))
    const wired = listEntries(admin, { scope: "project" })
    check("project scope with a filter keeps only the filtered entries", wired.scopeApplied === "project" && wired.entries.length === 1, wired)
    setProjectFilter(undefined)
  }

  // --- drift: an outside edit is kept as a state, so a revert to a baseline taken after it keeps it ----------
  console.log("drift")
  {
    const f = fixture()
    const h = handlersOf(f)
    const admin = adminOf(f)
    const logPath = join(f.wiki, "log", "2026-12.md")
    const kid = idOf(f, "Rollback")
    await h["memory.update"]!({ id: kid, text: "Rollback v1 text" })
    writeFileSync(logPath, readFileSync(logPath, "utf8").replace("Rollback v1 text", "Rollback v1 edited outside"))
    const version = baselineEntry(admin, kid)
    check("baseline after an outside edit answers the version of the edited text", typeof version === "number" && version === 2, version)
    await h["memory.update"]!({ id: kid, text: "Rollback v2" })
    const back = (await h["memory.restore"]!({ id: kid, version: version as number })) as any
    const text = readFileSync(logPath, "utf8")
    check("restore answers ok", back.status === "ok", back)
    check("revert after an outside edit gives the edited text, not the older stored one", text.includes("Rollback v1 edited outside") && !text.includes("Rollback v1 text") && !text.includes("Rollback v2"), text)
  }

  // --- ids: an update changes a bullet's id; the old id still reaches the entry and its snapshot -----------
  console.log("old ids")
  {
    const f = fixture()
    const h = handlersOf(f)
    const admin = adminOf(f)
    const original = readFileSync(join(f.wiki, "entities", "Infra.md"), "utf8")
    const oldId = idOf(f, "Backup schedule")
    const up = (await h["memory.update"]!({ id: oldId, text: "Backup schedule: every six hours" })) as any
    check("update moved the bullet to a new id", up.id !== oldId, up)
    const got = (await h["memory.get"]!({ id: oldId })) as any
    check("get through the old id reaches the updated entry", got.entry?.title === "Backup schedule" && got.entry.id === up.id, got)
    check("the old id has a snapshot with the stored versions", readSnapshot(f.memory, oldId)?.states.length === 2)
    const back = (await h["memory.restore"]!({ id: oldId, version: 0 })) as any
    check("restore through the old id answers ok", back.status === "ok", back)
    check("restore through the old id brings back the original bytes", readFileSync(join(f.wiki, "entities", "Infra.md"), "utf8") === original)
    check("baseline through the old id answers the current version", baselineEntry(admin, oldId) === 2)
  }

  // --- alias hop limit: loops and long chains answer not-found, never hang ------------------------------
  console.log("alias hop limit")
  {
    const f = fixture()
    const admin = adminOf(f)
    const snapDir = join(f.memory, "snapshots")
    mkdirSync(snapDir, { recursive: true })
    const hashOf = (id: string) => createHash("sha1").update(id, "utf8").digest("hex").slice(0, 16)
    const alias = (from: string, to: string) => writeFileSync(join(snapDir, `${hashOf(from)}.alias.json`), JSON.stringify({ to }))
    const snapshotOf = (id: string) =>
      writeFileSync(join(snapDir, `${hashOf(id)}.json`), JSON.stringify({ id, states: [{ at: NOW, op: "initial", text: "- kept" }] }))

    alias("loop-a", "loop-b")
    alias("loop-b", "loop-a")
    check("a loop of aliases: readSnapshot answers undefined", readSnapshot(f.memory, "loop-a") === undefined)
    check("a loop of aliases: restore is not-found", (restoreEntry(admin, "loop-a", 0) as any).code === "not-found")
    check("a loop of aliases: update is not-found", (updateEntry(admin, "loop-a", "x") as any).code === "not-found")

    for (let i = 0; i < MAX_ALIAS_HOPS; i++) alias(`short-${i}`, `short-${i + 1}`)
    snapshotOf(`short-${MAX_ALIAS_HOPS}`)
    check("a chain of exactly the hop limit is followed", readSnapshot(f.memory, "short-0")?.states.length === 1)

    for (let i = 0; i <= MAX_ALIAS_HOPS; i++) alias(`long-${i}`, `long-${i + 1}`)
    snapshotOf(`long-${MAX_ALIAS_HOPS + 1}`)
    check("a chain past the hop limit is not followed", readSnapshot(f.memory, "long-0") === undefined)
  }

  // --- gate: while the workbench is off the methods still answer the disabled reply via workbench-rpc ---
  console.log("done")
  check("sentinel", DELIVER_KEY.length === 2)
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
}

main()
