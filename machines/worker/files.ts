// The eight file calls of the machine wire protocol, with the semantics of OpenCode's `Environment.Files`:
// content operations (`read`, `list`) follow a final symlink, metadata (`stat`, the entry types `list` returns) do not.

import fs from "node:fs/promises"
import type { Dirent, Stats } from "node:fs"
import os from "node:os"
import path from "node:path"

export type FileType = "file" | "directory" | "symlink" | "other"
export interface FileInfo {
  readonly type: FileType
  readonly size: number
  readonly mtimeMs: number
}

export type FsError =
  | { readonly kind: "not_found" | "failed"; readonly message: string }
  | { readonly kind: "wrong_kind"; readonly message: string; readonly actual: FileType }

export class FsFailure extends Error {
  constructor(readonly detail: FsError) {
    super(detail.message)
  }
}

export type FileCall =
  | { readonly call: "stat" | "list" | "remove" | "mkdir"; readonly path: string }
  | { readonly call: "read"; readonly path: string; readonly range?: { readonly offset: number; readonly length: number } }
  | { readonly call: "write" | "append"; readonly path: string; readonly bytes: string }
  | { readonly call: "move"; readonly from: string; readonly to: string }

/** A whole-file read past this is refused: the caller pages with ranges. Keeps one reply well inside the link's cap. */
export const MAX_READ = 96 * 1024 * 1024
const CHUNK = 64 * 1024

const fileType = (entry: Pick<Stats | Dirent, "isFile" | "isDirectory" | "isSymbolicLink">): FileType => {
  if (entry.isFile()) return "file"
  if (entry.isDirectory()) return "directory"
  if (entry.isSymbolicLink()) return "symlink"
  return "other"
}

const info = (stats: Stats): FileInfo => ({ type: fileType(stats), size: stats.size, mtimeMs: stats.mtimeMs })

const isMissing = (cause: unknown) =>
  typeof cause === "object" &&
  cause !== null &&
  "code" in cause &&
  (cause.code === "ENOENT" || cause.code === "ENOTDIR")

const describe = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

/** Runs `run`, turning a missing path into `not_found` when the call's contract allows it and anything else into `failed`. */
const attempt = async <A>(run: () => Promise<A>, missing: boolean): Promise<A> => {
  try {
    return await run()
  } catch (cause) {
    if (cause instanceof FsFailure) throw cause
    throw new FsFailure({ kind: missing && isMissing(cause) ? "not_found" : "failed", message: describe(cause) })
  }
}

/** `~` and `~/x` start at this machine's home; a relative path does too, since a worker has no meaningful cwd. */
export const resolvePath = (value: string) => {
  if (value === "~") return os.homedir()
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(os.homedir(), value.slice(2))
  return path.isAbsolute(value) ? value : path.join(os.homedir(), value)
}

const validRange = (range: { readonly offset: number; readonly length: number }) =>
  Number.isSafeInteger(range.offset) && range.offset >= 0 && Number.isSafeInteger(range.length) && range.length >= 0

const readRange = async (target: string, offset: number, limit: number, sized: boolean) => {
  const handle = await fs.open(target, "r")
  try {
    const chunks: Buffer[] = []
    let total = 0
    while (total < limit) {
      const size = sized ? limit - total : Math.min(CHUNK, limit - total)
      const scratch = Buffer.allocUnsafe(size)
      const { bytesRead } = await handle.read(scratch, 0, size, offset + total)
      if (bytesRead === 0) break
      chunks.push(bytesRead === size ? scratch : scratch.subarray(0, bytesRead))
      total += bytesRead
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total)
  } finally {
    await handle.close()
  }
}

const move = async (from: string, to: string) => {
  await attempt(() => fs.lstat(from), true)
  const destination = await fs.lstat(to).then(
    (stats) => (stats.isDirectory() ? path.join(to, path.basename(from)) : to),
    () => to,
  )
  await attempt(async () => {
    try {
      await fs.rename(from, destination)
    } catch (cause) {
      // A rename cannot cross filesystems, which a build cache or a scratch volume often is.
      if (typeof cause !== "object" || cause === null || !("code" in cause) || cause.code !== "EXDEV") throw cause
      await fs.cp(from, destination, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true })
      await fs.rm(from, { recursive: true, force: true })
    }
  }, false)
}

/** Answers one file call with the wire result: `null`, a `FileInfo`, a listing, or `{ info, bytes }` in base64. */
export const fileCall = async (call: FileCall): Promise<unknown> => {
  switch (call.call) {
    case "stat":
      return info(await attempt(() => fs.lstat(resolvePath(call.path)), true))
    case "list": {
      const target = resolvePath(call.path)
      const stats = await attempt(() => fs.stat(target), true)
      if (!stats.isDirectory())
        throw new FsFailure({ kind: "wrong_kind", message: `${call.path} is not a directory`, actual: fileType(stats) })
      const entries = await attempt(() => fs.readdir(target, { withFileTypes: true }), true)
      return entries.map((entry) => ({ name: entry.name, type: fileType(entry) }))
    }
    case "read": {
      const target = resolvePath(call.path)
      if (call.range !== undefined && !validRange(call.range))
        throw new FsFailure({ kind: "failed", message: "Invalid read range" })
      const stats = await attempt(() => fs.stat(target), true)
      if (!stats.isFile())
        throw new FsFailure({ kind: "wrong_kind", message: `${call.path} is not a file`, actual: fileType(stats) })
      const range = call.range
      if (range === undefined) {
        if (stats.size > MAX_READ)
          throw new FsFailure({
            kind: "failed",
            message: `File is ${stats.size} bytes, over the ${MAX_READ}-byte limit of a whole read; read it in ranges`,
          })
        const bytes = await attempt(() => fs.readFile(target), true)
        return { info: info(stats), bytes: bytes.toString("base64") }
      }
      // A zero-size entry may be a procfs or sysfs file whose contents only exist as they are read.
      const limit =
        stats.size > 0
          ? Math.max(0, Math.min(range.length, stats.size - range.offset))
          : Math.min(range.length, Number.MAX_SAFE_INTEGER - range.offset)
      if (Math.min(limit, range.length) > MAX_READ)
        throw new FsFailure({ kind: "failed", message: `A read range is at most ${MAX_READ} bytes` })
      if (limit === 0) return { info: info(stats), bytes: "" }
      const bytes = await attempt(() => readRange(target, range.offset, limit, stats.size > 0), true)
      return { info: info(stats), bytes: bytes.toString("base64") }
    }
    case "write": {
      const target = resolvePath(call.path)
      await attempt(async () => {
        await fs.mkdir(path.dirname(target), { recursive: true })
        await fs.writeFile(target, Buffer.from(call.bytes, "base64"))
      }, false)
      return null
    }
    case "append":
      await attempt(() => fs.appendFile(resolvePath(call.path), Buffer.from(call.bytes, "base64")), false)
      return null
    case "remove":
      await attempt(() => fs.rm(resolvePath(call.path), { recursive: true, force: true }), false)
      return null
    case "mkdir":
      await attempt(() => fs.mkdir(resolvePath(call.path), { recursive: true }), false)
      return null
    case "move":
      await move(resolvePath(call.from), resolvePath(call.to))
      return null
  }
}

/** Calls that change the filesystem are answered in the order they arrive; reads run alongside. */
export const mutates = (call: FileCall) => call.call !== "stat" && call.call !== "list" && call.call !== "read"
