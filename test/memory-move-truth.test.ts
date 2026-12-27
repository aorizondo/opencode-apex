/**
 * Memory move (2.4.42): what the person did last is what counts. Nothing lost (one-line log entries, links, writes during a slow switch),
 * nothing back to life (revoked orders, corrected facts, deleted skills), also after a cut; when apex cannot tell, it does not switch.
 */
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const root = mkdtempSync(join(tmpdir(), "apex-truth-"))
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const F = await import(`${APEX}/test/helpers/memory-fixture.ts`)
const M = await import(`${APEX}/core/memory-move.ts`)
const H = await import(`${APEX}/core/memory-home.ts`)
const W = await import(`${APEX}/core/wiki.ts`)
const O = await import(`${APEX}/core/memory-orders.ts`)
const S = await import(`${APEX}/core/memory-store.ts`)
const LS = await import(`${APEX}/core/learn-store.ts`)
const P = await import(`${APEX}/core/learn-promote.ts`)
const C = await import(`${APEX}/core/memory-sync-cycle.ts`)

let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) console.log(`  ✓ ${name}`)
  else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail.slice(0, 500)}` : ""}`)
  }
}
const read = (...p: string[]): string => (existsSync(join(...p)) ? readFileSync(join(...p), "utf8") : "")
const all = (dir: string): string => ["entities", "log"].flatMap((d) => (existsSync(join(dir, d)) ? readdirSync(join(dir, d)).map((n) => read(dir, d, n)) : [])).join("\n") + read(dir, "orders.json")
const fresh = (name: string) => {
  const dir = mkdtempSync(join(root, `${name}-`))
  process.env.XDG_STATE_HOME = join(dir, "state")
  process.env.XDG_DATA_HOME = join(dir, "data")
  process.env.XDG_CONFIG_HOME = join(dir, "config")
  delete process.env.OPENCODE_CONFIG_DIR
  const s = F.sides(dir)
  F.seed(s.apex)
  return { dir, ...s, learn: join(dir, "state", "opencode", "apex", "learn") }
}
type World = ReturnType<typeof fresh>
const go = (w: World, extra: object = {}) => M.moveMemory({ from: w.apex, to: w.opencode, dryRun: false, waitMs: 1000, ...extra })
const back = (w: World, extra: object = {}) => M.moveMemory({ from: w.opencode, to: w.apex, dryRun: false, waitMs: 1000, ...extra })
const entry = (day: string, title: string, source = "Source: agent · prop_same") => `\n## 2026-12-${day} 10:00 · ${title}\n${source}\n`
const cutAt = async (w: World, point: string) => {
  try {
    await go(w, { hook: (p: string) => { if (p === point) throw new Error("cut") } })
  } catch {
    // the cut
  }
}
/** What a person does after a move: revokes an order, corrects a fact, improves a skill, deletes another, removes a page. */
const live = (side: World["apex"]) => {
  O.removeOrder(side.wikiDir, "o1")
  const user = join(side.wikiDir, "entities", "User.md")
  writeFileSync(user, readFileSync(user, "utf8").replace("works from Lisbon", "works from Porto"))
  writeFileSync(join(side.skillsDir, "learned-deploy", "SKILL.md"), "---\nname: learned-deploy\n---\nbetter steps\n")
  rmSync(join(side.skillsDir, "learned-backup"), { recursive: true })
  rmSync(join(side.wikiDir, "entities", "Atlas.md"))
}
const truth = (side: World["apex"]): string[] => {
  const bad: string[] = []
  if (read(side.wikiDir, "orders.json").includes('"o1"')) bad.push("revoked order is back")
  const user = read(side.wikiDir, "entities", "User.md")
  if (user.includes("Lisbon") || !user.includes("Porto")) bad.push("corrected fact")
  if (!read(side.skillsDir, "learned-deploy", "SKILL.md").includes("better steps")) bad.push("old skill in charge")
  if (existsSync(join(side.skillsDir, "learned-backup"))) bad.push("deleted skill is back")
  if (existsSync(join(side.wikiDir, "entities", "Atlas.md"))) bad.push("deleted page is back")
  return bad
}

try {
  console.log("\n## M1: a log entry is its date, title and text")
  for (const way of ["back", "undo"]) {
    const w = fresh(`m1-${way}`)
    const log = join(w.apex.wikiDir, "log", "2026-12.md")
    writeFileSync(log, readFileSync(log, "utf8") + entry("02", "first lesson"))
    await go(w)
    const there = join(w.opencode.wikiDir, "log", "2026-12.md")
    writeFileSync(there, readFileSync(there, "utf8") + entry("03", "second lesson"))
    const out = way === "back" ? await back(w) : await M.undoMove({ dryRun: false })
    const got = readFileSync(log, "utf8")
    check(`${way}: a one-line entry with the same signature arrives`, out.ok && got.includes("first lesson") && got.includes("second lesson"), got)
  }
  {
    const w = fresh("m1-union")
    F.put(join(w.opencode.wikiDir, "log", "2026-12.md"), `# Log 2026-12\n${entry("05", "only there")}`)
    F.put(join(w.opencode.wikiDir, "entities", "User.md"), "# User\n\n## facts\n- short answers\n\n## avoid\n- likes green tea\n")
    const log = join(w.apex.wikiDir, "log", "2026-12.md")
    writeFileSync(log, readFileSync(log, "utf8") + entry("02", "only here"))
    const out = await go(w)
    const got = read(w.opencode.wikiDir, "log", "2026-12.md")
    check("a first move into a folder with files: both entries", out.ok && got.includes("only there") && got.includes("only here"), got)
    const user = read(w.opencode.wikiDir, "entities", "User.md")
    check("the same line in another section is not the same fact", /## prefers\n(?:- .*\n)*- short answers/.test(user) && /## facts\n(?:- .*\n)*- likes green tea/.test(user), user)
  }

  console.log("\n## M2: the way back does not bring back what was deleted or corrected")
  for (const way of ["back", "undo"]) {
    const w = fresh(`m2-${way}`)
    await go(w)
    live(w.opencode)
    const out = way === "back" ? await back(w) : await M.undoMove({ dryRun: false })
    check(`${way}: what the person did last is what there is`, out.ok && truth(w.apex).length === 0, JSON.stringify([truth(w.apex), out.problems]))
    check(`${way}: no conflicts, and the numbers say it`, out.conflicts.length === 0 && out.counts.updated === 3 && out.counts.removed === 2, JSON.stringify(out.counts))
    check(`${way}: what was replaced or deleted is kept in .history`, Object.keys(F.tree(join(w.apex.wikiDir, ".history"))).filter((r) => r.endsWith(".premove")).length >= 5)
    // And forth again, with more changes.
    O.addOrder(w.apex.wikiDir, { scope: "global", topic: "t", instruction: "later order" })
    const again = await go(w)
    check(`${way}: and forth again`, again.ok && truth(w.opencode).length === 0 && read(w.opencode.wikiDir, "orders.json").includes("later order"), JSON.stringify([truth(w.opencode), again.problems]))
  }
  {
    const w = fresh("m2-both")
    await go(w)
    live(w.opencode)
    W.upsertEntity(w.opencode.wikiDir, "User", "facts", "new in the live one", new Date(), "agent")
    // Somebody writes in the backup by hand (or an old plugin does).
    const user = join(w.apex.wikiDir, "entities", "User.md")
    writeFileSync(user, readFileSync(user, "utf8").replace("## facts\n", "## facts\n- added to the backup\n").replace("- short answers ⟨src:approved⟩\n", ""))
    F.put(join(w.apex.wikiDir, "entities", "OnlyBackup.md"), "# OnlyBackup\n\n## facts\n- written there\n")
    const orders = join(w.apex.wikiDir, "orders.json")
    writeFileSync(orders, JSON.stringify([...JSON.parse(readFileSync(orders, "utf8")), { id: "o7", topic: "b", instruction: "from the backup", scope: "global", createdAt: 7 }]))
    writeFileSync(join(w.apex.skillsDir, "learned-deploy", "SKILL.md"), "edited in the backup\n")
    F.put(join(w.apex.wikiDir, "entities", "Atlas.md"), "# Atlas\n\n## facts\n- edited in the backup\n")
    const out = await back(w)
    const got = readFileSync(user, "utf8")
    check("a backup edited by hand: both additions, nothing back to life, nothing deleted by the backup", out.ok && got.includes("added to the backup") && got.includes("new in the live one") && got.includes("short answers") && truth(w.apex).length === 0, JSON.stringify([truth(w.apex), out.problems, got]))
    check("orders: the added one comes, the revoked one does not", read(w.apex.wikiDir, "orders.json").includes("o7") && !read(w.apex.wikiDir, "orders.json").includes('"o1"'))
    check("a page that is only in the backup stays", existsSync(join(w.apex.wikiDir, "entities", "OnlyBackup.md")))
    const aside = Object.keys(F.tree(join(w.apex.wikiDir, ".conflicts")))
    check("what cannot be joined goes apart and is reported", aside.some((r) => r.includes("learned-deploy")) && aside.some((r) => r.includes("Atlas")) && out.conflicts.length === 2, JSON.stringify([aside, out.conflicts]))
  }
  {
    const w = fresh("m2-nobase")
    await go(w)
    live(w.opencode)
    rmSync(M.baseFile(H.readPointer().epoch))
    const before = F.tree(w.apex.wikiDir)
    const out = await back(w)
    check("the record of the old folder is gone: apex cannot tell, so it does not switch and says so", !out.ok && H.readPointer().store === "opencode" && out.problems.some((p: string) => p.includes("cannot tell")), JSON.stringify(out.problems))
    check("and nothing was written", JSON.stringify(F.tree(w.apex.wikiDir)) === JSON.stringify(before))
    rmSync(w.apex.wikiDir, { recursive: true })
    rmSync(w.apex.skillsDir, { recursive: true })
    const after = await back(w)
    check("with the old folder moved aside, it works", after.ok && truth(w.apex).length === 0, JSON.stringify(after.problems))
  }
  {
    const w = fresh("m2-sync")
    const bare = join(w.dir, "r.git")
    spawnSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", bare])
    const config = { repo: `file://${bare}`, branch: "main", dir: "wiki", machine: "a", intervalMinutes: 15 }
    const sync = (wikiDir: string, stateDir = C.memorySyncDirectory()) => C.runCycle(config, { wikiDir, stateDir }, { log: () => {}, gitTimeoutMs: 30_000 }, { trigger: "command", force: true })
    await sync(w.apex.wikiDir)
    await go(w)
    live(w.opencode)
    await sync(w.opencode.wikiDir)
    await back(w)
    await sync(w.apex.wikiDir)
    const other = join(w.dir, "other")
    await sync(other, join(w.dir, "other-state"))
    check("with sync: the revoked order is not on the other machine", read(other, "orders.json").includes('"scope"') === false && !all(other).includes("Lisbon"), read(other, "orders.json"))
  }
  {
    const w = fresh("m2-migrate")
    S.migrateStore(w.apex, w.opencode, { dryRun: false, stateDir: w.learn, label: "apex" })
    live(w.apex)
    const out = await go(w)
    check("copies left by `migrate` that nobody edited are old copies, not other memory", out.ok && truth(w.opencode).length === 0, JSON.stringify([truth(w.opencode), out.problems]))
  }

  console.log("\n## M6: repeating a cut move starts from what is there now")
  for (const point of ["copied", "delta", "verified"]) {
    const w = fresh(`m6-${point}`)
    F.put(join(w.opencode.wikiDir, "entities", "User.md"), "# User\n\n## facts\n- plays chess\n")
    F.put(join(w.opencode.wikiDir, "log", "2026-12.md"), `# Log 2026-12\n${entry("05", "only there")}`)
    await cutAt(w, point)
    live(w.apex)
    const out = await go(w)
    const conflicts = Object.keys(F.tree(join(w.opencode.wikiDir, ".conflicts")))
    check(`cut at ${point}: the repeat brings the memory as it is now`, out.ok && truth(w.opencode).length === 0 && conflicts.length === 0, JSON.stringify([truth(w.opencode), conflicts, out.problems]))
    check(`cut at ${point}: what the destination had is still joined`, read(w.opencode.wikiDir, "entities", "User.md").includes("plays chess") && read(w.opencode.wikiDir, "log", "2026-12.md").includes("only there"))
  }
  {
    const w = fresh("m6-edited")
    await cutAt(w, "copied")
    F.put(join(w.opencode.wikiDir, "entities", "Atlas.md"), "# Atlas\n\n## facts\n- written in the destination after the cut\n")
    const out = await go(w)
    const atlas = read(w.opencode.wikiDir, "entities", "Atlas.md")
    check("a copy somebody edited after the cut is theirs: joined, not replaced", out.ok && atlas.includes("after the cut") && atlas.includes("port is 9090"), atlas)
  }
  {
    const w = fresh("m6-during")
    const out = await go(w, { hook: (p: string) => { if (p === "copied") live(w.apex) } })
    check("changes between the first copy and the switch, without any cut", out.ok && truth(w.opencode).length === 0, JSON.stringify([truth(w.opencode), out.problems]))
  }

  console.log("\n## M7: the lock is lost during the switch")
  {
    const lock = (w: World) => join(w.apex.wikiDir, ".wiki.lock")
    const old = new Date(Date.now() - 60_000)
    const w = fresh("m7-once")
    let times = 0
    const steal = (every: boolean) => (p: string) => {
      if (p !== "verified" || (!every && times > 0)) return
      times++
      utimesSync(lock(w), old, old) // the computer slept: the others see a lock with no life
      W.upsertEntity(w.apex.wikiDir, `Meanwhile${times}`, "facts", "confirmed write", new Date(), "agent")
    }
    const out = await go(w, { hook: steal(false) })
    check("lost once: looked at again, and the confirmed write is in the new folder", out.ok && times === 1 && read(w.opencode.wikiDir, "entities", "Meanwhile1.md").includes("confirmed write"), JSON.stringify(out.problems))
    const w2 = fresh("m7-always")
    let n = 0
    const out2 = await go(w2, { hook: (p: string) => {
      if (p !== "verified") return
      n++
      utimesSync(lock(w2), old, old)
      W.upsertEntity(w2.apex.wikiDir, `Meanwhile${n}`, "facts", "confirmed write", new Date(), "agent")
    } })
    check("lost every time: not switched, said clearly, the writes are where the memory is", !out2.ok && H.readPointer() === undefined && out2.problems[0].includes("lock was lost") && existsSync(join(w2.apex.wikiDir, "entities", `Meanwhile${n}.md`)), JSON.stringify(out2.problems))
    check("a later try works", (await go(w2)).ok && existsSync(join(w2.opencode.wikiDir, "entities", `Meanwhile${n}.md`)))
  }

  console.log("\n## M8: links are never left out in silence")
  for (const [name, link] of [
    ["orders.json", (w: World) => { const real = join(w.dir, "orders-real.json"); writeFileSync(real, read(w.apex.wikiDir, "orders.json")); rmSync(join(w.apex.wikiDir, "orders.json")); symlinkSync(real, join(w.apex.wikiDir, "orders.json")) }],
    ["a page", (w: World) => { const real = join(w.dir, "Linked.md"); writeFileSync(real, "# Linked\n"); symlinkSync(real, join(w.apex.wikiDir, "entities", "Linked.md")) }],
    ["a skill", (w: World) => { mkdirSync(join(w.dir, "sk")); writeFileSync(join(w.dir, "sk", "SKILL.md"), "x"); symlinkSync(join(w.dir, "sk"), join(w.apex.skillsDir, "learned-linked")) }],
    ["a broken link", (w: World) => symlinkSync(join(w.dir, "nowhere.md"), join(w.apex.wikiDir, "log", "2026-10.md"))],
  ] as [string, (w: World) => void][]) {
    const w = fresh("m8")
    link(w)
    const dry = await go(w, { dryRun: true })
    const out = await go(w)
    check(`${name}: not switched, nothing written, the link is named (also in the dry run)`, !out.ok && !dry.ok && H.readPointer() === undefined && !existsSync(w.opencode.wikiDir) && !existsSync(H.journalFile()) && out.problems.some((p: string) => p.includes("symbolic link")), JSON.stringify(out.problems))
  }

  console.log("\n## M10: one active copy of each learned skill")
  {
    const w = fresh("m10")
    // The person promoted this one before: it is theirs, in OpenCode's folder.
    F.put(join(w.opencode.skillsDir, "learned-deploy", "SKILL.md"), read(w.apex.skillsDir, "learned-deploy", "SKILL.md"))
    F.put(join(w.opencode.skillsDir, "my-own", "SKILL.md"), "mine\n")
    await go(w)
    LS.writeLearnedSkill(w.learn, { proposalID: "p1", id: "learned-new", description: "d", body: "b" }, 1, w.opencode.skillsDir, true)
    const out = await back(w)
    check("after going back the moved copies leave OpenCode's folder", out.ok && !existsSync(join(w.opencode.skillsDir, "learned-new")) && !existsSync(join(w.opencode.skillsDir, "learned-backup")) && existsSync(join(w.apex.skillsDir, "learned-new", "SKILL.md")), JSON.stringify(readdirSync(w.opencode.skillsDir)))
    check("what the person had there stays, and the report names it", existsSync(join(w.opencode.skillsDir, "learned-deploy", "SKILL.md")) && existsSync(join(w.opencode.skillsDir, "my-own", "SKILL.md")) && out.skillsLeft.join() === "learned-deploy", JSON.stringify(out.skillsLeft))
    const undone = LS.rollbackSkill(w.learn, "learned-new")
    check("a rollback that says deleted has deleted it", undone.ok && undone.message.includes("deleted") && !existsSync(join(w.apex.skillsDir, "learned-new")) && !existsSync(join(w.opencode.skillsDir, "learned-new")), undone.message)

    const v = fresh("m10-promote")
    await go(v)
    writeFileSync(join(v.opencode.skillsDir, "learned-deploy", "SKILL.md"), "live version\n")
    const skills = H.liveSkills?.(v.apex.skillsDir)
    const same = P.promoteSkill({ learnDir: v.learn, skillsDir: skills?.dir, promoteDir: v.opencode.skillsDir, id: "learned-deploy", force: true, now: 1 })
    check("promote --force after a move does not put the old one over the live one", !same.ok && read(v.opencode.skillsDir, "learned-deploy", "SKILL.md") === "live version\n", JSON.stringify(same))
    const other = P.promoteSkill({ learnDir: v.learn, skillsDir: skills?.dir, promoteDir: join(v.dir, "elsewhere"), id: "learned-deploy", force: false, now: 1 })
    check("to another folder it copies the live one", other.ok && readFileSync(other.path, "utf8") === "live version\n")

    const k = fresh("m10-cut")
    await go(k)
    try {
      await back(k, { hook: (p: string) => { if (p === "flipped") throw new Error("cut") } })
    } catch {
      // cut right after the switch
    }
    await back(k)
    check("cut right after the switch: the repeat finishes removing the copies", !existsSync(join(k.opencode.skillsDir, "learned-backup")) && existsSync(join(k.apex.skillsDir, "learned-backup", "SKILL.md")))
  }

  console.log("\n## M11: a dead move whose process number is in use again")
  {
    const w = fresh("m11")
    mkdirSync(join(w.dir, "state", "opencode", "apex"), { recursive: true })
    writeFileSync(H.journalFile(), JSON.stringify({ id: "x", from: w.apex, to: w.opencode, at: 1, pid: process.pid }))
    check("no lease: nobody is moving", H.movingNow() === undefined)
    const lease = join(C.memorySyncDirectory(), "sync.lease")
    mkdirSync(C.memorySyncDirectory(), { recursive: true })
    writeFileSync(lease, JSON.stringify({ pid: process.pid, ts: Date.now() - 11 * 60_000, token: "t" }))
    check("an old lease: nobody is moving", H.movingNow() === undefined)
    writeFileSync(lease, JSON.stringify({ pid: process.ppid, ts: Date.now(), token: "t" }))
    check("a lease of another process: that is a sync, not the move", H.movingNow() === undefined)
    rmSync(lease)
    let during: string | undefined
    await go(w, { hook: (p: string) => { if (p === "copied") during = H.movingNow() } })
    check("during a real move it says so", during?.includes("apex → opencode") === true, String(during))
  }

  console.log("\n## M12: temporary files of a cut move")
  {
    const w = fresh("m12")
    const tmp = "SKILL.md.apexmove-0123abcd.tmp"
    F.put(join(w.opencode.skillsDir, "learned-deploy", tmp), "half")
    F.put(join(w.opencode.skillsDir, "my-own", tmp), "not ours")
    F.put(join(w.opencode.wikiDir, "entities", "User.md.apexmove-0123abcd.tmp"), "half")
    const out = await go(w)
    check("cleaned in the learned skills and the wiki, not in the person's own skills", out.ok && !existsSync(join(w.opencode.skillsDir, "learned-deploy", tmp)) && !existsSync(join(w.opencode.wikiDir, "entities", "User.md.apexmove-0123abcd.tmp")) && existsSync(join(w.opencode.skillsDir, "my-own", tmp)))
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}
if (failed) process.exit(1)
console.log("\nall passed")
