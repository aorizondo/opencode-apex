/**
 * The shared folder of apex's helper sessions (core/helper-dir.ts): `<tmp>/opencode/apex-<uid>/helpers`, created only when
 * every step is ours (no symlink, no other owner, closed to others); the old per-purpose folders are recognised and removed
 * only when unused; the advisor's turn is told from the librarian's by metadata in the shared folder.
 * Ownership by another user is simulated by changing what `process.getuid` answers (the files stay ours).
 * Run: bun test/helper-dir.test.ts
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"

// Everything under a throwaway temp dir: tmpdir() reads TMPDIR on each call.
const ROOT = mkdtempSync(join(tmpdir(), "apex-helperdir-"))
process.env.TMPDIR = ROOT

const H = await import("../core/helper-dir.js")
const { isAdvisorDirectory, isAdvisorTurnByDirectory, DEFAULT_ADVISOR_LOCATION } = await import("../core/advisor-session.js")

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name} ${detail === "" ? "" : JSON.stringify(detail)}`)
  }
}

const realUid = process.getuid!()
const getuid = process.getuid!
const asOtherUser = <T>(run: () => T): T => {
  ;(process as { getuid: () => number }).getuid = () => realUid + 1
  try {
    return run()
  } finally {
    ;(process as { getuid: () => number }).getuid = getuid
  }
}
const throws = (run: () => void): string | undefined => {
  try {
    run()
    return undefined
  } catch (error) {
    return String((error as Error).message)
  }
}
const modeOf = (path: string) => statSync(path).mode & 0o777
const fresh = () => {
  const dir = join(ROOT, "opencode")
  rmSync(dir, { recursive: true, force: true })
  rmSync(join(ROOT, `opencode-apex-${realUid}`), { recursive: true, force: true })
}

console.log("[paths]")
{
  check("the shared folder is <tmp>/opencode/apex-<uid>/helpers", H.helpersDirectory() === join(ROOT, "opencode", `apex-${realUid}`, "helpers"), H.helpersDirectory())
  check("it is inside OpenCode's temp dir (Global.Path.tmp)", H.helpersDirectory().startsWith(join(tmpdir(), "opencode") + "/"))
  check("the advisor default is that folder", DEFAULT_ADVISOR_LOCATION === H.helpersDirectory())
  check("the old base was <tmp>/opencode-apex-<uid>", H.legacyHelpersBase() === join(ROOT, `opencode-apex-${realUid}`))
  check("recognises the shared folder and what is under it", H.isSharedHelpersDirectory(H.helpersDirectory()) && H.isSharedHelpersDirectory(`${H.helpersDirectory()}/x`))
  check("a prefix that only looks alike is not it", !H.isSharedHelpersDirectory(`${H.helpersDirectory()}-other`) && !H.isSharedHelpersDirectory(undefined))
  check("recognises the old advisor folder, not the old librarian one", H.isLegacyAdvisorDirectory(join(H.legacyHelpersBase(), "advisor")) && !H.isLegacyAdvisorDirectory(join(H.legacyHelpersBase(), "librarian")))
}

console.log("\n[secureDirectory creates it, private]")
{
  fresh()
  H.secureDirectory()
  check("the folder exists", existsSync(H.helpersDirectory()))
  check("our folders are private (0700)", modeOf(H.helpersBase()) === 0o700 && modeOf(H.helpersDirectory()) === 0o700, [modeOf(H.helpersBase()), modeOf(H.helpersDirectory())])
  check("twice is fine", throws(() => H.secureDirectory()) === undefined)
  chmodSync(H.helpersBase(), 0o777)
  check("a loose mode of ours is closed, not refused", throws(() => H.secureDirectory()) === undefined && modeOf(H.helpersBase()) === 0o700)
}

console.log("\n[secureDirectory refuses what is not ours]")
{
  fresh()
  mkdirSync(join(ROOT, "opencode"))
  mkdirSync(H.helpersBase())
  check("another user's folder with our name is refused", (asOtherUser(() => throws(() => H.secureDirectory())) ?? "").includes("belongs to another user"))

  fresh()
  mkdirSync(join(ROOT, "opencode"))
  const planted = mkdtempSync(join(ROOT, "planted-"))
  symlinkSync(planted, H.helpersBase())
  check("a symlink in its place is refused", (throws(() => H.secureDirectory()) ?? "").includes("symlink"))
  check("and nothing was created through it", !existsSync(join(planted, "helpers")))

  fresh()
  mkdirSync(join(ROOT, "opencode"))
  writeFileSync(H.helpersBase(), "")
  check("a file in its place is refused", throws(() => H.secureDirectory()) !== undefined)

  fresh()
  const target = mkdtempSync(join(ROOT, "elsewhere-"))
  symlinkSync(target, join(ROOT, "opencode"))
  check("OpenCode's temp dir as a symlink is refused", (throws(() => H.secureDirectory()) ?? "").includes("symlink"))

  fresh()
  mkdirSync(join(ROOT, "opencode"), { mode: 0o755 })
  chmodSync(join(ROOT, "opencode"), 0o755)
  check("OpenCode's temp dir of another user, not sticky: refused", (asOtherUser(() => throws(() => H.secureDirectory())) ?? "").includes("not sticky"))
  chmodSync(join(ROOT, "opencode"), 0o1777)
  // Sticky and world-writable like /tmp: the parent passes, and it is the folder inside it (made by "us", seen as foreign) that fails.
  const stickyError = asOtherUser(() => throws(() => H.secureDirectory())) ?? ""
  check("the same, sticky and world-writable like /tmp: the parent is accepted", !stickyError.includes("not sticky") && stickyError.includes("belongs to another user"), stickyError)
}

console.log("\n[ensureHelperDirectory: the shared one is checked, a configured one is the person's]")
{
  fresh()
  mkdirSync(join(ROOT, "opencode"))
  symlinkSync(mkdtempSync(join(ROOT, "p-")), H.helpersBase())
  check("the shared default, planted: throws", (throws(() => H.ensureHelperDirectory(H.helpersDirectory())) ?? "") !== "")
  const mine = join(ROOT, "configured", "advisor")
  check("a configured folder is created as is", throws(() => H.ensureHelperDirectory(mine)) === undefined && existsSync(mine))
  check("and not checked for owner", asOtherUser(() => throws(() => H.ensureHelperDirectory(join(ROOT, "configured", "other")))) === undefined)
}

console.log("\n[old folders: removed only when unused]")
{
  fresh()
  const base = H.legacyHelpersBase()
  const day = 24 * 60 * 60 * 1000
  const old = (path: string, ageMs: number) => {
    const at = new Date(Date.now() - ageMs)
    utimesSync(path, at, at)
  }
  mkdirSync(join(base, "advisor"), { recursive: true })
  mkdirSync(join(base, "librarian"), { recursive: true })
  writeFileSync(join(base, "librarian", ".hindsight.json"), "{}")

  check("both are new: nothing is removed", H.cleanupLegacyHelperDirectories().length === 0 && existsSync(join(base, "advisor")) && existsSync(join(base, "librarian")))

  old(join(base, "advisor"), 3600_000)
  old(join(base, "librarian", ".hindsight.json"), 2 * day)
  old(join(base, "librarian"), 2 * day)
  const removed = H.cleanupLegacyHelperDirectories()
  check("an empty folder an hour old and a marker-only folder two days old are removed", removed.includes(join(base, "advisor")) && removed.includes(join(base, "librarian")), removed)
  check("then the empty old base goes too", !existsSync(base) && removed.includes(base))

  // A folder with anything else in it, a different name and a symlink stay.
  mkdirSync(join(base, "advisor"), { recursive: true })
  writeFileSync(join(base, "advisor", "notes.txt"), "mine")
  old(join(base, "advisor"), 5 * day)
  mkdirSync(join(base, "librarian"), { recursive: true })
  mkdirSync(join(base, "other"), { recursive: true })
  old(join(base, "librarian"), 5 * day)
  old(join(base, "other"), 5 * day)
  const kept = H.cleanupLegacyHelperDirectories()
  check("a folder with another file in it stays", existsSync(join(base, "advisor", "notes.txt")))
  check("only the exact old names are touched", existsSync(join(base, "other")))
  check("the empty old librarian folder went, the base stays (not empty)", !existsSync(join(base, "librarian")) && existsSync(base) && kept.length === 1, kept)

  rmSync(base, { recursive: true, force: true })
  const real = mkdtempSync(join(ROOT, "real-"))
  mkdirSync(base)
  symlinkSync(real, join(base, "advisor"))
  old(real, 5 * day)
  check("a symlink named like an old folder is left alone", H.cleanupLegacyHelperDirectories().length === 0 && existsSync(real))

  rmSync(base, { recursive: true, force: true })
  mkdirSync(join(base, "advisor"), { recursive: true })
  old(join(base, "advisor"), 5 * day)
  check("a folder that is not ours is left alone", asOtherUser(() => H.cleanupLegacyHelperDirectories()).length === 0 && existsSync(join(base, "advisor")))
  check("the new shared folder is never touched", (() => {
    H.secureDirectory()
    H.cleanupLegacyHelperDirectories()
    return existsSync(H.helpersDirectory())
  })())
}

console.log("\n[the advisor's turn in the shared folder]")
{
  const shared = H.helpersDirectory()
  const legacyAdvisor = join(H.legacyHelpersBase(), "advisor")
  const sessions: Record<string, { metadata?: Record<string, unknown> }> = {
    ses_adv_unknown: { metadata: { apexAdvisorFor: "ses_root" } },
    ses_lib_unknown: { metadata: { apexLibrarian: true } },
    ses_plain: { metadata: {} },
  }
  const ctx: any = { session: { get: ({ sessionID }: { sessionID: string }) => (sessions[sessionID] ? Effect.succeed({ id: sessionID, ...sessions[sessionID] }) : Effect.fail(new Error("gone"))) } }
  const turn = (id: string, dir: string | undefined, location?: string, librarian: (id: string) => boolean = () => false) => isAdvisorTurnByDirectory(ctx, id, dir, location, librarian)

  check("an advisor session this process lost, in the shared folder: by its metadata", await turn("ses_adv_unknown", shared))
  check("a librarian session in the shared folder is not the advisor's", !(await turn("ses_lib_unknown", shared)))
  check("a known librarian session is never the advisor's", !(await turn("ses_adv_unknown", shared, undefined, () => true)))
  check("a session with no helper metadata in the shared folder is not", !(await turn("ses_plain", shared)))
  check("a session that cannot be read in the shared folder is not", !(await turn("ses_gone", shared)))
  check("in the old advisor folder the folder is enough (as before)", await turn("ses_gone", legacyAdvisor))
  check("in a folder the person configured for the advisor too", await turn("ses_gone", "/work/my-advisor", "/work/my-advisor"))
  check("a project folder is not", !(await turn("ses_adv_unknown", "/work/project")))
  check("isAdvisorDirectory still says yes for the shared folder and the old advisor one", isAdvisorDirectory(shared) && isAdvisorDirectory(legacyAdvisor))
}

console.log("OpenCode's temp dir made by another user: the older base")
{
  const root = mkdtempSync(join(ROOT, "multi-"))
  process.env.TMPDIR = root
  mkdirSync(join(root, "opencode"), { mode: 0o755 })
  const [base, folder, failure] = asOtherUser(() => [H.helpersBase(), H.helpersDirectory(), throws(() => mkdirSync(H.helpersBase(), { recursive: true }))])
  check("the base is the per-user one from before 2.4.5", base === join(root, `opencode-apex-${realUid + 1}`) && failure === undefined, base)
  check("the shared folder hangs from it and is recognised", folder === join(base, "helpers") && asOtherUser(() => H.isSharedHelpersDirectory(folder)))
  chmodSync(join(root, "opencode"), 0o1777)
  check("the choice does not change under a running process", H.helpersBase() === base)
  process.env.TMPDIR = mkdtempSync(join(ROOT, "own-"))
  H.secureDirectory()
  check("with a temp dir of our own it is OpenCode's", H.helpersBase() === join(tmpdir(), "opencode", `apex-${realUid}`) && existsSync(H.helpersDirectory()))
  process.env.TMPDIR = ROOT
}

rmSync(ROOT, { recursive: true, force: true })
console.log(`\n${passed} ok, ${failed} fallos`)
process.exit(failed > 0 ? 1 : 0)
