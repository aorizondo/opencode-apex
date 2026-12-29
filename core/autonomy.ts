/**
 * The general `autonomy` setting (docs/AUTONOMY.md): fills in, from core/autonomy-table.ts, the functions whose own key the
 * person did not write. Pure: no I/O.
 *
 * - Without `autonomy` the config comes back as the same object: nothing changes.
 * - A function's own key wins over the general one, whatever trusted layer each comes from.
 * - It never switches a module on and never touches a permission: it only writes the keys of the table.
 * - Only the person's own layers count: `autonomy` and every key of the table are in SENSITIVE_CONFIG_PATHS, so a
 *   repository's values were dropped before this runs.
 */

import { AUTONOMY_LEVELS, AUTONOMY_TABLE, type AutonomyLevel, type AutonomyRow } from "./autonomy-table.js"
import type { ApexConfig } from "./config.js"

export type AutonomySource = "own" | "general" | "default"

export interface AutonomyFunction {
  readonly path: string
  /** The value in force. */
  readonly value: string
  /** own: the function's key. general: `autonomy`. default: nobody wrote either, or the general one does not reach it. */
  readonly source: AutonomySource
  /** The general level asks for this value, and the function takes it only from its own key. */
  readonly needsOwnKey?: string
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

function at(node: unknown, path: string): unknown {
  let current: unknown = node
  for (const segment of path.split(".")) {
    if (!isObject(current)) return undefined
    current = current[segment]
  }
  return current
}

/** A copy of `node` with the value at `path` replaced; everything outside the path is shared. */
function withAt(node: Record<string, unknown>, path: readonly string[], value: unknown): Record<string, unknown> {
  const [head, ...rest] = path
  if (head === undefined) return node
  return { ...node, [head]: rest.length === 0 ? value : withAt(isObject(node[head]) ? (node[head] as Record<string, unknown>) : {}, rest, value) }
}

export function isAutonomyLevel(value: unknown): value is AutonomyLevel {
  return (AUTONOMY_LEVELS as readonly unknown[]).includes(value)
}

/** One function under a general level. `own` is what the person wrote for it, as it loads; `fallback` its default. */
export function resolveFunction(row: AutonomyRow, level: AutonomyLevel | undefined, own: string | undefined, fallback: string): AutonomyFunction {
  if (own !== undefined) return { path: row.path, value: own, source: "own" }
  if (level === undefined) return { path: row.path, value: fallback, source: "default" }
  const wanted = row.values[level]
  if (!row.ownKey.includes(level)) return { path: row.path, value: wanted, source: "general" }
  return { path: row.path, value: fallback, source: "default", ...(wanted !== fallback ? { needsOwnKey: wanted } : {}) }
}

/**
 * Every function of the table. `config` is the validated config (defaults filled in) and `merged` the layers as written
 * (ApexConfigLoadResult.raw.merged), which says what the person wrote: zod hides it.
 */
export function autonomyFunctions(config: ApexConfig, merged: Record<string, unknown> | undefined): AutonomyFunction[] {
  const level = isAutonomyLevel(config.autonomy) ? config.autonomy : undefined
  return AUTONOMY_TABLE.map((row) => {
    const loaded = String(at(config, row.path))
    return resolveFunction(row, level, at(merged, row.path) !== undefined ? loaded : undefined, loaded)
  })
}

/** The config with the general level applied to the functions the person did not set. */
export function withAutonomy(config: ApexConfig, raw: { merged: Record<string, unknown> } | undefined): { config: ApexConfig; functions: AutonomyFunction[] } {
  const functions = autonomyFunctions(config, raw?.merged)
  let out = config as unknown as Record<string, unknown>
  for (const item of functions) if (item.source === "general") out = withAt(out, item.path.split("."), item.value)
  return { config: out as unknown as ApexConfig, functions }
}

/** Whether each function runs with this config: a level says nothing about one that is switched off. */
export function autonomyActive(config: ApexConfig): Record<string, boolean> {
  const workbench = config.workbench?.enabled === true
  const stuck = config.maintenance?.stuck
  const watcher = stuck?.mode !== "off" && (workbench || stuck?.standalone === true)
  return {
    "workbench.autonomy": workbench,
    "maintenance.stuck.mode": watcher,
    "maintenance.stuck.gate": watcher && stuck?.mode === "unattended",
    "advisor.learn.autoApply": (config.modules?.advisor ?? true) && config.advisor?.learn?.enabled !== false,
    "hostFlags.mode": (config.hostFlags?.mode ?? "off") !== "off",
  }
}
