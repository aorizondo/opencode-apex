/**
 * Comment-preserving edits of the apex entry in an OpenCode config file (opencode.json / opencode.jsonc).
 *
 * planEdit is pure: text in, edited text out, or a SettingsWriteError. It edits only the `options` of the apex
 * plugin entry, per key, with jsonc-parser (comments, trailing commas and other plugins' entries are kept).
 * commitEdit does the I/O: exclusive lock, content hash check, one 0600 backup, atomic rename through the real
 * path of a symlink, and the file mode kept.
 */

import { createHash, randomBytes } from "node:crypto"
import { chmod, copyFile, mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { applyEdits, findNodeAtLocation, modify, parse as parseJsonc, parseTree, type JSONPath, type Node, type ParseError } from "jsonc-parser"
import { apexPluginEntries, deepMerge, isApexPluginName } from "./config.js"

export type SettingsWriteCode = "unparsable" | "no-entry" | "invalid" | "conflict" | "locked" | "verify"

export class SettingsWriteError extends Error {
  constructor(
    readonly code: SettingsWriteCode,
    message: string,
  ) {
    super(message)
  }
}

export interface EditChange {
  /** Path inside the apex entry's options, e.g. ["modules", "plan"]. */
  readonly path: readonly string[]
  /** `undefined` removes the key (back to the default). */
  readonly value: unknown
}

export interface EditJob {
  readonly changes: readonly EditChange[]
  /** Package string for a new apex entry (used only when createIfMissing). */
  readonly pluginPackage: string
  readonly createIfMissing: boolean
  /** Folder of the config file: relative local-path entries (`./x`) count from it. */
  readonly baseDir?: string
  /** Throws when the resulting options are not valid apex config (zod). */
  readonly validate: (options: Record<string, unknown>) => void
}

type Format = { insertSpaces: boolean; tabSize: number; eol: string }

const PARSE_OPTIONS = { allowTrailingComma: true, disallowComments: false } as const

function formatFor(text: string): Format {
  const eol = text.includes("\r\n") ? "\r\n" : "\n"
  const indent = /^([ \t]+)"/m.exec(text)?.[1]
  if (!indent) return { insertSpaces: true, tabSize: 2, eol }
  if (indent.startsWith("\t")) return { insertSpaces: false, tabSize: 1, eol }
  return { insertSpaces: true, tabSize: indent.length, eol }
}

function parseErrors(text: string): ParseError[] {
  const errors: ParseError[] = []
  parseJsonc(text, errors, PARSE_OPTIONS)
  return errors
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/** Canonical JSON (keys sorted, undefined dropped) for comparisons. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

/** Package string of a plugin entry node: `"pkg"`, `["pkg", {…}]` or `{ "package": "pkg", … }`. */
function packageOf(node: Node): string | undefined {
  if (node.type === "string") return String(node.value)
  if (node.type === "array") {
    const first = node.children?.[0]
    return first?.type === "string" ? String(first.value) : undefined
  }
  if (node.type === "object") {
    const property = node.children?.find((child) => child.children?.[0]?.value === "package")
    const value = property?.children?.[1]?.value
    return typeof value === "string" ? value : undefined
  }
  return undefined
}

export interface ApexEntryLocation {
  readonly list: "plugins" | "plugin"
  readonly index: number
  readonly form: "string" | "array" | "object"
  readonly pkg: string
}

/**
 * Location of the apex entry in a file: the last apex entry of `plugins`, else of the legacy `plugin` array.
 * Null when the file has none.
 */
export function locateApexEntry(text: string, baseDir?: string): ApexEntryLocation | null {
  const root = parseTree(text, [], PARSE_OPTIONS)
  if (!root) return null
  for (const list of ["plugins", "plugin"] as const) {
    const array = findNodeAtLocation(root, [list])
    if (!array || array.type !== "array" || !array.children) continue
    for (let index = array.children.length - 1; index >= 0; index--) {
      const child = array.children[index]!
      const pkg = packageOf(child)
      if (pkg === undefined || !isApexPluginName(pkg, baseDir)) continue
      const form = child.type === "string" ? "string" : child.type === "array" ? "array" : "object"
      return { list, index, form, pkg }
    }
  }
  return null
}

/** Options of the apex entries of a text, merged the way apex loads them. {} when there is no entry. */
export function apexOptionsOfText(text: string, baseDir?: string): Record<string, unknown> {
  const config = (parseJsonc(text, [], PARSE_OPTIONS) ?? {}) as Record<string, unknown>
  return apexPluginEntries(config, baseDir).reduce<Record<string, unknown>>((acc, entry) => deepMerge(acc, entry), {})
}

/** The config with every apex entry removed: what must stay byte-for-byte equal in meaning after an edit. */
function withoutApexEntries(config: Record<string, unknown>, baseDir?: string): Record<string, unknown> {
  const copy = clone(config)
  for (const key of ["plugins", "plugin"] as const) {
    const list = copy[key]
    if (!Array.isArray(list)) continue
    const rest = list.filter((item) => {
      if (typeof item === "string") return !isApexPluginName(item, baseDir)
      if (Array.isArray(item)) return !isApexPluginName(item[0], baseDir)
      if (isPlainObject(item)) return !isApexPluginName(item.package, baseDir)
      return true
    })
    if (rest.length > 0) copy[key] = rest
    else delete copy[key]
  }
  return copy
}

function setPath(target: Record<string, unknown>, path: readonly string[], value: unknown): void {
  let current = target
  for (const segment of path.slice(0, -1)) {
    if (!isPlainObject(current[segment])) current[segment] = {}
    current = current[segment] as Record<string, unknown>
  }
  const last = path[path.length - 1]!
  if (value === undefined) delete current[last]
  else current[last] = value
}

/**
 * Applies the changes to the text of an OpenCode config file and returns the new text. Throws
 * SettingsWriteError when the file does not parse, has no apex entry (and createIfMissing is off), the result is
 * invalid, or the edit would change anything outside the apex entry.
 */
export function planEdit(before: string, job: EditJob): string {
  const source = before.trim().length === 0 ? "{}" : before
  if (parseErrors(source).length > 0) throw new SettingsWriteError("unparsable", "config file does not parse: refused")
  const rootValue = parseJsonc(source, [], PARSE_OPTIONS)
  if (!isPlainObject(rootValue)) throw new SettingsWriteError("unparsable", "config file root is not an object: refused")

  let text = source
  const format: Format = formatFor(source)
  const set = (path: JSONPath, value: unknown) => {
    text = applyEdits(text, modify(text, path, value, { formattingOptions: format }))
  }
  const nodeAt = (path: JSONPath) => findNodeAtLocation(parseTree(text, [], PARSE_OPTIONS)!, path)

  let location = locateApexEntry(text, job.baseDir)
  if (!location) {
    if (!job.createIfMissing) throw new SettingsWriteError("no-entry", "no apex entry in this file")
    if (!nodeAt(["plugins"])) set(["plugins"], [])
    set(["plugins", -1], { package: job.pluginPackage, options: {} })
    location = locateApexEntry(text, job.baseDir)!
  }

  // Each form gets an options object: an object entry's `options`, an array entry's second item, or a bare
  // string turned into an object entry.
  const entry: JSONPath = [location.list, location.index]
  if (location.form === "string") {
    set(entry, { package: location.pkg, options: {} })
  } else if (location.form === "object") {
    if (!nodeAt([...entry, "options"])) set([...entry, "options"], {})
  } else if (!nodeAt([...entry, 1])) {
    set([...entry, 1], {})
  }
  const optionsPath: JSONPath = location.form === "array" ? [...entry, 1] : [...entry, "options"]

  for (const change of job.changes) {
    // Missing or non-object parents become objects, one level at a time.
    for (let depth = 1; depth < change.path.length; depth++) {
      const parent: JSONPath = [...optionsPath, ...change.path.slice(0, depth)]
      const node = nodeAt(parent)
      if (!node || node.type !== "object") set(parent, {})
    }
    set([...optionsPath, ...change.path], change.value)
  }

  // Verification before anything is written: parses, nothing outside the apex entry moved, options as requested, valid.
  if (parseErrors(text).length > 0) throw new SettingsWriteError("verify", "edited config does not parse: not written")
  const beforeConfig = (parseJsonc(source, [], PARSE_OPTIONS) ?? {}) as Record<string, unknown>
  const afterConfig = (parseJsonc(text, [], PARSE_OPTIONS) ?? {}) as Record<string, unknown>
  if (canonical(withoutApexEntries(beforeConfig, job.baseDir)) !== canonical(withoutApexEntries(afterConfig, job.baseDir))) {
    throw new SettingsWriteError("verify", "edit changed content outside the apex entry: not written")
  }
  const expected = clone(apexOptionsOfText(source, job.baseDir))
  for (const change of job.changes) setPath(expected, change.path, change.value)
  const options = apexOptionsOfText(text, job.baseDir)
  if (canonical(options) !== canonical(expected)) throw new SettingsWriteError("verify", "edited options differ from the request: not written")
  try {
    job.validate(options)
  } catch (error) {
    throw new SettingsWriteError("invalid", error instanceof Error ? error.message : String(error))
  }
  return text
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

/** Reads a file's text, or "" when it does not exist. */
export async function readConfigText(file: string): Promise<string> {
  try {
    return await readFile(file, "utf-8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""
    throw error
  }
}

/** A lock older than this is a crashed write: it is removed (same rule as the credential store, core/cred-store.ts). */
const LOCK_STALE_MS = 30_000

/** Exclusive lock next to the file (`wx`), a few short retries, a stale lock recovered, removed in `finally`. */
export async function withLock<T>(path: string, run: () => Promise<T>): Promise<T> {
  const lock = `${path}.apex.lock`
  let acquired = false
  // At most one stale removal per write; every other path waits and counts as an attempt, so the loop always ends.
  let removedStale = false
  for (let attempt = 0; attempt < 20 && !acquired; attempt++) {
    try {
      await (await open(lock, "wx")).close()
      acquired = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      try {
        if (!removedStale && Date.now() - (await stat(lock)).mtimeMs > LOCK_STALE_MS) {
          removedStale = true
          await rm(lock, { force: true })
          attempt--
          continue
        }
      } catch (inner) {
        // The lock vanished between the open and the stat: retry without counting. Any other error (a lock that is a
        // directory, no permission) falls through to the wait and the attempt limit.
        if ((inner as NodeJS.ErrnoException).code === "ENOENT" && !removedStale) {
          removedStale = true
          attempt--
          continue
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }
  if (!acquired) throw new SettingsWriteError("locked", "config file is locked by another write: try again")
  try {
    return await run()
  } finally {
    await rm(lock, { force: true })
  }
}

/**
 * Writes `after` to `file` if its content still hashes to `expectedHash` (the text the plan was made from).
 * Follows symlinks to the real path, keeps the file mode, keeps one backup (`<file>.apex.bak`, 0600) and
 * renames a temp file over the target. The result is read back and must equal `after`.
 */
export async function commitEdit(file: string, expectedHash: string, after: string): Promise<void> {
  let real = file
  try {
    real = await realpath(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    // A new file: its directory may not exist yet (e.g. <project>/.opencode/).
    await mkdir(dirname(file), { recursive: true })
  }
  await withLock(real, async () => {
    const current = await readConfigText(real)
    if (sha256(current) !== expectedHash) throw new SettingsWriteError("conflict", "config file changed since it was read: not written")
    let mode = 0o600
    let exists = true
    try {
      mode = (await stat(real)).mode & 0o777
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      exists = false
    }
    if (exists) {
      const backup = `${real}.apex.bak`
      await copyFile(real, backup)
      await chmod(backup, 0o600)
    }
    const tmp = join(dirname(real), `.${basename(real)}.apex-${process.pid}-${randomBytes(4).toString("hex")}.tmp`)
    try {
      await writeFile(tmp, after, { mode: 0o600 })
      await chmod(tmp, mode)
      await rename(tmp, real)
    } catch (error) {
      await rm(tmp, { force: true })
      throw error
    }
    if ((await readConfigText(real)) !== after) throw new SettingsWriteError("verify", "config file does not read back as written")
  })
}
