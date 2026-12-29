/**
 * apex · machines in the TUI (experimental, docs/MACHINES.md). A router page, `apex.machines`, with one row per machine:
 * name, phase, provider, whether the server sees it online, its worker version, and what runs on it or went wrong.
 * `/apex-machines` opens it only while `machines.list` says the module is on; otherwise a toast says so.
 *
 *   - ↑↓ move · u up · s suspend · w update the worker · d destroy · r refresh · esc back.
 *   - One question per destroy: d asks in a dialog, then machines.act and, if it answers a pending id, machines.confirm at once.
 *   - The keys act on the selected row, and only the actions its phase allows (gui/machines-model.ts allowedActions).
 *     d asks in a dialog first; the server's two steps follow (`machines.act`, then `machines.confirm` when it holds a
 *     pending destroy). Operations return at once: the row shows the busy state until the list says otherwise.
 *   - The list is read on open, on each `machines.changed` event and every 5 s while the page is shown.
 *   - Same RPC as the Desktop and Web panel (gui/machines-panel.ts). Words: client/tui-text.ts and gui/machines-text.ts.
 *
 * Build: client/build.mjs writes dist/tui-machines.js; client/tui.tsx calls setupMachines(ctx).
 */

import { createSignal, For, onCleanup, Show } from "solid-js"
import type { JSX } from "solid-js"
import type { Plugin } from "@opencode/plugin/tui"
import { TextAttributes } from "@opentui/core"
import { UI_RPC_DEFINITION } from "../rpc-ui.js"
import { MachinesModel, allowedActions, listReadOf, pendingOf, rowLine, sortMachines, type MachineAction, type MachineRow } from "../gui/machines-model.js"
import { EN as MACHINES_EN, rowWordsOf, say as machinesSay, type MachinesKey } from "../gui/machines-text.js"
import { LOCALE, say } from "./tui-text.js"

type Context = Plugin.Context
type Reply = Record<string, unknown>

/** The router page's name (`ui.router.navigate({ type: "plugin", name })`). */
export const MACHINES_PAGE = "apex.machines"
/** Reads again this often while the page is shown (seconds, as the Desktop panel). */
const POLL_MS = 5000

/** One RPC call; a rejected call answers `{ ok: false, code: "rpc" }`, never throws. */
function callOf(ctx: Context) {
  return async (method: string, input: Record<string, unknown>): Promise<Reply> => {
    try {
      const out = await Promise.resolve((ctx.client.rpc(UI_RPC_DEFINITION) as unknown as Record<string, (input: unknown, options: { location: unknown }) => unknown>)[method]?.(input, { location: ctx.location }))
      return (out ?? { code: "rpc" }) as Reply
    } catch {
      return { ok: false, code: "rpc" }
    }
  }
}

/** A refused answer's words: the catalogue's line for its code, else the generic one. */
function codeLine(out: Reply): string {
  const code = typeof out.code === "string" && out.code !== "" ? out.code : "rpc"
  const key = `code.${code}` as MachinesKey
  return key in MACHINES_EN ? machinesSay(LOCALE, key) : machinesSay(LOCALE, "code.rpc")
}

/** The row's words: the same line as the Desktop panel (gui/machines-model.ts rowLine). */
const WORDS = rowWordsOf((key, vars) => machinesSay(LOCALE, key, vars))

function MachinesPage(ctx: Context): JSX.Element {
  const call = callOf(ctx)
  const model = new MachinesModel()
  /** Bumped on each change of `model`, so the rows read again (the model is a plain object). */
  const [version, setVersion] = createSignal(0)
  const bump = () => setVersion((value) => value + 1)
  const [cursor, setCursor] = createSignal(0)
  /** One line per machine: the last refusal or failure of an action on it. */
  const [notes, setNotes] = createSignal<Record<string, string>>({})
  const note = (name: string, text: string | undefined) => {
    setNotes((current) => {
      const next = { ...current }
      if (text === undefined) delete next[name]
      else next[name] = text
      return next
    })
  }
  const rows = (): MachineRow[] => {
    version()
    return sortMachines(model.rows)
  }
  const enabled = (): boolean | undefined => {
    version()
    return model.enabled
  }
  const selected = (): MachineRow | undefined => {
    const list = rows()
    return list[Math.min(cursor(), Math.max(0, list.length - 1))]
  }

  /** Reads the list: a failed read keeps the last state. */
  const read = async (): Promise<void> => {
    const seq = model.startRead()
    model.applyRead(seq, listReadOf(await call("machines.list", {})))
    bump()
  }

  const move = (step: number): void => {
    const count = rows().length
    if (count === 0) return
    setCursor((value) => Math.min(Math.max(value + step, 0), count - 1))
  }

  /** One action on the selected row. Destroy asks in a dialog first; a pending destroy is confirmed at once after the answer. */
  const actOn = async (action: MachineAction): Promise<void> => {
    const row = selected()
    if (!row) return
    if (!allowedActions(row).includes(action)) {
      note(row.name, say(LOCALE, "machines.notAllowed"))
      bump()
      return
    }
    if (action === "destroy") {
      const sure = await ctx.ui.dialog.confirm({
        title: machinesSay(LOCALE, "confirmTitle", { name: row.name }),
        message: machinesSay(LOCALE, "confirmBody", { name: row.name, provider: row.provider }),
        label: { confirm: machinesSay(LOCALE, "confirmYes"), cancel: machinesSay(LOCALE, "confirmNo") },
      })
      if (!sure) return
    }
    note(row.name, undefined)
    const seq = model.startAct()
    const out = await call("machines.act", { name: row.name, action })
    if (out.ok !== true) {
      note(row.name, codeLine(out))
      bump()
      return
    }
    if (action === "destroy") {
      const pending = pendingOf(out)
      model.applyPending(seq, pending)
      if (pending) {
        const sent = await call("machines.confirm", { pendingID: pending.id })
        model.applyPending(model.startAct(), undefined)
        if (sent.ok !== true) note(row.name, codeLine(sent))
      }
    }
    bump()
    void read()
  }

  const timer = setInterval(() => void read(), POLL_MS)
  onCleanup(() => clearInterval(timer))
  const apex = ctx.client.rpc(UI_RPC_DEFINITION) as unknown as { events: { on: (name: string, handler: () => void) => unknown } }
  const off: unknown = apex.events.on("machines.changed", () => void read())
  onCleanup(() => {
    if (typeof off === "function") (off as () => void)()
  })
  keys(ctx, { move, actOn, read, back: () => ctx.ui.router.navigate({ type: "home" }) })
  void read()

  const line = (row: MachineRow, current: boolean): string => {
    const mark = current ? "›" : " "
    return `${mark} ${row.name}  ${rowLine(row, WORDS)}`
  }

  return (
    <box flexDirection="column" flexGrow={1} minHeight={0} paddingLeft={2} paddingRight={2} paddingTop={1}>
      <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD}>
        {say(LOCALE, "machines.title")}
      </text>
      <Show when={enabled() !== false} fallback={<text fg={ctx.theme.text.muted}>{say(LOCALE, "machines.off")}</text>}>
        <Show when={enabled() === true} fallback={<text fg={ctx.theme.text.muted}>{say(LOCALE, "machines.loading")}</text>}>
          <Show when={rows().length > 0} fallback={<text fg={ctx.theme.text.muted}>{say(LOCALE, "machines.none")}</text>}>
            <box flexDirection="column" flexGrow={1} minHeight={0} paddingTop={1}>
              <For each={rows()}>
                {(row, index) => (
                  <box flexDirection="column" flexShrink={0}>
                    <text
                      fg={index() === cursor() ? ctx.theme.text.action.primary.focused : ctx.theme.text.base}
                      attributes={index() === cursor() ? TextAttributes.BOLD : TextAttributes.NONE}
                    >
                      {line(row, index() === cursor())}
                    </text>
                    <Show when={row.busy !== undefined}>
                      <text fg={ctx.theme.text.feedback.warning.base}>{`   ${machinesSay(LOCALE, "working", { action: machinesSay(LOCALE, `working.${row.busy}` as MachinesKey) })}`}</text>
                    </Show>
                    <Show when={row.lastError !== undefined}>
                      <text fg={ctx.theme.text.feedback.warning.base}>{`   ${machinesSay(LOCALE, "failedLine", { error: row.lastError ?? "" })}`}</text>
                    </Show>
                    <Show when={notes()[row.name] !== undefined}>
                      <text fg={ctx.theme.text.feedback.warning.base}>{`   ${notes()[row.name] ?? ""}`}</text>
                    </Show>
                  </box>
                )}
              </For>
            </box>
          </Show>
        </Show>
      </Show>
      <text fg={ctx.theme.text.muted} flexShrink={0} paddingTop={1}>
        {say(LOCALE, "machines.hint")}
      </text>
    </box>
  )
}

/** The page's keys; they live while the page is shown. */
function keys(ctx: Context, host: { move: (step: number) => void; actOn: (action: MachineAction) => Promise<void>; read: () => Promise<void>; back: () => void }): void {
  ctx.keymap.layer(() => ({
    mode: "global",
    commands: [
      { bind: "up", title: say(LOCALE, "machines.move"), run: () => host.move(-1) },
      { bind: "down", title: say(LOCALE, "machines.move"), run: () => host.move(1) },
      { bind: "u", title: machinesSay(LOCALE, "act.up"), run: () => void host.actOn("up") },
      { bind: "s", title: machinesSay(LOCALE, "act.suspend"), run: () => void host.actOn("suspend") },
      { bind: "w", title: machinesSay(LOCALE, "act.update"), run: () => void host.actOn("update") },
      { bind: "d", title: machinesSay(LOCALE, "act.destroy"), run: () => void host.actOn("destroy") },
      { bind: "r", title: machinesSay(LOCALE, "refresh"), run: () => void host.read() },
      { bind: "escape", title: say(LOCALE, "wb.back"), run: () => host.back() },
    ],
  }))
}

/** The page's render function, for `ctx.ui.router.register`. */
export function machinesPage(ctx: Context): () => JSX.Element {
  return () => MachinesPage(ctx)
}

/** Opens the page while the server says the module is on; otherwise a toast says so. */
export function openMachines(ctx: Context): void {
  void callOf(ctx)("machines.list", {})
    .then((out) => {
      if (out.enabled === true) ctx.ui.router.navigate({ type: "plugin", name: MACHINES_PAGE })
      else ctx.ui.toast.show({ message: say(LOCALE, "machines.off"), variant: "warning" })
    })
    .catch(() => ctx.ui.toast.show({ message: say(LOCALE, "machines.noAnswer"), variant: "warning" }))
}

/** Registers the page and `/apex-machines`. Returns what to call when the plugin closes. */
export function setupMachines(ctx: Context): () => void {
  const offPage = ctx.ui.router.register({ name: MACHINES_PAGE, render: machinesPage(ctx) })
  ctx.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "apex-tui-machines.open",
        title: say(LOCALE, "cmd.machines"),
        group: "apex",
        palette: true,
        slash: { name: "apex-machines" },
        run: () => openMachines(ctx),
      },
    ],
  }))
  return () => offPage()
}
