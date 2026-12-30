/**
 * Machines panel of the Desktop and Web plugin (experimental `machines` module, docs/MACHINES.md): one panel «Machines»
 * in the session's side region. A header card holds the views (Machines · Setup), the door's line (when the door is on)
 * and «Update all online». The Machines view lists a row per machine: its name, provider, phase, whether the server sees
 * it online and its worker version, and the actions its phase allows. Pressing a row's title opens its detail (one at a
 * time): the start provider, the rejoin, the update version and force, the variables it receives, its last outcome.
 *
 *   - Data: `machines.list` (core/machines-rpc.ts) of the server and directory of the routed session. It answers the
 *     manager's snapshot only: no binding values, no join strings, no secrets. `machines.door` answers the door's state.
 *   - Shown only while the server says the module is on (`enabled: true`). Until then, and while it says off, the panel
 *     is not registered at all: the command and the panel are withdrawn. Every read re-checks it.
 *   - Asks first, inline (no dialog): a destroy (gui/machines-model.ts destroyPress); an `up` that creates a machine;
 *     any `force`; the door's start (with a warning when it is open); «Update all online». Stop of the door and the
 *     other actions run at once.
 *   - The click marks its row (or the door, or update all) in the same draw: the working line shows and the buttons
 *     wait. The mark is replaced by the server's state when the next list arrives, and cleared at once when refused.
 *   - Operations return at once; the row shows what runs on it (busy) until `machines.list` says otherwise. Events
 *     `rpc.apex-ui.machines.changed` re-read the list. While the panel is on screen and the module is on, the list is read
 *     again every 5 s; the poll stops when the panel is hidden. The door is read at most every 30 s.
 *   - The Setup view is machinesSetup (gui/machines-config.ts); its own words and state live there.
 *   - Words come from gui/machines-text.ts in `App.Locale()`. Semantic theme tokens only.
 *
 * Desktop loads gui/ as-is (gui/README.md); the decisions are in gui/machines-model.ts (tested).
 */
import plugin from "@opencode/plugin"
import { onLanguage } from "./language"
import ui from "@opencode/ui"
import { RPC_ID } from "./cred-types"
import { codeWordsOf, rowWordsOf, say as sayText, wordsOf, type MachinesKey } from "./machines-text"
import {
  LIST_RETRY_MAX,
  MachinesModel,
  actionNeedsConfirm,
  destroyPress,
  detailFields,
  doorActionOf,
  doorLine,
  doorNeedsConfirm,
  listReadOf,
  listRetrySeconds,
  optionsFor,
  outcomeLine,
  pendingNext,
  pendingOf,
  pendingSecondsLeft,
  providerOptions,
  questionOpen,
  rowActions,
  rowLine,
  updateAllLines,
  updateAllOf,
  versionCheck,
  withBusy,
  workingWord,
  type DoorAction,
  type MachineAction,
  type MachineRow,
  type MachinesView,
  type PendingDestroy,
  type RowOptions,
  type Words,
} from "./machines-model"
import { machinesSetup, setupEditorsVersion } from "./machines-config"
import { onServerEvents } from "./server-events"
import { freshEditor } from "./fresh-editor"

const PANEL_ID = "machines"
const CHANGED = "rpc.apex-ui.machines.changed"
const EVENT_PREFIX = "rpc.apex-ui.machines."
/** The list is read again this often while the panel is on screen (seconds). */
const POLL_SECONDS = 5
/** While a pending destroy exists, its seconds left are refreshed and its expiry checked this often (seconds). */
const TICK_SECONDS = 1
/** The door is read at most this often (ms), and always when the panel opens, on Refresh and after a door action. */
const DOOR_SECONDS_MS = 30_000
const CARD_RADIUS = 8
const MICRO = { size: 11, lineHeight: 14, tracking: 0.02 } as const

type Obj = Record<string, unknown>
type Say = (key: MachinesKey, vars?: Record<string, string | number>) => string
type UiNode = ReturnType<typeof ui.text>
type Variant = "primary" | "neutral" | "danger" | "ghost"
interface Withdrawable {
  Withdraw(): void
}

function isObj(value: unknown): value is Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** The RPC method's result inside the HTTP body (`{ output }`, or `{ data: { output } }`). */
function outputOf(res: { ok: boolean; json?: unknown } | undefined): Obj | undefined {
  if (!res?.ok || !isObj(res.json)) return undefined
  const output = "output" in res.json ? res.json.output : isObj(res.json.data) ? res.json.data.output : undefined
  return isObj(output) ? output : undefined
}

/** A failed call as a code the catalogue knows: the answer's `code`, else "rpc". */
function codeOf(out: Obj | undefined): string {
  return out && typeof out.code === "string" && out.code !== "" ? out.code : "rpc"
}

/** Drops the missing items of a list (a child that is not drawn is null). */
function compact(items: (UiNode | null | undefined | false)[]): UiNode[] {
  return items.filter((item): item is UiNode => Boolean(item))
}

/** The card's own rule: rounded, bordered, clipped, so its rows' hairlines meet the edges. */
function card(children: UiNode[]): UiNode {
  return ui.frame({ direction: "col", w: "full", radius: CARD_RADIUS, fill: "surface-1", border: "border-weak", borderWidth: 1, clip: true }, children)
}

function hairline(): UiNode {
  return ui.box({ w: "full", h: 0.5, fill: "border-weak" })
}

/** The variant of a row's action: Up is the main action, Destroy is the destructive one, the rest are neutral. */
function variantOf(action: MachineAction): Variant {
  return action === "up" ? "primary" : action === "destroy" ? "danger" : "neutral"
}

/** A small text-link chip for the provider choice (active: filled). */
function chipView(text: string, help: string, active: boolean, onPress: () => void): UiNode {
  return ui.frame(
    { role: "button", label: help, h: 22, px: 8, radius: 6, align: "center", border: "border-base", borderWidth: 1, fill: active ? "surface-3" : undefined, hover: active ? undefined : "surface-hover", press: active ? undefined : "surface-press", hoverTransition: 0.18, onPress },
    [ui.text(text, { size: 11, weight: active ? "medium" : "regular", noWrap: true, color: active ? "text-muted" : "text-weak" })],
  )
}

type WindowCtx = Parameters<Parameters<typeof plugin.defineWindow>[0]>[0]

export function attachMachinesPanel(ctx: WindowCtx): void {
  const App = ctx.GetService("App")
  const Layout = ctx.GetService("Layout")
  const Server = ctx.GetService("Server")
  const locale = (): string => App.Locale()
  const say: Say = (key, vars) => sayText(locale(), key, vars)
  const words: Words = wordsOf(say)
  const changed = ctx.CreateSignal()
  const model = new MachinesModel()
  /** The detail's version and the update-all version: one control, drawn the same in both places. */
  const rowVersion = freshEditor(ctx)
  const allVersion = freshEditor(ctx)
  /** The update-all's version note (an invalid version), one line. */
  let allNote = ""
  /** When the door was last read (ms). */
  let doorAt = 0
  /** The panel is the selected tab (its last render or focus said so; close clears it). */
  let panelOn = false
  /** Poll loop token: 0 = not polling. A new loop takes a new token, so an old one stops itself. */
  let pollToken = 0
  let pollSeq = 0
  /** Pending-destroy ticker token: 0 = not ticking. */
  let tickToken = 0
  let tickSeq = 0
  /** One line per row: the answer of the last action on it, when it was refused (cleared by the next action on it). */
  const notices = new Map<string, string>()
  let contributions: Withdrawable[] = []

  /** Server and directory of the routed session; undefined when the window shows no session. */
  function where(): { server: string; directory: string } | undefined {
    const route = App.Route()
    if (route.kind !== "session" || !route.server || !route.directory) return undefined
    return { server: route.server, directory: route.directory }
  }

  /** One RPC call. A failed call answers `{ code: "rpc" }`, so the caller never throws. */
  async function call(method: string, input: Obj = {}): Promise<Obj | undefined> {
    const at = where()
    if (!at) return undefined
    const res = await Server.RpcAsync(RPC_ID, method, input, at).catch((e: unknown) => ({ ok: false, json: undefined, error: e instanceof Error ? e.message : String(e) }))
    return outputOf(res) ?? { code: "rpc" }
  }

  function codeLine(out: Obj | undefined): string {
    return codeWordsOf(say, codeOf(out))
  }

  /** Reads the list and, when due, the door. A failed read keeps the last state and is tried again a few times; a late older read is dropped. */
  async function read(force = false): Promise<void> {
    if (!where()) return
    const seq = model.startRead()
    const out = await call("machines.list")
    model.applyRead(seq, listReadOf(out))
    model.expire(Date.now())
    if (model.shown() && (force || Date.now() - doorAt >= DOOR_SECONDS_MS)) {
      doorAt = Date.now()
      model.applyDoor(await call("machines.door", { action: "status" }))
    }
    syncTicking()
    syncRegistration()
    changed.Fire()
    if (model.shown()) startPolling()
    else stopPolling()
    if (model.failures > 0 && model.failures < LIST_RETRY_MAX) task.delay(listRetrySeconds(model.failures), () => void read())
  }

  /**
   * One action on a row. The row is marked in this same draw. `asked`: the person already answered the inline question
   * (destroy only). A destroy answered with a pending id is the question itself (pending row), unless the person was
   * already asked, then it is confirmed at once. The mark stays until the next list says what runs (or at once, refused).
   */
  async function act(name: string, action: MachineAction, asked: boolean, options: RowOptions = {}): Promise<void> {
    notices.delete(name)
    model.mark(name, action)
    changed.Fire()
    const seq = model.startAct()
    const out = await call("machines.act", { name, action, ...options })
    if (out?.ok === true) {
      if (action === "destroy") {
        const pending = pendingOf(out)
        model.applyPending(seq, pending)
        syncTicking()
        if (pending && pendingNext(asked) === "confirm") {
          model.unmark(name)
          await confirmPending(pending)
          return
        }
      }
      await read()
      model.unmark(name)
    } else {
      model.unmark(name)
      notices.set(name, codeLine(out))
    }
    changed.Fire()
    void read()
  }

  /** The person pressed Destroy in the pending row (or it was answered at once): machines.confirm. */
  async function confirmPending(pending: PendingDestroy): Promise<void> {
    model.mark(pending.name, "destroy")
    changed.Fire()
    const seq = model.startAct()
    const out = await call("machines.confirm", { pendingID: pending.id })
    model.applyPending(seq, undefined)
    syncTicking()
    if (out?.ok !== true) notices.set(pending.name, codeLine(out))
    await read()
    model.unmark(pending.name)
    changed.Fire()
  }

  async function cancelPending(pending: PendingDestroy): Promise<void> {
    const seq = model.startAct()
    await call("machines.cancel", { pendingID: pending.id })
    model.applyPending(seq, undefined)
    syncTicking()
    changed.Fire()
  }

  // --- Pending destroy: refreshed every second while it exists, then dropped at its expiry ------------------------

  function syncTicking(): void {
    if (!model.pending) {
      tickToken = 0
      return
    }
    if (tickToken !== 0) return
    const token = ++tickSeq
    tickToken = token
    scheduleTick(token)
  }

  function scheduleTick(token: number): void {
    task.delay(TICK_SECONDS, () => {
      if (token !== tickToken) return
      const before = model.pending
      if (before && model.expire(Date.now())) notices.set(before.name, say("expired"))
      changed.Fire()
      if (!model.pending) {
        tickToken = 0
        return
      }
      scheduleTick(token)
    })
  }

  // --- Polling: only while the panel is on screen and the module is on --------------------------------------------

  function startPolling(): void {
    if (pollToken !== 0 || !panelOn || !model.shown()) return
    const token = ++pollSeq
    pollToken = token
    schedulePoll(token)
  }

  function schedulePoll(token: number): void {
    task.delay(POLL_SECONDS, () => {
      if (token !== pollToken) return
      if (!panelOn || !model.shown()) {
        pollToken = 0
        return
      }
      void read().then(() => schedulePoll(token))
    })
  }

  function stopPolling(): void {
    pollToken = 0
  }

  // --- Row actions: one detail at a time; an action asks first only when it must --------------------------------

  function toggleDetail(row: MachineRow): void {
    const opening = model.detail !== row.name
    model.toggleDetail(row)
    if (opening) rowVersion.SetText("")
    changed.Fire()
  }

  /** The version the row's detail holds: only while its detail is open (otherwise the recommended one). */
  function detailVersion(row: MachineRow): string {
    return model.detail === row.name ? rowVersion.Text() : ""
  }

  function onAction(row: MachineRow, action: MachineAction): void {
    if (action === "destroy") return onDestroy(row)
    const built = optionsFor(action, row, model.draftOf(row), detailVersion(row))
    if (!built.ok) {
      notices.set(row.name, say("versionInvalid"))
      changed.Fire()
      return
    }
    if (actionNeedsConfirm(action, row, built.options)) {
      model.askAct(row.name, action, built.options)
      changed.Fire()
      return
    }
    void act(row.name, action, false, built.options)
  }

  /** Destroy: the rule of gui/machines-model.ts destroyPress. */
  function onDestroy(row: MachineRow): void {
    if (destroyPress({ confirmDestroy: model.confirmDestroy, asked: false }) === "ask") {
      model.askDestroy(row.name, row.provider)
      changed.Fire()
      return
    }
    void act(row.name, "destroy", false)
  }

  /** The inline question's Destroy: the person has answered it, so the act is sent (and a pending id is confirmed at once). */
  async function confirmAsk(row: MachineRow): Promise<void> {
    model.cancelAsk()
    await act(row.name, "destroy", destroyPress({ confirmDestroy: model.confirmDestroy, asked: true }) === "act")
  }

  /** The inline question of an action (a creating up, or a force): Continue sends it with the options shown. */
  function confirmAct(): void {
    const ask = model.actAsk
    model.cancelAct()
    changed.Fire()
    if (ask) void act(ask.name, ask.action, false, ask.options)
  }

  function cancelAct(): void {
    model.cancelAct()
    changed.Fire()
  }

  function openSetup(): void {
    setView("setup")
  }

  function setView(view: MachinesView): void {
    model.setView(view)
    changed.Fire()
  }

  // --- The door -------------------------------------------------------------------------------------------------------

  function onDoor(action: DoorAction): void {
    if (doorNeedsConfirm(action)) {
      model.doorAsk = true
      changed.Fire()
      return
    }
    void runDoor(action)
  }

  async function runDoor(action: DoorAction): Promise<void> {
    model.doorAsk = false
    model.doorWorking = action
    changed.Fire()
    model.applyDoor(await call("machines.door", { action }))
    model.doorWorking = undefined
    changed.Fire()
    void read(true)
  }

  // --- Update all online ----------------------------------------------------------------------------------------------

  function onAllPress(): void {
    const check = versionCheck(allVersion.Text())
    if (check.ok) {
      allNote = ""
      model.askAll()
    } else {
      allNote = say("versionInvalid")
    }
    changed.Fire()
  }

  async function runAll(): Promise<void> {
    const check = versionCheck(allVersion.Text())
    model.cancelAll()
    if (!check.ok) {
      allNote = say("versionInvalid")
      changed.Fire()
      return
    }
    const input: Obj = {}
    if (check.version !== undefined) input.version = check.version
    if (model.allForce) input.force = true
    const online = model.rows.filter((row) => row.online === true).map((row) => row.name)
    for (const name of online) model.mark(name, "update")
    model.allWorking = true
    changed.Fire()
    model.allResult = updateAllOf(await call("machines.updateAll", input))
    await read()
    for (const name of online) model.unmark(name)
    model.allWorking = false
    changed.Fire()
  }

  // --- Views ----------------------------------------------------------------------------------------------------------

  function viewToggle(view: MachinesView): UiNode {
    const active = model.view === view
    const label = say(`view.${view}` as MachinesKey)
    return ui.frame(
      { role: "button", label, h: 18, px: 4, radius: 3, align: "center", fill: active ? "surface-3" : undefined, hover: active ? undefined : "surface-hover", press: active ? undefined : "surface-press", hoverTransition: 0.18, onPress: () => setView(view) },
      [ui.text(label, { size: 11, weight: active ? "medium" : "regular", lineHeight: 14, color: active ? "text-muted" : "text-faint", opacity: active ? 0.92 : 0.48, noWrap: true })],
    )
  }

  /** The version field: one control for the row's detail and for update all. */
  function versionField(key: string, editor: ReturnType<typeof ctx.CreateEditor>): UiNode {
    return ui.col({ gap: 2, w: "full" }, [
      ui.text(say("version"), { ...MICRO, color: "text-weak" }),
      ui.field({ key, editor, size: "small", w: "full", placeholder: say("versionPlaceholder") }),
    ])
  }

  /** The force switch with its visible label and one line on what forcing does. */
  function forceField(key: string, checked: boolean, onChange: (value: boolean) => void): UiNode {
    return ui.col({ gap: 2, w: "full" }, [
      ui.row({ gap: 8, align: "center" }, [
        ui.switch({ key, checked, onChange: (event) => onChange(event.checked === true) }),
        ui.text(say("force"), { size: 12, weight: "medium" }),
      ]),
      ui.text(say("forceHelp"), { ...MICRO, color: "text-weak", wrap: true }),
    ])
  }

  /** The door: its line and Start or Stop; the start asks first; a refusal is one muted line. Hidden while the door is off. */
  function doorNodes(): UiNode[] {
    const nodes: UiNode[] = []
    const door = model.door
    if (door !== undefined) {
      const action = doorActionOf(door)
      const working = model.doorWorking
      const label = working !== undefined ? say(working === "stop" ? "door.stopping" : "door.starting") : say(action === "stop" ? "door.stop" : "door.start")
      nodes.push(
        ui.row({ w: "full", gap: 8, align: "center", justify: "end" }, [
          ui.col({ gap: 1, grow: 1, minW: 0 }, [
            ui.text(say("door.title"), { ...MICRO, weight: "semibold", color: "text-weak" }),
            ui.text(doorLine(door, words), { size: 12, color: "text-weak", wrap: true }),
          ]),
          ui.button({
            text: label,
            help: say(action === "stop" ? "door.stopHelp" : "door.startHelp"),
            variant: "neutral",
            size: "small",
            disabled: working !== undefined,
            onPress: () => onDoor(action),
          }),
        ]),
      )
      if (door.lastError) nodes.push(ui.text(say("door.lastError", { error: door.lastError }), { ...MICRO, color: "status-danger", wrap: true, selectable: true }))
      if (model.doorAsk) {
        nodes.push(
          ui.col({ gap: 4, w: "full" }, compact([
            ui.text(say("door.askTitle"), { size: 12, weight: "semibold" }),
            ui.text(say("door.askBody"), { ...MICRO, color: "text-weak", wrap: true }),
            door.open ? ui.text(say("door.askOpen"), { ...MICRO, color: "status-warning", wrap: true }) : null,
            ui.row({ gap: 8 }, [
              ui.button({ text: say("askYes"), help: say("door.startHelp"), variant: "primary", size: "small", onPress: () => void runDoor("start") }),
              ui.button({ text: say("askNo"), help: say("askNo"), variant: "ghost", size: "small", onPress: () => { model.doorAsk = false; changed.Fire() } }),
            ]),
          ])),
        )
      }
    }
    if (model.doorCode !== "") nodes.push(ui.text(codeWordsOf(say, model.doorCode), { ...MICRO, color: "text-weak", wrap: true }))
    return nodes
  }

  /** «Update all online»: a version, a force switch, an inline confirm, and the summary of the last run. */
  function allNodes(): UiNode[] {
    const nodes: UiNode[] = [
      ui.text(say("allTitle"), { ...MICRO, weight: "semibold", color: "text-weak" }),
      versionField("all-version", allVersion),
      forceField("all-force", model.allForce, (value) => { model.allForce = value; changed.Fire() }),
      ui.row({ gap: 8, align: "center" }, [
        ui.button({ text: model.allWorking ? say("allWorking") : say("allButton"), help: say("allHelp"), variant: "neutral", size: "small", disabled: model.allWorking, onPress: onAllPress }),
      ]),
    ]
    if (allNote !== "") nodes.push(ui.text(allNote, { ...MICRO, color: "status-danger", wrap: true }))
    if (model.allAsk) {
      const version = versionCheck(allVersion.Text())
      nodes.push(
        ui.col({ gap: 4, w: "full" }, compact([
          ui.text(say("allAskTitle"), { size: 12, weight: "semibold" }),
          ui.text(say("allAskBody", { version: version.ok && version.version !== undefined ? version.version : say("recommended") }), { ...MICRO, color: "text-weak", wrap: true }),
          model.allForce ? ui.text(say("allAskForce"), { ...MICRO, color: "status-danger", wrap: true }) : null,
          ui.row({ gap: 8 }, [
            ui.button({ text: say("askYes"), help: say("allHelp"), variant: model.allForce ? "danger" : "primary", size: "small", onPress: () => void runAll() }),
            ui.button({ text: say("askNo"), help: say("askNo"), variant: "ghost", size: "small", onPress: () => { model.cancelAll(); changed.Fire() } }),
          ]),
        ])),
      )
    }
    if (model.allResult !== undefined) {
      for (const line of updateAllLines(model.allResult, words, (code) => codeWordsOf(say, code))) nodes.push(ui.text(line, { ...MICRO, color: "text-weak", wrap: true }))
    }
    return nodes
  }

  /** The header card: the views, and in the Machines view the door and «Update all online». */
  function headerCard(): UiNode {
    const toggles = ui.row({ gap: 2, align: "center" }, [viewToggle("machines"), ui.text("·", { ...MICRO, color: "text-faint" }), viewToggle("setup")])
    const top = ui.row({ w: "full", gap: 8, align: "center", justify: "between" }, [
      toggles,
      ui.button({ text: say("refresh"), help: say("refreshHelp"), variant: "ghost", size: "small", onPress: () => void read(true) }),
    ])
    const parts: UiNode[] = [top]
    if (model.enabled === true && model.view === "machines") {
      parts.push(...doorNodes())
      parts.push(ui.col({ gap: 8, w: "full" }, allNodes()))
    }
    return card([ui.col({ gap: 8, px: 12, py: 10, w: "full" }, parts)])
  }

  /** The row's detail: its options (only the ones its phase offers), the variables it receives, its last outcome. */
  function detailBlock(row: MachineRow): UiNode {
    const fields = detailFields(row)
    const parts: UiNode[] = []
    if (fields.provider) {
      const choice = providerOptions(row, model.providers)
      const selected = model.draft.provider === "" ? choice.selected : model.draft.provider
      parts.push(
        ui.col({ gap: 4, w: "full" }, [
          ui.text(say("provider"), { ...MICRO, color: "text-weak" }),
          ui.row({ gap: 6, wrap: true }, choice.options.map((name) => chipView(name, say("providerHelp"), selected === name, () => { model.setDraft({ provider: name }); changed.Fire() }))),
        ]),
      )
    }
    if (fields.rejoin) {
      parts.push(ui.switch({ key: `rejoin-${row.name}`, checked: model.draft.rejoin, label: say("rejoin"), onChange: (event) => { model.setDraft({ rejoin: event.checked === true }); changed.Fire() } }))
    }
    if (fields.update) {
      parts.push(versionField(`version-${row.name}`, rowVersion))
      parts.push(forceField(`force-${row.name}`, model.draft.force, (value) => { model.setDraft({ force: value }); changed.Fire() }))
    }
    const receives = row.receives ?? []
    parts.push(
      ui.col({ gap: 4, w: "full" }, [
        ui.text(say("receives"), { ...MICRO, color: "text-weak" }),
        receives.length > 0
          ? ui.row({ gap: 4, wrap: true }, receives.map((name) => ui.text(name, { size: 11, mono: true, color: "text-weak" })))
          : ui.text(say("none"), { size: 11, color: "text-weaker" }),
        ui.row({ gap: 0, align: "center" }, [ui.button({ text: say("editVariables"), help: say("editVariablesHelp"), variant: "ghost", size: "small", onPress: openSetup })]),
      ]),
    )
    const outcome = outcomeLine(row.lastOutcome, words)
    if (outcome !== undefined) parts.push(ui.text(outcome, { ...MICRO, color: "text-weak", wrap: true }))
    return ui.col({ gap: 6, w: "full", px: 6, pb: 6 }, parts)
  }

  function rowView(server: MachineRow): UiNode {
    const busy = model.busyOf(server)
    const row = withBusy(server, busy)
    const question = questionOpen(model, row.name)
    const open = model.detail === row.name
    const actions = rowActions(row, question)
    const buttons = actions.map((action) =>
      ui.button({
        text: say(`act.${action}` as MachinesKey),
        help: say(`act.${action}Help` as MachinesKey),
        variant: variantOf(action),
        size: "small",
        onPress: () => onAction(row, action),
      }),
    )
    // The title cell is the row's press target (it opens the detail); the buttons sit beside it, never inside it.
    const title = ui.frame(
      { role: "button", label: say("detailHelp", { name: row.name }), direction: "col", w: "full", gap: 2, px: 6, py: 4, radius: 6, hover: "surface-2", press: "surface-press", hoverTransition: 0.18, onPress: () => toggleDetail(row) },
      compact([
        ui.text(row.name, { weight: "semibold" }),
        ui.text(rowLine(row, rowWordsOf(say)), { size: 12, color: "text-weak", wrap: true }),
        busy !== undefined ? ui.text(say("working", { action: say(workingWord(busy, row.phase) as MachinesKey) }), { size: 12, color: "accent" }) : null,
      ]),
    )
    const parts: UiNode[] = [title]
    if (row.lastError) parts.push(ui.text(say("failedLine", { error: row.lastError }), { size: 12, color: "status-danger", wrap: true, selectable: true }))
    const notice = notices.get(row.name)
    if (notice) parts.push(ui.text(notice, { size: 12, color: "status-danger", wrap: true }))
    if (buttons.length > 0) parts.push(ui.row({ gap: 6, align: "center", wrap: true }, buttons))
    const ask = model.actAsk
    if (ask && ask.name === row.name) {
      const force = ask.options.force === true
      parts.push(
        ui.col({ gap: 4, w: "full" }, [
          ui.text(force ? say("askForceTitle", { action: say(`act.${ask.action}` as MachinesKey), name: row.name }) : say("askCreateTitle", { name: row.name }), { size: 12, weight: "semibold", color: force ? "status-danger" : "text-muted", wrap: true }),
          ui.text(force ? say("askForceBody") : say("askCreateBody"), { ...MICRO, color: "text-weak", wrap: true }),
          ui.row({ gap: 8 }, [
            ui.button({ text: say("askYes"), help: say("askYes"), variant: force ? "danger" : "primary", size: "small", onPress: confirmAct }),
            ui.button({ text: say("askNo"), help: say("askNo"), variant: "ghost", size: "small", onPress: cancelAct }),
          ]),
        ]),
      )
    }
    if (model.asking?.name === row.name) {
      parts.push(
        ui.col({ gap: 4, w: "full" }, [
          ui.text(say("confirmTitle", { name: row.name }), { weight: "semibold", color: "status-danger" }),
          ui.text(say("confirmBody", { name: row.name, provider: row.provider }), { size: 12, color: "text-weak", wrap: true }),
          ui.row({ gap: 8 }, [
            ui.button({ text: say("confirmYes"), help: say("act.destroyHelp"), variant: "danger", size: "small", onPress: () => void confirmAsk(row) }),
            ui.button({ text: say("confirmNo"), help: say("confirmNo"), variant: "ghost", size: "small", onPress: () => { model.cancelAsk(); changed.Fire() } }),
          ]),
        ]),
      )
    }
    if (model.pending?.name === row.name) {
      const pending = model.pending
      parts.push(
        ui.col({ gap: 4, w: "full" }, [
          ui.text(say("confirmTitle", { name: row.name }), { weight: "semibold", color: "status-danger" }),
          ui.text(say("confirmBody", { name: row.name, provider: row.provider }), { size: 12, color: "text-weak", wrap: true }),
          ui.text(say("expiresIn", { seconds: pendingSecondsLeft(pending, Date.now()) }), { size: 12, color: "status-danger" }),
          ui.row({ gap: 8 }, [
            ui.button({ text: say("confirmYes"), help: say("act.destroyHelp"), variant: "danger", size: "small", onPress: () => void confirmPending(pending) }),
            ui.button({ text: say("confirmNo"), help: say("confirmNo"), variant: "ghost", size: "small", onPress: () => void cancelPending(pending) }),
          ]),
        ]),
      )
    }
    if (open) parts.push(detailBlock(row))
    return ui.col({ gap: 6, w: "full", px: 6, py: 6 }, parts)
  }

  function listCard(): UiNode {
    if (model.rows.length === 0) return ui.text(say("empty"), { color: "text-weak", wrap: true })
    return card(model.rows.flatMap((row, index) => (index === 0 ? [rowView(row)] : [hairline(), rowView(row)])))
  }

  function body(): UiNode {
    const parts: UiNode[] = [headerCard()]
    if (model.enabled === undefined) parts.push(ui.text(say("loading"), { color: "text-weak" }))
    else if (model.view === "setup") parts.push(machinesSetup(ctx, { call, locale, back: () => setView("machines"), redraw: () => changed.Fire() }))
    else {
      if (model.failures > 0 && model.failures < LIST_RETRY_MAX) parts.push(ui.text(say("retrying"), { size: 12, color: "text-weak" }))
      else if (model.failures >= LIST_RETRY_MAX) parts.push(ui.text(say("failed"), { size: 12, color: "status-danger", wrap: true }))
      if (model.error) parts.push(ui.text(say("listError", { error: model.error }), { size: 12, color: "status-danger", wrap: true, selectable: true }))
      parts.push(listCard())
    }
    const scroller = ui.col({ gap: 10, px: 12, py: 10, grow: 1, shrink: true, scrollY: true, w: "full", minH: 0 }, parts)
    return ui.col({ h: "full", w: "full" }, [scroller])
  }

  // --- Registration: the panel exists only while the module is on -------------------------------------------------

  const register = (): Withdrawable[] => [
    ctx.AddPanel({
      id: PANEL_ID,
      title: say("panelTitle"),
      description: say("panelDescription"),
      render: (view, props) => {
        panelOn = props.active
        if (panelOn) startPolling()
        // Editor versions change with text, caret and focus: without them in the key the fields never redraw.
        return view.Memo("apex-machines", `${locale()}:${changed.Version()}:${rowVersion.Version()}:${allVersion.Version()}:${setupEditorsVersion(ctx)}:${props.width}:${props.height}`, () => body())
      },
      onFocus: () => {
        panelOn = true
        void read(true)
      },
      onClose: () => {
        panelOn = false
        stopPolling()
      },
    }),
    ctx.AddCommand({
      id: "machines.open",
      title: say("openCommand"),
      description: say("openCommandDescription"),
      group: "apex",
      enabled: () => App.Route().kind === "session" && model.shown(),
      run: () => Layout.OpenPanel(PANEL_ID),
    }),
  ]

  function syncRegistration(): void {
    const want = model.shown()
    if (want && contributions.length === 0) contributions = register()
    else if (!want && contributions.length > 0) {
      for (const item of contributions) item.Withdraw()
      contributions = []
    }
  }

  onLanguage(App, () => {
    const was = contributions.length > 0
    for (const item of contributions) item.Withdraw()
    contributions = []
    if (was) syncRegistration()
    changed.Fire()
  })

  App.RouteChanged.Connect(() => {
    if (App.Route().kind === "session") void read()
  })
  onServerEvents(Server, EVENT_PREFIX).Connect((event) => {
    if (event.type === CHANGED) void read()
  })
  void read(true)
}