/**
 * Pure helpers of the machines module (experimental, docs/MACHINES.md): where the machines file is, the rows the tools
 * return, and the prompt lines that tell the agents how to search a machine. OpenCode's `machines` flag is read by
 * core/host-flag.ts (createHostFlag), not here.
 * Nothing here reads a file or calls the library: test/machines-module.test.ts covers it directly.
 *
 * Never returned to a model or a log: the `binding` of an environment (its values), join strings and the server password.
 */

import { homedir } from "node:os"
import { join } from "node:path"
import { stateDirectory } from "./server-endpoint.js"

/** Name of the machines file in OpenCode's config folder, when `machines.configFile` is not set. */
export const MACHINES_FILE_NAME = "apex-machines.json"

/**
 * Where the library keeps its state (the operations, the bindings, the recovery files): apex's state folder, next to the
 * other apex state, never the config folder (that one is synced or kept in git for many people). Nobody used the old
 * place (<config folder>/.apex-machines), so there is no migration.
 */
export function machinesStateDir(env?: NodeJS.ProcessEnv, home?: string): string {
  return join(stateDirectory(env, home), "machines")
}

/** The file the module reads: `machines.configFile` (`~/` expanded) or `<OpenCode config folder>/apex-machines.json`. */
export function machinesFilePath(configured: string | undefined, configDir: string): string {
  const value = configured?.trim()
  if (!value) return join(configDir, MACHINES_FILE_NAME)
  if (value === "~" || value.startsWith("~/")) return join(homedir(), value.slice(1))
  return value
}

/** The rows the tools answer with: name, provider, phase and the server's word for the machine. Nothing else. */
export interface MachineRow {
  readonly name: string
  readonly provider: string
  readonly phase: string
  readonly state: string
}

export function machineRow(row: { readonly name: string; readonly provider: string; readonly phase: string; readonly machine: string }, redact: (text: string) => string): MachineRow {
  return { name: redact(row.name), provider: redact(row.provider), phase: redact(row.phase), state: redact(row.machine) }
}

/** A failure the tools answer with: the library's stable code (or "error") and a short message, redacted. */
export interface MachineFailure {
  readonly ok: false
  readonly code: string
  readonly message: string
}

export function machineFailure(error: unknown, redact: (text: string) => string): MachineFailure {
  const code = typeof (error as { code?: unknown } | undefined)?.code === "string" ? String((error as { code: string }).code) : "error"
  const raw = error instanceof Error ? error.message : String(error)
  return { ok: false, code, message: redact(raw).slice(0, 400) }
}

/** The prompt lines for the agents (English: the model reads them). Empty unless an environment is configured. */
export const SEARCH_PROMPT_LINE = "grep and glob do not reach `name:` paths; search there with the shell tool and workdir `name:~/…`."
export const ADVISOR_PROMPT_LINE = "`name:/…` is a path on a paired remote machine: judge it as outside the project, and remember a command there does not touch this computer."

export function machinePromptLines(input: { readonly enabled: boolean; readonly environments: number; readonly advisor: boolean }): readonly string[] {
  if (!input.enabled || input.environments < 1) return []
  return input.advisor ? [ADVISOR_PROMPT_LINE] : [SEARCH_PROMPT_LINE]
}
