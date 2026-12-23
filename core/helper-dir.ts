/**
 * The folder of apex's helper sessions (the advisor's and the librarian's).
 *
 * OpenCode keeps one location per folder: its own plugin instance, MCP connections and file watchers. Until 2.4.4
 * the advisor and the librarian each had a folder (`<tmp>/opencode-apex-<uid>/advisor` and `/librarian`), so each cost
 * a location. They share one now: `<tmp>/opencode/apex-<uid>/helpers`, inside OpenCode's own temp dir
 * (`Global.Path.tmp` = `path.join(os.tmpdir(), "opencode")`, packages/util/src/global-roots.ts).
 *
 * Why sharing is safe: nothing identifies a helper session by its folder alone. The guard keys on the agent
 * (`apex-advisor`, `apex-librarian`), "is this a helper?" (quiet pushes, related sessions, recall, the learning pass,
 * usage stats) reads the session's metadata (`apexAdvisorFor`, `apexLibrarian`), registry records and locks are keyed by
 * the root session and live in the state directory, and the session records and single-flight keys name their own
 * sessions. The one place that took a turn for the advisor's by its folder (advisor.ts `onTurn`) now tells the advisor
 * from the librarian by metadata when the folder is shared (core/advisor-session.ts `isAdvisorTurnByDirectory`).
 *
 * The folder is in a directory other users can write to, so the default is only used when it is ours (`secureDirectory`).
 * A folder the person configured (`advisor.location`, `advisor.librarian.location`) wins and is not checked: it is theirs.
 *
 * Run: bun test/helper-dir.test.ts
 */

import { chmodSync, lstatSync, mkdirSync, readdirSync, rmdirSync, unlinkSync, type Stats } from "node:fs"
import { tmpdir, userInfo } from "node:os"
import { dirname, join, sep } from "node:path"

/** Names of the old per-purpose folders under the old base. */
export const LEGACY_HELPER_NAMES: readonly string[] = ["advisor", "librarian"]
/** The marker file apex writes in a helper folder (core/memory-optout.ts); the only file an unused folder holds. */
const MARKER = ".hindsight.json"
/** A folder with nothing but the marker counts as stale after this long without a change; an empty one, a short while. */
const STALE_MS = 24 * 60 * 60 * 1000
const EMPTY_MS = 10 * 60 * 1000

function userKey(): string {
  return typeof process.getuid === "function" ? String(process.getuid()) : userInfo().username.replace(/[^\w.-]/g, "_")
}

/** OpenCode's own temp dir (`Global.Path.tmp`). */
export function opencodeTmp(): string {
  return join(tmpdir(), "opencode")
}

/** The parent chosen for each temp dir: decided once, so the folder never changes under a running process. */
const chosenBase = new Map<string, string>()

/**
 * `<tmp>/opencode/apex-<uid>`: per user, so another user cannot collide with it or take its name. When OpenCode's temp dir
 * belongs to another user (they ran OpenCode first on this machine), nothing of ours can be made there: the base is then
 * the one from before 2.4.5, `<tmp>/opencode-apex-<uid>`, so the advisor keeps working.
 */
export function helpersBase(): string {
  const parent = opencodeTmp()
  const known = chosenBase.get(parent)
  if (known !== undefined) return known
  const base = lstatOrUndefined(parent) !== undefined && untrustedParent(parent) !== undefined ? legacyHelpersBase() : join(parent, `apex-${userKey()}`)
  chosenBase.set(parent, base)
  return base
}

/** The shared folder of the helper sessions. */
export function helpersDirectory(): string {
  return join(helpersBase(), "helpers")
}

/** The base before 2.4.5: `<tmp>/opencode-apex-<uid>`. */
export function legacyHelpersBase(): string {
  return join(tmpdir(), `opencode-apex-${userKey()}`)
}

/** `dir` is `base` or inside it (a prefix that stops at a separator, never `/tmp/x-other`). */
function within(dir: string, base: string): boolean {
  const clean = (path: string) => path.replace(/[\\/]+$/, "")
  const d = clean(dir)
  const b = clean(base)
  return d === b || d.startsWith(b + sep) || d.startsWith(`${b}/`)
}

/** Under the shared folder (the new default). */
export function isSharedHelpersDirectory(dir: string | undefined): boolean {
  return dir !== undefined && within(dir, helpersDirectory())
}

/** Under the old advisor folder, which only advisor sessions ever used. */
export function isLegacyAdvisorDirectory(dir: string | undefined): boolean {
  return dir !== undefined && within(dir, join(legacyHelpersBase(), "advisor"))
}

// ---------------------------------------------------------------------------
// Creating the folder, safely
// ---------------------------------------------------------------------------

const ownUid = (): number | undefined => (typeof process.getuid === "function" ? process.getuid() : undefined)

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path)
  } catch {
    return undefined
  }
}

/**
 * Why `path` cannot hold our folder, or undefined when it can: a real directory (never a symlink), and either ours or
 * a sticky world-writable one like `/tmp` (the case of OpenCode's temp dir on a machine with several users: nobody else
 * can rename or remove what we put in it). Without `getuid` (Windows) only the type is checked.
 */
function untrustedParent(path: string): string | undefined {
  const info = lstatOrUndefined(path)
  if (!info) return `${path} does not exist`
  if (info.isSymbolicLink()) return `${path} is a symlink`
  if (!info.isDirectory()) return `${path} is not a directory`
  const uid = ownUid()
  if (uid === undefined || info.uid === uid) return undefined
  const sticky = (info.mode & 0o1000) !== 0 && (info.mode & 0o002) !== 0
  return sticky ? undefined : `${path} belongs to another user and is not sticky`
}

/** Why `path` is not our private folder, or undefined when it is: a real directory of ours that no one else can write. */
function untrustedOwn(path: string): string | undefined {
  const info = lstatOrUndefined(path)
  if (!info) return `${path} does not exist`
  if (info.isSymbolicLink()) return `${path} is a symlink`
  if (!info.isDirectory()) return `${path} is not a directory`
  const uid = ownUid()
  if (uid !== undefined && info.uid !== uid) return `${path} belongs to another user`
  if (uid !== undefined && (info.mode & 0o022) !== 0) {
    // Ours but open to others (a loose umask): close it. If that fails, it is not safe.
    try {
      chmodSync(path, 0o700)
    } catch {
      return `${path} is writable by others and could not be closed`
    }
  }
  return undefined
}

/**
 * Creates the default helper folder, only if every step is ours. Throws, with the reason, when something on the way
 * is a symlink, belongs to another user or is open to them: another user could otherwise plant `<folder>/.opencode`
 * (OpenCode reads config from the folder and its parents) and run code as this one. The helper then does not run;
 * the caller's error handling treats it as any other session-creation failure.
 */
export function secureDirectory(dir: string = helpersDirectory()): void {
  // OpenCode's temp dir, or the temp dir itself with the older base (see helpersBase). OpenCode creates the first one
  // itself, with the default mode: same here, so the other users' OpenCode keeps working.
  const parent = dirname(helpersBase())
  mkdirSync(parent, { recursive: true })
  const wrongParent = untrustedParent(parent)
  if (wrongParent) throw new Error(`apex helper folder not safe: ${wrongParent}`)
  for (const level of [helpersBase(), dir]) {
    mkdirSync(level, { recursive: true, mode: 0o700 })
    const wrong = untrustedOwn(level)
    if (wrong) throw new Error(`apex helper folder not safe: ${wrong}`)
  }
}

/**
 * Makes `dir` ready for a helper session. The shared default goes through `secureDirectory` (throws when not safe);
 * a folder the person configured is created as is, and a failure is left for the first use to report.
 */
export function ensureHelperDirectory(dir: string): void {
  if (isSharedHelpersDirectory(dir)) {
    secureDirectory(dir)
    return
  }
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    // no permission: the real error surfaces when the session is used
  }
}

// ---------------------------------------------------------------------------
// The old folders
// ---------------------------------------------------------------------------

/**
 * Removes an old folder nobody uses any more, never anything else: only `<tmp>/opencode-apex-<uid>/advisor` and
 * `/librarian` (the exact old names), real directories owned by this user, holding nothing or only apex's marker
 * file, untouched for a day (an empty one, for ten minutes). `rmdir`, never recursive, so a folder with anything else in it stays; the
 * old base goes only when it is empty. An old apex that still uses one makes it again the next time (it creates it before
 * every use). Returns what it removed. Never throws.
 */
export function cleanupLegacyHelperDirectories(now: number = Date.now()): string[] {
  const removed: string[] = []
  const base = legacyHelpersBase()
  try {
    const baseInfo = lstatOrUndefined(base)
    if (!baseInfo || baseInfo.isSymbolicLink() || !baseInfo.isDirectory()) return removed
    const uid = ownUid()
    if (uid !== undefined && baseInfo.uid !== uid) return removed
    for (const name of LEGACY_HELPER_NAMES) {
      const dir = join(base, name)
      const info = lstatOrUndefined(dir)
      if (!info || info.isSymbolicLink() || !info.isDirectory()) continue
      if (uid !== undefined && info.uid !== uid) continue
      const entries = readdirSync(dir)
      if (entries.some((entry) => entry !== MARKER)) continue
      if (now - info.mtimeMs < (entries.length === 0 ? EMPTY_MS : STALE_MS)) continue
      if (entries.length === 1) {
        const marker = lstatOrUndefined(join(dir, MARKER))
        if (!marker || !marker.isFile() || marker.isSymbolicLink() || (uid !== undefined && marker.uid !== uid)) continue
        if (now - marker.mtimeMs < STALE_MS) continue
        unlinkSync(join(dir, MARKER))
      }
      rmdirSync(dir)
      removed.push(dir)
    }
    if (readdirSync(base).length === 0) {
      rmdirSync(base)
      removed.push(base)
    }
  } catch {
    // Someone else changed it meanwhile, or no permission: leave what is left.
  }
  return removed
}
