/**
 * Environment-variable names on .kdbx entries (2.4.14), shared by the shell injection (core/env-inject.ts) and the
 * mirror with OpenCode's `env_secret` table (core/env-mirror.ts).
 *
 * An entry has an environment variable name when it carries the custom field `apex:env` (plain, not protected; set
 * it in KeePassXC, or it arrives with the mirror import). Its value is the entry's first secret: the password, else
 * `value`, else the first protected custom field. Whatever the entry's kind (decided by the owner).
 *
 * Nothing here reads or prints a value except `envBindingsOf`, which hands it to the caller that injects or mirrors it.
 */

import { secretFieldsOf, type CredEntry } from "./cred.js"

/** The custom field that names the variable. */
export const ENV_FIELD = "apex:env"

/** Same shape OpenCode accepts (packages/schema/src/env-secret.ts): uppercase POSIX name, at most 128 characters. */
const NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/
const MAX_NAME = 128

/** Names a command's behaviour hangs on: injecting a secret under one is a way to run code or redirect lookups. */
const DANGEROUS_NAMES: ReadonlySet<string> = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "IFS", "PWD", "OLDPWD", "TMPDIR", "TEMP", "TMP",
  "BASH_ENV", "ENV", "PS1", "PS4", "PROMPT_COMMAND", "CDPATH", "GLOBIGNORE", "SHELLOPTS", "BASHOPTS", "MAIL", "MAILPATH",
  "EDITOR", "VISUAL", "PAGER", "GIT_PAGER", "GIT_EDITOR", "GIT_ASKPASS", "SSH_ASKPASS", "SUDO_ASKPASS", "LESSOPEN", "LESSCLOSE",
  "NODE_OPTIONS", "NODE_PATH", "NODE_EXTRA_CA_CERTS", "BUN_OPTIONS", "DENO_DIR",
  "PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME", "PERL5OPT", "PERL5LIB", "RUBYOPT", "RUBYLIB", "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "CLASSPATH",
  "GIT_SSH_COMMAND", "GIT_SSH", "GIT_EXEC_PATH", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_COUNT",
  "LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT", "LD_DEBUG", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH",
  "SSH_AUTH_SOCK", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "APEX_DAEMON_HOME",
  "AGENT", "AI_AGENT", "OPENCODE",
])

/** Prefixes that are never a secret's name: loader, shell-function and OpenCode's own variables. */
const DANGEROUS_PREFIXES: readonly string[] = ["LD_", "DYLD_", "BASH_FUNC_", "OPENCODE_", "APEX_"]

/** Why a name may not be injected or mirrored, or undefined when it is fine. */
export function envNameProblem(name: string): string | undefined {
  if (name.length === 0 || name.length > MAX_NAME || !NAME_PATTERN.test(name)) return "not an uppercase POSIX name (A-Z, 0-9, _; at most 128 characters)"
  if (DANGEROUS_NAMES.has(name)) return "a variable the shell or its tools read to decide what to run"
  const prefix = DANGEROUS_PREFIXES.find((p) => name.startsWith(p))
  return prefix ? `the ${prefix}* variables belong to the loader, the shell or OpenCode` : undefined
}

/** Shortest value that is injected: a shorter one would mask ordinary text in every message once it is known to redact. */
export const MIN_ENV_VALUE = 4

/** The value of an entry's variable: its first secret field. */
export function envValueOf(entry: CredEntry): string | undefined {
  return secretFieldsOf(entry)[0]?.value
}

export interface EnvBinding {
  /** The variable name, as typed in `apex:env`. */
  readonly name: string
  /** The entry it belongs to (the .kdbx title). */
  readonly entryName: string
  readonly uuid?: string
  readonly value: string
}

export interface EnvBindingSkip {
  readonly entryName: string
  readonly name: string
  readonly reason: string
}

/**
 * Every entry that names a variable and has a value. Two entries naming the same variable: the first by entry name
 * wins and the other is reported. Names that fail `envNameProblem`, empty values and values shorter than
 * MIN_ENV_VALUE are reported, never returned.
 */
export function envBindingsOf(entries: readonly CredEntry[]): { bindings: EnvBinding[]; skipped: EnvBindingSkip[] } {
  const bindings: EnvBinding[] = []
  const skipped: EnvBindingSkip[] = []
  const taken = new Map<string, string>()
  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    const name = (entry.fields?.[ENV_FIELD] ?? "").trim()
    if (name === "") continue
    const problem = envNameProblem(name)
    if (problem) {
      skipped.push({ entryName: entry.name, name, reason: problem })
      continue
    }
    const value = envValueOf(entry)
    if (value === undefined || value === "") {
      skipped.push({ entryName: entry.name, name, reason: "the entry has no secret value" })
      continue
    }
    if (value.length < MIN_ENV_VALUE || value.includes("\0")) {
      skipped.push({ entryName: entry.name, name, reason: value.includes("\0") ? "the value contains a NUL character" : `the value is shorter than ${MIN_ENV_VALUE} characters` })
      continue
    }
    const holder = taken.get(name)
    if (holder !== undefined) {
      skipped.push({ entryName: entry.name, name, reason: `the entry "${holder}" already names this variable` })
      continue
    }
    taken.set(name, entry.name)
    bindings.push({ name, entryName: entry.name, ...(entry.uuid ? { uuid: entry.uuid } : {}), value })
  }
  return { bindings, skipped }
}
