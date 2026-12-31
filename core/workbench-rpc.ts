/**
 * Handler map of the workbench methods of the `apex-ui` RPC (docs/design/WORKBENCH.md §2 "New RPC methods").
 *
 * Each core/wb-<group>-rpc.ts owns one group. ui.ts spreads the merged map through `effectHandlers`, so every
 * handler may return a plain Promise. Stubs answer `{ error, code: "not-implemented" }` until their lane lands.
 * Only `plan.gantt` is real in phase 0: it is a pure view → layout call (core/plan-gantt.ts).
 *
 * The glue for memory and proposals lives here too: memoryScope (session → project map and per-root stats from the
 * usage store), memoryOpsOf (the memory operations of the proposal engine), withSwarmReload (route applies reload the
 * swarm) and startProposalsTimer (one owner per server: auto-apply and the watch window on a timer).
 */

import { WORKBENCH_DISABLED } from "./workbench-gate.js"
import type { ApexConfig } from "./config.js"
import type { UsageSettings } from "./usage-client.js"
import { maintHandlers } from "./wb-maint-rpc.js"
import { memoryHandlers } from "./wb-memory-rpc.js"
import { planHandlers, type PlanDeps } from "./wb-plan-rpc.js"
import { proposalsHandlers, type ProposalsDeps } from "./wb-proposals-rpc.js"
import { learnHandlers, type LearnRpcDeps } from "./wb-learn-rpc.js"
import { setLearnPendingSink } from "./learn-bridge.js"
import { usageHandlers } from "./wb-usage-rpc.js"
import { voiceHandlers } from "./wb-voice-rpc.js"
import { callHandlers, type LiveCallParts } from "./wb-voice-call-rpc.js"
import { autoApply, produceRoutes, watchTick, type ApplyDeps, type MemoryOps, type ProposalAdapter, type RouteInput } from "./proposal-apply.js"
import { type Observed, type Proposal } from "./proposals.js"
import { classRate, doneList, type AttemptHistory } from "./metrics-stats.js"
import { watchInterval } from "./metrics-proposals.js"
import type { AttemptView, BaselineLine } from "./metrics-ledger.js"
import { readRecallLedger } from "./recall-ledger.js"
import { baselineEntry, restoreEntry, setMemoryUpdatedSink, supersedeEntry, type AdminError, type MemoryAdminDeps } from "./memory-admin.js"

const isAdminError = (value: unknown): value is AdminError => typeof value === "object" && value !== null && "code" in value
import { setMaintAlertSink } from "./wb-maint-rpc.js"
import type { SessionStats, StatsLoader } from "./memory-effect.js"
import type { UsageClient } from "./usage-client.js"
import { pluginLog } from "./plugin-log.js"

/** One RPC handler: input from the client, reply as a plain object (the reply is `{ error, code }` on failure). */
export type WbHandler = (input: any) => Promise<Record<string, unknown>>

export type WbHandlers = Record<string, WbHandler>

/** Input of a method with no fields. */
export type EmptyInput = Record<string, unknown>

const DAY_MS = 86_400_000

/** How long the session → project map is reused before the usage store is asked again. */
export const SCOPE_TTL_MS = 60_000

/** How often the proposals engine runs auto-apply and the watch window. */
export const PROPOSALS_TICK_MS = 10 * 60_000

/** What memory.list and memory.effect need from the usage store (see memoryScope). */
export interface MemoryScope {
  /** Refreshes the session → project map (TTL) and the entries delivered in this project; with `days`, the stats too. Never throws. */
  readonly warm: (days?: number) => Promise<void>
  readonly stats: StatsLoader
  readonly projectFilter: (id: string) => boolean
}

export interface MemoryScopeOptions {
  readonly client: UsageClient
  /** The plugin's directory: a session belongs to this project when its directory is this one. */
  readonly directory: string
  readonly memoryDir: string
  readonly now?: () => number
}

/**
 * The project scope and the effect stats, from the usage store. Sessions come from the `sessions` kind (the OpenCode
 * DB), stats from the `stats` kind; both are read through the daemon. The StatsLoader is synchronous, so the stats are
 * fetched by `warm` first and read from memory here.
 */
export function memoryScope(options: MemoryScopeOptions): MemoryScope {
  const now = options.now ?? Date.now
  const projectOf = new Map<string, string | null>()
  const currentProjects = new Set<string>()
  const delivered = new Set<string>()
  const stats = new Map<string, SessionStats>()
  let sessionsAt: number | undefined

  const refreshSessions = async (): Promise<void> => {
    if (sessionsAt !== undefined && now() - sessionsAt < SCOPE_TTL_MS) return
    const reply = await options.client.call("sessions", {})
    projectOf.clear()
    currentProjects.clear()
    const rows = Array.isArray(reply.sessions) ? (reply.sessions as Array<Record<string, unknown>>) : []
    for (const row of rows) {
      if (typeof row.id !== "string") continue
      const project = typeof row.projectID === "string" ? row.projectID : null
      projectOf.set(row.id, project)
      if (project && row.directory === options.directory) currentProjects.add(project)
    }
    sessionsAt = now()
  }

  // Entries delivered at least once in a session of this project (recall ledger × session → project).
  const rebuildDelivered = (): void => {
    delivered.clear()
    for (const line of readRecallLedger(options.memoryDir)) {
      if (line.arm !== "deliver") continue
      const project = projectOf.get(line.sessionID)
      if (!project || !currentProjects.has(project)) continue
      for (const id of line.ids) delivered.add(id)
    }
  }

  const refreshStats = async (days: number): Promise<void> => {
    const since = now() - days * DAY_MS
    const roots = [...new Set(readRecallLedger(options.memoryDir).filter((line) => line.at >= since && line.ids.length > 0).map((line) => line.rootID))]
    if (roots.length === 0) return
    const reply = await options.client.call("stats", { rootIDs: roots, sinceMs: since })
    const byRoot = (reply.stats ?? {}) as Record<string, SessionStats>
    for (const root of roots) {
      const found = byRoot[root]
      if (found) stats.set(root, found)
    }
  }

  return {
    async warm(days) {
      try {
        await refreshSessions()
        rebuildDelivered()
        if (days !== undefined) await refreshStats(days)
      } catch (error) {
        // The usage store is optional here: the project scope falls back to what it had, effect to null metrics.
        pluginLog("warn", `[apex.workbench] memory scope: ${String(error)}`)
      }
    },
    stats: (rootIDs) => {
      const out = new Map<string, SessionStats>()
      for (const root of rootIDs) {
        const found = stats.get(root)
        if (found) out.set(root, found)
      }
      return out
    },
    projectFilter: (id) => delivered.has(id),
  }
}

/** The memory operations the proposal engine needs, on core/memory-admin.ts. Write errors are thrown so the engine records them. */
export function memoryOpsOf(admin: MemoryAdminDeps): MemoryOps {
  return {
    // The stored states so far. A memory with no snapshot gets its baseline first, so the change can be reverted.
    async version(id) {
      const found = baselineEntry(admin, id)
      if (isAdminError(found)) throw new Error(found.error)
      return found
    },
    async supersede(id, by) {
      const result = supersedeEntry(admin, id, by)
      if ("code" in result) throw new Error(result.error)
    },
    async restore(id, version) {
      const result = restoreEntry(admin, id, version)
      if ("code" in result) throw new Error(result.error)
    },
  }
}

/** Route adapter that reloads the swarm's agents after each apply and each revert (the state file changed). */
export function withSwarmReload(adapter: ProposalAdapter, reload: () => Promise<void>): ProposalAdapter {
  return {
    snapshot: (proposal) => adapter.snapshot(proposal),
    ...(adapter.seal ? { seal: (proposal: Proposal, snapshot: unknown) => adapter.seal!(proposal, snapshot) } : {}),
    async apply(proposal) {
      await adapter.apply(proposal)
      await reload().catch((error: unknown) => pluginLog("warn", `[apex.workbench] swarm reload after apply failed: ${String(error)}`))
    },
    async restore(proposal, snapshot) {
      await adapter.restore(proposal, snapshot)
      await reload().catch((error: unknown) => pluginLog("warn", `[apex.workbench] swarm reload after restore failed: ${String(error)}`))
    },
  }
}

/** The engine's deps from the proposals deps, read at each pass so the config changes apply without a restart. */
export function applyDepsOf(deps: ProposalsDeps): ApplyDeps {
  return {
    dir: deps.dir(),
    autonomy: deps.autonomy,
    cap: deps.cap,
    watchDays: deps.watchDays,
    adapters: deps.adapters,
    emit: deps.emit,
    note: deps.note,
    now: deps.now,
  }
}

/** Live data for the watch window: the promoted member's first-try interval since its apply (WORKBENCH W12). */
export type WatchObserver = (proposal: Proposal) => Observed | undefined

/** Optional deps of the proposals timer (ProposalsDeps lives in wb-proposals-rpc.ts). Unset: no regression is ever seen, no route is produced. */
export interface WatchObserverDep {
  readonly observe?: WatchObserver
}

export interface RouteProducerDep {
  /** The swarm's tiers and closed attempts for the route producer. Undefined while the swarm is off or not registered. */
  readonly routeInput?: () => RouteInput | undefined
}

/** The member key without its role (`model|variant`), as routeFindings matches it. */
const memberKeyOf = (ref: string): string => {
  const hash = ref.indexOf("#")
  return hash < 0 ? `${ref}|` : `${ref.slice(0, hash)}|${ref.slice(hash + 1)}`
}

/**
 * Watch observer for route proposals: the promoted member (first candidate of the new tier order) and its closed
 * attempts since `appliedAt`, with the same prior and interval the producer used. The displaced member (the one the
 * proposal replaced) is measured over the same period, so the bar is its live lower bound; with too few attempts the
 * engine falls back to the frozen bar (regressed, core/proposals.ts). Other kinds, and members with no attempts yet,
 * answer undefined.
 */
export function routeObserver(cache: { get(): { views: AttemptView[]; baselines: BaselineLine[]; history: ReadonlyMap<string, AttemptHistory> } }, now: () => number = Date.now): WatchObserver {
  return (proposal) => {
    if (proposal.kind !== "route" || proposal.appliedAt === undefined) return undefined
    const order = proposal.payload.order as string[] | undefined
    const ref = order?.[0]
    if (typeof ref !== "string") return undefined
    const { views, baselines, history } = cache.get()
    // The whole first-try rule (history); a flagged attempt has no first-try (METRICS.md §7), so the judged filter drops it.
    const all = doneList(views, baselines, now(), undefined, history)
    const m = classRate(all)
    const since = proposal.appliedAt
    // Judged attempts only (METRICS.md §5): an attempt nobody judged is in neither k nor n.
    const attemptsOf = (member: string) =>
      all.filter((d) => d.first !== undefined && d.at >= since && d.member.slice(d.member.indexOf("|") + 1) === memberKeyOf(member))
    const group = attemptsOf(ref)
    const interval = watchInterval(group.filter((d) => d.first === true).length, group.length, m)
    if (!interval) return undefined
    const displacedRef = proposal.payload.displaced
    const displacedGroup = typeof displacedRef === "string" ? attemptsOf(displacedRef) : []
    const displacedInterval = typeof displacedRef === "string" ? watchInterval(displacedGroup.filter((d) => d.first === true).length, displacedGroup.length, m) : undefined
    return {
      hi: interval.hi,
      n: group.length,
      ...(displacedInterval ? { displaced: { lo: displacedInterval.lo, n: displacedGroup.length } } : {}),
    }
  }
}

/**
 * The quiet note of an unattended apply or an automatic revert (WORKBENCH D10): one description-less synthetic
 * (`resume: false`) to the most recently active root session of this instance, if there is one. The text is also
 * written to pluginLog. A failed delivery is logged and the engine goes on.
 */
export interface NoteSession {
  /** The session list of this server, filtered by the server to `directory` and root sessions when given. */
  list(filter: { limit: number; order: "desc"; directory?: string; parentID?: null }): Promise<unknown>
  synthetic(input: { sessionID: string; text: string; resume: boolean }): Promise<unknown>
}

/**
 * `directory` is the plugin instance's project: the server lists every project's sessions, so the note asks for
 * this directory's root sessions and filters the rows again (a row that names another directory is skipped).
 */
export function quietNote(session: NoteSession, directory?: string): (text: string) => Promise<void> {
  return async (text) => {
    pluginLog("info", text)
    try {
      const out = await session.list({ limit: 200, order: "desc", ...(directory !== undefined ? { directory, parentID: null } : {}) })
      const rows = Array.isArray(out) ? out : Array.isArray((out as { data?: unknown } | undefined)?.data) ? ((out as { data: unknown[] }).data) : []
      let newest: { id: string; updated: number } | undefined
      for (const row of rows as Array<{ id?: unknown; parentID?: unknown; directory?: unknown; time?: { updated?: unknown } }>) {
        if (typeof row?.id !== "string" || row.parentID) continue
        if (directory !== undefined && row.directory !== undefined && row.directory !== directory) continue
        const updated = typeof row.time?.updated === "number" ? row.time.updated : 0
        if (!newest || updated > newest.updated) newest = { id: row.id, updated }
      }
      if (newest) await session.synthetic({ sessionID: newest.id, text, resume: false })
    } catch (error) {
      pluginLog("warn", `[apex.workbench] quiet note not delivered: ${String(error)}`)
    }
  }
}

interface WbEmitter {
  /** The plugin instance's directory: `maint.alert` goes only to the emitter of the watcher's directory. */
  readonly directory: string
  readonly emit: (name: string, data: Record<string, unknown>) => void
}

const EMITTERS = Symbol.for("apex.workbench.emitters.v1")

function emittersOf(): Set<WbEmitter> {
  const bag = globalThis as unknown as Record<symbol, Set<WbEmitter> | undefined>
  bag[EMITTERS] ??= new Set()
  return bag[EMITTERS]!
}

/**
 * Sends a workbench event to the registered GUI emitters: every one, or only those of `directory` when given. A
 * failing emitter does not stop the others.
 */
export function publishWorkbench(name: string, data: Record<string, unknown>, directory?: string): void {
  for (const entry of [...emittersOf()]) {
    if (directory !== undefined && entry.directory !== directory) continue
    try {
      entry.emit(name, { ...data })
    } catch {
      // The GUI emitter belongs to its instance; one failure does not reach the others.
    }
  }
}

/**
 * Registers one plugin instance's GUI emitter. memory.updated (memory-admin.ts) goes to every registered emitter,
 * maint.alert (wb-maint-rpc.ts) to the emitters of its watcher's directory. Each instance owns its entry: the
 * returned teardown removes only that one, and clears the shared sinks once no emitter is left.
 */
export function setWorkbenchSinks(emit: (name: string, data: Record<string, unknown>) => void, directory = ""): () => void {
  const entry: WbEmitter = { directory, emit }
  emittersOf().add(entry)
  setMemoryUpdatedSink((data) => publishWorkbench("memory.updated", { ...data }))
  setMaintAlertSink((data, dir) => publishWorkbench("maint.alert", data, dir))
  // learn.pending (learn.ts, one per learning pass that left new pending proposals): counts only, to every emitter.
  setLearnPendingSink((counts) => publishWorkbench("learn.pending", { ...counts }))
  return () => {
    emittersOf().delete(entry)
    if (emittersOf().size === 0) {
      setMemoryUpdatedSink(undefined)
      setMaintAlertSink(undefined)
      setLearnPendingSink(undefined)
    }
  }
}

/**
 * Runs the proposals engine on a timer: auto-apply, then the watch window. Only one instance runs it: the owner
 * registry in core/workbench-gate.ts (registerWorkbench) calls this for the most recent live instance whose switch is
 * on, and calls the returned stop when that instance releases. `enabled` is the switch of that instance (its loaded
 * config, read on every pass); passes are skipped while it is off. Under manual a pass produces and watches but never applies.
 */
export function startProposalsTimer(deps: ProposalsDeps & WatchObserverDep & RouteProducerDep, intervalMs = PROPOSALS_TICK_MS, enabled: () => boolean): () => void {
  let busy = false
  const pass = async (): Promise<void> => {
    if (busy || !enabled()) return
    busy = true
    try {
      const apply = applyDepsOf(deps)
      // Route producer first, under every autonomy (manual = viewer: the person sees what would be proposed).
      await produceRoutes(apply, deps.routeInput ?? (() => undefined)).catch((error: unknown) => pluginLog("warn", `[apex.workbench] route producer failed: ${String(error)}`))
      // manual: the engine applies nothing; the watch still runs and only marks (watchTick).
      if (deps.autonomy() !== "manual") await autoApply(apply)
      // Unset observer: no live data reaches the watch window, so it never flags a regression.
      await watchTick(apply, deps.observe ?? (() => undefined))
    } catch (error) {
      pluginLog("warn", `[apex.workbench] proposals pass failed: ${String(error)}`)
    } finally {
      busy = false
    }
  }
  const handle = setInterval(() => void pass(), intervalMs)
  ;(handle as { unref?: () => void }).unref?.()
  return (): void => clearInterval(handle)
}

/** What the workbench needs from the plugin: the plan view, the memory scope and the proposals deps (ui.ts injects the real ones). */
export interface WorkbenchDeps {
  /** The plugin instance's directory: `maint.*` reads the stuck watcher of this directory. Unset: the empty key. */
  directory?: string
  plan: PlanDeps
  /** memoryScope(...). Unset: memory.list is global and memory.effect has no stats. */
  memory?: MemoryScope
  /** Overrides of the proposals deps. Unset: the safe defaults (manual, no adapters). */
  proposals?: Partial<ProposalsDeps>
  /** Overrides of the learn proposals deps (core/wb-learn-rpc.ts). Unset: the learn store and this process's controller. */
  learn?: Partial<LearnRpcDeps>
  /** Wiki and memory dirs of memory.*. Unset: the apex state directory (core/memory-admin.ts defaultAdminDeps). */
  memoryAdmin?: MemoryAdminDeps
  /** The `usage` block of this plugin instance. Unset: the defaults. */
  usage?: () => UsageSettings | null | undefined
  /** The `voice` block of this plugin instance. Unset: the defaults. */
  voice?: () => ApexConfig["voice"] | null | undefined
  /** What the voice call takes from the live plugin: the voice agent, the vocabulary, the redaction engine (core/wb-voice-call-rpc.ts). */
  voiceCall?: LiveCallParts
  /** True when `maintenance.stuck.standalone` is set: the `maint.*` methods answer with the workbench off. */
  maintStandalone?: () => boolean
}

/**
 * Every workbench method, merged. ui.ts registers them next to the settings and plan methods. While
 * `workbench.enabled` is off each one answers WORKBENCH_DISABLED without running (core/workbench-gate.ts).
 * `workbench.status` is the only method that always answers: the GUI and TUI read the switch through it.
 * `enabled` is the switch of the plugin instance that registers these handlers (its loaded config).
 */
export function workbenchHandlers(deps: WorkbenchDeps, enabled: () => boolean): WbHandlers {
  const memory = memoryHandlers({
    ...(deps.memory ? { stats: deps.memory.stats } : {}),
    ...(deps.memoryAdmin ? { admin: deps.memoryAdmin, memoryDir: deps.memoryAdmin.memoryDir } : {}),
  })
  if (deps.memory) {
    const scope = deps.memory
    for (const method of ["memory.list", "memory.effect"] as const) {
      const base = memory[method]!
      memory[method] = async (input) => {
        await scope.warm(method === "memory.effect" && Number.isInteger(input?.days) ? input.days : undefined)
        return base(input)
      }
    }
  }
  const merged: WbHandlers = {
    ...usageHandlers({ settings: deps.usage }),
    ...planHandlers(deps.plan),
    ...maintHandlers(deps.directory ?? ""),
    ...memory,
    ...proposalsHandlers(deps.proposals),
    ...learnHandlers({ ...(deps.directory !== undefined ? { directory: () => deps.directory } : {}), ...deps.learn }),
    ...voiceHandlers(deps.voice),
    ...callHandlers(deps.voice, () => publishWorkbench("call.changed", {}), { ...deps.voiceCall, announce: (name, data) => publishWorkbench(name, data) }),
  }
  const gated: WbHandlers = {}
  for (const [method, handler] of Object.entries(merged)) {
    // `maintenance.stuck.standalone`: the watcher runs without the workbench, so its own methods answer too.
    const on = method.startsWith("maint.") ? () => enabled() || deps.maintStandalone?.() === true : enabled
    gated[method] = async (input) => (on() ? handler(input) : { ...WORKBENCH_DISABLED })
  }
  return { ...gated, "workbench.status": async () => ({ enabled: enabled() }) }
}
