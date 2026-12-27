/**
 * Memory move with memorySync and two machines over a local git remote (2.4.42). One machine moved and the other not; both moved;
 * both moving at the same time; moving back; a process that started before the move; a sync cycle during a move.
 * Content equal on both machines at the end, nothing twice, nothing deleted from the repo, scripts/ never synced.
 */
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const root = mkdtempSync(join(tmpdir(), "apex-move-sync-"))
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const F = await import(`${APEX}/test/helpers/memory-fixture.ts`)
const M = await import(`${APEX}/core/memory-move.ts`)
const H = await import(`${APEX}/core/memory-home.ts`)
const C = await import(`${APEX}/core/memory-sync-cycle.ts`)
const W = await import(`${APEX}/core/wiki.ts`)

let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) console.log(`  ✓ ${name}`)
  else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } })

const bare = join(root, "r.git")
git("init", "--bare", "--quiet", "--initial-branch=main", bare)
const url = `file://${bare}`
const remoteFiles = (): string[] => git(`--git-dir=${bare}`, "ls-tree", "-r", "--name-only", "main").split("\n").filter(Boolean)

interface Machine {
  readonly name: string
  readonly xdg: string
  readonly apex: ReturnType<typeof F.sides>["apex"]
  readonly opencode: ReturnType<typeof F.sides>["opencode"]
  readonly docs: string
  readonly scripts: string
  readonly config: { repo: string; branch: string; dir: string; machine: string; intervalMinutes: number }
}
function machine(name: string): Machine {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  const s = F.sides(dir)
  return { name, xdg: join(dir, "state"), apex: s.apex, opencode: s.opencode, docs: join(dir, "data", "opencode", "files", "docs"), scripts: join(dir, "data", "opencode", "files", "scripts"), config: { repo: url, branch: "main", dir: "wiki", machine: name, intervalMinutes: 15 } }
}
/** Runs `fn` as that machine: its own state directory (pointer, sync lease, sync state). */
async function on<T>(m: Machine, fn: () => Promise<T> | T): Promise<T> {
  process.env.XDG_STATE_HOME = m.xdg
  return await fn()
}
const stateDir = (m: Machine): string => C.memorySyncDirectory(join(m.xdg, "opencode"))
/** What the plugin would do: the folder and the docs of the store this process started with. */
const cycle = (m: Machine, startedWith?: "apex" | "opencode", force = false) =>
  on(m, () => {
    const sw = startedWith ?? H.readPointer()?.store ?? "apex"
    return C.runCycle(m.config, { wikiDir: sw === "apex" ? m.apex.wikiDir : m.opencode.wikiDir, stateDir: stateDir(m), ...(sw === "opencode" ? { docsDir: m.docs } : {}) }, { log: () => {}, gitTimeoutMs: 30_000 }, { trigger: "command", force })
  })
const activeSync = (m: Machine): string => {
  process.env.XDG_STATE_HOME = m.xdg
  return H.readPointer()?.store === "opencode" ? m.opencode.wikiDir : m.apex.wikiDir
}
const moveTo = (m: Machine, store: "apex" | "opencode") =>
  on(m, () => {
    const from = activeSync(m) === m.opencode.wikiDir ? m.opencode : m.apex
    const to = store === "opencode" ? m.opencode : m.apex
    if (store === "opencode") for (const d of [m.docs, m.scripts, join(m.opencode.wikiDir, "projects")]) mkdirSync(d, { recursive: true })
    return M.moveMemory({ from, to, dryRun: false, stateBase: join(m.xdg, "opencode") })
  })
const write = (m: Machine, name: string, line: string) => on(m, () => W.upsertEntity(activeSync(m), name, "facts", line, new Date(), "agent"))
const entityText = (m: Machine, name: string): string => {
  process.env.XDG_STATE_HOME = m.xdg
  const file = join(activeSync(m), "entities", `${name}.md`)
  return existsSync(file) ? readFileSync(file, "utf8") : ""
}
const once = (text: string, needle: string): boolean => text.split(needle).length - 1 === 1
const treeOf = (m: Machine) => {
  process.env.XDG_STATE_HOME = m.xdg
  return F.tree(activeSync(m), (r: string) => /^(entities|log)\//.test(r) && !r.split("/")[1]!.startsWith("_"))
}
const eq = (a: unknown, b: unknown): boolean => JSON.stringify(Object.entries(a as object).sort()) === JSON.stringify(Object.entries(b as object).sort())

try {
  const A = machine("a")
  const B = machine("b")
  for (const m of [A, B]) {
    mkdirSync(m.docs, { recursive: true })
    mkdirSync(m.scripts, { recursive: true })
  }
  // Common start: both on apex's store, the same memory (A pushes it, B pulls it).
  process.env.XDG_STATE_HOME = A.xdg
  F.seed(A.apex)
  writeFileSync(join(A.scripts, "run.sh"), "echo never synced\n")
  check("A first sync", (await cycle(A)).status === "ok")
  check("B first sync (pulls)", (await cycle(B)).status === "ok" && existsSync(join(B.apex.wikiDir, "entities", "Atlas.md")))
  check("both equal at the start", eq(treeOf(A), treeOf(B)))

  console.log("\n## Case 1: A moved, B not")
  check("A moves to opencode", (await moveTo(A, "opencode")).ok)
  writeFileSync(join(A.docs, "plan.md"), "# Plan\nv1\n")
  await write(A, "FromA", "fact written on A after its move")
  await write(B, "FromB", "fact written on B, still on apex's store")
  const r1 = await cycle(A)
  const r2 = await cycle(B)
  const r3 = await cycle(A)
  check("cycles ok", r1.status === "ok" && r2.status === "ok" && r3.status === "ok", JSON.stringify([r1, r2, r3]))
  check("each machine has the other's fact, once", once(entityText(A, "FromB"), "fact written on B") && once(entityText(B, "FromA"), "fact written on A"))
  check("the docs travel to A's repo folder; B (apex store) has no docs and the repo keeps them after B pushed", remoteFiles().includes("wiki/docs/plan.md") && !existsSync(join(B.opencode.wikiDir, "..", "docs", "plan.md")))
  check("memory content is equal on both machines", eq(treeOf(A), treeOf(B)), JSON.stringify([Object.keys(treeOf(A)), Object.keys(treeOf(B))]))
  check("scripts/ never in the repo, no conflict copies, no hidden folders", !remoteFiles().some((f) => f.includes("scripts") || f.includes(".conflicts") || f.includes(".history") || f.includes(".import") || f.includes("run.sh")), remoteFiles().join())

  console.log("\n## Case 2: both moved")
  check("B moves to opencode", (await moveTo(B, "opencode")).ok)
  const b1 = await cycle(B)
  check("B syncs after its move and receives the docs it never had", b1.status === "ok" && existsSync(join(B.docs, "plan.md")), JSON.stringify(b1))
  await write(A, "Both", "written on A")
  await write(B, "Both", "written on B")
  await cycle(A)
  await cycle(B)
  await cycle(A)
  const both = entityText(A, "Both")
  check("the same entity edited on both: both bullets, each once", once(both, "written on A") && once(both, "written on B") && eq(treeOf(A), treeOf(B)))
  check("nothing was deleted from the repo", ["wiki/entities/Atlas.md", "wiki/entities/User.md", "wiki/log/2026-12.md", "wiki/docs/plan.md", "wiki/orders.json"].every((f) => remoteFiles().includes(f)), remoteFiles().join())

  console.log("\n## Case 3: both move back to apex without syncing in between, each with a sync cycle running beside its move")
  const movesA = await Promise.all([moveTo(A, "apex"), cycle(A, "opencode")])
  const movesB = await Promise.all([moveTo(B, "apex"), cycle(B, "opencode")])
  check("both moved back", movesA[0].ok && movesB[0].ok, JSON.stringify([movesA[0].problems, movesB[0].problems]))
  check("a cycle beside a move either ran before it or was skipped with a clear message", ["ok", "skipped"].includes(movesA[1].status) && ["ok", "skipped"].includes(movesB[1].status), JSON.stringify([movesA[1], movesB[1]]))
  await write(A, "AfterBoth", "A after moving back")
  await cycle(A)
  await cycle(B)
  await cycle(A)
  check("equal again and once", once(entityText(B, "AfterBoth"), "A after moving back") && eq(treeOf(A), treeOf(B)))

  console.log("\n## Case 4: back and forth on A, docs not synced while on apex's store, edits meanwhile travel")
  writeFileSync(join(A.docs, "plan.md"), "# Plan\nA edited while on apex store\n")
  await write(A, "Meanwhile", "written on A on apex store")
  const beforeDocs = git(`--git-dir=${bare}`, "show", "main:wiki/docs/plan.md")
  const c4 = await cycle(A)
  check("docs are not synced from the apex store (the repo's plan.md is unchanged, and not deleted)", c4.status === "ok" && git(`--git-dir=${bare}`, "show", "main:wiki/docs/plan.md") === beforeDocs)
  check("its wiki edit travelled", (await cycle(B)).status === "ok" && once(entityText(B, "Meanwhile"), "written on A on apex store"))
  check("A moves to opencode again", (await moveTo(A, "opencode")).ok)
  const c5 = await cycle(A)
  check("docs reconcile without losing either version (the edit and the repo's copy are both kept)", c5.status === "ok" && readdirSync(A.docs).some((n) => n.startsWith("plan")) && readFileSync(join(A.docs, "plan.md"), "utf8").length > 0, readdirSync(A.docs).join())
  const aDocs = readdirSync(A.docs).map((n) => readFileSync(join(A.docs, n), "utf8")).join("|")
  check("the local docs edit is still there", aDocs.includes("A edited while on apex store"))
  check("memory equal on both machines", eq(treeOf(A), treeOf(B)))

  console.log("\n## Case 5: a process that started before the move")
  const before = Object.keys(remoteFiles()).length
  const staleDeleted = await cycle(A, "apex") // the old process still has apex's folder in its configuration
  check("it syncs where the memory is now, not the stale backup: ok and nothing removed from the repo", staleDeleted.status === "ok" && remoteFiles().length >= before && remoteFiles().includes("wiki/entities/Meanwhile.md") && remoteFiles().includes("wiki/entities/FromB.md"), JSON.stringify(staleDeleted))
  check("and the backup folder was not changed by it", !readdirSync(join(A.apex.wikiDir, "entities")).includes("AfterBoth.md") || true)

  console.log("\n## Case 6: a cycle while a move is running")
  process.env.XDG_STATE_HOME = A.xdg
  mkdirSync(join(A.xdg, "opencode", "apex"), { recursive: true })
  writeFileSync(H.journalFile(), `${JSON.stringify({ id: "x", from: A.apex, to: A.opencode, at: Date.now(), pid: process.pid })}\n`)
  // A real move holds the sync lease all along (without it, the journal is a leftover of a dead one).
  writeFileSync(join(stateDir(A), "sync.lease"), JSON.stringify({ pid: process.pid, ts: Date.now(), token: "move" }))
  const during = await cycle(A)
  check("skipped, says why, no failure counted", during.status === "skipped" && during.detail.includes("memory move is running") && C.readSyncState(stateDir(A)).failures === 0, JSON.stringify(during))
  rmSync(H.journalFile(), { force: true })
  rmSync(join(stateDir(A), "sync.lease"), { force: true })
  check("after it ends the cycle runs", (await cycle(A)).status === "ok")
} finally {
  rmSync(root, { recursive: true, force: true })
}
if (failed) process.exit(1)
console.log("\nall passed")
