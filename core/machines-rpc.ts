/**
 * RPC of the machines panel (gui/machines-panel.ts in the Desktop and Web plugin, client/tui-machines.tsx in the TUI):
 * `machines.list`, `machines.act`, `machines.confirm` and `machines.cancel`, and the event `machines.changed`.
 * Registered in the apex-ui namespace by ui.ts; the manager is reached through the port machines.ts attaches when the
 * module loads (`MachinesDesk.attach`). Without a port (module off, or not started yet) every method answers
 * `enabled: false` or `code: "disabled"`, and nothing else runs.
 *
 * What may cross this RPC: the snapshot of the manager (name, provider, phase, online, worker version), the per-row
 * busy action and the last error, redacted. Never a binding value, a join string, a token or a password: the rows come
 * from `snapshot()` only, never from `list()` or `invite()`.
 *
 * Operations return at once: an `up` can take minutes, so the answer is the start, and the outcome comes through
 * `machines.list` and `machines.changed`. One operation per machine at a time (`code: "busy"`).
 * A destroy with `machines.confirmDestroy` on is two steps: `machines.act` answers a pending id (single use, 2 minutes),
 * and `machines.confirm` with that id does it. `machines.cancel` drops it.
 *
 * machines.list also carries `providers`; machines.act takes the options `provider`, `rejoin`, `version` and `force`, each
 * checked here against the action and the machine's phase; machines.updateAll and machines.door are served by the port
 * (machines.ts). Every check runs here or below, never only in the panel.
 *
 * Handlers never throw: each answers a plain object, like core/settings-rpc.ts.
 */

import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { MACHINES_DOOR_ACTIONS, MACHINES_VERSION_RE, type MachineOutcome, type MachinesDoorAction, type MachinesDoorOutput, type MachinesUpdateAllInput, type MachinesUpdateAllOutput } from "../rpc-ui.js"

export const MACHINE_ACTIONS = ["up", "suspend", "update", "destroy"] as const
export type MachineAction = (typeof MACHINE_ACTIONS)[number]

/** How long a pending destroy waits for its confirmation. */
export const CONFIRM_TTL_MS = 120_000
/** A redacted error line is cut here: the panel has one line per row. */
const ERROR_MAX = 400
const MACHINE_NAME = /^[a-z][a-z0-9-]{1,62}$/
const VERSION_MAX = 40

/** One machine as the manager's snapshot gives it (machines/manager/manager.ts MachineSnapshot), without the binding keys. */
export interface MachinesRow {
  readonly name: string
  readonly provider: string
  readonly phase: string
  readonly online?: boolean
  readonly workerVersion?: string
  /** The machine's last operation (machines.list `lastOutcome`). Not filled yet: machines.ts and the manager own it. */
  readonly lastOutcome?: MachineOutcome
  /** Variable names the machine receives (machines.list `receives`). Not filled yet. */
  readonly receives?: readonly string[]
}

/**
 * What the desk needs from the module. machines.ts implements it over the manager. The members marked optional are the
 * contract of the machines panel's later steps: a port without them answers as before (see each method's doc).
 */
export interface MachinesPort {
  /** False while the module cannot answer (OpenCode's flag is not known to be on): the methods say `enabled: false`. */
  ready(): boolean
  /** The manager's read-only snapshot. Throws when the manager cannot be built. */
  snapshot(): Promise<readonly MachinesRow[]>
  /** Runs one operation to its end and resolves with its result (an update's answer carries the version). Rejects with the manager's error. */
  run(action: MachineAction, name: string, options?: MachineRunOptions): Promise<unknown>
  /** machines.confirmDestroy: a destroy waits for `machines.confirm`. */
  readonly confirmDestroy: boolean
  /** Applied to every error text before it leaves (the same redaction as the tools). */
  readonly redact: (text: string) => string
  /** The configured provider names (machines.list `providers`). Absent: the list has none. */
  providers?(): readonly string[]
  /** True while the manager runs any operation, also one an agent tool started: config writes wait for it (machines.config.stage). Absent: never busy. */
  busy?(): boolean
  /** Names of the machines that exist in state (machines.config.get `recorded`). Absent: none recorded. Sync: answers what the manager has read. */
  recorded?(): string[]
  /** machines.door: status, start or stop. Absent: the door answers `disabled`. */
  door?(action: MachinesDoorAction): Promise<MachinesDoorOutput>
  /** machines.updateAll: one update per online machine, each outcome into its row. Absent: answers `disabled`. */
  updateMany?(options: MachinesUpdateAllInput): Promise<MachinesUpdateAllOutput>
}

/** The options of one operation (machines.act). Each is checked by the handler before it gets here. */
export interface MachineRunOptions {
  readonly provider?: string
  readonly rejoin?: boolean
  readonly version?: string
  readonly force?: boolean
}

export interface PendingDestroy {
  readonly id: string
  readonly name: string
  readonly provider: string
  /** Epoch ms after which the id is refused. */
  readonly expiresAt: number
}

export interface MachinesDeskOptions {
  /** Epoch ms. Default: Date.now. Tests inject a fake clock. */
  readonly clock?: () => number
  /** A random single-use id. Default: crypto.randomUUID. */
  readonly newID?: () => string
  /** Emits an event of the apex-ui namespace (ui.ts). Default: nothing. */
  readonly emit?: (name: string, data: Record<string, unknown>) => void
}

const isAction = (value: unknown): value is MachineAction => (MACHINE_ACTIONS as readonly unknown[]).includes(value)

/** The version an update answered with, kept on the outcome. Other actions have none. */
const versionOf = (action: MachineAction, result: unknown): { version?: string } => {
  if (action !== "update") return {}
  const version = (result as { version?: unknown } | undefined)?.version
  return typeof version === "string" && version !== "" ? { version: version.slice(0, VERSION_MAX) } : {}
}

/**
 * The state of one directory's machines: the attached port, the operations running, the last outcome and error of each
 * machine and the pending destroys. One desk per directory (machinesDesk); machines.ts and ui.ts share it.
 */
export class MachinesDesk {
  private port: MachinesPort | undefined
  private emitter: (name: string, data: Record<string, unknown>) => void
  private readonly clock: () => number
  private readonly newID: () => string
  private readonly busy = new Map<string, MachineAction>()
  private readonly lastError = new Map<string, string>()
  private readonly outcomes = new Map<string, MachineOutcome>()
  private readonly pending = new Map<string, PendingDestroy>()
  private revision = 0

  constructor(options: MachinesDeskOptions = {}) {
    this.clock = options.clock ?? Date.now
    this.newID = options.newID ?? randomUUID
    this.emitter = options.emit ?? (() => undefined)
  }

  /** The port attached now, if any (ready or not). Read by the tests and by the module's own checks. */
  attached(): MachinesPort | undefined {
    return this.port
  }

  /** Where machines.changed goes. ui.ts sets it once its namespace is registered. */
  setEmitter(emit: (name: string, data: Record<string, unknown>) => void): void {
    this.emitter = emit
  }

  /** Attaches the module's port. Returns the detach function: a later attach or a dispose must not remove a newer port. */
  attach(port: MachinesPort): () => void {
    this.port = port
    return () => {
      if (this.port === port) {
        this.port = undefined
        this.pending.clear()
      }
    }
  }

  /** Tells the windows the machines changed: an operation started, ended or failed, or a tool acted. Body: a counter only. */
  changed(): void {
    this.revision += 1
    this.emitter("machines.changed", { revision: this.revision })
  }

  /** The port, when the module can answer now. */
  live(): MachinesPort | undefined {
    const port = this.port
    return port && port.ready() ? port : undefined
  }

  /** The operation running on `name`, if any. */
  busyOf(name: string): MachineAction | undefined {
    return this.busy.get(name)
  }

  /** Starts an operation on `name` in the background. The caller has checked the name, the action, its options and that the machine is not busy. */
  start(port: MachinesPort, name: string, action: MachineAction, options?: MachineRunOptions): void {
    this.track(port.redact, name, action, () => port.run(action, name, options)).catch(() => undefined)
  }

  /**
   * Runs `work` as an operation on `name`: the machine shows busy until it ends, its outcome lands in `lastOutcome`, and a
   * failure becomes `lastError` (redacted) and is thrown on. Shared by the panel's operations and by updateAll (machines.ts).
   */
  async track<T>(redact: (text: string) => string, name: string, action: MachineAction, work: () => Promise<T>): Promise<T> {
    this.busy.set(name, action)
    this.lastError.delete(name)
    this.notify()
    let result: T
    try {
      result = await work()
    } catch (error) {
      this.busy.delete(name)
      const raw = error instanceof Error ? error.message : String(error)
      this.lastError.set(name, redact(raw).slice(0, ERROR_MAX))
      this.outcomes.set(name, { action, state: "failed" })
      this.notify()
      throw error
    }
    this.busy.delete(name)
    this.outcomes.set(name, { action, state: "ok", ...versionOf(action, result) })
    this.notify()
    return result
  }

  /** changed() that never throws: an emitter that fails must not leave a machine busy (track clears its mark after this call). */
  private notify(): void {
    try {
      this.changed()
    } catch {
      // The event is lost; the desk's state is right.
    }
  }

  /** True while the desk marks any machine busy: every operation the panel or an agent tool started, updates included. */
  anyBusy(): boolean {
    return this.busy.size > 0
  }

  /** Pending destroys of `name` replaced by a new one: only the latest id of a machine can be confirmed. */
  addPending(name: string, provider: string): PendingDestroy {
    for (const [id, item] of this.pending) if (item.name === name) this.pending.delete(id)
    const id = this.newID()
    const item: PendingDestroy = { id, name, provider, expiresAt: this.clock() + CONFIRM_TTL_MS }
    this.pending.set(id, item)
    return item
  }

  /** Takes a pending destroy out: it is single use, whatever the answer. Undefined when unknown or expired. */
  takePending(id: string): PendingDestroy | undefined {
    const item = this.pending.get(id)
    if (!item) return undefined
    this.pending.delete(id)
    return this.clock() >= item.expiresAt ? undefined : item
  }

  /** Looks at a pending destroy without taking it (confirm checks the machine is free first). */
  peekPending(id: string): PendingDestroy | undefined {
    const item = this.pending.get(id)
    if (!item) return undefined
    if (this.clock() >= item.expiresAt) {
      this.pending.delete(id)
      return undefined
    }
    return item
  }

  dropPending(id: string): boolean {
    return this.pending.delete(id)
  }

  /**
   * The rows the panel shows: the snapshot fields, the busy action, the last error, the last outcome and the variables the
   * machine receives (`receives`, from the snapshot). Nothing else.
   */
  rows(snapshot: readonly MachinesRow[]): Record<string, unknown>[] {
    return snapshot.map((row) => {
      const busy = this.busy.get(row.name)
      const error = this.lastError.get(row.name)
      const outcome = this.outcomes.get(row.name)
      const version = typeof row.workerVersion === "string" && row.workerVersion !== "" ? row.workerVersion.slice(0, VERSION_MAX) : undefined
      return {
        name: row.name,
        provider: row.provider,
        phase: row.phase,
        ...(row.online === undefined ? {} : { online: row.online }),
        ...(version === undefined ? {} : { workerVersion: version }),
        ...(busy === undefined ? {} : { busy }),
        ...(error === undefined ? {} : { lastError: error }),
        ...(outcome === undefined ? {} : { lastOutcome: { ...outcome } }),
        ...(row.receives === undefined ? {} : { receives: [...row.receives] }),
      }
    })
  }
}

/**
 * The desks live on the process, not in this module. OpenCode evaluates a plugin's module graph again when its Location is
 * rebuilt (an idle eviction, a reload): a second copy of this module would start with an empty desk and lose every
 * machine's last outcome. So the registry is on globalThis, keyed by the resolved directory (a trailing slash is the same).
 */
const DESKS = "apex.machines.desks"
const registry = (): Map<string, MachinesDesk> => {
  const host = globalThis as unknown as Record<string, Map<string, MachinesDesk> | undefined>
  host[DESKS] ??= new Map()
  return host[DESKS]
}

/**
 * The desk of `directory` (one per plugin directory, created on first use). `options` apply only when it is created:
 * tests create it first with a fake clock and a fake emitter.
 */
export function machinesDesk(directory: string, options?: MachinesDeskOptions): MachinesDesk {
  const key = resolve(directory)
  const desks = registry()
  let desk = desks.get(key)
  if (!desk) {
    desk = new MachinesDesk(options)
    desks.set(key, desk)
  }
  return desk
}

type Answer = Record<string, unknown>
type Handler = (input: any) => Promise<Answer>

export interface MachinesRpcHandlers {
  readonly handlers: Record<string, Handler>
  readonly desk: MachinesDesk
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined)

type ActOptions = { readonly options: MachineRunOptions } | { readonly code: string }

/**
 * The options of machines.act, each checked against the action and the machine's phase (`configured`: never created).
 * An option that is absent or false is no option. Returns the code of the first refusal.
 */
const optionsOf = (input: any, action: MachineAction, row: MachinesRow, port: MachinesPort): ActOptions => {
  const refused = { code: "bad-option" }
  const { provider, rejoin, version, force } = input ?? {}
  const created = row.phase !== "configured"
  if (provider !== undefined) {
    if (action !== "up" || typeof provider !== "string" || provider === "") return refused
    if (created) return { code: "provider-on-existing" }
    if (!(port.providers?.() ?? []).includes(provider)) return { code: "unknown-provider" }
  }
  if (rejoin !== undefined) {
    if (typeof rejoin !== "boolean") return refused
    if (rejoin && (action !== "up" || !created)) return refused
  }
  if (version !== undefined) {
    if (action !== "update") return refused
    if (typeof version !== "string" || version.length > VERSION_MAX || !MACHINES_VERSION_RE.test(version)) return { code: "invalid-version" }
  }
  if (force !== undefined) {
    if (typeof force !== "boolean") return refused
    if (force && action !== "update") return refused
  }
  return {
    options: {
      ...(provider === undefined ? {} : { provider }),
      ...(rejoin === true ? { rejoin: true } : {}),
      ...(version === undefined ? {} : { version }),
      ...(force === true ? { force: true } : {}),
    },
  }
}

/** The door's answer as the panel gets it: the fields of MachinesDoorOutput only, the error cut to one line. */
const doorAnswer = (output: MachinesDoorOutput): Answer => ({
  ok: output.ok === true,
  enabled: output.enabled === true,
  state: typeof output.state === "string" ? output.state : "unknown",
  ...(typeof output.port === "number" ? { port: output.port } : {}),
  ...(typeof output.publicUrl === "string" ? { publicUrl: output.publicUrl } : {}),
  ...(typeof output.restarts === "number" ? { restarts: output.restarts } : {}),
  ...(typeof output.lastError === "string" ? { lastError: output.lastError.slice(0, ERROR_MAX) } : {}),
  ...(typeof output.open === "boolean" ? { open: output.open } : {}),
  ...(output.fixed === undefined ? {} : { fixed: output.fixed }),
  ...(output.code === undefined ? {} : { code: output.code }),
  ...(output.error === undefined ? {} : { error: output.error.slice(0, ERROR_MAX) }),
})

/** The update-all answer as the panel gets it: started names, skipped machines with their code, nothing else. */
const updateAnswer = (answer: MachinesUpdateAllOutput): Answer => ({
  ok: answer.ok === true,
  ...(answer.started === undefined ? {} : { started: answer.started.map(String) }),
  ...(answer.skipped === undefined ? {} : { skipped: answer.skipped.map((item) => ({ name: String(item.name), code: String(item.code) })) }),
  ...(answer.code === undefined ? {} : { code: answer.code }),
  ...(answer.error === undefined ? {} : { error: answer.error.slice(0, ERROR_MAX) }),
})

/** The four methods of the panel over one desk. Pure apart from the port: a test builds the desk with a fake clock. */
export function createMachinesRpc(desk: MachinesDesk): MachinesRpcHandlers {
  const handlers: Record<string, Handler> = {
    "machines.list": async () => {
      const port = desk.live()
      if (!port) return { enabled: false }
      try {
        const rows = desk.rows(await port.snapshot())
        return { enabled: true, confirmDestroy: port.confirmDestroy, providers: [...(port.providers?.() ?? [])], machines: rows }
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error)
        return { enabled: true, confirmDestroy: port.confirmDestroy, providers: [], machines: [], code: "unavailable", error: port.redact(raw).slice(0, ERROR_MAX) }
      }
    },

    "machines.act": async (input) => {
      const port = desk.live()
      if (!port) return { ok: false, code: "disabled" }
      const name = text(input?.name)
      if (name === undefined || !MACHINE_NAME.test(name)) return { ok: false, code: "invalid-name" }
      if (!isAction(input?.action)) return { ok: false, code: "invalid-action" }
      const action = input.action
      if (desk.busyOf(name) !== undefined) return { ok: false, code: "busy" }
      let row: MachinesRow | undefined
      try {
        row = (await port.snapshot()).find((item) => item.name === name)
      } catch {
        return { ok: false, code: "unavailable" }
      }
      if (!row) return { ok: false, code: "not-found" }
      const checked = optionsOf(input, action, row, port)
      if ("code" in checked) return { ok: false, code: checked.code }
      // Never created: only up creates it.
      if (row.phase === "configured" && action !== "up") return { ok: false, code: "not-created" }
      if (action === "destroy" && port.confirmDestroy) {
        const item = desk.addPending(name, row.provider)
        return { ok: true, pending: { id: item.id, name: item.name, provider: item.provider, expiresAt: item.expiresAt } }
      }
      desk.start(port, name, action, checked.options)
      return { ok: true, name, action }
    },

    "machines.confirm": async (input) => {
      const port = desk.live()
      if (!port) return { ok: false, code: "disabled" }
      const id = text(input?.pendingID)
      const item = id === undefined ? undefined : desk.peekPending(id)
      if (!item) return { ok: false, code: "not-confirmed" }
      // A busy machine keeps its pending id: the person can confirm again once it is free, until the id expires.
      if (desk.busyOf(item.name) !== undefined) return { ok: false, code: "busy" }
      desk.takePending(item.id)
      desk.start(port, item.name, "destroy")
      return { ok: true, name: item.name, action: "destroy" }
    },

    "machines.cancel": async (input) => {
      const id = text(input?.pendingID)
      if (id === undefined || !desk.dropPending(id)) return { ok: false, code: "not-confirmed" }
      return { ok: true }
    },

    "machines.updateAll": async (input) => {
      const port = desk.live()
      if (!port || port.updateMany === undefined) return { ok: false, code: "disabled" }
      const version = input?.version
      if (version !== undefined && (typeof version !== "string" || version.length > VERSION_MAX || !MACHINES_VERSION_RE.test(version))) return { ok: false, code: "invalid-version" }
      if (input?.force !== undefined && typeof input.force !== "boolean") return { ok: false, code: "bad-option" }
      try {
        return updateAnswer(await port.updateMany({ ...(version === undefined ? {} : { version }), ...(input?.force === true ? { force: true } : {}) }))
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error)
        return { ok: false, code: "unavailable", error: port.redact(raw).slice(0, ERROR_MAX) }
      }
    },

    "machines.door": async (input) => {
      const port = desk.live()
      if (!port) return { ok: false, enabled: false, state: "unknown", code: "disabled" }
      const action = input?.action
      if (!(MACHINES_DOOR_ACTIONS as readonly unknown[]).includes(action)) return { ok: false, enabled: false, state: "unknown", code: "bad-option" }
      if (port.door === undefined) return { ok: false, enabled: false, state: "unknown", code: "disabled" }
      try {
        return doorAnswer(await port.door(action as MachinesDoorAction))
      } catch {
        return { ok: false, enabled: false, state: "failed", code: "daemon" }
      }
    },

  }
  return { handlers, desk }
}
