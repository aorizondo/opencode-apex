/**
 * Which plan steps an edit touches (plan.checks and plan.progress, 2.4.12). Pure: no I/O.
 *
 * A step's `files` are paths or globs relative to the project (`src/auth/*.ts`, `docs/**`, `README.md`). An edit tool
 * call names the file it changes; `touchedPaths` reads those names and `stepsTouching` says which steps they match.
 * What a shell command changes is not seen (apex does not parse commands): a check that depends on one is still run
 * when the step is marked done.
 */
import { isAbsolute, relative, resolve, sep } from "node:path"
import type { PlanState } from "./plan-tree.js"

/** Tools whose input names the files they change. */
export const EDIT_TOOLS = ["write", "edit", "patch", "apply_patch"] as const

const REGEX_CACHE = new Map<string, RegExp>()

/** `*` any run inside a segment, `**` any run across segments, `?` one character; the rest is literal. */
export function globToRegExp(glob: string): RegExp {
  const cached = REGEX_CACHE.get(glob)
  if (cached) return cached
  let out = ""
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // `**/` also matches nothing: `src/**/x.ts` matches `src/x.ts`.
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?"
          i += 2
        } else {
          out += ".*"
          i += 1
        }
      } else out += "[^/]*"
    } else if (c === "?") out += "[^/]"
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&")
  }
  const regex = new RegExp(`^${out}$`)
  if (REGEX_CACHE.size > 500) REGEX_CACHE.clear()
  REGEX_CACHE.set(glob, regex)
  return regex
}

/** A project-relative, forward-slash path, or undefined when the file is outside the project. */
export function relativeTo(directory: string, file: string): string | undefined {
  const abs = isAbsolute(file) ? file : resolve(directory, file)
  const rel = relative(directory, abs)
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined
  return sep === "/" ? rel : rel.split(sep).join("/")
}

/** True when `rel` matches one of the step's patterns. A pattern without a glob character also matches the folder it names. */
export function matchesFiles(patterns: readonly string[] | undefined, rel: string): boolean {
  for (const raw of patterns ?? []) {
    const pattern = raw.trim().replace(/^\.\//, "").replace(/\/+$/, "")
    if (!pattern) continue
    if (globToRegExp(pattern).test(rel)) return true
    if (!/[*?]/.test(pattern) && rel.startsWith(`${pattern}/`)) return true
  }
  return false
}

/** Files an edit-tool call changes, as the model passed them (absolute or relative). */
export function touchedPaths(tool: string, input: unknown): string[] {
  if (!(EDIT_TOOLS as readonly string[]).includes(tool)) return []
  const raw = (input ?? {}) as Record<string, unknown>
  const direct = [raw.filePath, raw.path, raw.file].filter((value): value is string => typeof value === "string" && value.length > 0)
  if (direct.length) return direct
  // `patch` / `apply_patch`: the paths are in the patch text, one header per file.
  const text = [raw.patchText, raw.patch, raw.input, raw.diff].find((value): value is string => typeof value === "string")
  if (!text) return []
  const out = new Set<string>()
  for (const match of text.matchAll(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$/gm)) out.add(match[1]!.trim())
  for (const match of text.matchAll(/^\+\+\+ (?:b\/)?(\S+)/gm)) if (match[1] !== "/dev/null") out.add(match[1]!)
  return [...out]
}

/** IDs of the steps whose `files` match any of the changed paths (project-relative). Steps without `files` never match. */
export function stepsTouching(plan: PlanState, relPaths: readonly string[]): number[] {
  if (relPaths.length === 0) return []
  return plan.steps.filter((step) => step.files?.length && relPaths.some((rel) => matchesFiles(step.files, rel))).map((step) => step.id)
}
