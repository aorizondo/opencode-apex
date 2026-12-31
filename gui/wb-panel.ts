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
 *   - Only the tab on screen reads: a tab loads when it is shown (`show`) and gets events only while it is shown; hidden
 *     tabs do no work. The panel title, description and command are added again when the interface language changes.
 *   - Words come from gui/workbench-text.ts (and each tab's catalogue) in `App.Locale()`.
 *
 * Desktop loads gui/ as-is (gui/README.md), so `outputOf` and the RPC id handling are copies of gui/plan-panel.ts.
 */
import plugin from "@opencode/plugin"
import { onLanguage } from "./language"
import ui from "@opencode/ui"
import { RPC_ID } from "./cred-types"
import { say } from "./workbench-text"
import { workbenchTabs } from "./workbench"
import { SWITCH_RETRY_MAX, switchReadOf, switchRetrySeconds } from "./wb-panel-model"
import { wbMemoryTab } from "./wb-memory"
import { wbProposalsTab } from "./wb-proposals"
import { WB_EVENTS, type WbEvent, type WbNode, type WbTab, type WbTabHost, type WbTabId } from "./wb-tab"
import { onServerEvents } from "./server-events"
import { freshEditor } from "./fresh-editor"
import { createThrottle, learnPendingOf, type LearnNotice, type NoticeState, noticeText } from "./learn-notify-model"

const PANEL_ID = "workbench"
const TAB_STORE = "apex.workbench.tab"
/** When the last learn notice was shown and which announcements it told (gui/learn-notify-model.ts), for every window. */
const NOTICE_STORE = "apex.learn.notice"
const EVENT_PREFIX = "rpc.apex-ui."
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
function failureOf(locale: string, res: { ok?: boolean; json?: unknown; error?: string } | undefined): Obj {
  if (res?.ok === false && isObj(res.json) && typeof res.json.message === "string") {
    const type = typeof res.json.type === "string" ? `${res.json.type}: ` : ""
    return { error: `${type}${res.json.message}`, code: "rpc" }
  }
  return { error: res?.error ?? say(locale, "panel.noAnswer"), code: "rpc" }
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
  /** The panel is the selected tab of its pane (its last render or `onFocus` said so; `onClose` clears it). */
  let panelOn = false
  /** The mounted tabs' disposers; empty while the switch is off. */
  let disposers: (() => void)[] = []
  /** Set on each draw, so the host answers with the last size and session. */
  let width = 480
  let sessionID: string | undefined
  /** The tab on screen: set while the panel is the selected tab, undefined while it is hidden or the switch is off. */
  let shown: WbTabId | undefined

  /** Server and directory of the routed session; undefined when the window shows no session. */
  function where(): { server: string; directory: string } | undefined {
    const route = App.Route()
    if (route.kind !== "session" || !route.server || !route.directory) return undefined
    return { server: route.server, directory: route.directory }
  }

  /** Every text editor handed to a tab: their versions go in the panel's memo key. */
  const tabEditors: { Version(): number }[] = []
  const editorsVersion = (): number => tabEditors.reduce((total, editor) => total + editor.Version(), 0)

  const host: WbTabHost = {
    call: async (method, input) => {
      const at = where()
      if (!at) return undefined
      // A null or missing input goes as `{}`: the host sends a bare body otherwise, and apex answers rpc.invalid_input.
      const res = await Server.RpcAsync(RPC_ID, method, input ?? {}, at).catch((e: unknown) => ({
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      }))
      return outputOf(res) ?? failureOf(App.Locale(), res)
    },
    redraw: () => changed.Fire(),
    width: () => width,
    sessionID: () => sessionID,
    editor: (initial) => {
      const editor = freshEditor(ctx, initial)
      tabEditors.push(editor)
      return editor
    },
    locale: () => App.Locale(),
  }

  /** The panel is on screen with this tab: loads it once (again each time the panel comes back) and sends it events. */
  function showTab(id: WbTabId | undefined): void {
    if (id === shown) return
    shown = id
    if (id === undefined || !workbenchOn) return
    const tab = TABS.find((item) => item.id === id)
    try {
      tab?.show?.(host)
    } catch (error) {
      console.error(`apex: workbench tab ${id} failed to show: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function mountAll(): void {
    if (disposers.length > 0) return
    disposers = TABS.map((tab) => tab.mount(host))
  }

  function unmountAll(): void {
    const done = disposers
    disposers = []
    shown = undefined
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
      switchError = say(App.Locale(), "panel.switchFailed", { error: String(failureOf(App.Locale(), res).error) })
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
    // The panel may be open already: the switch came on while it showed the off text.
    if (on && panelOn) {
      const id = currentTab().id
      shown = undefined
      showTab(id)
    }
  }

  function currentTab(): WbTab {
    const value = tabStore.Get()
    const found = TABS.find((tab) => tab.id === (isTabId(value) ? value : DEFAULT_TAB))
    return found ?? (TABS[0] as WbTab)
  }

  /** The tab bar stays at the top; the tab's body scrolls inside the panel's height. */
  function body(height: number): WbNode {
    const locale = App.Locale()
    const note = switchError ? [ui.text(switchError, { color: "text-weak", wrap: true })] : []
    if (!workbenchOn) return ui.col({ gap: 8, px: 12, py: 10, w: "full" }, [...note, ui.text(say(locale, "panel.off"), { color: "text-weak", wrap: true })])
    const current = currentTab()
    const pick = (value: unknown): void => {
      const next = isTabId(value) ? value : DEFAULT_TAB
      tabStore.Set(next)
      showTab(next)
      changed.Fire()
    }
    // Six tabs in a row need about 8 points a letter and 24 around each label; a narrower panel gets a menu instead.
    const need = TABS.reduce((sum, tab) => sum + tab.title(locale).length * 8 + 24, 0)
    const bar =
      need <= width - 24
        ? ui.segmented({
            items: TABS.map((tab) => ({ id: tab.id, label: tab.title(locale) })),
            value: current.id,
            label: say(locale, "panel.tabsLabel"),
            onChange: (event) => pick(event.value),
          })
        : ui.select({
            options: TABS.map((tab) => ({ value: tab.id, label: tab.title(locale) })),
            value: current.id,
            label: say(locale, "panel.tabsLabel"),
            onChange: (event) => pick(event.value),
          })
    const scroller = ui.col({ grow: 1, shrink: true, scrollY: true, w: "full", minH: 0 }, [current.render(host)])
    return ui.col({ h: height > 0 ? height : "full", gap: 10, px: 12, py: 10, w: "full" }, [...note, bar, scroller])
  }

  // A title is fixed when the panel or command is added: another interface language adds them again.
  const register = (): { Withdraw(): void }[] => {
    const locale = App.Locale()
    return [
      ctx.AddPanel({
        id: PANEL_ID,
        title: say(locale, "panel.title"),
        description: say(locale, "panel.description"),
        render: (view, props) => {
          width = props.width
          sessionID = props.sessionId
          panelOn = props.active
          showTab(props.active && workbenchOn ? currentTab().id : undefined)
          // Editor versions change with text, caret and focus: without them in the key the fields never redraw.
          return view.Memo("apex-workbench", `${tabStore.Version()}:${changed.Version()}:${editorsVersion()}:${props.width}:${props.height}:${App.Locale()}`, () => body(props.height))
        },
        onFocus: () => {
          panelOn = true
          shown = undefined
          showTab(workbenchOn ? currentTab().id : undefined)
        },
        onClose: () => {
          panelOn = false
          shown = undefined
        },
      }),
      ctx.AddCommand({
        id: "workbench.open",
        title: say(locale, "panel.command"),
        description: say(locale, "panel.commandHelp"),
        group: "apex",
        enabled: () => App.Route().kind === "session",
        run: () => Layout.OpenPanel(PANEL_ID),
      }),
    ]
  }
  let registered = register()
  onLanguage(App, () => {
    for (const item of registered) item.Withdraw()
    registered = register()
    changed.Fire()
  })

  App.RouteChanged.Connect(() => {
    void refreshSwitch()
  })
  void refreshSwitch()

  // 2.5.4: one OS notice when learning passes leave new learn proposals (`learn.pending`, counts only). At most one per
  // 30 minutes across every window: the last notice's time and the announcements it told live in the host's global store
  // (NOTICE_STORE), which every window reads and another window's Set updates, so a new or reloaded window does not notify
  // again within the gap. What comes meanwhile is added up and told when the gap ends (gui/learn-notify-model.ts). The
  // notice id is fixed, so the host shows it once across windows. Clicking it opens this panel on the Proposals tab.
  const noticeStore = ctx.GetService("Store").Value<NoticeState | null>(NOTICE_STORE, null)
  const throttle = createThrottle(undefined, { get: () => noticeStore.Get(), set: (state) => noticeStore.Set({ at: state.at, ids: [...state.ids] }) })
  let flushPending = false
  const notifyLearn = (notice: LearnNotice): void => {
    try {
      const words = noticeText(App.Locale(), notice)
      ctx.GetService("Notifications").Notify({
        id: "apex-learn-pending",
        title: words.title,
        body: words.body,
        onClick: () => {
          tabStore.Set("proposals")
          try {
            Layout.OpenPanel(PANEL_ID)
          } catch {
            // no session on screen: the notice still said where to look
          }
        },
      })
    } catch (error) {
      console.error(`apex: learn notice not shown: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const learnPending = (data: unknown): void => {
    const counts = learnPendingOf(data)
    if (!counts) return
    const offered = throttle.offer(counts, Date.now())
    if (offered.notice) return notifyLearn(offered.notice)
    if (offered.due === undefined || flushPending) return
    flushPending = true
    setTimeout(() => {
      flushPending = false
      const notice = throttle.flush(Date.now())
      if (notice) notifyLearn(notice)
    }, Math.max(1000, offered.due - Date.now()))
  }

  onServerEvents(Server, EVENT_PREFIX).Connect((event) => {
    if (event.type === `${EVENT_PREFIX}learn.pending`) learnPending(event.data)
    if (!workbenchOn || shown === undefined || !event.type.startsWith(EVENT_PREFIX)) return
    const name = event.type.slice(EVENT_PREFIX.length)
    if (!isWbEvent(name)) return
    // Only the tab on screen reads; the others load again when they are shown.
    const tab = TABS.find((item) => item.id === shown)
    try {
      tab?.onEvent?.(name, host)
    } catch (error) {
      console.error(`apex: workbench tab ${shown} failed on ${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
}
