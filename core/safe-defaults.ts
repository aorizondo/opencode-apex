/**
 * `swarm.safeDefaults`: the permissions the maintainer tuned by hand in opencode.json, shipped with the plugin.
 * Opt-in in 2.4.8 (one switch, global config only), on by default in 2.5.0.
 *
 * WHAT IT DOES, for the swarm's agents (every role of swarm.ts):
 *   1. `external_directory` asks (OpenCode's temp dir stays free: core/temp-access.ts runs after this hook).
 *   2. Destructive shell commands ask: DESTRUCTIVE_SHELL (core/swarm-policy.ts) plus "a download piped into an
 *      interpreter", which no pattern can express (see `pipedDownload`).
 *   3. An MCP tool that writes asks; one that only reads is free; an unknown verb asks.
 * It only ever raises `allow` to `ask`. A `deny` is left alone, an `ask` is already what it wants, and nothing here
 * lowers anything: a stricter rule of the person survives.
 *
 * WHERE IT RUNS. In the swarm's `permission.evaluate` hook, after the role policy and before the guard, the temp-dir
 * rule, the grants and the advisor. So the guard's own `allow` (e.g. a task's own `kill <pid>`) still has the last
 * word, temp access still lifts its folder, and the advisor still judges the ask first, then the person.
 *
 * "THE PERSON RULED ON IT". An explicit rule of the person wins (core/person-rules.ts reads their global config).
 * "Explicit" means aimed at the thing: `"rm -rf node_modules": "allow"` or `beeper_*: "allow"`; a blanket
 * `shell: allow` or `"*": allow` is exactly what these defaults exist to temper, so it does not count. A repository's
 * config never counts. Approvals saved with "Allow always" are in OpenCode's database and cannot be seen here: those
 * ask again (the safer side).
 *
 * Pure engine: no Effect, no I/O. The permission path runs on every tool call, so patterns are compiled once.
 */

import { insideDir } from "./temp-access.js"
import { DESTRUCTIVE_SHELL, withoutBinDir, withoutGitDir } from "./swarm-policy.js"
import { personVerdict, wildcardMatch, type PersonRules } from "./person-rules.js"
import type { ApexConfig } from "./config.js"

/** The advisor settings `safeDefaults` fills in, only for the keys the person did not set. */
export const SAFE_ADVISOR = {
  timeoutMs: 45_000,
  conversationMessages: 5,
  actions: ["shell", "execute", "write", "edit", "external_directory"],
} as const

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * The config with the safe settings filled in. Zod defaults hide whether a key was set, so `raw` (the layers as
 * written, ApexConfigLoadResult.raw) says which keys the person gave. Without `safeDefaults` it returns `config`
 * itself, untouched.
 *
 * - `advisor.timeoutMs`, `conversationMessages`, `actions`: only the unset ones (the advisor block is global-only).
 * - `swarm.strictLanes`: true unless the person's own global config sets it. A repository's `strictLanes: false` does
 *   not count (it would loosen the lanes), and a `true` from anywhere already means true.
 */
export function withSafeSettings(config: ApexConfig, raw: { merged: Record<string, unknown>; global: Record<string, unknown> } | undefined): ApexConfig {
  if (!config.swarm?.safeDefaults) return config
  const advisorRaw = isObject(raw?.merged?.advisor) ? (raw!.merged.advisor as Record<string, unknown>) : {}
  const swarmGlobal = isObject(raw?.global?.swarm) ? (raw!.global.swarm as Record<string, unknown>) : {}
  const personStrict = typeof swarmGlobal.strictLanes === "boolean" ? swarmGlobal.strictLanes : undefined
  return {
    ...config,
    advisor: {
      ...config.advisor,
      ...(advisorRaw.timeoutMs === undefined ? { timeoutMs: SAFE_ADVISOR.timeoutMs } : {}),
      ...(advisorRaw.conversationMessages === undefined ? { conversationMessages: SAFE_ADVISOR.conversationMessages } : {}),
      ...(advisorRaw.actions === undefined ? { actions: [...SAFE_ADVISOR.actions] } : {}),
    },
    swarm: { ...config.swarm, strictLanes: personStrict ?? true },
  }
}

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

/** Commands that put their argument command in front of the rules: `FOO=1 rm -rf x`, `nohup rm -r x`, `timeout 5 rm -r x`. */
const WRAPPERS =
  /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S*|env(?:\s+-\S+)*|nohup|time|command|builtin|exec|eval|setsid|xargs(?:\s+-\S+(?:\s+\d+)?)*|timeout(?:\s+-\S+)*\s+[\d.]+[smhd]?|stdbuf(?:\s+-\S+)*|nice(?:\s+-n\s*-?\d+)?|ionice(?:\s+-\S+(?:\s+\d+)?)*)\s+)+/
/** `sh -c 'body'`, `bash -lc "body"`: the body runs commands the scanner does not split. */
const SHELL_C = /^(?:ba|z|da|k)?sh\s+-[a-z]*c\s+(?:'([^']*)'|"([^"]*)")\s*$/
/** `find … -exec rm -rf {} +`: the command find runs. */
const FIND_EXEC = /\s-(?:exec|execdir|ok|okdir)\s+(.+?)(?:\s+(?:\\;|;|\+)|$)/

/**
 * One spelling per command: no wrapper in front, no `\rm`, no `/bin/` or `/usr/bin/`, no `git -C dir`, single spaces (only
 * when nothing is quoted: spaces inside quotes are text).
 */
function plain(command: string): string {
  let out = command.trim()
  if (!/['"]/.test(out)) out = out.replace(/\s+/g, " ")
  for (let last = ""; last !== out; ) {
    last = out
    out = withoutGitDir(withoutBinDir(out.replace(/^\\(?=[a-z])/, "").replace(WRAPPERS, "")))
  }
  return out
}

/** The commands the destructive patterns should see: the plain form, a `sh -c` body split in commands, what find runs. */
function shellForms(command: string): string[] {
  const forms = [command, plain(command)]
  const inner = SHELL_C.exec(forms[1]!)
  const body = inner?.[1] ?? inner?.[2]
  if (body) for (const part of body.split(/\s*(?:&&|\|\||;|\||\n)\s*/)) if (part) forms.push(plain(part))
  for (const form of [...forms]) {
    const run = form.startsWith("find ") ? FIND_EXEC.exec(form)?.[1] : undefined
    if (run) forms.push(plain(run))
  }
  return forms
}

/** What a wildcard cannot say: a flag anywhere among the arguments (`rm x -rf`, `rm -f -r x`), or one of a family. */
const DESTRUCTIVE_FORMS: readonly (readonly [RegExp, string])[] = [
  [/^rm\s(?:.*\s)?(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?:\s|$)/s, "rm -r *"],
  [/^chmod\s(?:.*\s)?(?:-[a-zA-Z]*R[a-zA-Z]*|--recursive)(?:\s|$)/s, "chmod -R *"],
  [/^git push\s(?:.*\s)?\+\S/s, "git push +ref"],
  [/^find\s.*\s-delete(?:\s|$)/s, "find -delete"],
  [/^(?:shred|truncate|killall|shutdown|reboot|poweroff|wipefs|mkswap)(?:\s|$)/, "destroys or stops"],
  [/^docker (?:volume rm|(?:system|volume|image|container|network|builder) prune)(?:\s|$)/, "docker prune or volume rm"],
  [/^crontab\s+(?:.*\s)?-r(?:\s|$)/, "crontab -r"],
  [/^systemctl\s(?:.*\s)?(?:stop|disable|mask)(?:\s|$)/, "systemctl stop"],
  [/^(?:>|.*\s>)\s*\/dev\/(?:sd|nvme|vd|hd|mmcblk)/s, "write to a disk device"],
]

/** The destructive pattern a shell command hits, if any. */
export function destructivePattern(command: string): string | undefined {
  for (const form of shellForms(command)) {
    for (const pattern of DESTRUCTIVE_SHELL) if (wildcardMatch(form, pattern)) return pattern
    for (const [test, name] of DESTRUCTIVE_FORMS) if (test.test(form)) return name
  }
  return undefined
}

const DOWNLOADER = /^(?:sudo\s+)?(?:curl|wget)(?:\s|$)/
/** An interpreter reading its program from stdin: bare, with `-` or `-s`, maybe under sudo. */
const STDIN_INTERPRETER = /^(?:sudo(?:\s+-\S+)*\s+)?(?:env\s+\S+=\S*\s+)*(?:sh|bash|zsh|dash|ksh|fish|python3?|node|perl|ruby|php)(?:\s+(?:-s(?:\s+--?\s*.*)?|-))?$/
/** `eval "$(curl x)"`, `sh -c "$(wget -qO- x)"`, `bash <(curl x)`: the download is an argument of an interpreter. */
const SUBSTITUTED_DOWNLOAD = /(?:^|\s)(?:eval|source|\.|(?:ba|z|da)?sh(?:\s+-[a-z]*c)?)\s.*(?:\$\(|`|<\()\s*(?:curl|wget)\b/

/**
 * "Download piped into an interpreter". OpenCode's scanner splits a pipeline into one resource per command
 * (core/shell/scan.ts: `curl x | sh` → `["curl x", "sh"]`), so a pattern like `curl * | *` never matches. What the hook
 * does see is the whole call's resources together: a downloader plus a bare interpreter reading stdin, or a download
 * substituted into an interpreter's arguments. `curl x; sh` (no pipe) also asks: that is the cautious side.
 */
export function pipedDownload(resources: readonly string[]): boolean {
  if (resources.some((resource) => SUBSTITUTED_DOWNLOAD.test(resource))) return true
  if (resources.length < 2) return false
  const forms = resources.map((resource) => plain(resource).replace(/^(sudo(?:\s+-\S+)*\s+)?(?:\/usr\/bin|\/bin|\/usr\/local\/bin)\//, "$1"))
  return forms.some((form) => DOWNLOADER.test(form)) && forms.some((form) => STDIN_INTERPRETER.test(form))
}

// ---------------------------------------------------------------------------
// MCP tools
// ---------------------------------------------------------------------------

/** Verbs of a tool that writes, changes or starts something. Any of them in the name makes it a writer. */
const WRITE_VERBS = new Set(
  (
    "send create update delete remove edit write post archive unarchive move upload set clear start stop invite mark reply forward publish " +
    "push run execute exec call trigger cancel approve reject revoke grant rename copy add insert append put patch save import sync reset " +
    "restart kill disable enable toggle assign unassign pin unpin react like follow unfollow block unblock mute unmute leave join login " +
    "logout pay charge refund deploy install uninstall reboot restore rollback merge close reopen submit apply commit confirm cancel " +
    "schedule snooze dismiss resolve transfer attach detach tag untag label share unshare ban kick promote demote reorder replace " +
    "reply respond email text notify dispatch emit write_file destroy drop purge wipe erase truncate overwrite modify change convert " +
    "generate fork star unstar subscribe unsubscribe register unregister rotate revoke reveal unlock lock mount unmount"
  ).split(" "),
)
/** Verbs of a tool that only looks. Without a writer verb, one of these makes it free. */
const READ_VERBS = new Set(
  (
    "get list search read find fetch view describe status show query lookup count check inspect browse info ping preview " +
    "whoami health version stats summary summarize history recent latest peek exists has is can validate verify diff compare " +
    "retrieve load poll watch tail export_status help capabilities schema"
  ).split(" "),
)

export type McpKind = "read" | "write" | "unknown"

/**
 * Reads or writes? OpenCode does not hand the MCP annotation to plugins (readOnlyHint is read in tool/mcp.ts:93-97 only to
 * derive Code Mode's `idempotent` flag, which `idempotentHint` also sets, and destructiveHint is dropped; the plugin API's
 * ToolDomain exposes `Tool.Info` without it), so the verb in the tool's name decides. A writer verb anywhere wins
 * (`mark_read` writes), then a reader verb frees it; no known verb is "unknown", which asks.
 */
export function classifyMcpTool(tool: string): McpKind {
  const tokens = tool
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
  if (tokens.some((token) => WRITE_VERBS.has(token))) return "write"
  if (tokens.some((token) => READ_VERBS.has(token))) return "read"
  return "unknown"
}

/** OpenCode's permission action for an MCP tool: `<namespace>_<tool>` (tool/mcp.ts `name`, tool/runtime.ts `effectiveName`). */
export const mcpNamespace = (server: string): string => server.replace(/[^a-zA-Z0-9_-]/g, "_").replaceAll(".", "_")

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

export type Effect3 = "allow" | "deny" | "ask"

export interface SafeQuery {
  readonly agent?: string
  readonly action: string
  readonly resources: readonly string[]
  readonly incoming: Effect3
}

export interface SafeVerdict {
  readonly effect: "ask"
  /** For the guard report: the rule that asked. */
  readonly rule: string
  readonly reason: string
}

export interface SafeDefaultsOptions {
  /** Swarm role ids this applies to. */
  readonly roles: ReadonlySet<string>
  readonly person: PersonRules
  /** Namespaces of the MCP servers now configured (see mcpNamespace), read when asked: servers come and go. */
  readonly servers: () => readonly string[]
  /** MCP servers that are apex's own (its tools are left to the person). */
  readonly ownServers: readonly string[]
  /** OpenCode's temp dir: `external_directory` there is not asked (the temp-access hook would lift it anyway). */
  readonly tempDir: string
}

export interface SafeDefaults {
  /** Null when nothing changes. */
  readonly decide: (query: SafeQuery) => SafeVerdict | null
  /** The MCP server of an action, or undefined when it is not an MCP tool of a server apex judges. */
  readonly mcpOf: (action: string) => { server: string; tool: string } | undefined
}

export function createSafeDefaults(options: SafeDefaultsOptions): SafeDefaults {
  const own = new Set(options.ownServers.map(mcpNamespace))
  // Longest namespace first: server `beeper` must not claim the tools of server `beeper_work`.
  const ordered = (): string[] => [...options.servers()].map(mcpNamespace).sort((a, b) => b.length - a.length)

  const mcpOf: SafeDefaults["mcpOf"] = (action) => {
    for (const server of ordered()) {
      if (action.startsWith(`${server}_`) && action.length > server.length + 1) {
        return own.has(server) ? undefined : { server, tool: action.slice(server.length + 1) }
      }
    }
    return undefined
  }

  /** The person ruled on it explicitly for this agent, action and resource. */
  const ruled = (agent: string | undefined, action: string, resource: string): boolean =>
    personVerdict(options.person, agent, action, resource)?.specific === true

  const decide: SafeDefaults["decide"] = (query) => {
    if (query.incoming !== "allow" || !query.agent || !options.roles.has(query.agent)) return null
    const { agent, action, resources } = query

    if (action === "external_directory") {
      const outside = resources.filter((resource) => !insideDir(resource, options.tempDir))
      if (outside.length === 0 || outside.every((resource) => ruled(agent, action, resource))) return null
      return { effect: "ask", rule: "ask external_directory", reason: "safe defaults: a path outside the project asks" }
    }

    if (action === "shell") {
      for (const resource of resources) {
        if (ruled(agent, action, resource)) continue
        const pattern = destructivePattern(resource)
        if (pattern) return { effect: "ask", rule: `ask shell ${pattern}`, reason: "safe defaults: a destructive command asks" }
      }
      // The pipe is invisible to the patterns; the call's resources together show it. A person's explicit rule on
      // the interpreter (`"sh": allow`) or the downloader covers the call.
      if (pipedDownload(resources) && !resources.some((resource) => ruled(agent, action, resource)))
        return { effect: "ask", rule: "ask shell <download> | <interpreter>", reason: "safe defaults: a download run by an interpreter asks" }
      return null
    }

    const mcp = mcpOf(action)
    if (!mcp || ruled(agent, action, "*")) return null
    const kind = classifyMcpTool(mcp.tool)
    if (kind === "read") return null
    return {
      effect: "ask",
      rule: `ask mcp ${mcp.server}_* (${kind === "write" ? "writes" : "unknown verb"})`,
      reason: kind === "write" ? "safe defaults: an MCP tool that writes asks" : "safe defaults: an MCP tool with no known verb asks",
    }
  }

  return { decide, mcpOf }
}
