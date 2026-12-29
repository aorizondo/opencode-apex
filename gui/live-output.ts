/**
 * Live output panel of the Desktop plugin (2.4.11): a panel «Live output» in the session's side region that follows what
 * a shell command prints while it runs, for the commands of this session and its subagents.
 *
 * What OpenCode Desktop already does: the command's own row in the timeline opens while it runs and streams its output.
 * That row is per call and belongs to one session's timeline, so a command a subagent is running, or one that left the
 * visible part of the timeline, is not in front of you. This panel lists them all in one place and keeps the one you pick.
 *
 *   - `apex-ui/shell.list` gives the commands of the session's tree; it is asked when the panel opens, and again on each
 *     `rpc.apex-ui.shell.live` event (a command started or ended). Nothing polls the list.
 *   - `apex-ui/shell.read` gives the picked command's output from a byte offset; it is asked once a second while the
 *     command runs AND the panel is drawn (a hidden panel stops asking after IDLE_STOP_SECONDS; drawing it again restarts).
 *   - The output scrolls on its own (`stickBottom`) until you scroll up; Copy puts the command and its output on the clipboard.
 *   - `shell.liveOutput.autoOpen` (default off): a command that starts in the session you look at adds this panel in the
 *     on screen when the side region is closed (a narrow window: in the background), or in the background when the region is
 *     open and its tab is not listed. It never replaces another panel; once per session.
 *   - `shell.liveOutput.follow` (default on) and the panel's «Follow newest» button: while the panel is on screen, a command
 *     that starts becomes the one shown. Picking an older command pauses it; the button's choice is saved in the app.
 *     Scrolling up pauses it too, until the output is back at the bottom.
 *   - It does not depend on `workbench.enabled`. It needs `modules.ui`, as the plan panel and the credential dialogs do.
 *   - A command («apex: open live output») opens the panel. The model is not asked.
 *
 * Desktop loads gui/ as-is (gui/README.md): the pure part is gui/live-output-model.ts (test/wb-live-output-model.test.ts).
 * Not exercised with a real window (needs a person's eyes): see docs/WORKBENCH.md «Live output».
 * Every sentence comes from gui/live-output-text.ts (English or Spanish, by `App.Locale()`).
 */
import plugin from "@opencode/plugin"
import { onLanguage } from "./language"
import ui from "@opencode/ui"
import { RPC_ID } from "./cred-types"
import {
  AUTO_OPEN_OPTIONS,
  IDLE_STOP_SECONDS,
  READ_EVERY_SECONDS,
  applyRead,
  autoOpenDue,
  followOn,
  followPress,
  pickState,
  readingAfterScroll,
  resumeTarget,
  bytesLabel,
  commandLine,
  commandsOf,
  copyText,
  drawText,
  emptyBuffer,
  opensView,
  ownerLabel,
  problemLabel,
  shownAfterList,
  shouldRead,
  type LiveBuffer,
  type LiveCommand,
  type PanelState,
} from "./live-output-model"
import { say as sayText, type EN } from "./live-output-text"
import { onServerEvents } from "./server-events"

const PANEL_ID = "live-output"
/** The window's store key: the person's Follow button choice, with the config value it was made under. */
const FOLLOW_STORE = "apex.live-output.follow"
const LIVE_EVENT = "rpc.apex-ui.shell.live"
const NOTE = { size: 12, color: "text-weak" } as const

type Obj = Record<string, unknown>
type WindowCtx = Parameters<Parameters<typeof plugin.defineWindow>[0]>[0]

function isObj(value: unknown): value is Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** The RPC method's result inside the HTTP body (`{ output }`, or `{ data: { output } }`): a copy of gui/plan-panel.ts. */
function outputOf(res: { ok: boolean; json?: unknown } | undefined): Obj | undefined {
  if (!res?.ok || !isObj(res.json)) return undefined
  const output = "output" in res.json ? res.json.output : isObj(res.json.data) ? res.json.data.output : undefined
  return isObj(output) ? output : undefined
}

/** Why an RPC gave no result, for the log only (the host's `type: message`, or the transport's text). The panel shows a fixed sentence. */
function failureOf(res: { ok: boolean; json?: unknown; error?: string } | undefined): string {
  if (!res) return "no-reply"
  if (isObj(res.json) && typeof res.json.message === "string") {
    return typeof res.json.type === "string" ? `${res.json.type}: ${res.json.message}` : res.json.message
  }
  return res.error ?? "no-reply"
}

export function attachLiveOutput(ctx: WindowCtx): void {
  const App = ctx.GetService("App")
  const Layout = ctx.GetService("Layout")
  const Server = ctx.GetService("Server")
  const System = ctx.GetService("System")
  const locale = (): string => App.Locale()
  const say = (key: keyof typeof EN, vars?: Record<string, string | number>): string => sayText(locale(), key, vars)
  /** Content changed (commands, text). The panel's memo key reads its version. */
  const changed = ctx.CreateSignal()
  /** Heartbeat while reading: a draw of a visible panel is the sign that someone looks (see `ensureReading`). */
  const beat = ctx.CreateSignal()

  let commands: LiveCommand[] = []
  let rootID: string | undefined
  let serverNow = 0
  let picked: string | undefined
  let listError = ""
  let loaded = false
  let followedSession: string | undefined
  const buffers = new Map<string, LiveBuffer>()
  let reading = false
  let lastDrawn = 0
  /** The commands the view has already seen in its session: a command not among them is new. */
  let known: string[] = []
  /** A hand pick of a command that is not the newest: following waits until the newest is picked again. */
  let paused = false
  /** The output is scrolled up: a new command does not move the view until the person is back at the bottom. */
  let scrolledUp = false
  /** `shell.liveOutput.follow` as the server's last reply said it. */
  let configFollow = true
  const follow = ctx.GetService("Store").Value<{ base: boolean; follow: boolean } | null>(FOLLOW_STORE, null)
  /** Sessions the panel was opened for, or closed in: the auto-open adds the panel at most once per session. */
  const openedFor = new Set<string>()
  const following = (): boolean => followOn(configFollow, follow.Get())

  function where(): { server: string; directory: string } | undefined {
    const route = App.Route()
    if (route.kind !== "session" || !route.server || !route.directory) return undefined
    return { server: route.server, directory: route.directory }
  }
  const routedSession = (): string | undefined => {
    const route = App.Route()
    return route.kind === "session" && route.sessionId ? route.sessionId : undefined
  }

  async function call(method: string, input: Obj): Promise<{ out?: Obj; error?: string }> {
    const at = where()
    if (!at) return { error: "no-session" }
    const res = await Server.RpcAsync(RPC_ID, method, input, at).catch((e: unknown) => ({ ok: false, json: undefined, error: e instanceof Error ? e.message : String(e) }))
    const out = outputOf(res)
    if (!out) return { error: failureOf(res) }
    if (typeof out.error === "string") return { out, error: out.error }
    return { out }
  }

  async function loadList(): Promise<void> {
    const sessionID = routedSession()
    if (!sessionID) return
    followedSession = sessionID
    const { out, error } = await call("shell.list", { sessionID })
    // The window may have moved to another session while the call ran.
    if (followedSession !== sessionID) return
    loaded = true
    if (!out || error) {
      listError = error ?? "no-reply"
      changed.Fire()
      return
    }
    listError = ""
    commands = commandsOf(out)
    configFollow = typeof out.follow === "boolean" ? out.follow : configFollow
    rootID = typeof out.rootID === "string" ? out.rootID : undefined
    serverNow = typeof out.now === "number" ? out.now : serverNow
    settle()
    changed.Fire()
    ensureReading()
  }

  /** One read of the picked command, then the next after READ_EVERY_SECONDS (at once when the page was full). */
  async function readLoop(): Promise<void> {
    if (reading) return
    reading = true
    try {
      for (;;) {
        // Nobody drew the panel for a while: it is hidden or closed. Stop asking; the next draw starts again.
        if (Date.now() - lastDrawn > IDLE_STOP_SECONDS * 1000) return
        const sessionID = routedSession()
        const command = commands.find((item) => item.id === picked)
        const id = picked
        if (!sessionID || !id) return
        const buffer = buffers.get(id) ?? emptyBuffer(id)
        if (!shouldRead(command, buffer)) return
        const before = buffer.next
        const { out, error } = await call("shell.read", { sessionID, id, ...(buffer.next !== undefined ? { offset: buffer.next } : {}) })
        const current = buffers.get(id) ?? buffer
        const next = applyRead(current, out && !error ? out : { error: error ?? "no-reply" }, locale())
        buffers.set(id, next)
        beat.Fire()
        changed.Fire()
        if (next.error !== undefined || next.done) {
          // A command that ended while we read: the list says so (status, exit code).
          if (next.done) void loadList()
          return
        }
        const advanced = next.next !== undefined && (before === undefined || next.next > before)
        const more = out !== undefined && typeof out.size === "number" && next.next !== undefined && next.next < out.size
        if (!(advanced && more)) await new Promise<void>((resolve) => task.delay(READ_EVERY_SECONDS, () => resolve()))
      }
    } finally {
      reading = false
    }
  }
  function ensureReading(): void {
    if (!reading) void readLoop()
  }

  /** Shows a command. A different one ends a scroll-up: the new view starts at its bottom. */
  function show(id: string | undefined): void {
    if (id !== picked) scrolledUp = false
    picked = id
  }

  /** Picks the command to show from the list: the newest new one while following (and not paused, not scrolled up). */
  function settle(): void {
    show(shownAfterList({ commands, picked, known, follow: following(), paused: paused || scrolledUp }))
    if (!scrolledUp) known = commands.map((item) => item.id)
  }

  /** Wheel or trackpad scroll of the output: scrolled up pauses following; back at the bottom it settles again. */
  function scrolled(event: { fy?: number; maxY?: number }): void {
    const up = readingAfterScroll(scrolledUp, event)
    if (up === scrolledUp) return
    scrolledUp = up
    if (!up) settle()
    changed.Fire()
    ensureReading()
  }

  /** The Follow button: see followPress (a pause resumes at the newest running command; a press while following stops it). */
  function toggleFollow(): void {
    const press = followPress({ following: following(), paused })
    if (press.storeChoice) follow.Set({ base: configFollow, follow: press.follow })
    paused = press.paused
    scrolledUp = false
    if (press.jump) show(resumeTarget(commands) ?? picked)
    changed.Fire()
    ensureReading()
  }

  function pick(id: string): void {
    const state = pickState(commands, id)
    paused = state.paused
    scrolledUp = state.scrolledUp
    picked = id
    // A read that failed earlier is tried again on a new pick.
    const buffer = buffers.get(id)
    if (buffer?.error !== undefined) {
      const { error: _dropped, ...rest } = buffer
      buffers.set(id, rest)
    }
    changed.Fire()
    ensureReading()
  }

  // --- Drawing ---------------------------------------------------------------------------------------

  function followLabel(): string {
    if (!following()) return say("followOff")
    return paused ? say("followPaused") : say("follow")
  }

  function body(height: number): ReturnType<typeof ui.col> {
    const sessionID = routedSession()
    if (!sessionID) return ui.col({ gap: 8, px: 12, py: 10, w: "full" }, [ui.text(say("noSession"), NOTE)])
    if (!loaded) return ui.col({ gap: 8, px: 12, py: 10, w: "full" }, [listError ? ui.text(say("listLoadFailed"), { color: "status-danger" }) : ui.text(say("looking"), NOTE)])
    const note = listError ? [ui.text(say("listFailed"), { size: 12, color: "status-danger" })] : []
    if (commands.length === 0) {
      return ui.col({ h: height > 0 ? height : "full", gap: 8, px: 12, py: 10, w: "full" }, [...note, ui.text(say("empty"), NOTE), ui.text(say("emptyHint"), NOTE)])
    }
    const command = commands.find((item) => item.id === picked) ?? commands[0]!
    const buffer = buffers.get(command.id) ?? emptyBuffer(command.id)
    const select = ui.select({
      value: command.id,
      options: commands.map((item) => ({ value: item.id, label: commandLine(item, serverNow, 90, locale()) })),
      w: "full",
      label: say("pickerLabel"),
      onChange: (event) => {
        if (typeof event.value === "string") pick(event.value)
      },
    })
    // The select above already says the state and the time; the header repeats only what went wrong (the exit code stays visible).
    const problem = problemLabel(command, locale())
    const head = ui.row({ gap: 8, align: "center" }, [
      ...(problem ? [ui.text(problem, { size: 12, weight: "semibold", color: "status-danger" })] : []),
      ui.text(`${ownerLabel(command, locale())} · ${bytesLabel(command.bytes, locale())}`, { ...NOTE, shrink: true }),
      ui.spacer(),
      ui.button({ text: followLabel(), help: say("followHelp"), label: followLabel(), variant: "neutral", size: "small", onPress: toggleFollow }),
      ui.button({ text: say("copy"), help: say("copyHelp"), label: say("copyHelp"), variant: "neutral", size: "small", onPress: () => System.CopyText(copyText(command, buffer)) }),
    ])
    const shownText = drawText(buffer, undefined, locale())
    const output = ui.col({ grow: 1, shrink: true, scrollY: true, stickBottom: true, w: "full", minH: 0, pad: 8, onScroll: scrolled }, [
      ui.text(shownText === "" ? (buffer.error ? "" : command.status === "running" ? say("waiting") : say("noOutput")) : shownText, { size: 12, mono: true, selectable: true, color: "text-base" }),
    ])
    return ui.col({ h: height > 0 ? height : "full", gap: 8, px: 12, py: 10, w: "full" }, [
      ...note,
      select,
      head,
      ...(buffer.error ? [ui.text(say("readFailed"), { size: 12, color: "status-danger" })] : []),
      output,
    ])
  }

  // A panel's title and a command's title are fixed when they are added: another interface language adds them again.
  const register = () => [
    ctx.AddPanel({
      id: PANEL_ID,
      title: say("panelTitle"),
      description: say("panelDescription"),
      render: (view, props) => {
        // Reading the heartbeat here is what makes a visible panel draw again on each read, and a hidden one not.
        beat.Version()
        lastDrawn = Date.now()
        if (!reading && picked) ensureReading()
        return view.Memo("apex-live-output", `${locale()}:${props.sessionId}:${changed.Version()}:${props.width}:${props.height}`, () => body(props.height))
      },
      onClose: (props) => {
        // The session of the closed tab, which may not be the one on screen.
        openedFor.add(props.sessionId)
      },
    }),
    ctx.AddCommand({
      id: "live-output.open",
      title: say("openCommand"),
      description: say("openCommandDescription"),
      group: "apex",
      enabled: () => App.Route().kind === "session",
      run: () => {
        Layout.OpenPanel(PANEL_ID)
        void loadList()
      },
    }),
  ]
  let contributions = register()
  onLanguage(App, () => {
    for (const item of contributions) item.Withdraw()
    contributions = register()
    changed.Fire()
  })

  // The panel is drawn when it opens: the first draw asks for the list.
  App.RouteChanged.Connect(() => {
    loaded = false
    rootID = undefined
    commands = []
    show(undefined)
    buffers.clear()
    known = []
    paused = false
    scrolledUp = false
    if (routedSession()) void loadList()
  })
  if (routedSession()) void loadList()

  // A command of some session started or ended. Refresh the list only for the tree this window shows (by root ID: the
  // event names no directory, and apex-ui events reach every window).
  onServerEvents(Server, "rpc.apex-ui.shell.").Connect((event) => {
    if (event.type !== LIVE_EVENT) return
    const data = isObj(event.data) && isObj(event.data.data) ? event.data.data : event.data
    if (!isObj(data)) return
    if (rootID !== undefined && data.rootID !== rootID && loaded) return
    void (async () => {
      const sid = routedSession()
      await loadList()
      // The window moved to another session while the list was read: this event is not about it.
      if (routedSession() !== sid) return
      const open = opensView(data, rootID)
      // Once per session, and never while it is on screen (see autoOpenDue): a closed region opens the panel, else a background tab.
      const mode = open && sid ? autoOpenDue({ state: Layout.PanelState(PANEL_ID, sid) as PanelState, regionOpen: Layout.RegionOpen(sid), narrow: Layout.Narrow(), openedFor: openedFor.has(sid) }) : "none"
      if (open && sid && mode !== "none") {
        openedFor.add(sid)
        show(open.id)
        paused = false
        Layout.OpenPanel(PANEL_ID, mode === "open" ? { sessionId: sid } : { ...AUTO_OPEN_OPTIONS, sessionId: sid })
      }
      if (open) {
        changed.Fire()
        ensureReading()
      }
    })()
  })
}
