/**
 * Machines panel of the Desktop and Web plugin (experimental `machines` module, docs/MACHINES.md): one panel «Machines»
 * in the session's side region, with a row per machine: its name, provider, phase, whether the server sees it online and
 * its worker version, and the actions its phase allows (up, suspend, update the worker, destroy).
 *
 *   - Data: `machines.list` (core/machines-rpc.ts) of the server and directory of the routed session. It answers the
 *     manager's snapshot only: no binding values, no join strings, no secrets.
 *   - Shown only while the server says the module is on (`enabled: true`). Until then, and while it says off, the panel
 *     is not registered at all: the command and the panel are withdrawn. Every read re-checks it, so turning the module
 *     on shows the panel on the next route change, event or Refresh.
 *   - Destroy asks once (gui/machines-model.ts destroyPress): with machines.confirmDestroy on, the press sends
 *     `machines.act` at once and the pending row is the question (name, provider, disk, seconds left; Destroy or Keep).
 *     With it off, an inline line asks first and then `machines.act` destroys. An answer that holds a pending id after
 *     an inline answer is confirmed at once. A pending id lasts 2 minutes: the row is refreshed every second while it
 *     exists, and then dropped.
 *   - Operations return at once; the row shows what runs on it (busy) until `machines.list` says otherwise. Events
 *     `rpc.apex-ui.machines.changed` re-read the list. While the panel is on screen and the module is on, the list is read
 *     again every 5 s; the poll stops when the panel is hidden.
 *   - Words come from gui/machines-text.ts in `App.Locale()`. Semantic theme tokens only.
 *
 * Desktop loads gui/ as-is (gui/README.md); the decisions are in gui/machines-model.ts (tested).
 */
import plugin from "@opencode/plugin"
import { onLanguage } from "./language"
import ui from "@opencode/ui"
import { RPC_ID } from "./cred-types"
import { EN, rowWordsOf, say as sayText, type MachinesKey } from "./machines-text"
import {
  LIST_RETRY_MAX,
  MachinesModel,
  destroyPress,
  listReadOf,
  listRetrySeconds,
  pendingNext,
  pendingOf,
  pendingSecondsLeft,
  questionOpen,
  rowActions,
  rowLine,
  type MachineAction,
  type MachineRow,
  type PendingDestroy,
} from "./machines-model"
import { onServerEvents } from "./server-events"

const PANEL_ID = "machines"
const CHANGED = "rpc.apex-ui.machines.changed"
const EVENT_PREFIX = "rpc.apex-ui.machines."
/** The list is read again this often while the panel is on screen (seconds). */
const POLL_SECONDS = 5
/** While a pending destroy exists, its seconds left are refreshed and its expiry checked this often (seconds). */
const TICK_SECONDS = 1

type Obj = Record<string, unknown>
type Say = (key: MachinesKey, vars?: Record<string, string | number>) => string
type UiNode = ReturnType<typeof ui.text>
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

type WindowCtx = Parameters<Parameters<typeof plugin.defineWindow>[0]>[0]

export function attachMachinesPanel(ctx: WindowCtx): void {
  const App = ctx.GetService("App")
  const Layout = ctx.GetService("Layout")
  const Server = ctx.GetService("Server")
  const locale = (): string => App.Locale()
  const say: Say = (key, vars) => sayText(locale(), key, vars)
  const changed = ctx.CreateSignal()
  const model = new MachinesModel()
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

  /** Reads the list. A failed read keeps the last state and is tried again a few times; a late older read is dropped. */
  async function read(): Promise<void> {
    if (!where()) return
    const seq = model.startRead()
    const out = await call("machines.list")
    model.applyRead(seq, listReadOf(out))
    model.expire(Date.now())
    syncTicking()
    syncRegistration()
    changed.Fire()
    if (model.shown()) startPolling()
    else stopPolling()
    if (model.failures > 0 && model.failures < LIST_RETRY_MAX) task.delay(listRetrySeconds(model.failures), () => void read())
  }

  /**
   * One action on a row. `asked`: the person already answered the inline question (destroy only). A destroy answered with
   * a pending id is the question itself (pending row) — unless the person was already asked, then it is confirmed at once.
   */
  async function act(name: string, action: MachineAction, asked: boolean): Promise<void> {
    notices.delete(name)
    const seq = model.startAct()
    const out = await call("machines.act", { name, action })
    if (out?.ok === true) {
      if (action === "destroy") {
        const pending = pendingOf(out)
        model.applyPending(seq, pending)
        syncTicking()
        if (pending && pendingNext(asked) === "confirm") await confirmPending(pending)
      }
    } else {
      notices.set(name, codeLine(out))
    }
    changed.Fire()
    void read()
  }

  /** The person pressed Destroy in the pending row (or it was answered at once): machines.confirm. */
  async function confirmPending(pending: PendingDestroy): Promise<void> {
    const seq = model.startAct()
    const out = await call("machines.confirm", { pendingID: pending.id })
    model.applyPending(seq, undefined)
    syncTicking()
    if (out?.ok !== true) notices.set(pending.name, codeLine(out))
    changed.Fire()
    void read()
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

  function codeLine(out: Obj | undefined): string {
    const code = codeOf(out)
    const key = `code.${code}` as MachinesKey
    return key in EN ? say(key) : say("code.rpc")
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

  // --- Views ----------------------------------------------------------------------------------------------------

  function rowView(row: MachineRow): UiNode {
    const actions = rowActions(row, questionOpen(model, row.name))
    const buttons = actions.map((action) =>
      ui.button({
        text: say(`act.${action}` as MachinesKey),
        help: say(`act.${action}Help` as MachinesKey),
        variant: "ghost",
        size: "small",
        onPress: () => onAction(row, action),
      }),
    )
    const parts: UiNode[] = [
      ui.text(row.name, { weight: "semibold" }),
      ui.text(rowLine(row, rowWordsOf(say)), { size: 12, color: "text-weak", wrap: true }),
    ]
    if (row.busy !== undefined) parts.push(ui.text(say("working", { action: say(`working.${row.busy}` as MachinesKey) }), { size: 12, color: "accent" }))
    if (row.lastError) parts.push(ui.text(say("failedLine", { error: row.lastError }), { size: 12, color: "status-danger", wrap: true, selectable: true }))
    const notice = notices.get(row.name)
    if (notice) parts.push(ui.text(notice, { size: 12, color: "status-danger", wrap: true }))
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
    if (buttons.length > 0) parts.push(ui.row({ gap: 6, align: "center", wrap: true }, buttons))
    return ui.col({ gap: 4, w: "full", px: 8, py: 6 }, parts)
  }

  /** Destroy: the rule of gui/machines-model.ts destroyPress. Other actions start at once. */
  function onAction(row: MachineRow, action: MachineAction): void {
    if (action !== "destroy") return void act(row.name, action, false)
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

  function body(): UiNode {
    const header = ui.row({ gap: 8, align: "center", wrap: true }, [
      ui.text(say("panelTitle"), { weight: "semibold" }),
      ui.button({ text: say("refresh"), help: say("refreshHelp"), variant: "ghost", size: "small", onPress: () => void read() }),
    ])
    if (model.enabled === undefined) return ui.col({ gap: 8, px: 12, py: 10, w: "full" }, [header, ui.text(say("loading"), { color: "text-weak" })])
    const note = model.failures > 0 && model.failures < LIST_RETRY_MAX ? [ui.text(say("retrying"), { size: 12, color: "text-weak" })] : model.failures >= LIST_RETRY_MAX ? [ui.text(say("failed"), { size: 12, color: "status-danger", wrap: true })] : []
    const listError = model.error ? [ui.text(say("listError", { error: model.error }), { size: 12, color: "status-danger", wrap: true, selectable: true })] : []
    const rows = model.rows.length === 0 ? [ui.text(say("empty"), { color: "text-weak", wrap: true })] : model.rows.map((row) => rowView(row))
    const scroller = ui.col({ gap: 6, grow: 1, shrink: true, scrollY: true, w: "full", minH: 0 }, rows)
    return ui.col({ gap: 8, px: 12, py: 10, w: "full", h: "full" }, [header, ...note, ...listError, scroller])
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
        return view.Memo("apex-machines", `${locale()}:${changed.Version()}:${props.width}:${props.height}`, () => body())
      },
      onFocus: () => {
        panelOn = true
        void read()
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
  void read()
}
