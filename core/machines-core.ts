/**
 * Pure helpers of the machines module (experimental, docs/MACHINES.md): where the library keeps its state, the rows the
 * tools return, and the prompt lines that tell the agents how to search a machine. OpenCode's `machines` flag is read by
 * core/host-flag.ts (createHostFlag), not here.
 * Nothing here reads a file or calls the library: test/machines-module.test.ts covers it directly.
 *
 * Never returned to a model or a log: the `binding` of an environment (its values), join strings and the server password.
 */

import { join } from "node:path"
import { stateDirectory } from "./server-endpoint.js"

/**
 * Where the library keeps its state (the operations, the bindings, the recovery files): apex's state folder, next to the
 * other apex state, never the config folder (that one is synced or kept in git for many people). Nobody used the old
 * place (<config folder>/.apex-machines), so there is no migration.
 */
export function machinesStateDir(env?: NodeJS.ProcessEnv, home?: string): string {
  return join(stateDirectory(env, home), "machines")
}

/**
 * The notice when an apex-machines.json the person still has is in the config folder: it is not read any more (2.5). Pure:
 * the caller decides whether the file exists and logs the line once per process.
 */
export function legacyMachinesFileNotice(file: string): string {
  return `[apex] machines: ${file} is no longer read (2.5). Move its "server", "providers" and "environments" under "machines" in your global apex config, then remove the file (docs/MACHINES.md).`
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
