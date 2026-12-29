/**
 * Pure part of the machines panel (gui/machines-panel.ts): what a `machines.list` read says, which actions a machine's
 * phase allows, the pending destroy and its expiry, and reads that arrive late. No host, no `@opencode/ui`: Desktop loads
 * gui/ as-is (gui/README.md). Test: test/machines-panel-model.test.ts. The server side is core/machines-rpc.ts.
 */

export const MACHINE_ACTIONS = ["up", "suspend", "update", "destroy"] as const
export type MachineAction = (typeof MACHINE_ACTIONS)[number]

/** The phases the server reports (machines/manager/manager.ts Phase, plus the two the snapshot adds). */
export type MachinePhase = "configured" | "creating" | "created" | "connected" | "suspended" | "unrecorded"

/** One row of `machines.list`. Never a binding value, join string, token or password. */
export interface MachineRow {
  readonly name: string
  readonly provider: string
  readonly phase: string
  readonly online?: boolean
  readonly workerVersion?: string
  readonly busy?: MachineAction
  readonly lastError?: string
}

/** Only an explicit `enabled: true` or `false` answers the module's state; anything else keeps the last state. */
export type ListRead =
  | { readonly kind: "off" }
  | { readonly kind: "on"; readonly confirmDestroy: boolean; readonly machines: MachineRow[]; readonly error?: string }
  | { readonly kind: "failed" }

/** A destroy the server holds until `machines.confirm` (or its expiry). `expiresAt` is the server's clock in ms. */
export interface PendingDestroy {
  readonly id: string
  readonly name: string
  readonly provider: string
  readonly expiresAt: number
}

/** The server's word for a destroy confirmation: 2 minutes (core/machines-rpc.ts CONFIRM_TTL_MS). */
export const CONFIRM_TTL_MS = 120_000

/** Failed list reads in a row before the panel stops retrying (the same cap as the other panels). */
export const LIST_RETRY_MAX = 5

/** Seconds before retry number `tries` (1, 2, 4, 8, then 15). */
export function listRetrySeconds(tries: number): number {
  return Math.min(15, 2 ** Math.max(0, tries - 1))
}

const isAction = (value: unknown): value is MachineAction => (MACHINE_ACTIONS as readonly unknown[]).includes(value)
const isObj = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined)

/** One row as the server sent it; a row without a name, provider or phase is dropped. */
export function rowOf(value: unknown): MachineRow | undefined {
  if (!isObj(value)) return undefined
  const name = str(value.name)
  const provider = str(value.provider)
  const phase = str(value.phase)
  if (name === undefined || provider === undefined || phase === undefined) return undefined
  const version = str(value.workerVersion)
  const error = str(value.lastError)
  return {
    name,
    provider,
    phase,
    ...(typeof value.online === "boolean" ? { online: value.online } : {}),
    ...(version === undefined ? {} : { workerVersion: version }),
    ...(isAction(value.busy) ? { busy: value.busy } : {}),
    ...(error === undefined ? {} : { lastError: error }),
  }
}

/** The answer of `machines.list` (the RPC's output, without the HTTP wrapper). */
export function listReadOf(out: unknown): ListRead {
  if (!isObj(out)) return { kind: "failed" }
  if (out.enabled === false) return { kind: "off" }
  if (out.enabled !== true) return { kind: "failed" }
  const machines = Array.isArray(out.machines) ? out.machines.flatMap((item) => (rowOf(item) ? [rowOf(item) as MachineRow] : [])) : []
  const error = str(out.error)
  return { kind: "on", confirmDestroy: out.confirmDestroy === true, machines, ...(error === undefined ? {} : { error }) }
}

/** A `machines.act` answer's pending destroy, when it holds one. */
export function pendingOf(out: unknown): PendingDestroy | undefined {
  if (!isObj(out) || out.ok !== true || !isObj(out.pending)) return undefined
  const id = str(out.pending.id)
  const name = str(out.pending.name)
  const provider = str(out.pending.provider)
  const expiresAt = typeof out.pending.expiresAt === "number" ? out.pending.expiresAt : undefined
  if (id === undefined || name === undefined || provider === undefined || expiresAt === undefined) return undefined
  return { id, name, provider, expiresAt }
}

/** Machines by name, A to Z: the order never depends on the answer's order. */
export function sortMachines(rows: readonly MachineRow[]): MachineRow[] {
  return [...rows].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/**
 * The actions a row offers. Nothing while an operation runs on it. A phase allows what the server can do from there:
 * a configured or suspended machine comes up; a connected one suspends, updates its worker or is destroyed; a recovery
 * file (unrecorded) is only destroyed, to release what it holds.
 */
export function allowedActions(row: Pick<MachineRow, "phase" | "busy">): MachineAction[] {
  if (row.busy !== undefined) return []
  switch (row.phase) {
    case "configured":
    case "creating":
      return ["up"]
    case "created":
      return ["up", "destroy"]
    case "connected":
      return ["suspend", "update", "destroy"]
    case "suspended":
      return ["up", "destroy"]
    case "unrecorded":
      return ["destroy"]
    default:
      return []
  }
}

/** A pending destroy is live until its expiry (the server's clock; the same moment on this side). */
export function pendingLive(pending: PendingDestroy, now: number): boolean {
  return now < pending.expiresAt
}

/** Whole seconds left before a pending destroy expires (never negative). */
export function pendingSecondsLeft(pending: PendingDestroy, now: number): number {
  return Math.max(0, Math.ceil((pending.expiresAt - now) / 1000))
}

/** The words of a row line, from the catalogue (gui/machines-text.ts rowWordsOf). */
export interface RowWords {
  readonly phase: (phase: string) => string
  readonly online: (online: boolean | undefined) => string
  readonly worker: (version: string) => string
}

/**
 * One row's line: phase · provider · online, and the worker version when the server sent one (it does only for an online
 * machine). A machine with no version shows no version part at all.
 */
export function rowLine(row: MachineRow, words: RowWords): string {
  const parts = [words.phase(row.phase), row.provider, words.online(row.online)]
  if (row.workerVersion !== undefined) parts.push(words.worker(row.workerVersion))
  return parts.join(" · ")
}

/** Whether a destroy question is open for `name`: the inline one, or the pending row. */
export function questionOpen(state: { readonly asking?: { readonly name: string }; readonly pending?: { readonly name: string } }, name: string): boolean {
  return state.asking?.name === name || state.pending?.name === name
}

/**
 * The buttons a row shows. While a destroy question is open for the machine, its own buttons are not shown: the question's
 * two buttons are the only ones, so one machine never has two Destroy buttons on screen.
 */
export function rowActions(row: Pick<MachineRow, "phase" | "busy">, question: boolean): MachineAction[] {
  return question ? [] : allowedActions(row)
}

/**
 * What pressing Destroy does. The person is asked once, in one of two places:
 *   - `confirmDestroy` on: the server answers a pending id, and that pending row is the question. So the press sends
 *     `machines.act` at once ("act").
 *   - `confirmDestroy` off: the server destroys on `machines.act`, so the question comes first, inline ("ask").
 * `asked`: the inline question is already answered (its Destroy button). Then it is "act" in both cases.
 */
export type DestroyPress = "ask" | "act"

export function destroyPress(input: { readonly confirmDestroy: boolean; readonly asked: boolean }): DestroyPress {
  return !input.confirmDestroy && !input.asked ? "ask" : "act"
}

/**
 * After `machines.act` answered a pending id: the person already answered a question (`asked`, the setting changed
 * between two reads), so the id is confirmed at once and not asked again. Otherwise the pending row is the question.
 */
export function pendingNext(asked: boolean): "confirm" | "show" {
  return asked ? "confirm" : "show"
}

/**
 * The panel's state. Two kinds of answer come late: a list read and an action's answer. Each read or action takes a
 * number when it starts; an answer whose number is older than the newest one already applied is dropped, so a slow
 * reply never overwrites a newer state.
 */
export class MachinesModel {
  /** undefined until a read says on or off. */
  enabled: boolean | undefined = undefined
  rows: MachineRow[] = []
  confirmDestroy = false
  /** The last list-level error (the server could not build the manager); empty when none. */
  error = ""
  /** The destroy the server holds until machines.confirm. */
  pending: PendingDestroy | undefined = undefined
  /** The inline confirmation the person opened on a row (client side, before any RPC). */
  asking: { name: string; provider: string } | undefined = undefined
  /** Failed list reads in a row. */
  failures = 0

  private readSeq = 0
  private readApplied = 0
  private actSeq = 0
  private actApplied = 0

  startRead(): number {
    this.readSeq += 1
    return this.readSeq
  }

  /** Applies a list read. A failed read keeps the last state and counts; an older read than the applied one is dropped. */
  applyRead(seq: number, read: ListRead): boolean {
    if (seq < this.readApplied) return false
    this.readApplied = seq
    if (read.kind === "failed") {
      this.failures += 1
      return true
    }
    this.failures = 0
    if (read.kind === "off") {
      this.enabled = false
      this.rows = []
      this.pending = undefined
      this.asking = undefined
      this.error = ""
      return true
    }
    this.enabled = true
    this.confirmDestroy = read.confirmDestroy
    this.rows = sortMachines(read.machines)
    this.error = read.error ?? ""
    return true
  }

  startAct(): number {
    this.actSeq += 1
    return this.actSeq
  }

  /** The pending destroy of an action's answer (undefined: the answer held none). Older answers are dropped. */
  applyPending(seq: number, pending: PendingDestroy | undefined): boolean {
    if (seq < this.actApplied) return false
    this.actApplied = seq
    this.pending = pending
    return true
  }

  /** Drops the pending destroy once its time is up. Returns true when it dropped one. */
  expire(now: number): boolean {
    if (this.pending === undefined || pendingLive(this.pending, now)) return false
    this.pending = undefined
    return true
  }

  askDestroy(name: string, provider: string): void {
    this.asking = { name, provider }
  }

  cancelAsk(): void {
    this.asking = undefined
  }

  /** Whether the panel is shown at all: only while the server says the module is on. */
  shown(): boolean {
    return this.enabled === true
  }
}
