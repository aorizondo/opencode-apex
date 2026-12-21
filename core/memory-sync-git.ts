/**
 * Git runner of the memory sync (docs/design/MEMORY-SYNC.md, «Cycle» and «Failures»).
 *
 * Everything goes through async `spawn` (never execSync) against a bare clone that apex owns
 * (`<state>/apex/memory-sync/repo.git`). Nothing here touches the wiki or a working tree: trees are read
 * with `ls-tree` + `cat-file --batch`, and commits are built with a temporary `GIT_INDEX_FILE`
 * (`read-tree`, `hash-object -w`, `update-index --index-info`, `write-tree`, `commit-tree`).
 *
 * Environment of every command: `GIT_TERMINAL_PROMPT=0`, `GIT_SSH_COMMAND` in batch mode, `-c core.hooksPath=/dev/null`,
 * 60 s timeout. Failures are `GitError` with a `kind` the caller maps to backoff, auth-failed or retry.
 */

import { spawn } from "node:child_process"
import { existsSync, mkdirSync, rmSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { checkIncoming, INCOMING_MAX_FILES, isSyncedPath, maxBytesFor } from "./memory-sync.js"

export const GIT_TIMEOUT_MS = 60_000

/** Where the memory lives: the bare clone and the remote branch/dir. */
export interface GitRemote {
  /** Bare clone owned by apex. */
  readonly gitDir: string
  readonly url: string
  readonly branch: string
  /** Per-command timeout (tests lower it). */
  readonly timeoutMs?: number
}

export type GitFailKind = "auth" | "timeout" | "rejected" | "broken" | "offline" | "other"

export class GitError extends Error {
  constructor(
    message: string,
    readonly kind: GitFailKind,
    readonly stderr: string,
    readonly code: number | null,
  ) {
    super(message)
  }
}

interface RunResult {
  readonly code: number | null
  readonly stdout: Buffer
  readonly stderr: string
  readonly timedOut: boolean
}

interface RunOptions {
  readonly input?: string | Buffer
  readonly env?: Record<string, string>
  readonly timeoutMs?: number
  /** Exit codes that are not failures (default [0]). */
  readonly okCodes?: readonly number[]
}

const AUTH_PATTERN =
  /permission denied \(publickey|authentication failed|could not read username|could not read password|terminal prompts disabled|requested url returned error: 40[13]|http(?:s)? (?:basic: )?access denied|host key verification failed|invalid username or password/i
const REJECTED_PATTERN = /\[rejected\]|non-fast-forward|fetch first|stale info|updates were rejected/i
const REMOTE_REJECTED_PATTERN = /\[remote rejected\]|pre-receive hook declined|protected branch/i
const BROKEN_PATTERN =
  /not a git repository|corrupt|bad object|missing object|loose object|unable to read|did not send all necessary objects|packfile|bad tree object|invalid sha1 pointer|fatal: bad (?:revision|default revision)|object file .* is empty/i
const OFFLINE_PATTERN =
  /could not resolve host|connection (?:timed out|refused|reset)|network is unreachable|unable to access|does not appear to be a git repository|could not read from remote|no route to host|temporary failure|operation timed out|connection closed|broken pipe|unable to connect|repository not found|ssh: connect/i

/** Auth failures by stderr text (publickey, «Authentication failed», «could not read Username», 403). */
export function isAuthError(stderr: string): boolean {
  return AUTH_PATTERN.test(stderr)
}

/** Maps a failed command to a kind. Order matters: auth and rejection are the most specific. */
export function classifyGitFailure(stderr: string, timedOut: boolean): GitFailKind {
  if (timedOut) return "timeout"
  if (isAuthError(stderr)) return "auth"
  if (REMOTE_REJECTED_PATTERN.test(stderr)) return "other"
  if (REJECTED_PATTERN.test(stderr)) return "rejected"
  if (BROKEN_PATTERN.test(stderr)) return "broken"
  if (OFFLINE_PATTERN.test(stderr)) return "offline"
  return "other"
}

/** The environment git gets: no prompts, ssh in batch mode, nothing inherited that redirects the repo. */
function gitEnv(extra?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    // These would redirect git away from the bare clone apex owns.
    if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|COMMON_DIR|CEILING_DIRECTORIES)$/.test(key)) continue
    env[key] = value
  }
  env.GIT_TERMINAL_PROMPT = "0"
  env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes -o ConnectTimeout=15"
  env.LC_ALL = "C"
  return { ...env, ...(extra ?? {}) }
}

/** Runs `git <args>`; resolves with the output whatever the exit code (the caller decides). Never throws. */
function runRaw(args: readonly string[], options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    const full = ["-c", "core.hooksPath=/dev/null", "-c", "protocol.ext.allow=never", ...args]
    const out: Buffer[] = []
    const err: Buffer[] = []
    let settled = false
    let timedOut = false
    const finish = (code: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8"), timedOut })
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn("git", full, { env: gitEnv(options.env), stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
    } catch (error) {
      resolve({ code: null, stdout: Buffer.alloc(0), stderr: `could not start git: ${String(error)}`, timedOut: false })
      return
    }
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill("SIGKILL")
      } catch {
        // already gone
      }
      // A killed ssh child can keep the pipes open: do not wait for «close».
      setTimeout(() => finish(null), 500).unref?.()
    }, options.timeoutMs ?? GIT_TIMEOUT_MS)
    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk))
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk))
    child.on("error", (error) => {
      err.push(Buffer.from(`could not run git: ${String(error)}`))
      finish(null)
    })
    child.on("close", (code) => finish(code))
    child.stdin?.on("error", () => {})
    if (options.input !== undefined) child.stdin?.write(options.input)
    child.stdin?.end()
  })
}

/** Runs git against the bare clone and throws a GitError when the exit code is not accepted. */
async function git(remote: GitRemote, args: readonly string[], options: RunOptions = {}): Promise<RunResult> {
  const result = await runRaw([`--git-dir=${remote.gitDir}`, ...args], { timeoutMs: remote.timeoutMs, ...options })
  const ok = options.okCodes ?? [0]
  if (!result.timedOut && result.code !== null && ok.includes(result.code)) return result
  const kind = result.code === null && !result.timedOut && /could not (?:start|run) git/.test(result.stderr) ? "other" : classifyGitFailure(result.stderr, result.timedOut)
  const first = result.stderr.trim().split("\n")[0] ?? ""
  throw new GitError(`git ${args[0]} failed${result.timedOut ? " (timeout)" : ""}: ${first}`.trim(), kind, result.stderr, result.code)
}

const REMOTE_REF_MISSING = /couldn't find remote ref/i

/** Refs of the remote branch inside the bare clone. */
const trackingRef = (remote: GitRemote): string => `refs/remotes/origin/${remote.branch}`

// ---------------------------------------------------------------------------
// Clone and fetch
// ---------------------------------------------------------------------------

async function initClone(remote: GitRemote): Promise<void> {
  rmSync(remote.gitDir, { recursive: true, force: true })
  mkdirSync(remote.gitDir, { recursive: true })
  const init = await runRaw(["init", "--bare", "--quiet", remote.gitDir], { timeoutMs: remote.timeoutMs })
  if (init.code !== 0) {
    throw new GitError(`git init failed${init.timedOut ? " (timeout)" : ""}: ${init.stderr.trim().split("\n")[0] ?? ""}`, init.timedOut ? "timeout" : "other", init.stderr, init.code)
  }
  await git(remote, ["remote", "add", "origin", remote.url])
}

/** Is the directory a usable bare clone of this remote? A changed URL is fixed in place. */
async function cloneHealthy(remote: GitRemote): Promise<boolean> {
  if (!existsSync(join(remote.gitDir, "HEAD"))) return false
  const probe = await runRaw([`--git-dir=${remote.gitDir}`, "config", "--get", "remote.origin.url"], { timeoutMs: remote.timeoutMs })
  if (probe.code !== 0) return false
  if (probe.stdout.toString("utf8").trim() !== remote.url) {
    const set = await runRaw([`--git-dir=${remote.gitDir}`, "remote", "set-url", "origin", remote.url], { timeoutMs: remote.timeoutMs })
    if (set.code !== 0) return false
  }
  return true
}

/** Makes sure the bare clone exists. Returns true when it was created (first run or reclone). */
export async function ensureClone(remote: GitRemote): Promise<boolean> {
  if (await cloneHealthy(remote)) return false
  await initClone(remote)
  return true
}

async function fetchOnce(remote: GitRemote): Promise<string | null> {
  try {
    await git(remote, ["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${remote.branch}:${trackingRef(remote)}`])
  } catch (error) {
    if (error instanceof GitError && REMOTE_REF_MISSING.test(error.stderr)) {
      // The branch does not exist yet (empty remote): not an error, there is nothing to merge with.
      await runRaw([`--git-dir=${remote.gitDir}`, "update-ref", "-d", trackingRef(remote)], { timeoutMs: remote.timeoutMs })
      return null
    }
    throw error
  }
  const sha = await git(remote, ["rev-parse", "--verify", "--quiet", trackingRef(remote)], { okCodes: [0, 1] })
  return sha.code === 0 ? sha.stdout.toString("utf8").trim() : null
}

/**
 * Fetches the branch into the bare clone and returns its commit (null on an empty branch). A broken clone is
 * deleted and made again once, keeping the caller's state. `recloned` tells the caller.
 */
export async function fetchRemote(remote: GitRemote): Promise<{ sha: string | null; recloned: boolean }> {
  let recloned = await ensureClone(remote)
  try {
    return { sha: await fetchOnce(remote), recloned }
  } catch (error) {
    if (!(error instanceof GitError) || error.kind !== "broken" || recloned) throw error
  }
  await initClone(remote)
  recloned = true
  return { sha: await fetchOnce(remote), recloned }
}

/** Does the object exist in the clone as a commit? */
export async function commitExists(remote: GitRemote, sha: string): Promise<boolean> {
  if (!/^[0-9a-f]{40,64}$/.test(sha)) return false
  const result = await git(remote, ["cat-file", "-e", `${sha}^{commit}`], { okCodes: [0, 1, 128] })
  return result.code === 0
}

/** Is `ancestor` an ancestor of (or equal to) `descendant`? False when either is missing. */
export async function isAncestor(remote: GitRemote, ancestor: string, descendant: string): Promise<boolean> {
  if (!(await commitExists(remote, ancestor)) || !(await commitExists(remote, descendant))) return false
  const result = await git(remote, ["merge-base", "--is-ancestor", ancestor, descendant], { okCodes: [0, 1] })
  return result.code === 0
}

// ---------------------------------------------------------------------------
// Reading a tree
// ---------------------------------------------------------------------------

export interface TreeRead {
  /** Synced files (path relative to the wiki dir) that passed the incoming checks. */
  readonly files: Map<string, string>
  /** Synced names that were refused (symlink, submodule, too big, too many, not UTF-8). The caller keeps them untouched. */
  readonly rejected: Array<{ path: string; reason: string }>
}

interface TreeEntry {
  readonly mode: string
  readonly type: string
  readonly sha: string
  readonly size: number
  readonly path: string
}

/** Parses `ls-tree -r -l -z`: `<mode> <type> <sha> <size>\t<path>` NUL-separated. */
function parseLsTree(buffer: Buffer): TreeEntry[] {
  const entries: TreeEntry[] = []
  for (const record of buffer.toString("utf8").split("\0")) {
    if (record === "") continue
    const tab = record.indexOf("\t")
    if (tab < 0) continue
    const [mode = "", type = "", sha = "", size = ""] = record.slice(0, tab).trim().split(/\s+/)
    entries.push({ mode, type, sha, size: size === "-" ? 0 : Number(size), path: record.slice(tab + 1) })
  }
  return entries
}

/** Reads blobs through `cat-file --batch`. Output: `<sha> blob <size>\n<bytes>\n` per object. */
async function readBlobs(remote: GitRemote, shas: readonly string[]): Promise<Map<string, Buffer>> {
  const blobs = new Map<string, Buffer>()
  if (shas.length === 0) return blobs
  const result = await git(remote, ["cat-file", "--batch"], { input: `${shas.join("\n")}\n` })
  const data = result.stdout
  let offset = 0
  for (const sha of shas) {
    const newline = data.indexOf(0x0a, offset)
    if (newline < 0) throw new GitError("cat-file returned a truncated answer", "broken", "", 0)
    const header = data.subarray(offset, newline).toString("utf8").split(" ")
    if (header[1] !== "blob") throw new GitError(`object ${sha} is not readable (${header.slice(1).join(" ")})`, "broken", header.join(" "), 0)
    const size = Number(header[2])
    const start = newline + 1
    blobs.set(sha, Buffer.from(data.subarray(start, start + size)))
    offset = start + size + 1
  }
  return blobs
}

/**
 * Synced files of the tree `<commit>:<dir>`. `commit` null (empty branch) and a missing `dir` read as empty.
 * Only plain files whose names pass `isSyncedPath` are returned; everything else in the repo is ignored.
 */
export async function readTree(remote: GitRemote, commit: string | null, dir: string): Promise<TreeRead> {
  const empty: TreeRead = { files: new Map(), rejected: [] }
  if (commit === null) return empty
  const spec = `${commit}:${dir}`
  const exists = await git(remote, ["rev-parse", "--verify", "--quiet", spec], { okCodes: [0, 1] })
  if (exists.code !== 0) return empty
  const listing = await git(remote, ["ls-tree", "-r", "-l", "-z", spec])
  const rejected: Array<{ path: string; reason: string }> = []
  const wanted: TreeEntry[] = []
  for (const entry of parseLsTree(listing.stdout).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    if (!isSyncedPath(entry.path)) continue
    if (entry.type !== "blob" || (entry.mode !== "100644" && entry.mode !== "100755")) {
      rejected.push({ path: entry.path, reason: "not a plain file" })
    } else if (wanted.length >= INCOMING_MAX_FILES) {
      rejected.push({ path: entry.path, reason: `more than ${INCOMING_MAX_FILES} files` })
    } else if (entry.size > maxBytesFor(entry.path)) {
      rejected.push({ path: entry.path, reason: `larger than ${maxBytesFor(entry.path)} bytes` })
    } else {
      wanted.push(entry)
    }
  }
  const blobs = await readBlobs(remote, [...new Set(wanted.map((entry) => entry.sha))])
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const texts = new Map<string, string>()
  for (const entry of wanted) {
    try {
      texts.set(entry.path, decoder.decode(blobs.get(entry.sha) ?? Buffer.alloc(0)))
    } catch {
      rejected.push({ path: entry.path, reason: "not valid UTF-8" })
    }
  }
  // Same checks as the pure module, as a last defence (names, caps).
  const checked = checkIncoming(texts)
  return { files: new Map(checked.accepted), rejected: [...rejected, ...checked.rejected] }
}

// ---------------------------------------------------------------------------
// Building a commit and pushing it
// ---------------------------------------------------------------------------

export interface CommitSpec {
  /** Parent commit (the fetched branch tip); null on an empty branch. */
  readonly parent: string | null
  /** Wiki dir inside the repo (`wiki`). */
  readonly dir: string
  /** Changed files, path relative to `dir`; null removes the file. Everything else in the tree is kept. */
  readonly changes: ReadonlyMap<string, string | null>
  readonly machine: string
  readonly message: string
}

const NULL_SHA = "0000000000000000000000000000000000000000"

/**
 * Builds a commit whose tree is the parent's tree plus `changes` under `dir`, without a working tree: a temporary
 * GIT_INDEX_FILE inside the bare clone. Returns the new commit sha; nothing is pushed or referenced.
 */
export async function buildCommit(remote: GitRemote, spec: CommitSpec): Promise<string> {
  const indexFile = join(remote.gitDir, `apex-index-${process.pid}-${randomUUID()}`)
  const env = { GIT_INDEX_FILE: indexFile }
  try {
    if (spec.parent !== null) await git(remote, ["read-tree", spec.parent], { env })
    const lines: string[] = []
    for (const [path, text] of [...spec.changes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const full = `${spec.dir}/${path}`
      if (text === null) {
        lines.push(`0 ${NULL_SHA}\t${full}`)
        continue
      }
      const blob = await git(remote, ["hash-object", "-w", "--stdin"], { input: text, env })
      lines.push(`100644 ${blob.stdout.toString("utf8").trim()}\t${full}`)
    }
    if (lines.length > 0) await git(remote, ["update-index", "--index-info"], { input: `${lines.join("\n")}\n`, env })
    const tree = (await git(remote, ["write-tree"], { env })).stdout.toString("utf8").trim()
    const identity = {
      GIT_AUTHOR_NAME: "apex-sync",
      GIT_AUTHOR_EMAIL: `apex@${spec.machine}`,
      GIT_COMMITTER_NAME: "apex-sync",
      GIT_COMMITTER_EMAIL: `apex@${spec.machine}`,
    }
    const args = ["commit-tree", tree, ...(spec.parent === null ? [] : ["-p", spec.parent]), "-m", spec.message]
    return (await git(remote, args, { env: { ...env, ...identity } })).stdout.toString("utf8").trim()
  } finally {
    rmSync(indexFile, { force: true })
  }
}

/**
 * Pushes the commit to the branch without force. A non-fast-forward answer is `GitError.kind === "rejected"`:
 * the caller fetches and merges again.
 */
export async function pushCommit(remote: GitRemote, sha: string): Promise<void> {
  await git(remote, ["push", "--quiet", "origin", `${sha}:refs/heads/${remote.branch}`])
}
