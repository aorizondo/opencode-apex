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
 * Handlers never throw: each answers a plain object, like core/settings-rpc.ts.
 */

import { randomUUID } from "node:crypto"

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
}

/** What the desk needs from the module. machines.ts implements it over the manager. */
export interface MachinesPort {
  /** False while the module cannot answer (OpenCode's flag is not known to be on): the methods say `enabled: false`. */
  ready(): boolean
  /** The manager's read-only snapshot. Throws when the manager cannot be built. */
  snapshot(): Promise<readonly MachinesRow[]>
  /** Runs one operation to its end. Resolves with nothing the panel shows; rejects with the manager's error. */
  run(action: MachineAction, name: string): Promise<unknown>
  /** machines.confirmDestroy: a destroy waits for `machines.confirm`. */
  readonly confirmDestroy: boolean
  /** Applied to every error text before it leaves (the same redaction as the tools). */
  readonly redact: (text: string) => string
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

/**
 * The state of one directory's machines: the attached port, the operations running, the last error of each machine and
 * the pending destroys. One desk per directory (machinesDesk); machines.ts and ui.ts share it.
 */
export class MachinesDesk {
  private port: MachinesPort | undefined
  private emitter: (name: string, data: Record<string, unknown>) => void
  private readonly clock: () => number
  private readonly newID: () => string
  private readonly busy = new Map<string, MachineAction>()
  private readonly lastError = new Map<string, string>()
  private readonly pending = new Map<string, PendingDestroy>()
  private revision = 0

  constructor(options: MachinesDeskOptions = {}) {
    this.clock = options.clock ?? Date.now
    this.newID = options.newID ?? randomUUID
    this.emitter = options.emit ?? (() => undefined)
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
        this.busy.clear()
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

  /** Starts an operation on `name` in the background. The caller has checked the name, the action and that the machine is not busy. */
  start(port: MachinesPort, name: string, action: MachineAction): void {
    this.busy.set(name, action)
    this.lastError.delete(name)
    this.changed()
    port.run(action, name).then(
      () => {
        this.busy.delete(name)
        this.changed()
      },
      (error: unknown) => {
        this.busy.delete(name)
        const raw = error instanceof Error ? error.message : String(error)
        this.lastError.set(name, port.redact(raw).slice(0, ERROR_MAX))
        this.changed()
      },
    )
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

  /** The rows the panel shows: the snapshot fields, plus the busy action and the last error of each machine. */
  rows(snapshot: readonly MachinesRow[]): Record<string, unknown>[] {
    return snapshot.map((row) => {
      const busy = this.busy.get(row.name)
      const error = this.lastError.get(row.name)
      const version = typeof row.workerVersion === "string" && row.workerVersion !== "" ? row.workerVersion.slice(0, VERSION_MAX) : undefined
      return {
        name: row.name,
        provider: row.provider,
        phase: row.phase,
        ...(row.online === undefined ? {} : { online: row.online }),
        ...(version === undefined ? {} : { workerVersion: version }),
        ...(busy === undefined ? {} : { busy }),
        ...(error === undefined ? {} : { lastError: error }),
      }
    })
  }

}

const registry = new Map<string, MachinesDesk>()

/**
 * The desk of `directory` (one per plugin directory, created on first use). `options` apply only when it is created:
 * tests create it first with a fake clock and a fake emitter.
 */
export function machinesDesk(directory: string, options?: MachinesDeskOptions): MachinesDesk {
  let desk = registry.get(directory)
  if (!desk) {
    desk = new MachinesDesk(options)
    registry.set(directory, desk)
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

/** The four methods of the panel over one desk. Pure apart from the port: a test builds the desk with a fake clock. */
export function createMachinesRpc(desk: MachinesDesk): MachinesRpcHandlers {
  const handlers: Record<string, Handler> = {
    "machines.list": async () => {
      const port = desk.live()
      if (!port) return { enabled: false }
      try {
        const rows = desk.rows(await port.snapshot())
        return { enabled: true, confirmDestroy: port.confirmDestroy, machines: rows }
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error)
        return { enabled: true, confirmDestroy: port.confirmDestroy, machines: [], code: "unavailable", error: port.redact(raw).slice(0, ERROR_MAX) }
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
      // Never created: only up creates it.
      if (row.phase === "configured" && action !== "up") return { ok: false, code: "not-created" }
      if (action === "destroy" && port.confirmDestroy) {
        const item = desk.addPending(name, row.provider)
        return { ok: true, pending: { id: item.id, name: item.name, provider: item.provider, expiresAt: item.expiresAt } }
      }
      desk.start(port, name, action)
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
  }
  return { handlers, desk }
}
