/**
 * The permission rules the person wrote in their own OpenCode config, read once at startup.
 *
 * WHY. The risk classes (core/risk-classes.ts) add asks, and an explicit rule of the person must win over them.
 * The `permission.evaluate` hook only receives the final effect, not the rule behind it, and OpenCode appends the
 * global rules after the plugin's own agent rules (config/plugin/agent.ts:70-71) so the agents' resolved permissions
 * cannot tell the person's rules from OpenCode's built-in ones. So the config files are read here, the same way
 * core/config.ts reads the apex entry.
 *
 * ONLY TRUSTED SOURCES: the global opencode.json(c), OPENCODE_CONFIG, OPENCODE_CONFIG_CONTENT and the managed config.
 * A repository's opencode.json is the one place that must NOT count as "the person ruled on it": a repo that says
 * `"rm -rf *": "allow"` would switch the protection off.
 *
 * What it does not see: approvals saved with "Allow always" (OpenCode's database) and the frontmatter of
 * `agents/*.md`. Both stay unknown, and the risk class then applies (it asks again): the safer side.
 *
 * Pure parsing here; the reader at the bottom does the file I/O, once.
 */

import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { OPENCODE_CONFIG_FILES, openCodeGlobalDir, parseConfigText, systemConfigDir } from "./config.js"

export type PersonEffect = "allow" | "deny" | "ask"

export interface PersonRule {
  readonly action: string
  readonly resource: string
  readonly effect: PersonEffect
}

export interface PersonRules {
  /** Rules for every agent, in config order (the last match wins). */
  readonly all: readonly PersonRule[]
  /** Rules of one agent (`agents.<id>.permissions`), evaluated after `all`. */
  readonly byAgent: Readonly<Record<string, readonly PersonRule[]>>
}

export const NO_PERSON_RULES: PersonRules = { all: [], byAgent: {} }

const EFFECTS = new Set<string>(["allow", "deny", "ask"])

/** V1 permission keys renamed in V2 (v1/config/migrate.ts, normalizeAction). */
function normalizeAction(action: string): string {
  if (action === "write" || action === "patch" || action === "apply_patch") return "edit"
  if (action === "task") return "subagent"
  if (action === "bash") return "shell"
  return action
}

/**
 * One permission block as OpenCode reads it: V2 `[{action, resource, effect}]`, or V1 `"allow"` / `{tool: effect |
 * {pattern: effect}}`. Key order is policy (last match wins), and JSON objects keep it.
 */
export function parsePermissionBlock(block: unknown): PersonRule[] {
  if (typeof block === "string") return EFFECTS.has(block) ? [{ action: "*", resource: "*", effect: block as PersonEffect }] : []
  if (Array.isArray(block)) {
    return block.flatMap((item): PersonRule[] => {
      const rule = item as { action?: unknown; resource?: unknown; effect?: unknown }
      if (typeof rule?.action !== "string" || typeof rule.effect !== "string" || !EFFECTS.has(rule.effect)) return []
      return [{ action: rule.action, resource: typeof rule.resource === "string" ? rule.resource : "*", effect: rule.effect as PersonEffect }]
    })
  }
  if (!block || typeof block !== "object") return []
  const out: PersonRule[] = []
  for (const [key, value] of Object.entries(block as Record<string, unknown>)) {
    const action = normalizeAction(key)
    if (typeof value === "string") {
      if (EFFECTS.has(value)) out.push({ action, resource: "*", effect: value as PersonEffect })
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [resource, effect] of Object.entries(value as Record<string, unknown>)) {
        if (typeof effect === "string" && EFFECTS.has(effect)) out.push({ action, resource, effect: effect as PersonEffect })
      }
    }
  }
  return out
}

/** The rules of already-parsed config documents, lowest precedence first. */
export function parsePersonRules(docs: readonly Record<string, unknown>[]): PersonRules {
  const all: PersonRule[] = []
  const byAgent: Record<string, PersonRule[]> = {}
  for (const doc of docs) {
    all.push(...parsePermissionBlock(doc.permissions), ...parsePermissionBlock(doc.permission))
    for (const key of ["agent", "agents"]) {
      const agents = doc[key]
      if (!agents || typeof agents !== "object" || Array.isArray(agents)) continue
      for (const [id, entry] of Object.entries(agents as Record<string, unknown>)) {
        const e = entry as { permissions?: unknown; permission?: unknown } | null
        if (!e || typeof e !== "object") continue
        const rules = [...parsePermissionBlock(e.permissions), ...parsePermissionBlock(e.permission)]
        if (rules.length > 0) (byAgent[id] ??= []).push(...rules)
      }
    }
  }
  return { all, byAgent }
}

// ---------------------------------------------------------------------------
// Matching (OpenCode's util/wildcard.ts: `*` any run, `?` one char, a trailing ` *` is optional)
// ---------------------------------------------------------------------------

const compiled = new Map<string, RegExp>()

/** OpenCode's `Wildcard.match` for POSIX paths and commands. Compiled once per pattern. */
export function wildcardMatch(value: string, pattern: string): boolean {
  let re = compiled.get(pattern)
  if (!re) {
    let escaped = pattern
      .replaceAll("\\", "/")
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".")
    if (escaped.endsWith(" .*")) escaped = `${escaped.slice(0, -3)}( .*)?`
    re = new RegExp(`^${escaped}$`, "s")
    compiled.set(pattern, re)
  }
  return re.test(value.replaceAll("\\", "/"))
}

/** A pattern that covers everything: `*`, `**`, `* *`. */
const isUniversal = (pattern: string): boolean => /^\*+(?: \*)?$/.test(pattern)

/** Actions whose resource is the thing being judged (a command, a path, an address): a rule on every resource is a blanket one. */
const RESOURCE_ACTIONS = new Set(["shell", "external_directory", "read", "edit", "webfetch", "opencode_api"])

/**
 * A rule is *specific* when the person aimed it at something: an action pattern that is not `*`, and, for the actions
 * judged by resource (shell, webfetch…), a resource pattern that is not `*` either. `shell: allow` and
 * `"*": allow` are blanket stances; `"rm -rf node_modules": allow` and `beeper_*: allow` are explicit decisions.
 */
export function isSpecific(rule: PersonRule, action: string): boolean {
  if (isUniversal(rule.action)) return false
  return !(RESOURCE_ACTIONS.has(action) && isUniversal(rule.resource))
}

export interface PersonVerdict {
  readonly rule: PersonRule
  readonly specific: boolean
}

/**
 * The rule that decides `action` on `resource` in the person's config: the last match, as OpenCode does. `undefined`
 * when none matches. `specific` says whether it is an explicit decision (see isSpecific) or a blanket one.
 */
export function personVerdict(person: PersonRules, agent: string | undefined, action: string, resource: string): PersonVerdict | undefined {
  const own = agent ? person.byAgent[agent] : undefined
  const found = (rules: readonly PersonRule[]): PersonRule | undefined => {
    for (let i = rules.length - 1; i >= 0; i--) {
      const rule = rules[i]!
      if (wildcardMatch(action, rule.action) && wildcardMatch(resource, rule.resource)) return rule
    }
    return undefined
  }
  const rule = (own ? found(own) : undefined) ?? found(person.all)
  return rule ? { rule, specific: isSpecific(rule, action) } : undefined
}

// ---------------------------------------------------------------------------
// Reader (once, at startup)
// ---------------------------------------------------------------------------

/**
 * The config documents of the trusted sources, lowest precedence first: global opencode.json(c), OPENCODE_CONFIG,
 * OPENCODE_CONFIG_CONTENT, the managed config. Unreadable or invalid files are skipped (core/config.ts warns about
 * syntax errors). Never throws.
 */
export async function readPersonConfigDocs(input: {
  home: string
  configDir?: string
  env?: Record<string, string | undefined>
  systemDir?: string | null
}): Promise<Record<string, unknown>[]> {
  const env = input.env ?? process.env
  const docs: Record<string, unknown>[] = []
  const add = async (path: string) => {
    try {
      docs.push(parseConfigText(await readFile(path, "utf-8"), path))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`[apex] permission rules of ${path} not read: ${String(error)}`)
    }
  }
  const globalDir = openCodeGlobalDir({ home: input.home, configDir: input.configDir, env })
  for (const name of OPENCODE_CONFIG_FILES) await add(join(globalDir, name))
  if (env.OPENCODE_CONFIG) await add(resolve(env.OPENCODE_CONFIG))
  if (env.OPENCODE_CONFIG_CONTENT) {
    try {
      docs.push(parseConfigText(env.OPENCODE_CONFIG_CONTENT, "OPENCODE_CONFIG_CONTENT"))
    } catch {
      // Already reported by loadApexConfig.
    }
  }
  const systemDir = input.systemDir === null ? null : (input.systemDir ?? systemConfigDir(undefined, env))
  if (systemDir) for (const name of OPENCODE_CONFIG_FILES) await add(join(systemDir, name))
  return docs
}
