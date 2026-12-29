/**
 * What is really on (2.4.42). One source for `apex_stats`, the tour and its setup form:
 *  - `moduleStates`: every key of `modules.*` in the schema that is not retired, with its effective value (the default when unset, off when a module it
 *    depends on is off, off when it failed to load) next to the configured one.
 *  - `featureStates`: the functions that are switched on by their own key and not by `modules.*` (voice, workbench, stuck watcher,
 *    learning, swarm and plan options, shell, secrets, host flags), already accounting for their parent module.
 *  - `autonomyState`: the general `autonomy` level and, per function, the value in force and where it comes from (docs/AUTONOMY.md).
 * Names and states only: never a value, a path or a secret. test/module-state.test.ts fails when the schema gets a module that is not here.
 */

import { IDLE_COMPACT_MODULE_DEFAULT, type ApexConfig } from "./config.js"
import { autonomyActive, type AutonomyFunction, type AutonomySource } from "./autonomy.js"

/** Default of every `modules.*` key (index.ts is the other place that holds them; the test `defaults` compares both). */
export const MODULE_DEFAULTS = {
  redact: true,
  cred: true,
  extras: true,
  agentRequest: true,
  swarm: true,
  idleCompact: IDLE_COMPACT_MODULE_DEFAULT,
  memorySync: false,
  plan: true,
  ui: true,
  events: true,
  advisor: true,
  guard: true,
  browser: false,
  tempAccess: true,
  endpoints: true,
  automations: false,
  machines: false,
} as const satisfies Record<string, boolean>

export type ModuleKey = keyof typeof MODULE_DEFAULTS

/** The name a module's registration gets in `isolate(...)` (core/compat.ts failedFeatures), for the modules that are isolated. */
const ISOLATE_NAME: Partial<Record<ModuleKey, string>> = {
  extras: "extras",
  agentRequest: "agentRequest",
  swarm: "swarm",
  plan: "plan",
  ui: "ui",
  idleCompact: "idle compact",
  memorySync: "memory sync",
  events: "events",
  advisor: "advisor",
  endpoints: "endpoints",
  browser: "browser",
  tempAccess: "tempAccess",
}

export interface ModuleState {
  /** What runs now. */
  readonly effective: boolean
  /** What the config says (default included). */
  readonly configured: boolean
  /** Why effective differs from configured. */
  readonly why?: "failed" | "needs-events" | "needs-endpoints"
}

export interface FeatureState {
  readonly name: string
  readonly on: boolean
  /** The mode, when the function has one (`shadow`, `supervised`…). */
  readonly mode?: string
}

export interface AutonomyState {
  /** The general level, or `unset`: then each function has its own default. */
  readonly level: string
  /** By key: the value in force, its source, whether the function runs, and the value that needs the function's own key. */
  readonly functions: Readonly<Record<string, { readonly value: string; readonly from: AutonomySource; readonly on: boolean; readonly needsOwnKey?: string }>>
}

type Cfg = Record<string, any>

export function moduleStates(config: Cfg, failed: ReadonlySet<string> = new Set()): Record<ModuleKey, ModuleState> {
  const out = {} as Record<ModuleKey, ModuleState>
  for (const key of Object.keys(MODULE_DEFAULTS) as ModuleKey[]) {
    const configured = typeof config.modules?.[key] === "boolean" ? (config.modules[key] as boolean) : MODULE_DEFAULTS[key]
    const name = ISOLATE_NAME[key]
    out[key] = name && configured && failed.has(name) ? { effective: false, configured, why: "failed" } : { effective: configured, configured }
  }
  // Automations ride on events and endpoints (index.ts: `events !== null && modules.automations`, and the daemon route).
  const automations = out.automations
  if (automations.effective && !out.events.effective) out.automations = { effective: false, configured: automations.configured, why: "needs-events" }
  else if (automations.effective && !out.endpoints.effective) out.automations = { effective: false, configured: automations.configured, why: "needs-endpoints" }
  return out
}

/** `{ name: effective }` for the report. */
export function effectiveModules(states: Record<string, ModuleState>): Record<string, boolean> {
  return Object.fromEntries(Object.entries(states).map(([name, state]) => [name, state.effective]))
}

const bool = (value: unknown, fallback = false) => (typeof value === "boolean" ? value : fallback)
const set = (value: unknown) => typeof value === "string" && value.trim() !== ""

/** Options that are off on purpose: a catch comes with them, so the tour offers them instead of listing them as missing. */
export const CAUTIOUS_FEATURES: Readonly<Record<string, string>> = {
  "cred.env.mirror": "keeps your credentials in OpenCode's own table, which is plain text",
  "memory.store": "moves where memory lives (a copy, and the old folder stays)",
  "memory.import.claude": "copies Claude Code memories into your wiki",
}

export function featureStates(config: Cfg, modules: Record<string, boolean>): FeatureState[] {
  const list: FeatureState[] = []
  const add = (name: string, on: boolean, mode?: string) => list.push({ name, on, ...(mode !== undefined ? { mode } : {}) })
  const voice = bool(config.voice?.enabled)
  add("voice", voice)
  add("voice.call", voice && bool(config.voice?.call?.enabled))
  add("voice.tts", voice && set(config.voice?.tts?.model))
  add("workbench", bool(config.workbench?.enabled), config.workbench?.enabled ? String(config.workbench?.autonomy ?? "supervised") : undefined)
  const stuck = String(config.maintenance?.stuck?.mode ?? "shadow")
  add("maintenance.stuck", stuck !== "off", stuck)
  const learn = modules.advisor === true && bool(config.advisor?.learn?.enabled, true)
  const l = config.advisor?.learn ?? {}
  add("advisor.learn", learn)
  add("advisor.learn.nudge", learn && bool(l.nudge?.enabled))
  add("advisor.learn.daily", learn && bool(l.daily?.enabled))
  add("advisor.learn.consolidate", learn && bool(l.consolidate?.enabled, true))
  add("advisor.learn.recall", learn && bool(l.recall?.enabled, true))
  const embeddings = String(l.recall?.embeddings?.mode ?? "off")
  add("advisor.learn.recall.embeddings", learn && bool(l.recall?.enabled, true) && embeddings !== "off", embeddings !== "off" ? embeddings : undefined)
  add("memory.import.claude", learn && bool(config.memory?.import?.claude?.enabled))
  const store = String(config.memory?.store ?? "apex")
  add("memory.store", store !== "apex", store !== "apex" ? store : undefined)
  const swarm = modules.swarm === true
  add("swarm.safeDefaults", swarm && bool(config.swarm?.safeDefaults))
  add("swarm.compactionAgent", swarm && bool(config.swarm?.compactionAgent))
  add("swarm.fanout", swarm && bool(config.swarm?.fanout?.enabled))
  const plan = modules.plan === true
  for (const key of ["checks", "progress", "todoAlias", "bar"]) add(`plan.${key}`, plan && bool(config.plan?.[key]))
  add("shell.unbuffer", bool(config.shell?.unbuffer))
  add("shell.liveOutput.autoOpen", modules.ui === true && bool(config.shell?.liveOutput?.autoOpen))
  add("shell.liveOutput.follow", modules.ui === true && config.shell?.liveOutput?.follow !== false)
  const cred = modules.cred === true
  const kdbx = cred && bool(config.cred?.kdbx?.enabled)
  add("cred.kdbx", kdbx)
  add("cred.env.inject", kdbx && bool(config.cred?.env?.inject))
  add("cred.env.mirror", kdbx && bool(config.cred?.env?.mirror))
  add("redact.source", modules.redact === true && (config.redact?.mode ?? "strict") === "strict" && bool(config.redact?.source?.enabled))
  const flags = String(config.hostFlags?.mode ?? "off")
  add("hostFlags", flags !== "off", flags)
  return list
}

/** `config` is the one in force (after core/autonomy.ts `withAutonomy`), `functions` what that call returned. */
export function autonomyState(config: ApexConfig, functions: readonly AutonomyFunction[]): AutonomyState {
  const active = autonomyActive(config)
  return {
    level: config.autonomy ?? "unset",
    functions: Object.fromEntries(
      functions.map((item) => [item.path, { value: item.value, from: item.source, on: active[item.path] === true, ...(item.needsOwnKey ? { needsOwnKey: item.needsOwnKey } : {}) }]),
    ),
  }
}
