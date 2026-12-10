/**
 * Canary battery (METRICS.md §10, F4): a few real past tasks, each with a done-when command, run
 * with each model on the same input in an ISOLATED OpenCode instance. Paired comparison, so a new
 * model is measured against the same work before it is proposed. Results go to the ledger as
 * `canary` lines, which stats never join with live attempts.
 *
 * Format, loader and validation are here. The runner takes an injected instance factory and never
 * spawns anything itself. The plugin never runs it (it lives in the live server): `/apex-swarm canary`
 * only prints how to run scripts/canary.ts, which owns the instances.
 */

import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { appendLine, LEDGER_VERSION, type CanaryLine, type Tokens } from "./metrics-ledger.js"

export const CANARY_DIR_NAME = "canary"
/** Folder of the battery, in the repository root (shipped with the package). */
export const defaultCanaryDir = (): string => join(dirname(fileURLToPath(import.meta.url)), "..", CANARY_DIR_NAME)

const ID = /^[a-z0-9][a-z0-9-]{1,63}$/
const LIMITS = { prompt: 4000, doneWhen: 500, expected: 300 } as const

/** One task: the input, the command that proves it is done, and the outcome expected. */
export interface CanaryTask {
  id: string
  /** Input given to every model, verbatim. */
  prompt: string
  /** Shell command run in the instance's workspace after the model stops; exit 0 = done. */
  doneWhen: string
  /** What a correct result looks like, for the person who reads the battery. */
  expected: string
}

/** Checks one parsed `canary/*.json` file. Errors name the file; no throw. */
export function validateCanaryTask(raw: unknown, file: string): { task?: CanaryTask; errors: string[] } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { errors: [`${file}: not a JSON object`] }
  const data = raw as Record<string, unknown>
  const errors: string[] = []
  const id = data.id
  if (typeof id !== "string" || !ID.test(id)) errors.push(`${file}: id must be 2-64 lowercase letters, digits or dashes`)
  const text = (key: keyof typeof LIMITS): string => {
    const value = data[key]
    if (typeof value !== "string" || !value.trim()) {
      errors.push(`${file}: ${key} is required`)
      return ""
    }
    if (value.length > LIMITS[key]) errors.push(`${file}: ${key} over ${LIMITS[key]} characters`)
    return value
  }
  const task = { prompt: text("prompt"), doneWhen: text("doneWhen"), expected: text("expected") }
  if (errors.length || typeof id !== "string") return { errors }
  return { task: { id, ...task }, errors }
}

/** Reads every `*.json` task in the folder, in name order. Bad files are reported and skipped. */
export function loadCanaryTasks(dir: string = defaultCanaryDir()): { tasks: CanaryTask[]; errors: string[] } {
  let names: string[]
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".json")).sort()
  } catch {
    return { tasks: [], errors: [`${dir}: canary folder not found`] }
  }
  const tasks: CanaryTask[] = []
  const errors: string[] = []
  const seen = new Set<string>()
  for (const name of names) {
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(join(dir, name), "utf8"))
    } catch {
      errors.push(`${name}: invalid JSON`)
      continue
    }
    const checked = validateCanaryTask(raw, name)
    errors.push(...checked.errors)
    if (!checked.task) continue
    if (seen.has(checked.task.id)) {
      errors.push(`${name}: duplicate id ${checked.task.id}`)
      continue
    }
    seen.add(checked.task.id)
    tasks.push(checked.task)
  }
  return { tasks, errors }
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export interface CanaryResult {
  /** The done-when command passed on this (single, first) run. */
  passed: boolean
  minutes: number
  tokens?: Tokens
  costUSD?: number
  error?: string
}

/** One isolated instance: runs a task, then is closed. Implemented by scripts/canary.ts. */
export interface CanaryInstance {
  run(task: CanaryTask): Promise<CanaryResult>
  close(): Promise<void>
}

export type CanaryFactory = (model: string) => Promise<CanaryInstance>

/** Placeholder until an instance driver exists: the runner refuses to start without one. */
export const notWiredFactory: CanaryFactory = async () => {
  throw new Error("isolated instance factory not wired: the canary cannot start OpenCode instances yet")
}

export interface CanaryRunInput {
  tasks: readonly CanaryTask[]
  models: readonly string[]
  factory: CanaryFactory
  ledgerDir: string
  now?: () => number
  /** Explicit consent: every run spends tokens. */
  confirm: boolean
  /** True inside the live server process: refused. Only scripts/canary.ts passes false. */
  liveServer: boolean
}

export interface CanaryRow {
  task: string
  model: string
  passed: boolean
  minutes: number
}

const round = (value: number): number => Math.round(value * 100) / 100

async function runOne(instance: CanaryInstance, task: CanaryTask): Promise<CanaryResult> {
  try {
    return await instance.run(task)
  } catch (error) {
    return { passed: false, minutes: 0, error: String(error).slice(0, 80) }
  } finally {
    await instance.close().catch(() => undefined)
  }
}

/**
 * Runs every task with every model, one fresh instance per pair (same input, isolated state).
 * Factory failures propagate and write nothing; run failures are recorded as not passed.
 */
export async function runCanary(input: CanaryRunInput): Promise<{ runID: string; rows: CanaryRow[] }> {
  if (input.liveServer) throw new Error("canary refuses to run inside the live server process; run scripts/canary.ts from a shell")
  if (!input.confirm) throw new Error("canary spends tokens: confirm the run")
  if (input.tasks.length === 0 || input.models.length === 0) throw new Error("canary needs at least one task and one model")
  const now = input.now ?? Date.now
  const runID = `canary-${now()}`
  const rows: CanaryRow[] = []
  for (const model of input.models) {
    for (const task of input.tasks) {
      const instance = await input.factory(model)
      const result = await runOne(instance, task)
      const line: CanaryLine = {
        t: "canary",
        v: LEDGER_VERSION,
        at: now(),
        runID,
        task: task.id,
        model,
        firstTry: result.passed,
        minutes: round(result.minutes),
        ...(result.tokens ? { tokens: result.tokens } : {}),
        ...(result.costUSD !== undefined ? { costUSD: result.costUSD } : {}),
        ...(result.error ? { error: result.error } : {}),
      }
      try {
        appendLine(input.ledgerDir, line)
      } catch (error) {
        console.error(`[apex.canary] could not write a run, ignored: ${String(error)}`)
      }
      rows.push({ task: task.id, model, passed: result.passed, minutes: line.minutes })
    }
  }
  return { runID, rows }
}

// ---------------------------------------------------------------------------
// /apex-swarm canary (Spanish, for the person). Never starts anything.
// ---------------------------------------------------------------------------

const CANARY_USAGE = "Uso: /apex-swarm canary <proveedor/modelo#variante…> [confirm=yes]"

/**
 * Answers `/apex-swarm canary …`: validates the models and says how to run the battery from a shell.
 * The plugin does not spawn instances, so the answer is always the command to run.
 */
export function canaryCommand(args: readonly string[]): string {
  const confirm = args.includes("confirm=yes")
  const models = args.filter((arg) => arg !== "confirm=yes")
  if (models.length === 0 || models.some((model) => model.includes("=") || !model.includes("/"))) return CANARY_USAGE
  if (!confirm)
    return ["[apex · canary] Cuesta tokens: una ejecución por tarea y modelo, en una instancia aislada de OpenCode.", "Confirma con confirm=yes para recibir el comando."].join("\n")
  return [
    "[apex · canary] El plugin no arranca instancias: corren fuera del servidor de uso.",
    `Desde una terminal: bun scripts/canary.ts --confirm ${models.join(" ")}`,
  ].join("\n")
}
