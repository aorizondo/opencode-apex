/**
 * Pure part of the machines panel (gui/machines-panel.ts): what a `machines.list` read says, which actions a machine's
 * phase allows, what its detail offers and when an action asks first, the door's line, the update-all summary, the
 * pending destroy and its expiry, and reads that arrive late. No host, no `@opencode/ui`: Desktop loads gui/ as-is
 * (gui/README.md). Test: test/machines-panel-model.test.ts. The server side is core/machines-rpc.ts.
 */

export const MACHINE_ACTIONS = ["up", "suspend", "update", "destroy"] as const
export type MachineAction = (typeof MACHINE_ACTIONS)[number]

/** The phases the server reports (machines/manager/manager.ts Phase, plus the two the snapshot adds). */
export type MachinePhase = "configured" | "creating" | "created" | "connected" | "suspended" | "unrecorded"

/** A machine's last operation (rpc-ui.ts MachineOutcome). */
export interface MachineOutcome {
  readonly action: MachineAction
  readonly state: "ok" | "failed"
  readonly version?: string
}

/** One row of `machines.list`. Never a binding value, join string, token or password. */
export interface MachineRow {
  readonly name: string
  readonly provider: string
  readonly phase: string
  readonly online?: boolean
  readonly workerVersion?: string
  readonly busy?: MachineAction
  readonly lastError?: string
  readonly lastOutcome?: MachineOutcome
  /** Variable names the machine receives (cred.env.machines): names only. */
  readonly receives?: readonly string[]
}

/** Only an explicit `enabled: true` or `false` answers the module's state; anything else keeps the last state. */
export type ListRead =
  | { readonly kind: "off" }
  | { readonly kind: "on"; readonly confirmDestroy: boolean; readonly providers: readonly string[]; readonly machines: MachineRow[]; readonly error?: string }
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

/** The two views of the header's toggles. */
export type MachinesView = "machines" | "setup"

/** Mirrors MACHINES_VERSION_RE in rpc-ui.ts (gui/ does not import it); the server checks the same again. */
export const VERSION_RE = /^\d+\.\d+\.\d+$/

const isAction = (value: unknown): value is MachineAction => (MACHINE_ACTIONS as readonly unknown[]).includes(value)
const isObj = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
const isStr = (value: unknown): value is string => typeof value === "string"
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
  const outcome = outcomeOf(value.lastOutcome)
  const receives = Array.isArray(value.receives) ? value.receives.filter((item): item is string => isStr(item) && item !== "") : undefined
  return {
    name,
    provider,
    phase,
    ...(typeof value.online === "boolean" ? { online: value.online } : {}),
    ...(version === undefined ? {} : { workerVersion: version }),
    ...(isAction(value.busy) ? { busy: value.busy } : {}),
    ...(error === undefined ? {} : { lastError: error }),
    ...(outcome === undefined ? {} : { lastOutcome: outcome }),
    ...(receives === undefined ? {} : { receives }),
  }
}

/** A row's last outcome, when the server sent a known action and state. */
function outcomeOf(value: unknown): MachineOutcome | undefined {
  if (!isObj(value)) return undefined
  const action = value.action
  const state = value.state
  if (!isAction(action) || (state !== "ok" && state !== "failed")) return undefined
  const version = str(value.version)
  return { action, state, ...(version === undefined ? {} : { version }) }
}

/** The answer of `machines.list` (the RPC's output, without the HTTP wrapper). */
export function listReadOf(out: unknown): ListRead {
  if (!isObj(out)) return { kind: "failed" }
  if (out.enabled === false) return { kind: "off" }
  if (out.enabled !== true) return { kind: "failed" }
  const machines: MachineRow[] = []
  if (Array.isArray(out.machines)) {
    for (const item of out.machines) {
      const row = rowOf(item)
      if (row !== undefined) machines.push(row)
    }
  }
  const providers = Array.isArray(out.providers) ? out.providers.filter((item): item is string => isStr(item) && item !== "") : []
  const error = str(out.error)
  return { kind: "on", confirmDestroy: out.confirmDestroy === true, providers, machines, ...(error === undefined ? {} : { error }) }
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

// --- The detail of a row: its options, and when an action asks first ----------------------------------------------

/** What a row's detail sets: the provider of a configured machine, the rejoin of a created one, the force of an update. */
export interface DetailDraft {
  readonly provider: string
  readonly rejoin: boolean
  readonly force: boolean
}

/** The options an action sends (`machines.act`). Only the ones the phase allows are ever set. */
export interface RowOptions {
  readonly provider?: string
  readonly rejoin?: boolean
  readonly version?: string
  readonly force?: boolean
}

/** Which option fields a row's detail shows: the provider for a configured machine, the rejoin for a created one, the version and force for an update. */
export interface DetailFields {
  readonly provider: boolean
  readonly rejoin: boolean
  readonly update: boolean
}

export function detailFields(row: Pick<MachineRow, "phase" | "busy">): DetailFields {
  const can = allowedActions(row)
  return {
    provider: row.phase === "configured" && can.includes("up"),
    rejoin: row.phase !== "configured" && can.includes("up"),
    update: can.includes("update"),
  }
}

/** The providers to offer for a configured machine: the reply's list; the one the environment names is the default. */
export function providerOptions(row: Pick<MachineRow, "provider">, providers: readonly string[]): { options: string[]; selected: string } {
  const options = providers.length > 0 ? [...providers] : [row.provider]
  const selected = options.includes(row.provider) ? row.provider : (options[0] ?? row.provider)
  return { options, selected }
}

/** The draft of a row's detail before anyone touches it. */
export function defaultDraft(row: MachineRow, providers: readonly string[]): DetailDraft {
  return { provider: providerOptions(row, providers).selected, rejoin: false, force: false }
}

/** A version the person typed: empty means the recommended one (no `version` sent); otherwise three numbers. */
export type VersionCheck = { readonly ok: true; readonly version?: string } | { readonly ok: false }

export function versionCheck(text: string): VersionCheck {
  const value = text.trim()
  if (value === "") return { ok: true }
  return VERSION_RE.test(value) ? { ok: true, version: value } : { ok: false }
}

export type OptionsRead = { readonly ok: true; readonly options: RowOptions } | { readonly ok: false }

/**
 * The options an action sends. `up` on a configured machine carries its provider; `up` on a created one carries the
 * rejoin when it is on; `update` carries the version (checked) and the force. Other actions send none.
 */
export function optionsFor(action: MachineAction, row: Pick<MachineRow, "phase">, draft: DetailDraft, versionText: string): OptionsRead {
  if (action === "up") {
    if (row.phase === "configured") return { ok: true, options: { provider: draft.provider } }
    if (row.phase !== "configured" && draft.rejoin) return { ok: true, options: { rejoin: true } }
    return { ok: true, options: {} }
  }
  if (action === "update") {
    const version = versionCheck(versionText)
    if (!version.ok) return { ok: false }
    return { ok: true, options: { ...(version.version === undefined ? {} : { version: version.version }), ...(draft.force ? { force: true } : {}) } }
  }
  return { ok: true, options: {} }
}

/**
 * Asks first, inline: an `up` that CREATES a machine (phase configured: it can cost money) and any action with `force`
 * (it stops running work). Anything else runs at once.
 */
export function actionNeedsConfirm(action: MachineAction, row: Pick<MachineRow, "phase">, options: RowOptions): boolean {
  return (action === "up" && row.phase === "configured") || options.force === true
}

// --- The pending destroy --------------------------------------------------------------------------------------------

/** A pending destroy is live until its expiry (the server's clock; the same moment on this side). */
export function pendingLive(pending: PendingDestroy, now: number): boolean {
  return now < pending.expiresAt
}

/** Whole seconds left before a pending destroy expires (never negative). */
export function pendingSecondsLeft(pending: PendingDestroy, now: number): number {
  return Math.max(0, Math.ceil((pending.expiresAt - now) / 1000))
}

/** A text lookup: the catalogue (gui/machines-text.ts) in the caller's language. */
export type Words = (key: string, vars?: Record<string, string | number>) => string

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

/** A row's last outcome as one muted line; undefined when the machine has none. */
export function outcomeLine(outcome: MachineOutcome | undefined, words: Words): string | undefined {
  if (outcome === undefined) return undefined
  const version = outcome.version === undefined ? "" : words("outcome.version", { version: outcome.version })
  return words("outcome", { action: words(`act.${outcome.action}`), state: words(`outcome.${outcome.state}`), version })
}

/** Whether a destroy question is open for `name`: the inline one, the pending row, or an action the person must confirm. */
export function questionOpen(
  state: { readonly asking?: { readonly name: string }; readonly pending?: { readonly name: string }; readonly actAsk?: { readonly name: string } },
  name: string,
): boolean {
  return state.asking?.name === name || state.pending?.name === name || state.actAsk?.name === name
}

/**
 * The buttons a row shows. While a question is open for the machine, its own buttons are not shown: the question's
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

// --- The door -------------------------------------------------------------------------------------------------------

/** The door's line, when the door is on: its state, public address (redacted by the server), restarts and last error. */
export interface DoorView {
  readonly state: string
  readonly publicUrl?: string
  readonly restarts?: number
  readonly lastError?: string
  readonly open: boolean
}

/** `machines.door` answer → the line, or undefined when the door is not enabled or the answer is a refusal (no line then). */
export function doorOf(out: unknown): DoorView | undefined {
  if (!isObj(out) || out.enabled !== true || typeof out.code === "string" || !isStr(out.state)) return undefined
  const publicUrl = str(out.publicUrl)
  const lastError = str(out.lastError)
  return {
    state: out.state,
    ...(publicUrl === undefined ? {} : { publicUrl }),
    ...(typeof out.restarts === "number" ? { restarts: out.restarts } : {}),
    ...(lastError === undefined ? {} : { lastError }),
    open: out.open === true,
  }
}

/**
 * The refusal code a door answer shows as one line. None for a good answer, and none for a door that is off or a module
 * that is off (the door line is simply absent then).
 */
export function doorRefusalOf(out: unknown): string | undefined {
  if (!isObj(out) || out.ok === true) return undefined
  const code = str(out.code)
  if (code === undefined || code === "door-off" || code === "disabled") return undefined
  return code
}

/** The door's states, as core/machines-door-client.ts DoorView and machines.ts doorPanel report them. */
export const DOOR_STATES = ["stopped", "starting", "running", "restarting", "failed", "daemon-down"] as const
export const DOOR_RUNNING = "running"
export type DoorAction = "start" | "stop"

/** The door button: a door that runs or is coming up is stopped; any other state is started. */
export function doorActionOf(view: Pick<DoorView, "state">): DoorAction {
  return view.state === "running" || view.state === "starting" || view.state === "restarting" ? "stop" : "start"
}

/** Start asks first (the door takes connections); stop runs at once. */
export function doorNeedsConfirm(action: DoorAction): boolean {
  return action === "start"
}

/** The door's line: state · public address (or none) · restarts. The join string and token are never in it. */
export function doorLine(view: DoorView, words: Words): string {
  const known = (DOOR_STATES as readonly string[]).includes(view.state)
  const state = known ? words(`door.state.${view.state}`) : words("door.state.other", { state: view.state })
  const parts = [state, view.publicUrl ?? words("door.noAddress")]
  if (view.restarts !== undefined) parts.push(words("door.restarts", { n: view.restarts }))
  return parts.join(" · ")
}

// --- Update all online ----------------------------------------------------------------------------------------------

/** `machines.updateAll` answer: the machines started and the ones skipped (with the code), or a refusal code. */
export type UpdateAllResult =
  | { readonly ok: true; readonly started: string[]; readonly skipped: { readonly name: string; readonly code: string }[] }
  | { readonly ok: false; readonly code: string }

export function updateAllOf(out: unknown): UpdateAllResult {
  if (!isObj(out)) return { ok: false, code: "rpc" }
  if (out.ok !== true) return { ok: false, code: str(out.code) ?? "rpc" }
  const started = Array.isArray(out.started) ? out.started.filter((item): item is string => isStr(item)) : []
  const skipped: { name: string; code: string }[] = []
  if (Array.isArray(out.skipped)) {
    for (const item of out.skipped) {
      if (!isObj(item)) continue
      const name = str(item.name)
      if (name !== undefined) skipped.push({ name, code: str(item.code) ?? "rpc" })
    }
  }
  return { ok: true, started, skipped }
}

/** The summary lines of an update-all: the started names, each skipped name with its reason in words, or the refusal. */
export function updateAllLines(result: UpdateAllResult, words: Words, reason: (code: string) => string): string[] {
  if (!result.ok) return [reason(result.code)]
  const lines = [result.started.length > 0 ? words("all.started", { names: result.started.join(", ") }) : words("all.none")]
  for (const item of result.skipped) lines.push(words("all.skipped", { name: item.name, reason: reason(item.code) }))
  return lines
}

/**
 * The words key of a row's working line. An `up` on a machine that does not exist yet is the creation: the line says so
 * (the phase says "creating" too, so the two never disagree).
 */
export function workingWord(action: MachineAction, phase: string): string {
  return action === "up" && (phase === "configured" || phase === "creating") ? "working.create" : `working.${action}`
}

/** A row as the panel draws it: the server's busy action, or the optimistic mark the panel set on the click. */
export function withBusy(row: MachineRow, busy: MachineAction | undefined): MachineRow {
  return busy === undefined ? row : { ...row, busy }
}

// --- The panel's state ----------------------------------------------------------------------------------------------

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
  /** The providers the environment names (`machines.list` providers), for a configured machine's start. */
  providers: string[] = []
  /** The destroy the server holds until machines.confirm. */
  pending: PendingDestroy | undefined = undefined
  /** The inline confirmation the person opened on a row (client side, before any RPC). */
  asking: { name: string; provider: string } | undefined = undefined
  /** The header's view: the machines or the setup. */
  view: MachinesView = "machines"
  /** The one row whose detail is open ("" none): opening another closes it. */
  detail: string | undefined = undefined
  /** The detail's draft (of the open row). */
  draft: DetailDraft = { provider: "", rejoin: false, force: false }
  /** An action the person must confirm first (an `up` that creates, or any `force`), with the options it will send. */
  actAsk: { name: string; action: MachineAction; options: RowOptions } | undefined = undefined
  /** The door's line (undefined: the door is not enabled, or the module is off). */
  door: DoorView | undefined = undefined
  /** The door's refusal code (shown as one line); empty when none. */
  doorCode = ""
  /** The door's start is waiting for the person's yes. */
  doorAsk = false
  /** Update all online: the force toggle, the confirm, and the last answer. */
  allForce = false
  allAsk = false
  allResult: UpdateAllResult | undefined = undefined
  /** Failed list reads in a row. */
  failures = 0
  /** Optimistic marks: an action the panel just sent, shown on its row until the next list says what runs. */
  private marks = new Map<string, MachineAction>()
  /** The door's action on the way (its buttons wait), and update all's. */
  doorWorking: DoorAction | undefined = undefined
  allWorking = false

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
      this.clearDetail()
      this.door = undefined
      this.doorCode = ""
      this.doorAsk = false
      return true
    }
    this.enabled = true
    this.confirmDestroy = read.confirmDestroy
    this.providers = [...read.providers]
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

  /** Opens the row's detail, or closes it when it is the open one. The draft starts from the row's defaults. */
  toggleDetail(row: MachineRow): void {
    this.actAsk = undefined
    if (this.detail === row.name) {
      this.detail = undefined
      return
    }
    this.detail = row.name
    this.draft = defaultDraft(row, this.providers)
  }

  /** The draft a row's buttons send: the open detail's draft for its row, the defaults for any other row. */
  draftOf(row: MachineRow): DetailDraft {
    return this.detail === row.name ? this.draft : defaultDraft(row, this.providers)
  }

  setDraft(patch: Partial<DetailDraft>): void {
    this.draft = { ...this.draft, ...patch }
  }

  private clearDetail(): void {
    this.detail = undefined
    this.draft = { provider: "", rejoin: false, force: false }
    this.actAsk = undefined
  }

  askAct(name: string, action: MachineAction, options: RowOptions): void {
    this.actAsk = { name, action, options }
  }

  cancelAct(): void {
    this.actAsk = undefined
  }

  setView(view: MachinesView): void {
    this.view = view
    this.actAsk = undefined
  }

  /** A door answer (a status read, or the answer of start or stop): the line, or the refusal code. */
  applyDoor(out: unknown): void {
    this.door = doorOf(out)
    this.doorCode = doorRefusalOf(out) ?? ""
  }

  askAll(): void {
    this.allAsk = true
  }

  cancelAll(): void {
    this.allAsk = false
  }

  /** Marks a row with the action the panel just sent (set in the same draw as the click). */
  mark(name: string, action: MachineAction): void {
    this.marks.set(name, action)
  }

  /** Clears a mark: when the call was refused, or when the next list read has replaced it. */
  unmark(name: string): void {
    this.marks.delete(name)
  }

  /** What runs on a row: the server's busy action, else the mark the panel set. */
  busyOf(row: MachineRow): MachineAction | undefined {
    return row.busy ?? this.marks.get(row.name)
  }

  /** Whether the panel is shown at all: only while the server says the module is on. */
  shown(): boolean {
    return this.enabled === true
  }
}