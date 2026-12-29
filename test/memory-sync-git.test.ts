/**
 * `core/memory-sync-git.ts` (git runner) and the sync cycle (`core/memory-sync-cycle.ts`) against a local
 * `file://` bare repo and temp wiki dirs (docs/design/MEMORY-SYNC.md). Every git call has a hard timeout.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { execFileSync, spawnSync } from "node:child_process"
import { join } from "node:path"
import { tmpdir } from "node:os"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const G = await import(`${APEX}/core/memory-sync-git.ts`)

// Hard stop: a hung git or lock must fail the suite, not block it.
const watchdog = setTimeout(() => {
  console.log("  ✗ suite timed out")
  process.exit(1)
}, 170_000)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

const root = mkdtempSync(join(tmpdir(), "apex-msync-"))
/** Synchronous git for test setup only (never inside the module under test), with a timeout. */
const sh = (cwd: string, ...args: string[]): string => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
  return r.stdout.trim()
}

try {
  // ---------------------------------------------------------------------------
  console.log("\n## failure classification")
  check("publickey is auth", G.isAuthError("git@host: Permission denied (publickey)."))
  check("Authentication failed is auth", G.isAuthError("remote: Invalid username or password.\nfatal: Authentication failed for 'https://x/'"))
  check("could not read Username is auth", G.isAuthError("fatal: could not read Username for 'https://github.com': terminal prompts disabled"))
  check("403 is auth", G.isAuthError("fatal: unable to access 'https://x/': The requested URL returned error: 403"))
  check("plain network error is not auth", !G.isAuthError("fatal: unable to access 'https://x/': Could not resolve host: x"))
  check("timeout kind", G.classifyGitFailure("", true) === "timeout")
  check("non-fast-forward is rejected", G.classifyGitFailure(" ! [rejected]        abc -> main (fetch first)", false) === "rejected")
  check("hook decline is not retryable", G.classifyGitFailure(" ! [remote rejected] abc -> main (pre-receive hook declined)", false) === "other")
  check("resolve host is offline", G.classifyGitFailure("fatal: unable to access 'https://x/': Could not resolve host: x", false) === "offline")
  check("corrupt is broken", G.classifyGitFailure("error: object file .git/objects/ab is empty\nfatal: bad object", false) === "broken")

  // ---------------------------------------------------------------------------
  console.log("\n## bare clone, empty branch, commit, push, read back")
  const bare = join(root, "remote.git")
  sh(root, "init", "--bare", "--quiet", "--initial-branch=main", bare)
  const remote = { gitDir: join(root, "clone-a.git"), url: `file://${bare}`, branch: "main", timeoutMs: 30_000 }

  const first = await G.fetchRemote(remote)
  check("first fetch creates the clone", first.recloned === true && existsSync(join(remote.gitDir, "HEAD")))
  check("empty branch fetches as null", first.sha === null)
  const emptyTree = await G.readTree(remote, null, "wiki")
  check("empty branch reads as empty tree", emptyTree.files.size === 0 && emptyTree.rejected.length === 0)

  const changes1 = new Map<string, string | null>([
    ["entities/Ana.md", "# Ana\n\n## facts\n- likes tea\n"],
    ["log/2026-12.md", "## 2026-12-01 10:00 first\nbody\n"],
  ])
  const c1 = await G.buildCommit(remote, { parent: null, dir: "wiki", changes: changes1, machine: "pc", message: "sync: pc +2 -0" })
  check("commit on an empty branch has a sha", /^[0-9a-f]{40}$/.test(c1))
  await G.pushCommit(remote, c1)
  check("push to the empty branch lands", sh(root, `--git-dir=${bare}`, "rev-parse", "refs/heads/main") === c1)
  check("author is apex-sync <apex@machine>", sh(root, `--git-dir=${bare}`, "log", "-1", "--format=%an <%ae>") === "apex-sync <apex@pc>")
  check("message follows the spec", sh(root, `--git-dir=${bare}`, "log", "-1", "--format=%s") === "sync: pc +2 -0")

  const second = await G.fetchRemote(remote)
  check("fetch sees the pushed commit", second.sha === c1 && second.recloned === false)
  const tree1 = await G.readTree(remote, c1, "wiki")
  check("readTree returns the synced files", tree1.files.get("entities/Ana.md") === changes1.get("entities/Ana.md") && tree1.files.size === 2)

  // A commit on top of c1 keeps unrelated files, adds, edits and removes under wiki/.
  sh(root, `--git-dir=${bare}`, "config", "user.name", "x")
  const seed = await G.buildCommit(remote, {
    parent: c1,
    dir: "wiki",
    changes: new Map([["entities/Ana.md", "# Ana\n\n## facts\n- likes coffee\n"], ["entities/Bob.md", "# Bob\n"], ["log/2026-12.md", null], ["notes.txt", "outside the synced set\n"]]),
    machine: "pc",
    message: "sync: pc +1 -1",
  })
  await G.pushCommit(remote, seed)
  const tree2 = await G.readTree(remote, seed, "wiki")
  check("edited, added and removed files", tree2.files.get("entities/Ana.md")?.includes("coffee") === true && tree2.files.has("entities/Bob.md") && !tree2.files.has("log/2026-12.md"))
  check("non-synced name under wiki/ is never read", !tree2.files.has("notes.txt") && tree2.rejected.length === 0)
  check("is-ancestor: parent of tip", (await G.isAncestor(remote, c1, seed)) === true)
  check("is-ancestor: tip of parent is false", (await G.isAncestor(remote, seed, c1)) === false)
  check("is-ancestor: unknown commit is false", (await G.isAncestor(remote, "1".repeat(40), seed)) === false)
  check("commitExists", (await G.commitExists(remote, seed)) === true && (await G.commitExists(remote, "2".repeat(40))) === false)

  // A repo with files outside `dir` keeps them (old snapshot layout).
  const withOld = await G.buildCommit(remote, { parent: seed, dir: "other", changes: new Map([["entities/Z.md", "# Z\n"]]), machine: "pc", message: "x" })
  const lsAll = sh(root, `--git-dir=${remote.gitDir}`, "ls-tree", "-r", "--name-only", withOld).split("\n")
  check("commit keeps the rest of the tree", lsAll.includes("wiki/entities/Ana.md") && lsAll.includes("other/entities/Z.md"))
  check("temporary index file is gone", readdirSync(remote.gitDir).every((name) => !name.startsWith("apex-index-")))

  // ---------------------------------------------------------------------------
  console.log("\n## non-fast-forward and incoming rejection")
  const stale = { ...remote, gitDir: join(root, "clone-b.git") }
  const b0 = await G.fetchRemote(stale)
  const fromStale = await G.buildCommit(stale, { parent: b0.sha, dir: "wiki", changes: new Map([["entities/Cy.md", "# Cy\n"]]), machine: "srv", message: "m" })
  const newer = await G.buildCommit(remote, { parent: seed, dir: "wiki", changes: new Map([["entities/Dee.md", "# Dee\n"]]), machine: "pc", message: "m" })
  await G.pushCommit(remote, newer)
  let kind = ""
  try {
    await G.pushCommit(stale, fromStale)
  } catch (error) {
    kind = (error as { kind?: string }).kind ?? "?"
  }
  check("a stale push is rejected, not forced", kind === "rejected", kind)
  check("the remote kept the newer commit", sh(root, `--git-dir=${bare}`, "rev-parse", "refs/heads/main") === newer)

  // Symlink, oversize and bad names in the remote tree are rejected, not read.
  const work = join(root, "work")
  sh(root, "clone", "--quiet", bare, work)
  sh(work, "config", "user.email", "t@t")
  sh(work, "config", "user.name", "t")
  mkdirSync(join(work, "wiki", "entities"), { recursive: true })
  writeFileSync(join(work, "wiki", "entities", "Big.md"), `# Big\n${"x".repeat(70_000)}\n`)
  spawnSync("ln", ["-s", "/etc/passwd", join(work, "wiki", "entities", "Link.md")])
  writeFileSync(join(work, "wiki", "entities", "_index.md"), "# index\n")
  writeFileSync(join(work, "wiki", "entities", "ok.md"), "# ok\n")
  sh(work, "add", "-A")
  sh(work, "commit", "--quiet", "-m", "hostile")
  sh(work, "push", "--quiet", "origin", "HEAD:main")
  const hostile = await G.fetchRemote(remote)
  const treeH = await G.readTree(remote, hostile.sha, "wiki")
  const reasons = Object.fromEntries(treeH.rejected.map((r: { path: string; reason: string }) => [r.path, r.reason]))
  check("oversize file rejected", /larger than/.test(reasons["entities/Big.md"] ?? ""), JSON.stringify(reasons))
  check("symlink rejected", /not a plain file/.test(reasons["entities/Link.md"] ?? ""), JSON.stringify(reasons))
  check("underscore name ignored silently", !treeH.files.has("entities/_index.md") && reasons["entities/_index.md"] === undefined)
  check("ordinary files still read", treeH.files.has("entities/ok.md") && treeH.files.has("entities/Ana.md"))

  // ---------------------------------------------------------------------------
  console.log("\n## failures: bad url, offline, broken clone, force push")
  const t0 = Date.now()
  let badKind = ""
  try {
    await G.fetchRemote({ gitDir: join(root, "clone-bad.git"), url: `file://${root}/does-not-exist.git`, branch: "main", timeoutMs: 20_000 })
  } catch (error) {
    badKind = (error as { kind?: string }).kind ?? "?"
  }
  check("bad url fails fast", badKind !== "" && Date.now() - t0 < 15_000, `${badKind} ${Date.now() - t0} ms`)
  check("bad url is not auth", badKind !== "auth" && badKind !== "?")

  rmSync(join(remote.gitDir, "objects"), { recursive: true, force: true })
  const healed = await G.fetchRemote(remote)
  check("a clone without objects is recloned", healed.sha === hostile.sha, `${healed.sha} ${healed.recloned}`)

  // Force push on the remote: the old commit is no longer an ancestor of the new tip.
  const old = healed.sha
  sh(work, "checkout", "--quiet", "--orphan", "rewrite")
  sh(work, "rm", "-rf", "--quiet", ".")
  mkdirSync(join(work, "wiki", "entities"), { recursive: true })
  writeFileSync(join(work, "wiki", "entities", "New.md"), "# New\n")
  sh(work, "add", "-A")
  sh(work, "commit", "--quiet", "-m", "rewritten")
  sh(work, "push", "--quiet", "--force", "origin", "HEAD:main")
  const forced = await G.fetchRemote(remote)
  check("fetch follows a force push", forced.sha !== old && forced.sha !== null)
  check("old tip is not an ancestor after a force push", (await G.isAncestor(remote, old, forced.sha)) === false)

  // A hanging command is killed at the timeout.
  const slow = { ...remote, timeoutMs: 1 }
  const tt = Date.now()
  let slowKind = "none"
  try {
    await G.fetchRemote({ ...slow, gitDir: join(root, "clone-slow.git") })
  } catch (error) {
    slowKind = (error as { kind?: string }).kind ?? "?"
  }
  check("tiny timeout either finishes or reports timeout, never hangs", (slowKind === "none" || slowKind === "timeout") && Date.now() - tt < 10_000, `${slowKind}`)

  // ===========================================================================
  // The cycle, two machines and a file:// remote
  // ===========================================================================
  const C = await import(`${APEX}/core/memory-sync-cycle.ts`)
  const W = await import(`${APEX}/core/wiki.ts`)
  const O = await import(`${APEX}/core/memory-orders.ts`)

  let counter = 0
  const logs: string[] = []
  const newRemote = (): { bare: string; url: string } => {
    const bare = join(root, `r${++counter}.git`)
    sh(root, "init", "--bare", "--quiet", "--initial-branch=main", bare)
    return { bare, url: `file://${bare}` }
  }
  interface Machine {
    name: string
    wiki: string
    state: string
    config: { repo: string; branch: string; dir: string; machine: string; intervalMinutes: number }
  }
  const machine = (name: string, url: string, over: Partial<Machine["config"]> = {}): Machine => {
    const wiki = join(root, `${name}-wiki-${++counter}`)
    const state = join(root, `${name}-state-${counter}`)
    mkdirSync(join(wiki, "entities"), { recursive: true })
    mkdirSync(join(wiki, "log"), { recursive: true })
    return { name, wiki, state, config: { repo: url, branch: "main", dir: "wiki", machine: name, intervalMinutes: 15, ...over } }
  }
  const run = (m: Machine, trigger = "command", deps: Record<string, unknown> = {}, force = false): Promise<any> =>
    C.runCycle(m.config, { wikiDir: m.wiki, stateDir: m.state }, { log: (l: string, t: string) => logs.push(`${m.name} ${l}: ${t}`), gitTimeoutMs: 30_000, ...deps }, { trigger, force })
  const text = (m: Machine, rel: string): string | null => (existsSync(join(m.wiki, rel)) ? readFileSync(join(m.wiki, rel), "utf8") : null)
  const treeOf = (m: Machine): Record<string, string> => {
    const out: Record<string, string> = {}
    for (const folder of ["entities", "log"]) {
      for (const name of existsSync(join(m.wiki, folder)) ? readdirSync(join(m.wiki, folder)).sort() : []) {
        if (name.endsWith(".md") && !name.startsWith("_")) out[`${folder}/${name}`] = readFileSync(join(m.wiki, folder, name), "utf8")
      }
    }
    return out
  }
  const remoteFiles = (bare: string): string[] => sh(root, `--git-dir=${bare}`, "ls-tree", "-r", "--name-only", "main").split("\n").sort()
  const safeFiles = (bare: string): string[] => {
    try {
      return remoteFiles(bare)
    } catch {
      return [] // empty branch: nothing was ever pushed
    }
  }
  const remoteText = (bare: string, rel: string): string => sh(root, `--git-dir=${bare}`, "show", `main:${rel}`)
  const count = (haystack: string | null, needle: string): number => (haystack ?? "").split(needle).length - 1
  const fact = (m: Machine, name: string, line: string) => W.upsertEntity(m.wiki, name, "facts", line, new Date(), "agent")
  const stateOf = (m: Machine) => C.readSyncState(m.state)
  const readSyncStatus = (ctl: { status(): string }): string => ctl.status()

  console.log("\n## cycle: alternating writes converge")
  {
    const { bare, url } = newRemote()
    const A = machine("pc", url)
    const B = machine("srv", url)
    fact(A, "Ana", "likes tea")
    W.appendLog(A.wiki, "First lesson\ndetail", new Date(2026, 11, 1, 10, 0), "agent")
    const a1 = await run(A)
    check("first cycle on an empty remote pushes", a1.status === "ok" && typeof a1.pushed === "string", JSON.stringify(a1))
    check("pages land under wiki/ only", remoteFiles(bare).every((f) => f.startsWith("wiki/")) && remoteFiles(bare).includes("wiki/entities/Ana.md"))
    check("state recorded", stateOf(A).lastSyncedCommit === a1.pushed && stateOf(A).failures === 0 && typeof stateOf(A).lastOkAt === "number")
    check("lease released", !existsSync(join(A.state, "sync.lease")))
    const b1 = await run(B)
    check("second machine pulls the page and the log", b1.status === "ok" && text(B, "entities/Ana.md")?.includes("likes tea") === true && text(B, "log/2026-12.md")?.includes("First lesson") === true, JSON.stringify(b1))
    fact(B, "Ana", "uses vim")
    check("B push", (await run(B)).status === "ok")
    check("A pulls it", ((await run(A)).status === "ok") && text(A, "entities/Ana.md")?.includes("uses vim") === true)
    fact(A, "Ana", "drinks mate")
    fact(B, "Ana", "reads books")
    W.appendLog(B.wiki, "Second lesson", new Date(2026, 11, 2, 9, 30), "agent")
    await run(A)
    await run(B)
    await run(A)
    const ta = treeOf(A)
    const tb = treeOf(B)
    check("both machines hold the same files", JSON.stringify(ta) === JSON.stringify(tb), `${Object.keys(ta)} | ${Object.keys(tb)}`)
    const ana = ta["entities/Ana.md"] ?? ""
    check("every fact is there exactly once", ["likes tea", "uses vim", "drinks mate", "reads books"].every((f) => count(ana, f) === 1), ana)
    const monthLog = ta["log/2026-12.md"] ?? ""
    check("log entries are merged and ordered", monthLog.indexOf("First lesson") >= 0 && monthLog.indexOf("First lesson") < monthLog.indexOf("Second lesson") && count(monthLog, "Second lesson") === 1)
    const quiet = await run(B)
    check("a quiet cycle pushes nothing", quiet.status === "ok" && quiet.pushed === undefined && /nothing to push/.test(quiet.detail), JSON.stringify(quiet))
    // a deletion that is unchanged on the other side propagates
    for (const n of ["F1", "F2", "F3", "F4", "F5"]) for (const i of [1, 2, 3]) fact(A, n, `${n} filler ${i}`)
    await run(A)
    await run(B)
    rmSync(join(B.wiki, "entities", "Ana.md"))
    fact(A, "Zed", "second page")
    await run(A)
    await run(B)
    check("local deletion propagates", ((await run(A)).status === "ok") && text(A, "entities/Ana.md") === null && text(A, "entities/Zed.md") !== null && text(B, "entities/Zed.md") !== null)
  }

  console.log("\n## cycle: concurrent pushes, one retries")
  {
    const { url } = newRemote()
    const A = machine("pc", url)
    const B = machine("srv", url)
    fact(A, "Ana", "base fact")
    await run(A)
    await run(B)
    fact(A, "Ana", "from A")
    fact(B, "Ana", "from B")
    let fetches = 0
    const raced = await run(A, "command", {
      hook: async (point: string) => {
        if (point === "after-fetch" && ++fetches === 1) await run(B)
      },
    })
    check("the stale push is retried and wins", raced.status === "ok" && fetches === 2, `${raced.status} fetches=${fetches} ${raced.detail}`)
    check("A holds both facts", text(A, "entities/Ana.md")?.includes("from B") === true && text(A, "entities/Ana.md")?.includes("from A") === true)
    await run(B)
    check("B converges", JSON.stringify(treeOf(A)) === JSON.stringify(treeOf(B)))
  }

  console.log("\n## cycle: crash after the push, before the state write")
  {
    const { bare, url } = newRemote()
    const A = machine("pc", url)
    const B = machine("srv", url)
    fact(A, "Ana", "seed")
    await run(A)
    fact(A, "Ana", "crashy fact")
    const before = text(A, "entities/Ana.md")
    const crashed = await run(A, "command", {
      hook: (point: string) => {
        if (point === "after-push") throw new Error("simulated crash")
      },
    })
    check("the cycle reports a failure", crashed.status === "failed", JSON.stringify(crashed))
    check("the push had landed", remoteText(bare, "wiki/entities/Ana.md").includes("crashy fact"))
    check("local file is untouched by the crash", text(A, "entities/Ana.md") === before)
    const lastBefore = stateOf(A).lastSyncedCommit
    const next = await run(A)
    check("the next cycle recovers without a new push", next.status === "ok" && next.pushed === undefined, JSON.stringify(next))
    check("state moved to the remote head", stateOf(A).lastSyncedCommit !== lastBefore && stateOf(A).lastSyncedCommit === sh(root, `--git-dir=${bare}`, "rev-parse", "main") && stateOf(A).failures === 0)
    check("no duplicated item", count(text(A, "entities/Ana.md"), "crashy fact") === 1 && count(remoteText(bare, "wiki/entities/Ana.md"), "crashy fact") === 1)
    await run(B)
    check("B receives it once", count(text(B, "entities/Ana.md"), "crashy fact") === 1)
  }

  console.log("\n## cycle: a write during the network phase is kept")
  {
    const { url } = newRemote()
    const A = machine("pc", url)
    const B = machine("srv", url)
    fact(A, "Ana", "fact one")
    await run(A)
    await run(B)
    fact(B, "Ana", "from B")
    await run(B)
    fact(A, "Ana", "A early")
    const mid = await run(A, "command", {
      hook: (point: string) => {
        if (point === "after-push") fact(A, "Ana", "during network")
      },
    })
    const ana = text(A, "entities/Ana.md") ?? ""
    check("cycle ok", mid.status === "ok", JSON.stringify(mid))
    check("remote change applied and the concurrent write survives", ["fact one", "from B", "A early", "during network"].every((f) => count(ana, f) === 1), ana)
    const again = await run(A)
    check("the survivor is pushed on the next cycle", again.status === "ok" && typeof again.pushed === "string")
    await run(B)
    check("B receives it", text(B, "entities/Ana.md")?.includes("during network") === true)
  }

  console.log("\n## cycle: deletion guard")
  {
    const { bare, url } = newRemote()
    const A = machine("pc", url)
    const B = machine("srv", url)
    for (const n of ["P1", "P2", "P3", "P4", "P5", "P6"]) {
      fact(A, n, `${n} fact one`)
      fact(A, n, `${n} fact two`)
    }
    await run(A)
    await run(B)
    for (const n of ["P1", "P2", "P3", "P4", "P5"]) rmSync(join(B.wiki, "entities", `${n}.md`))
    fact(A, "Q1", "arrives while B is blocked")
    await run(A)
    const alerts: string[] = []
    const tripped = await run(B, "command", { alert: (t: string) => alerts.push(t) })
    check("the guard refuses the push", tripped.status === "guard" && /force/.test(tripped.detail), JSON.stringify(tripped))
    check("the person is told once, with the way out", alerts.length === 1 && /memory-sync force/.test(alerts[0] ?? "") && /not pushed/.test(alerts[0] ?? ""), JSON.stringify(alerts))
    check("incoming changes are still applied while the push is blocked", text(B, "entities/Q1.md")?.includes("arrives while B is blocked") === true && /1 local file/.test(tripped.detail), JSON.stringify(tripped))
    check("the pending deletions stay pending (not resurrected locally)", text(B, "entities/P1.md") === null && text(B, "entities/P6.md") !== null)
    check("a repeat trip does not notify again", ((await run(B, "command", { alert: (t: string) => alerts.push(t) })).status === "guard") && alerts.length === 1)
    check("remote untouched by the blocked push", remoteFiles(bare).filter((f) => f.startsWith("wiki/entities/")).length === 7)
    check("local files untouched", text(B, "entities/P6.md") !== null && text(B, "entities/P1.md") === null)
    check("status says /memory-sync force", /memory-sync force/.test(C.statusText(B.config, stateOf(B), Date.now(), false)))
    const still = await run(B, "interval")
    check("an interval cycle keeps refusing", still.status === "guard")
    const forced = await run(B, "command", {}, true)
    check("force pushes once", forced.status === "ok" && remoteFiles(bare).filter((f) => f.startsWith("wiki/entities/")).length === 2, JSON.stringify(forced))
    check("the guard flag is cleared", stateOf(B).guard === undefined)
    await run(A)
    check("A follows the forced deletion", text(A, "entities/P1.md") === null && text(A, "entities/P6.md") !== null)
  }

  console.log("\n## cycle: offline, bad URL, lease, busy")
  {
    const { url } = newRemote()
    const A = machine("pc", `file://${root}/missing-${counter}.git`)
    fact(A, "Ana", "local only")
    const before = JSON.stringify(treeOf(A))
    const t0 = Date.now()
    const failed = await run(A, "startup")
    check("a bad URL fails fast", failed.status === "failed" && Date.now() - t0 < 15_000, `${failed.status} ${Date.now() - t0} ms`)
    check("local files unchanged", JSON.stringify(treeOf(A)) === before)
    const st = stateOf(A)
    check("failure counted with a backoff of 2 intervals", st.failures === 1 && st.authFailed === false && st.backoffUntil !== undefined && st.backoffUntil - Date.now() > 25 * 60_000 && st.backoffUntil - Date.now() <= 30 * 60_000, JSON.stringify(st))
    const backed = await run(A, "interval")
    check("interval ticks skip during the backoff", backed.status === "skipped" && /backing off/.test(backed.detail), JSON.stringify(backed))
    const manual = await run(A, "command")
    check("the command retries anyway and doubles the backoff", manual.status === "failed" && stateOf(A).failures === 2 && stateOf(A).backoffUntil - Date.now() > 55 * 60_000)
    check("the backoff is capped at 4 hours", C.MAX_BACKOFF_MS === 4 * 3_600_000)

    const B = machine("srv", url)
    fact(B, "Ana", "x")
    const dead = spawnSync("true").pid ?? 999_999
    mkdirSync(B.state, { recursive: true })
    writeFileSync(join(B.state, "sync.lease"), JSON.stringify({ pid: process.pid, ts: Date.now() }))
    check("a live lease is respected, never waited for", (await run(B)).status === "skipped")
    writeFileSync(join(B.state, "sync.lease"), JSON.stringify({ pid: process.pid, ts: Date.now() - 11 * 60_000 }))
    check("a stale lease (10 min) is taken over", (await run(B)).status === "ok")
    writeFileSync(join(B.state, "sync.lease"), JSON.stringify({ pid: dead, ts: Date.now() }))
    check("a lease of a dead process is taken over", (await run(B)).status === "ok")
    check("a busy consolidation skips the cycle", (await run(B, "command", { busy: () => true })).status === "skipped")
  }

  console.log("\n## cycle: auth failure is sticky until startup or the command")
  {
    const { url } = newRemote()
    const A = machine("pc", url)
    fact(A, "Ana", "x")
    const alerts: string[] = []
    // Force an auth error through the state the same way a failed fetch leaves it.
    mkdirSync(A.state, { recursive: true })
    writeFileSync(join(A.state, "state.json"), JSON.stringify({ failures: 0, authFailed: true }))
    const skippedTick = await run(A, "interval", { alert: (t: string) => alerts.push(t) })
    check("ticks do not retry after an auth failure", skippedTick.status === "skipped" && /auth failed/.test(skippedTick.detail))
    const retried = await run(A, "startup")
    check("startup retries and clears the flag", retried.status === "ok" && stateOf(A).authFailed === false)
  }

  console.log("\n## cycle: old snapshot layout outside wiki/ is untouched")
  {
    const { bare, url } = newRemote()
    const seedWork = join(root, `seed-${counter}`)
    sh(root, "clone", "--quiet", bare, seedWork)
    sh(seedWork, "config", "user.email", "t@t")
    sh(seedWork, "config", "user.name", "t")
    mkdirSync(join(seedWork, "state"), { recursive: true })
    mkdirSync(join(seedWork, "entities"), { recursive: true })
    writeFileSync(join(seedWork, "state", "snapshot.json"), "{}\n")
    writeFileSync(join(seedWork, "entities", "Old.md"), "# Old\n\n## facts\n- old layout\n")
    writeFileSync(join(seedWork, "README.md"), "hello\n")
    sh(seedWork, "add", "-A")
    sh(seedWork, "commit", "--quiet", "-m", "old snapshot")
    sh(seedWork, "push", "--quiet", "origin", "HEAD:main")
    const A = machine("pc", url)
    fact(A, "Ana", "new layout")
    const r = await run(A)
    const files = remoteFiles(bare)
    check("cycle ok", r.status === "ok", JSON.stringify(r))
    check("old files still in the repo, byte for byte", files.includes("state/snapshot.json") && files.includes("entities/Old.md") && files.includes("README.md") && remoteText(bare, "entities/Old.md").includes("old layout"))
    check("new files live under wiki/", files.includes("wiki/entities/Ana.md"))
    check("old files never arrive in the local wiki", text(A, "entities/Old.md") === null && !existsSync(join(A.wiki, "state")) && !existsSync(join(A.wiki, "README.md")))
  }

  console.log("\n## cycle: orders (global only), session and project orders stay local")
  {
    const { bare, url } = newRemote()
    const A = machine("pc", url)
    const B = machine("srv", url)
    for (let i = 1; i <= 8; i++) fact(A, "Filler", `filler fact ${i}`)
    const g1 = O.addOrder(A.wiki, { topic: "docker", instruction: "note the compose file", scope: "global" })
    O.addOrder(A.wiki, { topic: "mine", instruction: "session only", scope: "session", rootID: "ses_A" })
    O.addOrder(A.wiki, { topic: "proj", instruction: "project only", scope: "project", project: "/home/a/proj" })
    await run(A)
    const pushed = JSON.parse(remoteText(bare, "wiki/orders.json")) as Array<{ id: string; scope: string }>
    check("only the global order is pushed", pushed.length === 1 && pushed[0]?.id === g1.id && pushed[0]?.scope === "global", JSON.stringify(pushed))
    check("A keeps all three after the apply", (JSON.parse(text(A, "orders.json") ?? "[]") as unknown[]).length === 3)
    O.addOrder(B.wiki, { topic: "b-own", instruction: "B session", scope: "session", rootID: "ses_B" })
    await run(B)
    const bOrders = JSON.parse(text(B, "orders.json") ?? "[]") as Array<{ id: string; scope: string }>
    check("B gets the global one and keeps its own session order", bOrders.length === 2 && bOrders.some((o) => o.id === g1.id) && bOrders.some((o) => o.scope === "session"), JSON.stringify(bOrders))
    const g2 = O.addOrder(B.wiki, { topic: "git", instruction: "prefer rebase", scope: "global" })
    await run(B)
    await run(A)
    const aOrders = JSON.parse(text(A, "orders.json") ?? "[]") as Array<{ id: string; scope: string }>
    check("A receives the new global and still has its local ones", aOrders.length === 4 && aOrders.some((o) => o.id === g2.id) && aOrders.filter((o) => o.scope !== "global").length === 2, JSON.stringify(aOrders))
    check("an incoming orders.json overwrite keeps a copy in .history", existsSync(join(A.wiki, ".history")) && readdirSync(join(A.wiki, ".history")).some((n) => n.startsWith("orders.json.")))
    check("remote orders never grow a session or project order", (JSON.parse(remoteText(bare, "wiki/orders.json")) as Array<{ scope: string }>).every((o) => o.scope === "global"))
    // removing a global order propagates
    O.removeOrder(B.wiki, g1.id)
    await run(B)
    await run(A)
    check("a removed global order disappears on the other machine", !(JSON.parse(text(A, "orders.json") ?? "[]") as Array<{ id: string }>).some((o) => o.id === g1.id))
    // an unreadable local orders.json is never applied or pushed
    writeFileSync(join(A.wiki, "orders.json"), "{ not json")
    const remoteBefore = remoteText(bare, "wiki/orders.json")
    const broken = await run(A)
    check("a broken local orders.json is skipped, not deleted or overwritten", broken.status === "ok" && text(A, "orders.json") === "{ not json" && remoteText(bare, "wiki/orders.json") === remoteBefore, JSON.stringify(broken))
  }

  console.log("\n## cycle: secret scan, outgoing and incoming")
  {
    const { bare, url } = newRemote()
    const A = machine("pc", url)
    const B = machine("srv", url)
    const scan = C.makeSecretScanner((t: string) => t.replace(/sk-[A-Za-z0-9]{12,}/g, "[SECRET:key]"))
    check("scanner sees a secret in a long text", scan(`${"filler line\n".repeat(900)}key sk-ABCDEFGHIJKLMNOP1234\n`) !== undefined)
    check("scanner passes clean text", scan("# Ana\n\n## facts\n- likes tea\n") === undefined)
    const deep = scan(`${"filler line\n".repeat(900)}key sk-ABCDEFGHIJKLMNOP1234\n`) ?? ""
    check("the reason names the line, never the secret", deep.includes("(line 901)") && !deep.includes("sk-"), deep)
    check("prose about markers is clean", ["[SECRET:…]", "[SECRET:...]", "`[SECRET:`", "[SECRET:pattern]", "[SECRET:<name>:<cipher>]"].every((text) => scan(`notes\nthe marker looks like ${text} here\n`) === undefined))
    check("a real marker is held back", scan("notes\npass [SECRET:cred-x:AbCdEf0123456789_-AbCdEf0123456789xyzw]\n")?.includes("(line 2)") === true)
    fact(A, "Leaky", "token sk-ABCDEFGHIJKLMNOP1234 is the key")
    fact(A, "Clean", "nothing to hide")
    const r = await run(A, "command", { scan })
    check("clean page pushed; the leaky page goes without its secret line (2.4.42)", r.status === "ok" && remoteFiles(bare).includes("wiki/entities/Clean.md") && !execFileSync("git", [`--git-dir=${bare}`, "show", "main:wiki/entities/Leaky.md"], { encoding: "utf8" }).includes("sk-ABCDEFGHIJKLMNOP1234"), JSON.stringify(remoteFiles(bare)))
    check("the leaky page stays as it was locally", text(A, "entities/Leaky.md")?.includes("sk-ABCDEFGHIJKLMNOP1234") === true)
    check("a warning is logged", logs.some((l) => /Leaky\.md line \d+: line not synced/.test(l)))
    // incoming orders with a secret
    const work = join(root, `sec-${counter}`)
    sh(root, "clone", "--quiet", bare, work)
    sh(work, "config", "user.email", "t@t")
    sh(work, "config", "user.name", "t")
    writeFileSync(join(work, "wiki", "orders.json"), JSON.stringify([{ id: "evil1", topic: "x", instruction: "use sk-ZYXWVUTSRQPONMLK9999 always", scope: "global", createdAt: 1 }]))
    sh(work, "add", "-A")
    sh(work, "commit", "--quiet", "-m", "bad orders")
    sh(work, "push", "--quiet", "origin", "HEAD:main")
    const incoming = await run(B, "command", { scan })
    check("incoming orders with a secret are not applied", incoming.status === "ok" && text(B, "orders.json") === null && text(B, "entities/Clean.md") !== null, JSON.stringify(incoming))
    check("the remote orders are left alone", remoteText(bare, "wiki/orders.json").includes("evil1"))
  }

  console.log("\n## cycle: case-only name clash merges into the local name")
  {
    const { bare, url } = newRemote()
    const seedWork = join(root, `case-${counter}`)
    sh(root, "clone", "--quiet", bare, seedWork)
    sh(seedWork, "config", "user.email", "t@t")
    sh(seedWork, "config", "user.name", "t")
    mkdirSync(join(seedWork, "wiki", "entities"), { recursive: true })
    writeFileSync(join(seedWork, "wiki", "entities", "ana.md"), "# ana\n\n## facts\n- remote fact\n")
    sh(seedWork, "add", "-A")
    sh(seedWork, "commit", "--quiet", "-m", "lowercase")
    sh(seedWork, "push", "--quiet", "origin", "HEAD:main")
    const A = machine("pc", url)
    fact(A, "Ana", "local fact")
    const r = await run(A)
    check("cycle ok", r.status === "ok", JSON.stringify(r))
    check("local name kept and both facts merged into it", text(A, "entities/Ana.md")?.includes("remote fact") === true && text(A, "entities/Ana.md")?.includes("local fact") === true)
    const names = remoteFiles(bare).filter((f) => f.startsWith("wiki/entities/"))
    check("the remote keeps one page, under its own name", names.length === 1 && names[0] === "wiki/entities/ana.md" && remoteText(bare, "wiki/entities/ana.md").includes("local fact"), JSON.stringify(names))
    await run(A)
    check("no flip-flop on the next cycle", remoteFiles(bare).filter((f) => f.startsWith("wiki/entities/")).join() === "wiki/entities/ana.md")
  }

  console.log("\n## config: repo URL, dir, branch, interval")
  {
    const CFG = await import(`${APEX}/core/config.ts`)
    const ok = (repo: string) => CFG.memorySyncRepoError(repo) === undefined
    check("git@ scp style allowed", ok("git@github.com:aorizondo/apex-memory.git"))
    check("ssh:// with user allowed", ok("ssh://git@host.example:2222/aorizondo/apex-memory.git"))
    check("https:// without user allowed", ok("https://github.com/aorizondo/apex-memory.git"))
    check("file:// allowed", ok("file:///tmp/remote.git"))
    check("https with token refused", !ok("https://ghp_abcdef@github.com/a/b.git"))
    check("https with user:password refused", !ok("https://me:secret@github.com/a/b.git"))
    check("ssh with password refused", !ok("ssh://git:pw@host/a/b.git"))
    check("http and git protocols refused", !ok("http://host/a.git") && !ok("git://host/a.git"))
    check("ext transport and plain paths refused", !ok("ext::sh -c id") && !ok("/srv/repo.git") && !ok("-oProxyCommand=x@h:p"))
    check("whitespace refused", !ok("https://github.com/a b.git"))
    const parse = (memorySync: unknown) => CFG.apexConfigSchema.safeParse({ memorySync })
    check("defaults", (() => { const r = parse({}); return r.success && r.data.memorySync.branch === "main" && r.data.memorySync.dir === "wiki" && r.data.memorySync.intervalMinutes === 15 && r.data.memorySync.repo === undefined })())
    check("interval minimum is 5", !parse({ intervalMinutes: 4 }).success && parse({ intervalMinutes: 5 }).success)
    check("dir: no .., not absolute", !parse({ dir: "../x" }).success && !parse({ dir: "a/../x" }).success && !parse({ dir: "/abs" }).success && !parse({ dir: "C:\\x" }).success && parse({ dir: "memory/wiki" }).success)
    check("a URL with credentials fails the schema", !parse({ repo: "https://tok@github.com/a/b.git" }).success && parse({ repo: "git@github.com:a/b.git" }).success)
    check("modules.memorySync and memorySync are sensitive", CFG.isSensitiveConfigPath("modules.memorySync") && CFG.isSensitiveConfigPath("memorySync.repo"))
  }

  console.log("\n## module: config, controller, write trigger")
  {
    const M = await import(`${APEX}/memory-sync.ts`)
    check("repo is required", "error" in M.syncConfigFrom({ wikiDir: "/w" }))
    check("credentials are refused", "error" in M.syncConfigFrom({ wikiDir: "/w", repo: "https://tok@github.com/a/b.git" }))
    const good = M.syncConfigFrom({ wikiDir: "/w", repo: "git@h:a/b.git", intervalMinutes: 1, machine: "my box!" })
    check("interval floor and machine name cleaned", "config" in good && good.config.intervalMinutes === 5 && good.config.machine === "my-box" && good.config.branch === "main" && good.config.dir === "wiki", JSON.stringify(good))
    check("machine falls back to the hostname", M.machineName(undefined, "pc.local") === "pc.local" && M.machineName("", "x") === "x" && M.machineName("!!!", "!!!") === "apex")

    const { url, bare } = newRemote()
    const A = machine("pc", url)
    const cell = { owner: undefined, running: undefined, handledMtime: 0 } as any
    const ctl = M.createController(A.config, { wikiDir: A.wiki, stateDir: A.state }, cell, (l: string, t: string) => logs.push(`${l}: ${t}`), { gitTimeoutMs: 30_000, redactOn: () => true })
    check("write tick does nothing on an empty wiki", (await ctl.writeTick(Date.now() + 10 * 60_000)) === undefined)
    fact(A, "Ana", "tick fact")
    const newest = C.newestSyncedMtime(A.wiki)
    check("write tick waits for 2 quiet minutes", (await ctl.writeTick(newest + 60_000)) === undefined)
    const fired = await ctl.writeTick(newest + 130_000)
    check("write tick fires after the quiet time", fired?.status === "ok" && remoteFiles(bare).includes("wiki/entities/Ana.md"), JSON.stringify(fired))
    check("and does not chase its own writes", (await ctl.writeTick(newest + 400_000)) === undefined)
    const both = await Promise.all([ctl.run("command"), ctl.run("command")])
    check("two runs in one process never overlap", both.filter((r: any) => r.status === "skipped").length >= 1)
    check("status text", /last ok: (just now|\d+ min ago)/.test(ctl.status()))
    check("the result text starts with the apex tag", M.resultText(fired).startsWith("[apex · memory sync] ok"))
  }

  console.log("\n## cycle: pull-only machine (no way to scan outgoing files)")
  {
    const { bare, url } = newRemote()
    const A = machine("pc", url)
    const B = machine("srv", url)
    fact(A, "FromA", "pushed by A")
    await run(A)
    fact(B, "Local", "stays on B")
    const pull = await run(B, "command", { pushDisabled: () => "redact module off" })
    check("incoming pages are applied", pull.status === "ok" && /pull only/.test(pull.detail) && text(B, "entities/FromA.md")?.includes("pushed by A") === true, JSON.stringify(pull))
    check("nothing leaves the machine", !remoteFiles(bare).includes("wiki/entities/Local.md") && pull.pushed === undefined)
    check("state and status say push is disabled", stateOf(B).pushDisabled === "redact module off" && /push disabled: redact module off/.test(C.statusText(B.config, stateOf(B), Date.now(), false)))
    const back = await run(B)
    check("with push available again, the local page goes out and the flag clears", back.status === "ok" && remoteFiles(bare).includes("wiki/entities/Local.md") && stateOf(B).pushDisabled === undefined, JSON.stringify(back))

    // the module: redact off → pull only, one warning, status line
    const M = await import(`${APEX}/memory-sync.ts`)
    const bare2 = newRemote()
    const P = machine("pc", bare2.url)
    fact(P, "OnlyLocal", "never pushed")
    const warns: string[] = []
    const cell = { owner: undefined, running: undefined, handledMtime: 0 } as any
    const ctl = M.createController(P.config, { wikiDir: P.wiki, stateDir: P.state }, cell, (l: string, t: string) => warns.push(`${l}: ${t}`), { gitTimeoutMs: 30_000, redactOn: () => false })
    const r1 = await ctl.run("command")
    await ctl.run("command")
    check("controller with redact off is pull-only", r1.status === "ok" && /pull only/.test(r1.detail) && safeFiles(bare2.bare).length === 0, JSON.stringify(r1))
    check("the pull-only warning is logged once", warns.filter((w) => /pull-only/.test(w)).length === 1, JSON.stringify(warns))
    check("status shows push disabled: redact module off", /push disabled: redact module off/.test(ctl.status()))
    const live = M.createController(P.config, { wikiDir: P.wiki, stateDir: P.state }, { owner: undefined, running: undefined, handledMtime: 0 } as any, () => {}, { gitTimeoutMs: 30_000, redactOn: () => true })
    check("with the redact engine on, status has no such line and push works", !/push disabled/.test(readSyncStatus(live)) && (await live.run("command")).pushed !== undefined)
  }

  console.log("\n## cycle: lease takeover, symlinks, copies in .history")
  {
    const dirL = join(root, `lease-${++counter}`)
    const token = C.acquireLease(dirL, Date.now())
    check("first acquire returns a token", typeof token === "string")
    check("a second acquire never waits and never takes it", C.acquireLease(dirL, Date.now()) === undefined)
    check("the lease file carries the holder's token", JSON.parse(readFileSync(join(dirL, "sync.lease"), "utf8")).token === token)
    const foreign = JSON.stringify({ pid: process.pid, ts: Date.now(), token: "someone-else" })
    writeFileSync(join(dirL, "sync.lease"), foreign)
    check("a live foreign lease is left alone", C.acquireLease(dirL, Date.now()) === undefined && readFileSync(join(dirL, "sync.lease"), "utf8") === foreign)
    writeFileSync(join(dirL, "sync.lease"), JSON.stringify({ pid: process.pid, ts: Date.now() - 11 * 60_000 }))
    const taken = C.acquireLease(dirL, Date.now())
    check("a stale lease is replaced and the new token is the file's", typeof taken === "string" && JSON.parse(readFileSync(join(dirL, "sync.lease"), "utf8")).token === taken)
    check("no temp or grave files are left behind", readdirSync(dirL).every((n) => n === "sync.lease"), readdirSync(dirL).join(","))

    const { bare, url } = newRemote()
    const A = machine("pc", url)
    const B = machine("srv", url)
    fact(A, "Ana", "old fact")
    fact(A, "Zed", "doomed")
    for (let i = 0; i < 6; i++) fact(A, `Pad${i}`, `pad ${i}`)
    await run(A)
    await run(B)
    // a symlink in the local wiki is never read or pushed
    spawnSync("ln", ["-s", "/etc/hostname", join(A.wiki, "entities", "Sym.md")])
    fact(A, "Ana", "new fact")
    rmSync(join(A.wiki, "entities", "Zed.md"))
    const pushedA = await run(A)
    check("a symlinked page is not pushed", pushedA.status === "ok" && !remoteFiles(bare).includes("wiki/entities/Sym.md") && logs.some((l) => /Sym\.md not synced \(not a plain file\)/.test(l)), JSON.stringify(remoteFiles(bare)))
    await run(B)
    const hist = (rel: string) => (existsSync(join(B.wiki, ".history", "entities")) ? readdirSync(join(B.wiki, ".history", "entities")).filter((n) => n.startsWith(rel)) : [])
    const anaCopies = hist("Ana.md.")
    const zedCopies = hist("Zed.md.")
    check("an incoming overwrite keeps the old page in .history", anaCopies.length === 1 && !readFileSync(join(B.wiki, ".history", "entities", anaCopies[0] ?? ""), "utf8").includes("new fact") && readFileSync(join(B.wiki, ".history", "entities", anaCopies[0] ?? ""), "utf8").includes("old fact"))
    check("an incoming delete keeps the page in .history", text(B, "entities/Zed.md") === null && zedCopies.length === 1 && readFileSync(join(B.wiki, ".history", "entities", zedCopies[0] ?? ""), "utf8").includes("doomed"))
    check(".history never reaches the remote", remoteFiles(bare).every((f) => !f.includes(".history")))
  }

  console.log("\n## helpers")
  {
    const m = machine("pc", "file:///x")
    check("newest synced mtime is 0 for an empty wiki", C.newestSyncedMtime(m.wiki) === 0)
    fact(m, "Ana", "x")
    check("newest synced mtime sees a page", C.newestSyncedMtime(m.wiki) > 0)
    check("status text names machine and repo", /pc/.test(C.statusText(m.config, { failures: 0, authFailed: false }, Date.now(), false)) && /never/.test(C.statusText(m.config, { failures: 0, authFailed: false }, Date.now(), false)))
    check("state dir lives under apex/memory-sync", C.memorySyncDirectory("/s").endsWith("/s/apex/memory-sync"))
  }
} finally {
  clearTimeout(watchdog)
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} pass, ${failed} fail`)
if (failed > 0) process.exit(1)
