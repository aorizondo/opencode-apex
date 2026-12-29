/**
 * The one switch of the workbench (`workbench.enabled`, default true since 2.5.0-beta.1; docs/design/WORKBENCH.md §1, D12).
 *
 * Phase 1 ships off by default and marked experimental. With the switch off: no usage rollup, no stuck watcher,
 * no recall or attempt recording beyond what 2.3 already wrote, every `usage.*`, `maint.*`, `voice.*` and
 * `plan.gantt` call answers `WORKBENCH_DISABLED`, and the daemon's `/workbench/*` routes answer 404.
 *
 * The switch is read from the config each plugin instance loaded (index.ts), never from a process-global config:
 * two projects open in one server each see their own `workbench` block. Process-wide singletons:
 *   - the proposals timer: one owner, the most recent live instance whose switch is on (registerWorkbench below);
 *     on hand-over the old owner stops and the new one starts. GUI sinks are per instance (workbench-rpc.ts).
 *   - attempt and recall recording: on while any live instance has its switch on (workbenchRecording).
 *   - the stuck watcher: one per directory (maintenance.ts).
 */

import { apexConfigSchema, type ApexConfig } from "./config.js"

/** The reply of a workbench method while the switch is off. */
export const WORKBENCH_DISABLED = { error: "workbench is off: set workbench.enabled to true", code: "disabled" } as const

/** True when `workbench.enabled` is on in this config. A missing config means off. */
export function workbenchEnabled(config: Pick<ApexConfig, "workbench"> | null | undefined): boolean {
  return config?.workbench?.enabled === true
}

/** One plugin instance's workbench view: its loaded config, and the switch read from it. */
export interface WorkbenchInstance {
  /** `workbench.enabled` of this instance's config. */
  readonly enabled: () => boolean
  /** This instance's loaded config (the workbench, usage, voice and maintenance blocks are read from it). */
  readonly config: () => ApexConfig
}

/** The view of one loaded config. */
export function workbenchInstance(config: ApexConfig): WorkbenchInstance {
  return { enabled: () => workbenchEnabled(config), config: () => config }
}

/** The view of no loaded config: the switch is off (the schema default is on since 2.5.0-beta.1). */
export function defaultWorkbenchInstance(): WorkbenchInstance {
  return workbenchInstance(apexConfigSchema.parse({ workbench: { enabled: false }, maintenance: { stuck: { standalone: false } } }) as ApexConfig)
}

/** One live plugin instance of this server process. `start` is set only by an instance that can own the proposals timer. */
export interface LiveWorkbench {
  readonly enabled: () => boolean
  /** Owner-only work (the proposals timer). Returns its stop. */
  readonly start?: () => () => void
}

interface OwnerBag {
  /** Live instances, oldest first. */
  live: LiveWorkbench[]
  owner?: { entry: LiveWorkbench; stop: () => void }
}

const REGISTRY = Symbol.for("apex.workbench.owners.v2")

function bagOf(): OwnerBag {
  const bag = globalThis as unknown as Record<symbol, OwnerBag | undefined>
  bag[REGISTRY] ??= { live: [] }
  return bag[REGISTRY]!
}

/**
 * Registers a live instance; returns the release that removes it. The owner is the most recent live entry with
 * `start` whose switch is on: when it releases (close, reload or switch off), ownership moves to the next one and
 * its `start` runs. With none enabled, nothing is running.
 */
export function registerWorkbench(entry: LiveWorkbench): () => void {
  const bag = bagOf()
  bag.live.push(entry)
  reconcileWorkbenchOwner()
  return () => {
    const index = bag.live.indexOf(entry)
    if (index < 0) return
    bag.live.splice(index, 1)
    reconcileWorkbenchOwner()
  }
}

/** Re-checks the owner against the switches now. Call it after a switch changes without a new registration. */
export function reconcileWorkbenchOwner(): void {
  const bag = bagOf()
  const next = [...bag.live].reverse().find((entry) => entry.start !== undefined && entry.enabled())
  if (bag.owner?.entry === next) return
  const previous = bag.owner
  bag.owner = undefined
  try {
    previous?.stop()
  } catch {
    // A failing stop must not block the hand-over.
  }
  if (next?.start) bag.owner = { entry: next, stop: next.start() }
}

/** The instance that owns the proposals timer now, if any. */
export function workbenchOwner(): LiveWorkbench | undefined {
  return bagOf().owner?.entry
}

/** Recording (attempts, recall) is on while any live instance has its switch on. Stable: pass the same function. */
export function workbenchRecording(): boolean {
  return bagOf().live.some((entry) => entry.enabled())
}
