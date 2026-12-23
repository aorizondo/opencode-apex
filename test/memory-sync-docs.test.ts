/** Memory sync of the OpenCode workspace docs/ (2.4.16): paths, merge, two machines over a file:// remote, scripts never. */
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const S = await import(`${APEX}/core/memory-sync.ts`)
const C = await import(`${APEX}/core/memory-sync-cycle.ts`)

let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) console.log(`  ✓ ${name}`)
  else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } })

console.log("\n## Paths")
check("docs files accepted", S.isSyncedPath("docs/plan.md") && S.isSyncedPath("docs/a/b/notes.txt"))
check("scripts never", !S.isSyncedPath("scripts/run.sh") && !S.isSyncedPath("scripts/x.md") && !S.isSyncedPath("docs/run.sh"))
check("odd names refused", !S.isSyncedPath("docs/../x.md") && !S.isSyncedPath("docs/.hidden.md") && !S.isSyncedPath("docs/a b.md") && !S.isSyncedPath("docs/a/b/c/d/e.md"))
check("docs cap is 256 KB", S.maxBytesFor("docs/x.md") === 256 * 1024)

console.log("\n## Merge")
const m = (b: string | null, l: string | null, r: string | null) => S.mergeTree(new Map(b === null ? [] : [["docs/x.md", b]]), new Map(l === null ? [] : [["docs/x.md", l]]), new Map(r === null ? [] : [["docs/x.md", r]]))
check("only remote changed → remote", m("a", "a", "b").files.get("docs/x.md") === "b")
check("only local changed → local", m("a", "c", "a").files.get("docs/x.md") === "c")
const both = m("a", "c", "b")
check("both changed → local stays, remote kept beside it", both.files.get("docs/x.md") === "c" && [...both.files].some(([p, t]) => p.startsWith("docs/x.conflict-") && t === "b"), JSON.stringify([...both.files]))
check("conflict name is stable", JSON.stringify([...m("a", "c", "b").files.keys()]) === JSON.stringify([...both.files.keys()]))

console.log("\n## Two machines")
const root = mkdtempSync(join(tmpdir(), "apex-docs-sync-"))
try {
  const bare = join(root, "r.git")
  git(root, "init", "--bare", "--quiet", "--initial-branch=main", bare)
  const url = `file://${bare}`
  const mk = (name: string, withDocs: boolean) => {
    const wiki = join(root, `${name}-memory`)
    const docs = join(root, `${name}-docs`)
    mkdirSync(join(wiki, "entities"), { recursive: true })
    mkdirSync(join(wiki, "log"), { recursive: true })
    mkdirSync(docs, { recursive: true })
    mkdirSync(join(root, `${name}-scripts`), { recursive: true })
    return { name, wiki, docs, state: join(root, `${name}-state`), withDocs, config: { repo: url, branch: "main", dir: "wiki", machine: name, intervalMinutes: 15 } }
  }
  const run = (x: ReturnType<typeof mk>) => C.runCycle(x.config, { wikiDir: x.wiki, stateDir: x.state, ...(x.withDocs ? { docsDir: x.docs } : {}) }, { log: () => {}, gitTimeoutMs: 30_000 }, { trigger: "command", force: false })
  const A = mk("a", true)
  const B = mk("b", true)
  const P = mk("p", false)
  writeFileSync(join(A.docs, "plan.md"), "# Plan\nv1\n")
  writeFileSync(join(root, "a-scripts", "run.sh"), "echo hi\n")
  check("A pushes", (await run(A)).status === "ok")
  const files = git(root, `--git-dir=${bare}`, "ls-tree", "-r", "--name-only", "main").split("\n")
  check("docs in the repo under wiki/docs, scripts never", files.includes("wiki/docs/plan.md") && !files.some((f) => f.includes("scripts") || f.includes("run.sh")), files.join())
  await run(B)
  check("B receives the doc", existsSync(join(B.docs, "plan.md")) && readFileSync(join(B.docs, "plan.md"), "utf8").includes("v1"))
  writeFileSync(join(A.docs, "plan.md"), "# Plan\nA edit\n")
  writeFileSync(join(B.docs, "plan.md"), "# Plan\nB edit\n")
  await run(A)
  await run(B)
  const left = readdirSync(B.docs).sort()
  check("conflict keeps both versions on B", readFileSync(join(B.docs, "plan.md"), "utf8").includes("B edit") && left.some((n) => n.startsWith("plan.conflict-")), left.join())
  await run(A)
  const aTexts = readdirSync(A.docs).filter((n) => n.endsWith(".md")).map((n) => readFileSync(join(A.docs, n), "utf8")).join("|")
  check("A ends with both versions too (nothing lost, same state as B)", aTexts.includes("A edit") && aTexts.includes("B edit") && readdirSync(A.docs).filter((n) => n.endsWith(".md")).sort().join() === readdirSync(B.docs).filter((n) => n.endsWith(".md")).sort().join(), `${aTexts} :: ${readdirSync(A.docs)} :: ${readdirSync(B.docs)}`)
  const r = await run(P)
  check("a machine without docsDir ignores docs", r.status === "ok" && !existsSync(join(P.wiki, "docs")) && !existsSync(join(P.docs, "plan.md")))
  // P switches to the OpenCode store later: its empty docs folder is "never had them", not "deleted them".
  const beforeFiles = git(root, `--git-dir=${bare}`, "ls-tree", "-r", "--name-only", "main")
  await run({ ...P, withDocs: true })
  check("turning docs on later deletes nothing in the repo", git(root, `--git-dir=${bare}`, "ls-tree", "-r", "--name-only", "main") === beforeFiles)
  check("and this machine receives the documents", existsSync(join(P.docs, "plan.md")))
  rmSync(join(P.docs, "plan.md"))
  const forced = await C.runCycle(P.config, { wikiDir: P.wiki, stateDir: P.state, docsDir: P.docs }, { log: () => {}, gitTimeoutMs: 30_000 }, { trigger: "command", force: true })
  check("a real deletion afterwards still travels (forced past the deletion guard)", forced.status === "ok" && !git(root, `--git-dir=${bare}`, "ls-tree", "-r", "--name-only", "main").split("\n").includes("wiki/docs/plan.md"), JSON.stringify(forced))
} finally {
  rmSync(root, { recursive: true, force: true })
}
if (failed) process.exit(1)
console.log("\nall passed")
