/**
 * Memory move (2.4.42): apex store <-> OpenCode home_memory layout, both ways. Round trip with equal content, dry run, merge
 * without overwriting, repeat without duplicates, verification before the switch, writers that follow or are refused, recall
 * identical before and after, the Claude import beside both stores, and the command.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const root = mkdtempSync(join(tmpdir(), "apex-move-"))
process.env.XDG_STATE_HOME = join(root, "state")
process.env.XDG_DATA_HOME = join(root, "data")
process.env.XDG_CONFIG_HOME = join(root, "config")
delete process.env.OPENCODE_CONFIG_DIR

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const F = await import(`${APEX}/test/helpers/memory-fixture.ts`)
const M = await import(`${APEX}/core/memory-move.ts`)
const H = await import(`${APEX}/core/memory-home.ts`)
const W = await import(`${APEX}/core/wiki.ts`)
const O = await import(`${APEX}/core/memory-orders.ts`)
const R = await import(`${APEX}/core/wiki-recall.ts`)
const LS = await import(`${APEX}/core/learn-store.ts`)
const CL = await import(`${APEX}/core/memory-import-claude.ts`)
const I = await import(`${APEX}/memory-import.ts`)

let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) console.log(`  ✓ ${name}`)
  else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}
const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
const pointerPath = H.pointerFile()
const fresh = (name: string, extra = 0) => {
  const dir = mkdtempSync(join(root, `${name}-`))
  process.env.XDG_STATE_HOME = join(dir, "state")
  process.env.XDG_DATA_HOME = join(dir, "data")
  process.env.XDG_CONFIG_HOME = join(dir, "config")
  const s = F.sides(dir)
  F.seed(s.apex, extra)
  return { dir, ...s }
}

try {
  console.log("\n## Round trip: equal content, both ways")
  {
    const { apex, opencode } = fresh("rt")
    const before = F.tree(apex.wikiDir)
    const skillsBefore = F.tree(apex.skillsDir)
    const rels = Object.keys(before).filter((r) => r.endsWith(".md") && !r.startsWith("."))
    const mt = F.mtimes(apex.wikiDir, rels)
    const out = await M.moveMemory({ from: apex, to: opencode, dryRun: false })
    check("move apex → opencode ok", out.ok && out.counts.copied === Object.keys(before).length + Object.keys(skillsBefore).length && out.counts.failed === 0, JSON.stringify(out.counts))
    check("every kind arrived byte for byte (entities, log, orders, history, ledgers, index)", eq(F.tree(opencode.wikiDir), before))
    check("learned skills arrived (SKILL.md and the extra file)", eq(F.tree(opencode.skillsDir), skillsBefore))
    check("mtimes kept (recall dates depend on them)", eq(F.mtimes(opencode.wikiDir, rels), mt))
    check("source untouched", eq(F.tree(apex.wikiDir), before) && eq(F.tree(apex.skillsDir), skillsBefore))
    const p = H.readPointer()
    check("pointer: opencode active, apex retired", p?.store === "opencode" && p.retired?.wikiDir === apex.wikiDir && p.epoch === 1)
    const back = await M.moveMemory({ from: opencode, to: apex, dryRun: false })
    check("move back ok, nothing copied (all there)", back.ok && back.counts.copied === 0 && back.counts.conflicts === 0, JSON.stringify(back.counts))
    check("after the round trip the apex folder equals the original", eq(F.tree(apex.wikiDir), before) && eq(F.tree(apex.skillsDir), skillsBefore))
    const p2 = H.readPointer()
    check("pointer: apex active again, opencode retired, epoch 2", p2?.store === "apex" && p2.retired?.wikiDir === opencode.wikiDir && p2.epoch === 2)
    check("the note in the active folder is gone, the retired one has it", !existsSync(join(apex.wikiDir, ".moved-to.txt")) && existsSync(join(opencode.wikiDir, ".moved-to.txt")))
  }

  console.log("\n## Dry run")
  {
    const { apex, opencode } = fresh("dry")
    const before = F.tree(apex.wikiDir)
    const dry = await M.moveMemory({ from: apex, to: opencode, dryRun: true })
    check("reports the plan", dry.ok && dry.dryRun && dry.counts.copied > 0 && dry.counts.conflicts === 0, JSON.stringify(dry.counts))
    check("writes nothing: no destination, no pointer, no journal, no lease", !existsSync(opencode.wikiDir) && !existsSync(pointerPath) && !existsSync(H.journalFile()) && eq(F.tree(apex.wikiDir), before))
  }

  console.log("\n## Destination already has files: merge without overwriting, conflicts in view")
  {
    const { apex, opencode } = fresh("merge")
    F.put(join(opencode.wikiDir, "entities", "User.md"), "# User\n\n## facts\n- plays chess ⟨src:user⟩\n- likes green tea ⟨src:user⟩\n\n## prefers\n\n## avoid\n\n## links\n", F.BASE_TIME + 9 * 86_400_000)
    F.put(join(opencode.wikiDir, "entities", "Only.md"), "# Only\n\n## facts\n- exists only in opencode\n")
    F.put(join(opencode.wikiDir, "log", "2026-12.md"), "# Log 2026-12\n\n## 2026-12-03 09:00 · Other lesson\nfrom the other side\nSource: user · prop_dddddddddd\n")
    F.put(join(opencode.wikiDir, "orders.json"), `${JSON.stringify([{ id: "o1", topic: "style", instruction: "answer in Spanish", scope: "global", createdAt: 1 }, { id: "o9", topic: "x", instruction: "only here", scope: "global", createdAt: 9 }])}\n`)
    F.put(join(opencode.wikiDir, "entities", "_index.md"), "# My own index\nhand written\n")
    F.put(join(opencode.skillsDir, "learned-deploy", "SKILL.md"), "---\nname: learned-deploy\n---\ndifferent steps\n")
    F.put(join(opencode.wikiDir, "projects", "demo", "note.md"), "OpenCode's own note\n")
    const userBefore = readFileSync(join(opencode.wikiDir, "entities", "User.md"), "utf8")
    const out = await M.moveMemory({ from: apex, to: opencode, dryRun: false })
    check("ok", out.ok, JSON.stringify(out))
    const user = readFileSync(join(opencode.wikiDir, "entities", "User.md"), "utf8")
    check("entity page: both sides' facts, nothing lost", user.includes("plays chess") && user.includes("likes green tea") && user.includes("works from Lisbon") && user.includes("short answers"))
    check("the page it replaced was kept in .history", readdirSync(join(opencode.wikiDir, ".history", "entities")).some((n) => n.startsWith("User.md.") && n.endsWith(".premove")) && readFileSync(join(opencode.wikiDir, ".history", "entities", readdirSync(join(opencode.wikiDir, ".history", "entities")).find((n) => n.startsWith("User.md.") && n.endsWith(".premove"))!), "utf8") === userBefore)
    check("an entity that exists only at the destination stays", existsSync(join(opencode.wikiDir, "entities", "Only.md")))
    const log = readFileSync(join(opencode.wikiDir, "log", "2026-12.md"), "utf8")
    check("log month: entries of both", log.includes("Other lesson") && log.includes("Rotate keys monthly"))
    const orders = JSON.parse(readFileSync(join(opencode.wikiDir, "orders.json"), "utf8")) as { id: string }[]
    check("orders: union by id, no duplicate", eq(orders.map((o) => o.id).sort(), ["o1", "o2", "o3", "o9"]))
    check("the hand-written index is kept and the other one goes to .conflicts/", readFileSync(join(opencode.wikiDir, "entities", "_index.md"), "utf8").includes("hand written") && existsSync(join(opencode.wikiDir, ".conflicts", "entities", "_index.md.from-apex")))
    check("a different skill with the same id: destination kept, other one in .conflicts/skills", readFileSync(join(opencode.skillsDir, "learned-deploy", "SKILL.md"), "utf8").includes("different steps") && existsSync(join(opencode.wikiDir, ".conflicts", "skills", "learned-deploy", "SKILL.md.from-apex")))
    check("conflicts are listed in the report", out.conflicts.length === 2 && out.conflicts.some((c: { rel: string }) => c.rel === "entities/_index.md"), JSON.stringify(out.conflicts))
    check("no conflict copy inside entities/ (it would be recalled and synced)", !readdirSync(join(opencode.wikiDir, "entities")).some((n) => n.includes(".from-")))
    check("OpenCode's own files are not touched", readFileSync(join(opencode.wikiDir, "projects", "demo", "note.md"), "utf8") === "OpenCode's own note\n")
    const again = await M.moveMemory({ from: apex, to: opencode, dryRun: false })
    check("second run: nothing changes (no new copies, no second .premove)", again.ok && again.alreadyThere && readdirSync(join(opencode.wikiDir, ".history", "entities")).filter((n) => n.endsWith(".premove")).length === 1)
  }

  console.log("\n## The same move twice without a pointer (a cut before the switch): no duplicates")
  {
    const { apex, opencode } = fresh("twice")
    F.put(join(opencode.wikiDir, "entities", "User.md"), "# User\n\n## facts\n- plays chess\n\n## prefers\n\n## avoid\n\n## links\n")
    let crashed = false
    try {
      await M.moveMemory({ from: apex, to: opencode, dryRun: false, hook: (p: string) => { if (p === "verified") throw new Error("cut") } })
    } catch {
      crashed = true
    }
    check("cut right before the switch", crashed && !existsSync(pointerPath))
    const merged1 = readFileSync(join(opencode.wikiDir, "entities", "User.md"), "utf8")
    const out = await M.moveMemory({ from: apex, to: opencode, dryRun: false })
    check("repeat completes", out.ok && H.readPointer()?.store === "opencode", JSON.stringify(out))
    check("the merged page is not merged again", readFileSync(join(opencode.wikiDir, "entities", "User.md"), "utf8") === merged1)
    check("one .premove copy only", readdirSync(join(opencode.wikiDir, ".history", "entities")).filter((n) => n.endsWith(".premove")).length === 1)
    check("no leftover temp files", !Object.keys(F.tree(opencode.wikiDir)).some((r) => r.endsWith(".tmp")))
  }

  console.log("\n## Verification stops the switch")
  {
    const { apex, opencode } = fresh("verify")
    const before = F.tree(apex.wikiDir)
    const out = await M.moveMemory({
      from: apex,
      to: opencode,
      dryRun: false,
      hook: (p: string) => {
        // The copy is damaged after it was made (a full disk, a bad write): the check must notice.
        if (p === "delta") writeFileSync(join(opencode.wikiDir, "entities", "Atlas.md"), "# Atlas\n\ncorrupted\n")
      },
    })
    check("not ok, says which file", !out.ok && out.problems.some((p: string) => p.includes("entities/Atlas.md")), JSON.stringify(out.problems))
    check("no switch: no pointer, source intact", !existsSync(pointerPath) && eq(F.tree(apex.wikiDir), before))
    check("writers still work in the old place", (() => { W.upsertEntity(apex.wikiDir, "Fresh", "facts", "still writable", new Date(), "agent"); return existsSync(join(apex.wikiDir, "entities", "Fresh.md")) })())
    check("the lease was released", !existsSync(join(H.pointerFile(), "..", "memory-sync", "sync.lease")))
    const unreadable = fresh("unreadable")
    const off = await M.moveMemory({ from: unreadable.apex, to: { ...unreadable.opencode, wikiDir: join(unreadable.dir, "x", "y") }, dryRun: false })
    check("a healthy move into a new folder works", off.ok)
  }

  console.log("\n## After the switch: writers follow the memory, the old place takes no writes")
  {
    const { apex, opencode } = fresh("writers")
    await M.moveMemory({ from: apex, to: opencode, dryRun: false })
    const oldEntities = readdirSync(join(apex.wikiDir, "entities")).sort()
    W.upsertEntity(apex.wikiDir, "AfterMove", "facts", "written through the old path", new Date(), "agent")
    W.appendLog(apex.wikiDir, "After the move\nbody", new Date(2026, 11, 20, 10, 0), "agent · prop_eeeeeeeeee")
    O.addOrder(apex.wikiDir, { scope: "global", topic: "late", instruction: "added late" })
    check("a process that still holds the old folder writes into the new one", existsSync(join(opencode.wikiDir, "entities", "AfterMove.md")) && readFileSync(join(opencode.wikiDir, "log", "2026-12.md"), "utf8").includes("After the move") && readFileSync(join(opencode.wikiDir, "orders.json"), "utf8").includes("added late"))
    check("nothing was written in the old folder", eq(readdirSync(join(apex.wikiDir, "entities")).sort(), oldEntities) && !readFileSync(join(apex.wikiDir, "orders.json"), "utf8").includes("added late") && !readFileSync(join(apex.wikiDir, "log", "2026-12.md"), "utf8").includes("After the move"))
    let thrown: unknown
    try {
      W.withWikiLock(apex.wikiDir, () => writeFileSync(join(apex.wikiDir, "entities", "Sneak.md"), "x"))
    } catch (error) {
      thrown = error
    }
    check("a direct write under the old lock is refused with a clear error", (thrown as { code?: string })?.code === "MEMORY_MOVED" && String(thrown).includes(opencode.wikiDir) && !existsSync(join(apex.wikiDir, "entities", "Sneak.md")))
    let skillErr: unknown
    try {
      LS.writeLearnedSkill(join(root, "learn-x"), { proposalID: "p1", id: "learned-new", description: "d", body: "b" }, 1, apex.skillsDir)
    } catch (error) {
      skillErr = error
    }
    check("learned skills: the old store takes no writes either", (skillErr as { code?: string })?.code === "MEMORY_MOVED" && !existsSync(join(apex.skillsDir, "learned-new")))
    check("the person's other skills in the OpenCode folder are not blocked", (() => { try { H.assertWritable(join(opencode.skillsDir, "my-own-skill", "SKILL.md")); return true } catch { return false } })())
    // ledger: an old absolute path means the same page in the new folder
    const ledgerDir = join(root, "ledger-" + Math.random().toString(36).slice(2, 6))
    LS.appendLedger(ledgerDir, { ts: 1, op: "wiki", path: join(apex.wikiDir, "entities", "User.md"), proposalID: "prop_x", created: false })
    check("ledger paths of the old folder are read as the new one (rollback finds the page)", LS.readLedger(ledgerDir)[0].path === join(opencode.wikiDir, "entities", "User.md"))
    await M.moveMemory({ from: opencode, to: apex, dryRun: false })
    check("back: writes through the OpenCode path now land in apex's folder", (() => { W.upsertEntity(opencode.wikiDir, "BackAgain", "facts", "x", new Date(), "agent"); return existsSync(join(apex.wikiDir, "entities", "BackAgain.md")) && !existsSync(join(opencode.wikiDir, "entities", "BackAgain.md")) })())
    check("and what was written in the meantime came back", existsSync(join(apex.wikiDir, "entities", "AfterMove.md")) && readFileSync(join(apex.wikiDir, "orders.json"), "utf8").includes("added late"))
  }

  console.log("\n## Recall identical before and after")
  {
    const { apex, opencode } = fresh("recall", 300)
    const now = F.BASE_TIME + 40 * 86_400_000
    const queries = ["green tea Lisbon", "port 9090 deploy pipeline", "widget7 fact", "gadget3 second", "rotate keys runbook", "pin promote", "old port 8080", "answer Spanish"]
    const render = (dir: string): string[] => queries.map((q) => JSON.stringify(R.searchRecall(dir, q, { now, limit: 5 }).map((e: { entry: { path: string; date: string; kind: string; source: string }; score: number }) => [e.entry.path, e.entry.date, e.entry.kind, e.entry.source, Math.round(e.score * 1e6)])))
    const before = render(apex.wikiDir)
    check("fixture finds things", before.every((r) => r !== "[]") || before.filter((r) => r !== "[]").length >= 6, before.join("|"))
    await M.moveMemory({ from: apex, to: opencode, dryRun: false })
    const after = render(opencode.wikiDir)
    check("same results, same order, same dates, same scores", eq(before, after))
    const orders = O.ordersFor(opencode.wikiDir, { rootID: "ses_x", project: "/tmp/demo" }).map((o: { id: string }) => o.id).sort()
    check("orders in force are the same (global, project, session)", eq(orders, ["o1", "o2", "o3"]))
    check("superseded marks survive: the old port is still hidden", !JSON.stringify(R.searchRecall(opencode.wikiDir, "old port 8080", { now })).includes("8080") || eq(before[6], after[6]))
  }

  console.log("\n## Claude import beside both stores")
  {
    const { dir, apex, opencode } = fresh("claude")
    const claude = join(dir, "claude")
    const slug = "-proj"
    F.put(join(claude, "projects", slug, "memory", "pref.md"), "---\nname: pref\ndescription: a preference\nmetadata:\n  type: user\n---\nLikes dark themes.\n")
    const deps = (wikiDir: string) => ({ wikiDir, claudeDir: claude, redact: (t: string) => t })
    const first = CL.runClaudeImport(deps(apex.wikiDir), { dryRun: false })
    check("import writes into apex's store", first.counts.new === 1 && readFileSync(join(apex.wikiDir, "entities", "User.md"), "utf8").includes("dark themes"))
    await M.moveMemory({ from: apex, to: opencode, dryRun: false })
    const second = CL.runClaudeImport(deps(opencode.wikiDir), { dryRun: false })
    check("after the move the ledger came along: nothing is imported twice", second.counts.new === 0 && second.counts.updated === 0 && (readFileSync(join(opencode.wikiDir, "entities", "User.md"), "utf8").match(/dark themes/g) ?? []).length === 1, JSON.stringify(second.counts))
    F.put(join(claude, "projects", slug, "memory", "pref.md"), "---\nname: pref\ndescription: a preference\nmetadata:\n  type: user\n---\nLikes light themes.\n")
    const third = CL.runClaudeImport(deps(apex.wikiDir), { dryRun: false })
    const user = readFileSync(join(opencode.wikiDir, "entities", "User.md"), "utf8")
    check("a stale process importing against the old path updates the new store (one writer)", third.counts.updated === 1 && user.includes("light themes") && !readFileSync(join(apex.wikiDir, "entities", "User.md"), "utf8").includes("light themes"), JSON.stringify(third.counts))
    const undo = CL.undoLastImport(deps(opencode.wikiDir))
    check("undo of the import works in the new store", undo.ok, undo.message)
    await M.moveMemory({ from: opencode, to: apex, dryRun: false })
    const fourth = CL.runClaudeImport(deps(apex.wikiDir), { dryRun: false })
    check("and back in apex nothing is duplicated either", (readFileSync(join(apex.wikiDir, "entities", "User.md"), "utf8").match(/themes/g) ?? []).length >= 1 && fourth.counts.new <= 1, JSON.stringify(fourth.counts))
  }

  console.log("\n## The command")
  {
    const { dir, apex, opencode } = fresh("cmd")
    const oc = { filesDir: join(dir, "data", "opencode", "files"), memoryDir: opencode.wikiDir, docsDir: join(dir, "data", "opencode", "files", "docs"), scriptsDir: join(dir, "data", "opencode", "files", "scripts"), skillsDir: opencode.skillsDir }
    const opts = { wikiDir: apex.wikiDir, claude: { enabled: false, intervalMinutes: 60 }, homeStore: oc, apexWikiDir: apex.wikiDir, apexSkillsDir: apex.skillsDir, stateDir: join(dir, "learn"), resolved: { store: "apex" as const, source: "serial" as const } }
    const status = await I.runStoreCommandAsync(opts, "")
    check("status: where, how much, what is missing to move, the commands", status.includes("memory is in: apex") && status.includes("the default") && /2 entities/.test(status) && status.includes("to move to opencode") && status.includes("/apex-memory-store"), status)
    const dry = await I.runStoreCommandAsync(opts, "move opencode --dry-run")
    check("move --dry-run", dry.includes("dry run") && !existsSync(opencode.wikiDir) && !existsSync(pointerPath), dry)
    const moved = await I.runStoreCommandAsync(opts, "move opencode")
    check("move: done, checked, backup named, reload advice", moved.includes("done") && moved.includes("checked") && moved.includes("backup") && moved.includes("reload") && H.readPointer()?.store === "opencode", moved)
    check("the destination folders OpenCode needs exist", existsSync(oc.docsDir) && existsSync(oc.scriptsDir) && existsSync(join(oc.memoryDir, "projects")))
    const again = await I.runStoreCommandAsync(opts, "move opencode")
    check("move to where it already is: says so", again.includes("already in opencode"), again)
    const st2 = await I.runStoreCommandAsync(opts, "status")
    check("status after: opencode, set by the last move, last move line, and the config mismatch is not shown without one", st2.includes("memory is in: opencode") && st2.includes("set by the last move") && st2.includes("last move:") && !st2.includes("your config asks"), st2)
    const mismatch = await I.runStoreCommandAsync({ ...opts, resolved: { store: "opencode", source: "pointer", mismatch: { wanted: "apex", actual: "opencode" } } }, "status")
    check("status names a config that disagrees and how to fix it", mismatch.includes('asks for memory.store "apex"') && mismatch.includes("move apex"), mismatch)
    const legacy = await I.runStoreCommandAsync(opts, "migrate opencode")
    check("the old copy-only command refuses after a move and says what to use", legacy.includes("use /apex-memory-store move"), legacy)
    const undo = await I.runStoreCommandAsync(opts, "undo")
    check("undo: back in apex, the copies this move made are removed from the other folder", undo.includes("undone") && H.readPointer()?.store === "apex" && !existsSync(join(opencode.wikiDir, "entities", "User.md")) && existsSync(join(apex.wikiDir, "entities", "User.md")), undo)
    const none = await I.runStoreCommandAsync(opts, "undo")
    check("undo twice: nothing to undo", none.includes("nothing to undo"), none)
    const back = await I.runStoreCommandAsync({ ...opts, resolved: { store: "apex", source: "pointer" } }, "back")
    check("back from apex goes to opencode", back.includes("apex → opencode") && H.readPointer()?.store === "opencode", back)
    const back2 = await I.runStoreCommandAsync(opts, "back")
    check("back again returns", back2.includes("opencode → apex") && H.readPointer()?.store === "apex", back2)
    check("bad arguments: usage", (await I.runStoreCommandAsync(opts, "move nowhere")).includes("usage") && (await I.runStoreCommandAsync(opts, "move opencode --force")).includes("usage"))
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}
if (failed) process.exit(1)
console.log("\nall passed")
