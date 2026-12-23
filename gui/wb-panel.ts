/**
 * Workbench panel of the Desktop plugin (WORKBENCH.md D5, D6): one wide panel «apex workbench» with a tab bar. The tabs
 * are Models, Tools, Failures, Stuck (gui/workbench.ts), Memory (gui/wb-memory.ts) and Proposals (gui/wb-proposals.ts);
 * the interface is in gui/wb-tab.ts.
 *
 *   - Shown only while `workbench.enabled` is on (`workbench.status`), as the plan panel is. With the switch off the body
 *     says so, and no tab is mounted: nothing reads or refreshes. Only an explicit `enabled: false` turns it off; a failed read keeps the last state and shows one line why (gui/wb-panel-model.ts).
 *   - Tabs are mounted once when the switch turns on, and their disposers run when it turns off.
 *   - Server events `rpc.apex-ui.<name>` for the names in WB_EVENTS reach every mounted tab's `onEvent`.
 *   - A command («apex: open workbench») opens the panel. The model is not asked.
 *
 * Desktop loads gui/ as-is (gui/README.md), so `outputOf` and the RPC id handling are copies of gui/plan-panel.ts.
 */
import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { RPC_ID } from "./cred-types"
import { workbenchTabs } from "./workbench"
import { SWITCH_RETRY_MAX, switchReadOf, switchRetrySeconds } from "./wb-panel-model"
import { wbMemoryTab } from "./wb-memory"
import { wbProposalsTab } from "./wb-proposals"
import { WB_EVENTS, type WbEvent, type WbNode, type WbTab, type WbTabHost, type WbTabId } from "./wb-tab"

const PANEL_ID = "workbench"
const TAB_STORE = "apex.workbench.tab"
const EVENT_PREFIX = "rpc.apex-ui."
/** Shown while `workbench.enabled` is off. */
const OFF_TEXT = "The workbench is experimental and off by default. Set workbench.enabled to true to use it."
const DEFAULT_TAB: WbTabId = "models"

/** The tabs in bar order: Models, Tools, Failures, Stuck, Memory, Proposals. */
const TABS: WbTab[] = [...workbenchTabs, wbMemoryTab, wbProposalsTab]

type Obj = Record<string, unknown>

function isObj(value: unknown): value is Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** The RPC method's result inside the HTTP body (`{ output }`, or `{ data: { output } }`). */
function outputOf(res: { ok: boolean; json?: unknown } | undefined): Obj | undefined {
  if (!res?.ok || !isObj(res.json)) return undefined
  const output = "output" in res.json ? res.json.output : isObj(res.json.data) ? res.json.data.output : undefined
  return isObj(output) ? output : undefined
}

/**
 * A failed call as `{ error, code }`: OpenCode's RpcError body (`{ type, message }`) shown as `type: message`, so the
 * person reads the cause and not "[object Object]" or "no answer". Transport failures keep their own text.
 */
function failureOf(res: { ok?: boolean; json?: unknown; error?: string } | undefined): Obj {
  if (res?.ok === false && isObj(res.json) && typeof res.json.message === "string") {
    const type = typeof res.json.type === "string" ? `${res.json.type}: ` : ""
    return { error: `${type}${res.json.message}`, code: "rpc" }
  }
  return { error: res?.error ?? "no answer from apex", code: "rpc" }
}

function isTabId(value: unknown): value is WbTabId {
  return TABS.some((tab) => tab.id === value)
}

function isWbEvent(value: string): value is WbEvent {
  return (WB_EVENTS as readonly string[]).includes(value)
}

type WindowCtx = Parameters<Parameters<typeof plugin.defineWindow>[0]>[0]

export function attachWorkbenchPanel(ctx: WindowCtx): void {
  const App = ctx.GetService("App")
  const Layout = ctx.GetService("Layout")
  const Server = ctx.GetService("Server")
  const tabStore = ctx.GetService("Store").Value<string>(TAB_STORE, DEFAULT_TAB)
  const changed = ctx.CreateSignal()
  /** `workbench.enabled` of the server (`workbench.status`). Off until read. */
  let workbenchOn = false
  /** Why the last switch read failed, one line; empty when the last read worked. The last state stays meanwhile. */
  let switchError = ""
  /** The mounted tabs' disposers; empty while the switch is off. */
  let disposers: (() => void)[] = []
  /** Set on each draw, so the host answers with the last size and session. */
  let width = 480
  let sessionID: string | undefined

  /** Server and directory of the routed session; undefined when the window shows no session. */
  function where(): { server: string; directory: string } | undefined {
    const route = App.Route()
    if (route.kind !== "session" || !route.server || !route.directory) return undefined
    return { server: route.server, directory: route.directory }
  }

  const host: WbTabHost = {
    call: async (method, input) => {
      const at = where()
      if (!at) return undefined
      // A null or missing input goes as `{}`: the host sends a bare body otherwise, and apex answers rpc.invalid_input.
      const res = await Server.RpcAsync(RPC_ID, method, input ?? {}, at).catch((e: unknown) => ({
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      }))
      return outputOf(res) ?? failureOf(res)
    },
    redraw: () => changed.Fire(),
    width: () => width,
    sessionID: () => sessionID,
    editor: (initial) => ctx.CreateEditor(initial),
  }

  function mountAll(): void {
    if (disposers.length > 0) return
    disposers = TABS.map((tab) => tab.mount(host))
  }

  function unmountAll(): void {
    const done = disposers
    disposers = []
    for (const dispose of done) {
      try {
        dispose()
      } catch (error) {
        console.error(`apex: a workbench tab did not unmount: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /**
   * Reads `workbench.enabled` from the server of the routed session, and mounts or unmounts the tabs to match. Only an
   * explicit `enabled: false` turns the panel off: a failed read keeps the tabs and the last state, shows why, and is
   * retried with a backoff (SWITCH_RETRY_MAX tries; a route change starts over).
   */
  async function refreshSwitch(tries = 0): Promise<void> {
    const at = where()
    if (!at) return
    const res = await Server.RpcAsync(RPC_ID, "workbench.status", {}, at).catch((e: unknown) => ({
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    }))
    const read = switchReadOf(outputOf(res))
    if (read.kind === "failed") {
      switchError = `Could not read the workbench switch (${String(failureOf(res).error)}).`
      changed.Fire()
      if (tries < SWITCH_RETRY_MAX) task.delay(switchRetrySeconds(tries + 1), () => void refreshSwitch(tries + 1))
      return
    }
    const cleared = switchError !== ""
    switchError = ""
    const on = read.kind === "on"
    if (on === workbenchOn) {
      if (cleared) changed.Fire()
      return
    }
    workbenchOn = on
    if (on) mountAll()
    else unmountAll()
    changed.Fire()
  }

  function currentTab(): WbTab {
    const value = tabStore.Get()
    const found = TABS.find((tab) => tab.id === (isTabId(value) ? value : DEFAULT_TAB))
    return found ?? (TABS[0] as WbTab)
  }

  /** The tab bar stays at the top; the tab's body scrolls inside the panel's height. */
  function body(height: number): WbNode {
    const note = switchError ? [ui.text(switchError, { color: "text-weak" })] : []
    if (!workbenchOn) return ui.col({ gap: 8, px: 12, py: 10, w: "full" }, [...note, ui.text(OFF_TEXT, { color: "text-weak" })])
    const current = currentTab()
    const bar = ui.segmented({
      items: TABS.map((tab) => ({ id: tab.id, label: tab.title })),
      value: current.id,
      onChange: (event) => {
        const next = isTabId(event.value) ? event.value : DEFAULT_TAB
        tabStore.Set(next)
        changed.Fire()
      },
    })
    const scroller = ui.col({ grow: 1, shrink: true, scrollY: true, w: "full", minH: 0 }, [current.render(host)])
    return ui.col({ h: height > 0 ? height : "full", gap: 10, px: 12, py: 10, w: "full" }, [...note, bar, scroller])
  }

  ctx.AddPanel({
    id: PANEL_ID,
    title: "apex workbench",
    description: "Models, tools, failures, stuck agents, memory and proposals",
    render: (view, props) => {
      width = props.width
      sessionID = props.sessionId
      return view.Memo("apex-workbench", `${tabStore.Version()}:${changed.Version()}:${props.width}:${props.height}`, () => body(props.height))
    },
  })

  ctx.AddCommand({
    id: "workbench.open",
    title: "apex: open workbench",
    description: "Opens the apex workbench panel",
    group: "apex",
    enabled: () => App.Route().kind === "session",
    run: () => Layout.OpenPanel(PANEL_ID),
  })

  App.RouteChanged.Connect(() => {
    void refreshSwitch()
  })
  void refreshSwitch()

  Server.OnEvent(EVENT_PREFIX, { server: "*" }).Connect((event) => {
    if (!workbenchOn || !event.type.startsWith(EVENT_PREFIX)) return
    const name = event.type.slice(EVENT_PREFIX.length)
    if (!isWbEvent(name)) return
    for (const tab of TABS) {
      try {
        tab.onEvent?.(name, host)
      } catch (error) {
        console.error(`apex: workbench tab ${tab.id} failed on ${name}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  })
}
