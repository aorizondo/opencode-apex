/** Memory sync with a secret in one line: only that entry or line stays out; the rest of the file syncs; one visible notice. */
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const C = await import(`${APEX}/core/memory-sync-cycle.ts`)
let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) console.log(`  ✓ ${name}`)
  else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } })
const scan = (text: string) => (text.includes("HUNTER2-PASSWORD") ? "secret found: password (test)" : undefined)

console.log("\n## stripSecretItems")
const logText = "# Log 2026-12\n\n## 2026-12-01 08:00 · fine\nok\n\n## 2026-12-02 09:00 · leaky\nthe password is HUNTER2-PASSWORD\n\n## 2026-12-03 09:00 · also fine\nok too\n"
const cut = C.stripSecretItems("log/2026-12.md", logText, scan)
check("log: only the entry with the secret goes", cut && !cut.text.includes("HUNTER2") && cut.text.includes("fine") && cut.text.includes("also fine") && cut.dropped[0].line === 6, JSON.stringify(cut))
const ent = C.stripSecretItems("entities/User.md", "# User\n\n## facts\n- likes tea\n- pw HUNTER2-PASSWORD\n- lives in Lisbon\n", scan)
check("entity: only the line", ent && ent.text.includes("likes tea") && ent.text.includes("Lisbon") && !ent.text.includes("HUNTER2") && ent.dropped[0].line === 5)
check("a secret that cannot be isolated: undefined (the file is held back as before)", C.stripSecretItems("docs/x.md", "HUNTER2-PASSWORD", scan) === undefined && C.stripSecretItems("entities/U.md", "# U\n- fine\n", scan) === undefined)

console.log("\n## Two machines")
const root = mkdtempSync(join(tmpdir(), "apex-sync-secret-"))
try {
  const bare = join(root, "r.git")
  git(root, "init", "--bare", "--quiet", "--initial-branch=main", bare)
  const mk = (name: string) => {
    const wiki = join(root, `${name}-wiki`)
    mkdirSync(join(wiki, "entities"), { recursive: true })
    mkdirSync(join(wiki, "log"), { recursive: true })
    return { name, wiki, state: join(root, `${name}-state`), config: { repo: `file://${bare}`, branch: "main", dir: "wiki", machine: name, intervalMinutes: 15 } }
  }
  const alerts: string[] = []
  const run = (m: ReturnType<typeof mk>) => C.runCycle(m.config, { wikiDir: m.wiki, stateDir: m.state }, { log: () => {}, scan, alert: (t: string) => alerts.push(t), gitTimeoutMs: 30_000 }, { trigger: "command", force: false })
  const A = mk("a")
  const B = mk("b")
  writeFileSync(join(A.wiki, "log", "2026-12.md"), logText)
  const r1 = await run(A)
  check("A syncs ok although its log has a secret", r1.status === "ok", JSON.stringify(r1))
  const remote = git(root, `--git-dir=${bare}`, "show", "main:wiki/log/2026-12.md")
  check("the repo has the entries without the secret, nothing of the leaky one", remote.includes("also fine") && remote.includes("· fine") && !remote.includes("HUNTER2") && !remote.includes("leaky"))
  check("A's own file still has it (never deleted locally)", readFileSync(join(A.wiki, "log", "2026-12.md"), "utf8").includes("HUNTER2-PASSWORD"))
  check("one visible notice with file and line, no value", alerts.length === 1 && alerts[0]!.includes("log/2026-12.md line 6") && !alerts[0]!.includes("HUNTER2"), alerts.join("|"))
  await run(A)
  check("the same entry does not raise a second notice", alerts.length === 1)
  await run(B)
  check("B receives the rest of the month", readFileSync(join(B.wiki, "log", "2026-12.md"), "utf8").includes("also fine") && !readFileSync(join(B.wiki, "log", "2026-12.md"), "utf8").includes("HUNTER2"))
  writeFileSync(join(B.wiki, "log", "2026-12.md"), `${readFileSync(join(B.wiki, "log", "2026-12.md"), "utf8")}\n## 2026-12-04 10:00 · from B\nb entry\n`)
  writeFileSync(join(A.wiki, "entities", "User.md"), "# User\n\n## facts\n- likes tea\n- pw HUNTER2-PASSWORD\n")
  await run(B)
  await run(A)
  await run(A)
  const aLog = readFileSync(join(A.wiki, "log", "2026-12.md"), "utf8")
  check("A gets B's new entry, keeps its secret entry, nothing twice", aLog.includes("from B") && aLog.includes("HUNTER2-PASSWORD") && aLog.split("· from B").length === 2 && aLog.split("· leaky").length === 2)
  const remoteUser = git(root, `--git-dir=${bare}`, "show", "main:wiki/entities/User.md")
  check("entity page: the line stays out, the other line goes", remoteUser.includes("likes tea") && !remoteUser.includes("HUNTER2"))
  check("a second notice for the new file only", alerts.length === 2 && alerts[1]!.includes("entities/User.md line 5"), alerts.join("|"))
  await run(B)
  check("B never sees the secret", !readFileSync(join(B.wiki, "log", "2026-12.md"), "utf8").includes("HUNTER2") && !readFileSync(join(B.wiki, "entities", "User.md"), "utf8").includes("HUNTER2"))
  // The person removes the secret: it syncs as usual.
  writeFileSync(join(A.wiki, "entities", "User.md"), "# User\n\n## facts\n- likes tea\n- pw removed\n")
  await run(A)
  await run(B)
  check("after removing the secret the line syncs", readFileSync(join(B.wiki, "entities", "User.md"), "utf8").includes("pw removed"))
} finally {
  rmSync(root, { recursive: true, force: true })
}
if (failed) process.exit(1)
console.log("\nall passed")
