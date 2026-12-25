/**
 * Terms the tuner may learn because they are KNOWN: names of the person's project folders, the repository names in their git
 * remotes and the names of their dependencies. Terms already in Hex's list and terms the person confirmed are added by the caller.
 * Reads files only; nothing here talks to OpenCode or Hex.
 */
import { existsSync, readFileSync } from "node:fs"
import { basename, join } from "node:path"
import { isOrdinary, keyOf, words } from "./hex-diff.js"

const read = (file: string): string => {
  try {
    return existsSync(file) ? readFileSync(file, "utf8").slice(0, 400_000) : ""
  } catch {
    return ""
  }
}

/** `name`, `@scope/name`, `name-extra` → the words people say: "name", "name extra". Plain words everybody knows are left out. */
function worthy(name: string): string | undefined {
  const clean = name.replace(/^@[^/]+\//, "").replace(/\.git$/, "").trim()
  const spoken = words(clean.replace(/[-_.]/g, " "))
  if (spoken.length === 0 || spoken.length > 4 || spoken.join("").length < 4) return undefined
  if (spoken.every(isOrdinary)) return undefined
  return clean
}

export function remoteNames(gitConfig: string): string[] {
  const out: string[] = []
  for (const m of gitConfig.matchAll(/^\s*url\s*=\s*(.+)$/gm)) {
    const last = m[1]!.trim().replace(/\/+$/, "").split(/[/:]/).pop()
    if (last) out.push(last)
  }
  return out
}

export function dependencyNames(directory: string): string[] {
  const out: string[] = []
  try {
    const pkg = JSON.parse(read(join(directory, "package.json")) || "{}") as Record<string, unknown>
    for (const key of ["dependencies", "devDependencies", "peerDependencies"]) out.push(...Object.keys((pkg[key] as object | undefined) ?? {}))
  } catch {
    // A broken package.json says nothing.
  }
  for (const array of read(join(directory, "pyproject.toml")).matchAll(/dependencies\s*=\s*\[([\s\S]*?)\]/g)) for (const m of array[1]!.matchAll(/"([A-Za-z][A-Za-z0-9._-]+)/g)) out.push(m[1]!)
  for (const m of read(join(directory, "requirements.txt")).matchAll(/^([A-Za-z][A-Za-z0-9._-]+)/gm)) out.push(m[1]!)
  const cargo = read(join(directory, "Cargo.toml"))
  const deps = cargo.split(/^\[/m).filter((block) => /^(dev-|build-)?dependencies\]/.test(block))
  for (const block of deps) for (const m of block.matchAll(/^([A-Za-z][A-Za-z0-9_-]+)\s*=/gm)) out.push(m[1]!)
  return out
}

/** key (`keyOf`) → the term as it is spelled, for the given project folders. */
export function knownTerms(directories: readonly string[]): Map<string, string> {
  const known = new Map<string, string>()
  const add = (name: string): void => {
    const term = worthy(name)
    if (term && !known.has(keyOf(term))) known.set(keyOf(term), term)
  }
  for (const directory of directories) {
    add(basename(directory))
    for (const remote of remoteNames(read(join(directory, ".git", "config")))) add(remote)
    for (const dep of dependencyNames(directory)) add(dep)
  }
  return known
}
