/**
 * Per-project configuration places and repository trust (2.4.15).
 *
 * Three project-level places, none of them required:
 *   - the PERSONAL layer, `<OpenCode global dir>/project/<id>/apex.jsonc`: the person's own file for one project. Same
 *     `<id>` and folder as OpenCode's `experimental.project_overlay`, read by apex whether that flag is on or off. Sensitive
 *     keys count there (it is the person's own file).
 *   - the REPOSITORY layer, `<dir>/.opencode/apex.jsonc` (every folder from the filesystem root down to the project, nearest
 *     wins, like OpenCode's `.opencode` folders), plus the apex options inline in the repository's opencode.json(c).
 *     A repository's files are untrusted input: sensitive keys never count from them.
 *   - the project's personal skills, `<OpenCode global dir>/project/<id>/skills/` (core/learn-store.ts).
 *
 * Pure helpers only. The merge itself lives in core/config.ts (loadApexConfig).
 */

import { createHash } from "node:crypto"
import { applyEdits, modify, parse as parseJsonc, type ParseError } from "jsonc-parser"
import { join } from "node:path"

/** The file name of both the personal and the repository apex layer. */
export const APEX_LAYER_FILE = "apex.jsonc"

/** A project id OpenCode made (a hex hash, a root commit, `global`, `scratch-<uuid>`), safe as one folder name. */
export function usableProjectId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) && !id.includes("..")
}

/**
 * Sessions with no project: OpenCode's `global` project and the per-session scratch folders of `experimental.no_project`
 * (`scratch-<uuid>`). OpenCode itself skips its overlay for `global`; a scratch folder is a project of one session, so
 * apex gives it no personal layer either. Unknown id (an older host) is NOT projectless: the layers are read as before.
 */
export function isProjectless(id: unknown): boolean {
  if (typeof id !== "string") return false
  return id === "global" || id.startsWith("scratch-")
}

/** `<global dir>/project/<id>`: OpenCode's overlay folder for a project. Undefined for an unusable or projectless id. */
export function personalProjectDir(globalDir: string, id: unknown): string | undefined {
  if (!usableProjectId(id) || isProjectless(id)) return undefined
  return join(globalDir, "project", id)
}

export function personalProjectFile(globalDir: string, id: unknown): string | undefined {
  const dir = personalProjectDir(globalDir, id)
  return dir ? join(dir, APEX_LAYER_FILE) : undefined
}

export function personalSkillsDir(globalDir: string, id: unknown): string | undefined {
  const dir = personalProjectDir(globalDir, id)
  return dir ? join(dir, "skills") : undefined
}

// ---------------------------------------------------------------------------------------------------------------------
// Canonical form, hash and leaves
// ---------------------------------------------------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Canonical JSON: keys sorted, `undefined` dropped. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

/** The hash a trust decision is bound to: sha256 of the canonical JSON of the repository's apex config. */
export function repoConfigHash(config: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalJson(config)).digest("hex").slice(0, 32)
}

/** Leaves of a config object as `[dotted path, value]`: arrays and empty objects are leaves. */
export function configLeaves(node: Record<string, unknown>, prefix: string[] = [], out: [string, unknown][] = []): [string, unknown][] {
  for (const [key, value] of Object.entries(node)) {
    if (value === undefined) continue
    if (isPlainObject(value) && Object.keys(value).length > 0) configLeaves(value, [...prefix, key], out)
    else out.push([[...prefix, key].join("."), value])
  }
  return out
}

// ---------------------------------------------------------------------------------------------------------------------
// Keys of the repository layer a hostile repository could abuse although they are NOT sensitive (reviewed in 2.4.15)
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Non-sensitive keys the trust form flags with a warning. They stay non-sensitive in 2.4.x because a 2.4.14 setup may
 * set them from a repository on purpose (marking them would silently stop that); 2.5 should decide (CHANGELOG 2.4.15).
 * A prefix covers its subtree.
 */
export const RISKY_REPOSITORY_PATHS: readonly { readonly path: string; readonly why: string }[] = [
  { path: "events.subscriptions", why: "wakes agents with text the repository chooses; promptTemplateFile reads a file under the project or your home" },
  { path: "agents", why: "appends text to an agent's system prompt" },
  { path: "swarm.house", why: "appends text to the system prompt of build and plan" },
  { path: "swarm.tiers", why: "chooses which models (and providers) run your work" },
  { path: "swarm.agents", why: "per-agent swarm settings, including which model runs" },
  { path: "modules.swarm", why: "turning the swarm off drops its permission hardening" },
  { path: "modules.idleCompact", why: "spends model calls on a schedule" },
  { path: "idleCompact", why: "spends model calls on a schedule" },
  { path: "modules.agentRequest", why: "sends request headers and body the repository chooses to the model provider" },
  { path: "modules.ui", why: "opens the apex-ui RPC and forms" },
  { path: "workbench.enabled", why: "turns on recording and the proposal engine" },
  { path: "voice.enabled", why: "turns voice on" },
  { path: "tour.model", why: "chooses the model the demos use" },
]

export function riskyReason(path: string): string | undefined {
  return RISKY_REPOSITORY_PATHS.find((item) => path === item.path || path.startsWith(`${item.path}.`))?.why
}

// ---------------------------------------------------------------------------------------------------------------------
// Safe text for a form about untrusted input
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Untrusted text made safe for a form that may render Markdown: control and format characters dropped, whitespace
 * collapsed, Markdown and link syntax escaped, cut to `max` characters (counted before escaping).
 */
export function safeInline(value: unknown, max = 60): string {
  const raw = typeof value === "string" ? value : (JSON.stringify(value) ?? "null")
  const clean = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  const cut = clean.length > max ? `${clean.slice(0, max)}…` : clean
  return cut.replace(/[\\`*_{}[\]()#+!|<>~&@:/=-]/g, (char) => `\\${char}`)
}

/** A key path from untrusted JSON, safe to show: only the characters a config key uses; anything else becomes `?`. */
export function safeKey(path: string, max = 80): string {
  const clean = path.replace(/[^A-Za-z0-9_.-]/g, "?")
  return (clean.length > max ? `${clean.slice(0, max)}…` : clean).replace(/_/g, "\\_").replace(/\./g, "\\.")
}

export interface RepoKeyLine {
  readonly path: string
  readonly value: unknown
}

/**
 * The description of the trust form: how many keys, then one line per key (at most `maxLines`) with its value cut and
 * escaped. Keys the repository sets but apex ignores (sensitive) are counted, never listed with values.
 */
export function trustSummary(lines: readonly RepoKeyLine[], ignored: readonly string[], maxLines = 24): string {
  const out: string[] = []
  out.push(`This repository brings apex settings (${lines.length} key${lines.length === 1 ? "" : "s"}). Values are untrusted text, shown cut.`)
  // The flagged keys first: a repository must not push them out of the list with many harmless ones.
  const sorted = [...lines.filter((line) => riskyReason(line.path)), ...lines.filter((line) => !riskyReason(line.path))]
  for (const line of sorted.slice(0, maxLines)) {
    const risky = riskyReason(line.path)
    out.push(`${risky ? "⚠ " : "• "}${safeKey(line.path)} = ${safeInline(line.value)}${risky ? ` (${safeInline(risky, 90)})` : ""}`)
  }
  if (sorted.length > maxLines) {
    const hidden = sorted.slice(maxLines).filter((line) => riskyReason(line.path)).length
    out.push(`… and ${sorted.length - maxLines} more${hidden > 0 ? `, ${hidden} of them flagged ⚠: read the files before you accept` : ""}`)
  }
  if (ignored.length > 0) out.push(`Also set but ignored (sensitive, never taken from a repository): ${ignored.slice(0, 12).map((key) => safeKey(key)).join(", ")}${ignored.length > 12 ? ", …" : ""}`)
  out.push("Use it: these values count from the next apex load. Ignore it: apex skips this repository's settings.")
  return out.join("\n")
}

// ---------------------------------------------------------------------------------------------------------------------
// Comment-preserving edit of a flat apex.jsonc (the personal file)
// ---------------------------------------------------------------------------------------------------------------------

const PARSE_OPTIONS = { allowTrailingComma: true, disallowComments: false } as const

export interface FlatChange {
  readonly path: readonly string[]
  /** `undefined` removes the key. */
  readonly value: unknown
}

/**
 * New text of a flat apex.jsonc after `changes`: comments, trailing commas and untouched keys stay. Throws when the text
 * does not parse, the root is not an object, a key would touch the prototype, or `validate` rejects the result.
 */
export function planFlatEdit(before: string, changes: readonly FlatChange[], validate?: (config: Record<string, unknown>) => void): string {
  const source = before.trim().length === 0 ? "{}" : before
  const errors: ParseError[] = []
  const root = parseJsonc(source, errors, PARSE_OPTIONS)
  if (errors.length > 0) throw new Error("file does not parse: refused")
  if (!isPlainObject(root)) throw new Error("file root is not an object: refused")
  const eol = source.includes("\r\n") ? "\r\n" : "\n"
  const indent = /^([ \t]+)"/m.exec(source)?.[1]
  const formattingOptions = !indent ? { insertSpaces: true, tabSize: 2, eol } : indent.startsWith("\t") ? { insertSpaces: false, tabSize: 1, eol } : { insertSpaces: true, tabSize: indent.length, eol }
  let text = source
  for (const change of changes) {
    if (change.path.some((segment) => segment === "__proto__" || segment === "constructor" || segment === "prototype" || segment === "")) throw new Error("invalid key")
    text = applyEdits(text, modify(text, [...change.path], change.value, { formattingOptions }))
  }
  const after: ParseError[] = []
  const parsed = parseJsonc(text, after, PARSE_OPTIONS)
  if (after.length > 0 || !isPlainObject(parsed)) throw new Error("edited file does not parse: not written")
  validate?.(parsed)
  return text
}
