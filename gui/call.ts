/**
 * Voice call of the Desktop plugin (2.4.20; docs/WORKBENCH.md#voice-call): a call icon in the composer's toolbar, next to read-aloud
 * (drawn by gui/voice.ts through the bridge), and a drawer above the composer with the call's state.
 *
 * 2.4.42: the call is made by this app, on this computer (gui/call-desktop.ts): a helper this window starts holds the microphone, the
 * speakers and the socket to the voice server; the server whose butler (or, in mode direct, session) decides is the one of the session on screen. The old
 * way below (the daemon of the server holds the audio) stays for a server with `voice.call.desktop.enabled: false`.
 *
 * Old way: the window holds no audio and no key: the daemon owns the microphone, the speakers and the socket to the voice server, and
 * the plugin relays (RPC `call.status`, `call.start`, `call.state`, `call.mute`, `call.keep`, `call.stop`; core/wb-voice-call-rpc.ts).
 * This window starts the call for the session on screen, polls its state twice a second while it runs, and hangs up on the
 * button. A window that is closed stops polling and the plugin hangs the call up after 15 s.
 *
 * In a browser (`voice.call.web.enabled`; in the app, from the menu) the call is a page of its own that holds the microphone (daemon/call-web.ts):
 * this window asks for its link, opens it, and follows the call as in the old way. The page ends the call, not this window.
 *
 * A call this window did not start (the keyboard shortcut, `apex-call`, 2.4.32; another window) is picked up the same way as one
 * that was running when the window opened: `adopt()` reads `call.state`. It runs on load, on every route change and when the plugin
 * emits `call.changed` (the call started): no timer while idle. An adopted call has no session of its own to draw in, so the drawer
 * shows on every session, with mute and hang up. The plugin does not hang such a call up when the window goes away.
 */

import plugin from "@opencode/plugin"
import { onLanguage } from "./language"
import ui from "@opencode/ui"
import { RPC_ID } from "./cred-types"
import { callWord, type CallWord } from "./call-text"
import { aboutOf, clock, endedUnlessActive, errorLine, idleLine, inCall, phaseWord, sameSnapshot, snapshotOf, statusOf, type CallAbout, type CallSnapshot, type CallStatus } from "./call-model"
import type { CallBridge } from "./call-bridge"
import { statusRetrySeconds } from "./voice-model"
import { createDesktopCall, type DesktopCall, type DesktopHost, type ProcLike } from "./call-desktop"
import { HELPER_HASH, HELPER_SOURCE } from "./call-helper-source"
import { callingLine, onScreen, sameServers, serverName, chooseTarget, confirmLine, greetingLine, mayCross, menuItems, noticeLine, refusalLine, type Choice, type Destination, type Mode, type ServerView, type Target } from "./call-target-model"
import { onLocalEvents, onServerEvents } from "./server-events"

type WindowCtx = Parameters<Parameters<typeof plugin.defineWindow>[0]>[0]
type Obj = Record<string, unknown>

const POLL_MS = 500
/** A start may have to start the daemon. */
const START_TIMEOUT_S = 30
/** An ended call without an error leaves the drawer by itself after this. */
const FADE_MS = 4000

const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value)

function outputOf(res: { ok: boolean; json?: unknown } | undefined): unknown {
  if (!res?.ok || !isObj(res.json)) return undefined
  if ("output" in res.json) return res.json.output
  return isObj(res.json.data) && "output" in res.json.data ? res.json.data.output : undefined
}

export function attachCall(ctx: WindowCtx, bridge: CallBridge): void {
  const App = ctx.GetService("App")
  const Server = ctx.GetService("Server")
  const Servers = ctx.GetService("Servers")
  const Toast = ctx.GetService("Toast")
  const System = ctx.GetService("System")
  const changed = ctx.CreateSignal()
  /** Only the drawer's clock listens to this one. */
  const ticked = ctx.CreateSignal()

  let status: CallStatus | undefined
  let snap: CallSnapshot | null = null
  /** The session the call (or the failed start) belongs to. */
  let callSession = ""
  /** The call was picked up, not started here: its drawer and hang-up button show on every session. */
  let anywhere = false
  let starting = false
  /** The page of the call this window asked for: opened again from the drawer when the browser blocked it. */
  let pageUrl = ""
  let polling = false
  /** The mode picked in this window for the next call; unset: the setting's. */
  let chosen: "session" | "butler" | undefined
  const modeNow = (): Mode => chosen ?? (statuses.get(currentKey() ?? "")?.status ?? status ?? statuses.get("local")?.status)?.mode ?? "butler"
  /** What the butler of the running call looks after, when the call is not made by this window's helper (`call.state`). */
  let daemonAbout: CallAbout | null = null
  /** Picked in the selector during the call and not confirmed yet: shown at once, dropped if the server does not follow. */
  let wanted: "session" | "global" | undefined
  const aboutNow = (): CallAbout | null => (!calling() || starting ? null : desktopCall ? desktop.about() : daemonAbout)
  /** A start that failed before there was a call, shown in the drawer. */
  let message = ""
  let dismissed = false
  const say = (word: CallWord): string => callWord(App.Locale(), word)
  const calling = (): boolean => starting || inCall(snap)
  // What each server says of voice calls (`call.status` on it; no answer: it has no apex), asked again every STATUS_MS and when the list changes.
  const statuses = new Map<string, { at: number; status: CallStatus | null }>()
  const usable = (): boolean => (!!status && status.enabled && (status.available || status.web === true)) || [...statuses.values()].some((s) => !!s.status && s.status.enabled && s.status.available)
  /**
   * Whether to offer a call. In a browser the helper cannot run (`Process` is Desktop only), so only a server that makes calls with a page of
   * the browser, or that keeps them in its daemon (`voice.call.desktop.enabled: false`), can make one. A running call is always drawn, to follow it and hang up.
   */
  const offered = (): boolean => calling() || (App.Platform === "web" ? !!status && status.enabled && (status.web === true || (status.available && status.desktop === false)) : usable())
  /** Whether the button calls with a page of the browser: always there when the server does it; in the app only when it has no other way. */
  const byPage = (): boolean => status?.web === true && (App.Platform === "web" || !status.available)
  /** The window's own id, for the shortcut: two windows of the app are told apart by it. */
  const windowId = `w${Math.random().toString(36).slice(2, 10)}`
  /**
   * This window is the one below the bar that holds the call (daemon/call-room.ts): mute, hang up and "Keep the call" are there and not here too.
   * The bar reads the name of this window in the id of the drawer, which OpenCode Web takes from its key, and the daemon tells it back with the
   * state of the call while that page is connected. Any other window, and this one as soon as the bar is gone, has its buttons.
   */
  const inBar = (): boolean => snap?.bar === windowId && inCall(snap)
  const desktop: DesktopCall = createDesktopCall(desktopHost(), {
    changed: () => {
      const d = desktop.snapshot()
      if (d) snap = d
      settleScope(desktop.about())
      if (d && d.phase === "ended") {
        const ended = d
        if (!d.error) setTimeout(() => void (snap === ended && ((snap = null), changed.Fire())), FADE_MS)
      }
      changed.Fire()
    },
    handoff: (server) => void startFrom({ kind: "butler", server }, true),
  })
  /** The call in the window is made by the app (not by a daemon): hang up and mute go to the helper. */
  let desktopCall = false
  /** A press is being worked out (the servers are asked first): a second one meanwhile does nothing. */
  let picking = false
  let confirming: Destination | null = null
  let menuOpen = false
  let choice: Choice | undefined
  /** The notice of the destination (a server without apex…), shown in the drawer for this call. */
  let notice = ""
  /** Who is being called, shown in the drawer while the call connects (same words as the greeting). */
  let callingText = ""

  /** The server says what the call is about: the selector follows, and the drawer goes to the session it stayed in. */
  function settleScope(about: CallAbout | null): void {
    if (!about) return
    if (about.scope === wanted) wanted = undefined
    if (about.scope === "session" && about.sessionID !== "" && !anywhere) callSession = about.sessionID
  }

  const WANTED_MS = 8000
  const okOf = (out: unknown): boolean => isObj(out) && out.ok === true
  /** The selector during a call. The butler says the change aloud. */
  async function changeScope(to: "session" | "global"): Promise<void> {
    wanted = to
    changed.Fire()
    const route = App.Route()
    const taken = desktopCall
      ? await desktop.scope(to)
      : okOf(outputOf(await Server.RpcAsync(RPC_ID, "call.scope", { scope: to, ...(to === "session" && route.kind === "session" && route.sessionId ? { sessionID: route.sessionId } : {}) }).catch(() => undefined)))
    // It waits for the turn being carried out; if it never comes, the selector goes back to what is true.
    if (taken) await new Promise<void>((done) => setTimeout(done, WANTED_MS))
    if (wanted === to) wanted = undefined
    changed.Fire()
  }

  // A read can fail while apex loads: retried with the same growing pause as `voice.status` (gui/voice.ts).
  let failures = 0
  let retryPending = false
  async function refresh(): Promise<void> {
    const res = await Server.RpcAsync(RPC_ID, "call.status", {}).catch(() => undefined)
    const next = statusOf(outputOf(res))
    if (!next) {
      failures++
      if (!retryPending) {
        retryPending = true
        setTimeout(() => {
          retryPending = false
          void refresh()
        }, statusRetrySeconds(failures) * 1000)
      }
      return
    }
    failures = 0
    const before = JSON.stringify(status)
    status = next
    if (JSON.stringify(next) !== before) changed.Fire()
    // A call that was running when the window opened (a reload): pick it up again.
    if (usable() && !calling()) void adopt()
  }

  const STATUS_MS = 30_000
  const outputFrom = (res: { ok: boolean; json?: unknown } | undefined): unknown => outputOf(res)
  /** `call.status` of one server: null when it has no apex (or does not answer). */
  async function probe(key: string, force = false): Promise<CallStatus | null> {
    const known = statuses.get(key)
    if (known && !force && Date.now() - known.at < STATUS_MS) return known.status
    const res = await Server.RpcAsync(RPC_ID, "call.status", {}, { server: key, timeout: 6 }).catch(() => undefined)
    const next = statusOf(outputFrom(res))
    statuses.set(key, { at: Date.now(), status: next })
    changed.Fire()
    return next
  }
  async function probeAll(force = false): Promise<void> {
    const at = located()
    await Promise.all([...Servers.List().filter((s) => s.state === "ready").map((s) => s.key), ...(at?.unlisted ? [at.key] : [])].map((key) => probe(key, force)))
  }
  const listedViews = (): ServerView[] => Servers.List().map((s) => ({ key: s.key, name: serverName(s.name, statuses.get(s.key)?.status?.host), state: s.state, isLocal: s.isLocal, ...(statuses.has(s.key) ? { apex: !!statuses.get(s.key)!.status && statuses.get(s.key)!.status!.enabled && statuses.get(s.key)!.status!.available } : {}) }))
  /** The listed servers, and the one on screen when the list lacks it but apex answered there. */
  const everyView = (): ServerView[] => {
    const at = located()
    return at?.unlisted && statuses.get(at.key)?.status ? [...listedViews(), { key: at.key, name: serverName(at.key, statuses.get(at.key)?.status?.host), state: "ready", isLocal: at.key === "local" || Servers.Endpoint(at.key)?.sameMachine === true, apex: statuses.get(at.key)!.status!.enabled }] : listedViews()
  }
  const joined = (): ReturnType<typeof sameServers> => sameServers(everyView(), (key) => statuses.get(key)?.status?.server)
  const serverViews = (): ServerView[] => joined().servers
  /** The server on screen: `App.Route()` and `Servers.List()` do not always name it the same way. */
  const located = (): ReturnType<typeof onScreen> => {
    const route = App.Route()
    return onScreen({ ...(route.kind === "session" && route.server ? { named: route.server } : {}), current: Servers.Current(), servers: Servers.List(), urlOf: (key) => Servers.Endpoint(key)?.url })
  }
  const currentKey = (): string | null => {
    const at = located()
    return at ? joined().keep(at.key) : null
  }

  function desktopHost(): DesktopHost {
    return {
      spawn: (spec) => ctx.GetService("Process").Spawn({ program: spec.program, args: spec.args, stdin: spec.stdin, keepStdin: spec.keepStdin, encoding: spec.encoding }) as unknown as ProcLike,
      rpc: (server, method, input, timeout) => Server.RpcAsync(RPC_ID, method, input, { server, timeout: timeout ?? 10 }).catch(() => undefined),
      request: (server, method, path, body, directory) => Server.RequestAsync(method, path, body, { server, ...(directory ? { directory } : {}), timeout: 15 }).catch(() => undefined),
      // Looked at before every call: what runs is what this window carries, not what somebody left there. A file that cannot be made right is not run.
      helperFile: async () => {
        const name = `call-helper-${HELPER_HASH}.mjs`
        const read = (): Promise<string | null> => App.ReadDataFileAsync(name).catch(() => null)
        if ((await read()) !== HELPER_SOURCE) {
          const written = await App.WriteDataFileAsync(name, HELPER_SOURCE).catch(() => undefined)
          if (written?.ok !== true || (await read()) !== HELPER_SOURCE) return null
          // The helpers of older versions.
          for (const entry of (await App.ListDataDirAsync().catch(() => null)) ?? []) if (/^call-helper-[0-9a-f]+\.mjs$/.test(entry.name) && entry.name !== name) void App.DeleteDataFileAsync(entry.name).catch(() => false)
        }
        return `${App.PluginDataDir().replace(/\/+$/, "")}/${name}`
      },
      secret: async (key) => {
        const Secrets = ctx.GetService("Secrets")
        return Secrets.Available() ? Secrets.GetAsync(key).catch(() => null) : null
      },
      servers: () => serverViews().map((s) => ({ key: s.key, name: s.name, ready: s.state === "ready" })),
      viewing: () => {
        const route = App.Route()
        return route.kind === "session" && route.sessionId ? { server: currentKey() ?? "", sessionId: route.sessionId } : null
      },
      sameMachine: (key) => Servers.Endpoint(key)?.sameMachine === true,
      now: () => Date.now(),
      sleep: (ms) => new Promise<void>((done) => setTimeout(done, ms)),
      locale: () => App.Locale(),
    }
  }

  async function adopt(): Promise<void> {
    const res = await Server.RpcAsync(RPC_ID, "call.state", {}).catch(() => undefined)
    const out = outputOf(res)
    const next = snapshotOf(out)
    if (next && inCall(next) && isObj(out) && out.active === true) {
      snap = next
      callSession = typeof out.sessionID === "string" ? out.sessionID : ""
      anywhere = true
      daemonAbout = aboutOf(out)
      // Not a call of this window's helper: mute and hang up go to the server.
      desktopCall = false
      dismissed = false
      changed.Fire()
      void poll()
    }
  }

  async function poll(): Promise<void> {
    if (polling) return
    polling = true
    try {
      while (calling()) {
        const res = await Server.RpcAsync(RPC_ID, "call.state", {}).catch(() => undefined)
        const out = outputOf(res)
        // Hung up while this read was on its way: the ended state stands.
        if (!calling()) break
        const next = endedUnlessActive(out, snapshotOf(out))
        const about = aboutOf(out)
        if (about && !desktopCall && (about.scope !== daemonAbout?.scope || about.sessionID !== daemonAbout.sessionID)) {
          daemonAbout = about
          settleScope(about)
          changed.Fire()
        }
        if (next) {
          if (!sameSnapshot(snap, next)) {
            snap = next
            changed.Fire()
          } else snap = next
        } else if (snap && inCall(snap) && !starting && (!isObj(out) || out.active !== true)) {
          // The plugin forgot the call (reloaded): it is over.
          snap = { ...snap, phase: "ended", error: say("lost"), errorCode: "lost" }
          changed.Fire()
        }
        ticked.Fire()
        await new Promise<void>((done) => setTimeout(done, POLL_MS))
      }
    } finally {
      polling = false
    }
    if (snap && snap.phase === "ended" && !snap.error) {
      const ended = snap
      setTimeout(() => {
        if (snap === ended) {
          snap = null
          changed.Fire()
        }
      }, FADE_MS)
    }
    changed.Fire()
  }

  async function start(sessionID: string, directory: string, web = false): Promise<void> {
    if (calling()) return
    // The call wins: what is being read stops.
    if (bridge.reading()) bridge.stopReading()
    starting = true
    snap = null
    daemonAbout = null
    wanted = undefined
    message = ""
    dismissed = false
    callSession = sessionID
    anywhere = false
    pageUrl = ""
    changed.Fire()
    const res = await Server.RpcAsync(RPC_ID, "call.start", { sessionID, directory, lang: App.Locale(), mode: modeNow(), ...(web ? { web: true } : {}) }, { directory: directory || undefined, timeout: START_TIMEOUT_S }).catch(() => undefined)
    const out = outputOf(res)
    if (isObj(out) && out.ok === true) {
      starting = false
      snap = { phase: "connecting", muted: false, elapsedMs: 0, heard: "", said: "", model: status?.name ?? "", ...(web ? { stage: "page" as const } : {}) }
      if (web && typeof out.url === "string") {
        pageUrl = out.url
        System.OpenExternal(pageUrl)
      }
      changed.Fire()
      void poll()
      return
    }
    starting = false
    message = isObj(out) ? errorLine(typeof out.code === "string" ? out.code : undefined, typeof out.error === "string" ? out.error : undefined, say) : say("failed")
    changed.Fire()
  }

  function hangUp(): void {
    if (desktopCall) {
      desktop.stop()
      // Shown at once; the helper says goodbye and the state follows.
      if (snap && inCall(snap)) {
        snap = { ...snap, phase: "ended" }
        changed.Fire()
      }
      return
    }
    void Server.RpcAsync(RPC_ID, "call.stop", {}).catch(() => undefined)
    // Shown at once. If the request is lost, the polls have stopped too and the plugin hangs up by itself.
    if (snap && inCall(snap)) {
      snap = { ...snap, phase: "ended" }
      changed.Fire()
    }
  }

  function toggleMute(): void {
    if (!snap || !inCall(snap)) return
    const muted = !snap.muted
    snap = { ...snap, muted }
    changed.Fire()
    if (desktopCall) return desktop.mute(muted)
    void Server.RpcAsync(RPC_ID, "call.mute", { muted }).catch(() => undefined)
  }

  /** "Keep the call", under the question of a call nobody talks in. The question goes at once; the next state says whether it was heard. */
  function keepCall(): void {
    if (snap?.idle) {
      const { idle: _, ...rest } = snap
      snap = rest
      changed.Fire()
    }
    void Server.RpcAsync(RPC_ID, "call.keep", {}).catch(() => undefined)
  }

  /** The press of the button, of the menu, of the shortcut or of a handoff: who is called is decided by gui/call-target-model.ts. */
  async function startFrom(pick: Choice | undefined, handedOver = false): Promise<void> {
    if (calling()) return handedOver ? undefined : hangUp()
    if (picking) return
    picking = true
    try {
      await pickAndStart(pick, handedOver)
    } finally {
      picking = false
    }
  }

  /** Whether the butler of `host` reaches the other servers: this computer's own apex decides, a remote server never on its own. */
  const crossServer = (host: string): boolean => mayCross(host, (server) => statuses.get(server)?.status?.crossServer)

  async function pickAndStart(pick: Choice | undefined, handedOver: boolean): Promise<void> {
    if (!handedOver) choice = pick ?? choice
    else choice = pick
    menuOpen = false
    message = ""
    notice = ""
    dismissed = false
    confirming = null
    await probeAll()
    const route = App.Route()
    const target: Target = chooseTarget({
      route: { kind: route.kind, ...(currentKey() ? { server: currentKey()! } : {}), ...(route.sessionId ? { sessionId: route.sessionId } : {}), ...(route.directory ? { directory: route.directory } : {}) },
      current: currentKey(),
      servers: serverViews(),
      mode: modeNow(),
      ...(choice ? { choice } : {}),
      crossServer,
      title: route.sessionId ? ctx.GetService("Sessions").Get(route.sessionId, route.server)?.title : undefined,
    })
    callSession = route.sessionId ?? ""
    anywhere = false
    if (!target.ok) {
      message = refusalLine(App.Locale(), target)
      choice = undefined
      changed.Fire()
      return
    }
    const hostStatus = statuses.get(target.host)?.status
    // A server that asked to keep the call in its daemon (voice.call.desktop.enabled: false) keeps the old way, for the window's own server.
    if (hostStatus?.desktop === false) {
      if (target.host !== currentKey() || !target.origin) {
        message = say("desktopOff")
        changed.Fire()
        return
      }
      desktopCall = false
      choice = undefined
      return void start(target.origin.sessionId, target.origin.directory)
    }
    if (hostStatus?.confirm === true && !handedOver) {
      confirming = target
      changed.Fire()
      return
    }
    void go(target, hostStatus?.greeting !== false)
  }

  async function go(dest: Destination, greet: boolean): Promise<void> {
    if (calling()) return
    confirming = null
    if (bridge.reading()) bridge.stopReading()
    starting = true
    snap = null
    wanted = undefined
    desktopCall = true
    callingText = callingLine(App.Locale(), dest)
    notice = dest.notice ? noticeLine(App.Locale(), dest.notice, dest.notice === "no-apex" || dest.notice === "no-apex-session" ? dest.speakName : dest.hostName) : ""
    choice = undefined
    changed.Fire()
    const result = await desktop.start({ dest, lang: App.Locale(), ...(greet ? { greeting: greetingLine(App.Locale(), dest) } : {}), crossServer: crossServer(dest.host) })
    starting = false
    if (!result.ok) {
      desktopCall = false
      // The person hung up before it began: nothing went wrong.
      if (result.code === "cancelled") {
        snap = null
        changed.Fire()
        return
      }
      message = errorLine(result.code, result.error, say)
      changed.Fire()
      return
    }
    // The state of the helper already drew the drawer (the hooks of `desktop`).
    if (!snap) snap = { phase: "connecting", muted: false, elapsedMs: 0, heard: "", said: "", model: "" }
    changed.Fire()
  }

  function onCall(sessionID: string, directory: string): void {
    if (byPage() && !calling()) return callByPage(sessionID, directory)
    void startFrom(undefined)
  }

  /** The call of the browser. */
  function callByPage(sessionID: string, directory: string): void {
    menuOpen = false
    confirming = null
    notice = ""
    desktopCall = false
    void start(sessionID, directory, true)
  }

  bridge.callActive = calling
  /**
   * OpenCode Web (checked in 2.7.0) has no composer toolbar on a touch screen: it draws only its own pickers there, so what a plugin adds to
   * `composer.toolbar` is never asked for, and the button was missing on every phone. In a narrow window the button has a row of its own above
   * the composer, which is drawn everywhere. `Layout.Narrow()` says so, and not the slot's `compact`: 2.7.0 passes it the wrong way round (true
   * from 640 points up), and a version that puts it right must not take the button away again. A tablet is wide and has no toolbar either: there
   * the row comes when the composer has been on screen for a moment and its toolbar was never drawn.
   */
  const Layout = ctx.GetService("Layout")
  const TOOLBAR_MS = 1_500
  let noToolbar = false
  let waitingToolbar = false
  const apart = (): boolean => App.Platform === "web" && (Layout.Narrow?.() === true || (noToolbar && !bridge.toolbarDrawn))
  function watchToolbar(): void {
    if (App.Platform !== "web" || noToolbar || waitingToolbar || bridge.toolbarDrawn) return
    waitingToolbar = true
    setTimeout(() => {
      waitingToolbar = false
      if (bridge.toolbarDrawn) return
      noToolbar = true
      changed.Fire()
    }, TOOLBAR_MS)
  }
  bridge.callApart = apart
  bridge.callKey = () => `${inBar()}:${apart()}:${offered()}:${calling()}:${callSession}:${anywhere}:${App.Locale()}:${modeNow()}:${wanted ?? aboutNow()?.scope ?? ""}:${menuOpen}`
  bridge.callMode = (sid) => {
    if (!offered() || sid === "") return null
    const items = [
      { id: "session", label: say("modeSession") },
      { id: "butler", label: say("modeGlobal") },
    ]
    if (calling()) {
      const about = aboutNow()
      // No butler (mode direct): nothing to pick.
      if (!about) return null
      return ui.segmented({ key: "apex-call-scope", items, value: (wanted ?? about.scope) === "session" ? "session" : "butler", onChange: (event) => void changeScope(event.value === "session" ? "session" : "global") })
    }
    // `direct` is a setting of the person's, not one of the buttons: the selector would undo it.
    if (modeNow() === "direct") return null
    return ui.segmented({
      key: "apex-call-mode",
      items,
      value: modeNow(),
      onChange: (event) => {
        chosen = event.value === "session" ? "session" : "butler"
        changed.Fire()
      },
    })
  }
  bridge.callIcon = (sid, dir) => {
    if (!offered() || inBar()) return null
    const busyElsewhere = calling() && !anywhere && callSession !== sid
    const active = calling() && !busyElsewhere
    const button = ui.iconButton({
      key: "apex-call",
      icon: active ? "apex-call-end" : "apex-call",
      label: say(active ? "hangUp" : "call"),
      help: say(active ? "hangUpHelp" : "callHelp"),
      variant: "ghost",
      ...(active ? { color: "status-danger" as const } : { color: "text-weak" as const }),
      disabled: busyElsewhere,
      onPress: () => onCall(sid, dir),
    })
    // With a page of the browser there is one place to call: the session on screen.
    if (active || busyElsewhere || byPage()) return button
    // The arrow next to it: who to call this time (the drawer above the composer lists them).
    const arrow = ui.iconButton({ key: "apex-call-menu", icon: "chevron-down", label: say("menu"), help: say("menuHelp"), variant: "ghost", color: "text-weak", onPress: () => {
      menuOpen = !menuOpen
      if (menuOpen) void probeAll().then(() => changed.Fire())
      changed.Fire()
    } })
    return ui.row({ align: "center" }, [button, arrow])
  }
  changed.Connect(() => bridge.refresh())

  // The drawer: same slot, frame and measures as the read-aloud drawer (gui/voice.ts), so the two look alike.
  ctx.AddSlot({
    id: "call",
    at: "composer.before",
    render: (view, props) =>
      view.Memo("apex-call", `${props.sessionId ?? ""}:${changed.Version()}:${ticked.Version()}`, () => {
        const sid = props.sessionId ?? ""
        const route = App.Route()
        // The menu and the confirmation belong to the composer that shows where the person is looking; a call, to the session it started from.
        if (menuOpen || confirming) {
          if ((route.sessionId ?? "") !== sid) return null
          return ui.row({ w: "full", justify: "end" }, [
            ui.frame({ key: "apex-call-pick", direction: "col", maxW: 380, shrink: true, radius: 8, fill: "surface-1", border: "border-weak", borderWidth: 1, clip: true, role: "group", label: say("menu"), pad: 8, gap: 6 }, confirming
              ? [
                  ui.text(confirmLine(App.Locale(), confirming), { size: 12, color: "text-base", wrap: true }),
                  ui.row({ gap: 6, justify: "end" }, [
                    ui.button({ key: "apex-call-confirm-no", text: say("confirmNo"), variant: "ghost", onPress: () => { confirming = null; changed.Fire() } }),
                    ui.button({ key: "apex-call-confirm-yes", text: say("confirmYes"), onPress: () => { if (confirming) void go(confirming, statuses.get(confirming.host)?.status?.greeting !== false) } }),
                  ]),
                ]
              : [
                  ui.text(say("menu"), { size: 11, color: "text-weak" }),
                  ...menuItems({ route: { kind: route.kind, ...(route.sessionId ? { sessionId: route.sessionId } : {}) }, servers: serverViews() }).map((item) =>
                    ui.button({ key: `apex-call-pick-${item.id}`, text: item.choice.kind === "session" ? say("thisSession") : `${say("butlerOf")} ${item.name}`, variant: "ghost", disabled: item.down, onPress: () => void startFrom(item.choice) }),
                  ),
                  status?.web === true && route.sessionId ? ui.button({ key: "apex-call-pick-browser", text: say("inBrowser"), variant: "ghost", onPress: () => callByPage(route.sessionId ?? "", route.directory ?? "") }) : null,
                ]),
          ])
        }
        if (dismissed || (callSession !== sid && !anywhere)) return null
        const s = snap
        const words = (top: number) => !!s && inCall(s) && (s.heard !== "" || s.said !== "")
          ? ui.frame({ key: "apex-call-words", direction: "col", px: 12, pt: top, pb: 10, gap: 6, maxH: 280, scrollY: true }, [
              s.heard !== "" ? ui.text(`${say("you")}: ${s.heard}`, { size: 13, lineHeight: 19, color: "text-weak", wrap: true, selectable: true }) : null,
              s.said !== "" ? ui.text(`${say("voice")}: ${s.said}`, { size: 15, lineHeight: 22, color: "text-base", wrap: true, selectable: true }) : null,
            ])
          : null
        // The bar has everything else.
        if (inBar()) {
          const said = words(10)
          return said ? ui.row({ w: "full", justify: "end" }, [ui.frame({ key: `apex-call-drawer-${windowId}`, direction: "col", maxW: 600, shrink: true, radius: 8, fill: "surface-1", border: "border-weak", borderWidth: 1, clip: true, role: "group", label: say("callDrawer") }, [said])]) : null
        }
        if (!s && message === "" && !starting) return null
        const failed = s ? s.phase === "ended" && !!s.error : message !== ""
        const text = s ? (s.error !== undefined ? errorLine(s.errorCode, s.error, say) : "") : message
        const live = !!s && inCall(s)
        const stage = live ? s!.stage : undefined
        const phase: CallWord = stage ? (stage === "page" ? "webPage" : "webMic") : s ? phaseWord(s.phase) : starting ? "connecting" : "ended"
        // A silent microphone is shown before anything else: talking to it is talking to nobody.
        const deaf = live && !s!.muted && s!.micSilent === true
        const idle = idleLine(s, say)
        const dot = deaf || idle !== "" ? "status-warning" : failed ? "status-danger" : live ? (s!.phase === "listening" ? "status-success" : "accent") : "text-weak"
        return ui.row({ w: "full", justify: "end" }, [
          ui.frame({ key: `apex-call-drawer-${windowId}`, direction: "col", maxW: live && (s!.heard !== "" || s!.said !== "") ? 600 : 380, shrink: true, radius: 8, fill: "surface-1", border: failed || s?.idle?.last === true ? "status-danger" : deaf || idle !== "" ? "status-warning" : "border-weak", borderWidth: 1, clip: true, role: "group", label: say("callDrawer") }, [
            ui.row({ minH: 34, pl: 10, pr: 4, gap: 6, align: "center" }, [
              ui.frame({ w: 8, h: 8, radius: 4, fill: dot }, []),
              deaf ? ui.icon("apex-mic-off", { size: 14, color: "status-warning" }) : null,
              ui.text(failed ? text : deaf ? say(phase === "connecting" ? "micWaiting" : "micQuiet") : phase === "connecting" && desktopCall && callingText !== "" ? callingText : say(phase) + (s?.muted && live ? ` · ${say("muted")}` : ""), { size: 12, color: failed ? "status-danger" : deaf ? "status-warning" : "text-base", shrink: true, ...(failed ? { wrap: true } : { truncate: true }) }),
              s && !failed && !stage ? ui.text(clock(s.elapsedMs), { size: 11, color: "text-weak" }) : null,
              ui.frame({ grow: 1 }, []),
              live && !stage
                ? ui.iconButton({
                    key: "apex-call-mute",
                    icon: s!.muted ? "apex-mic-off" : "apex-mic",
                    label: say(s!.muted ? "unmute" : "mute"),
                    help: say(s!.muted ? "unmuteHelp" : "muteHelp"),
                    variant: "ghost",
                    ...(s!.muted ? { color: "status-warning" as const } : {}),
                    onPress: toggleMute,
                  })
                : null,
              live || starting
                ? ui.iconButton({ key: "apex-call-end", icon: "apex-call-end", label: say("hangUp"), help: say("hangUpHelp"), variant: "ghost", color: "status-danger", disabled: starting, onPress: hangUp })
                : ui.iconButton({
                    key: "apex-call-close",
                    icon: "xmark-small",
                    label: say("dismiss"),
                    help: say("dismiss"),
                    variant: "ghost",
                    onPress: () => {
                      dismissed = true
                      snap = null
                      message = ""
                      changed.Fire()
                    },
                  }),
            ]),
            stage === "page" && pageUrl !== "" ? ui.row({ px: 10, pb: 6 }, [ui.button({ key: "apex-call-page", text: say("openPage"), variant: "ghost", onPress: () => System.OpenExternal(pageUrl) })]) : null,
            idle !== ""
              ? ui.row({ key: "apex-call-idle", px: 10, pb: 8, gap: 8, align: "center" }, [
                  ui.text(idle, { size: 13, lineHeight: 19, color: s!.idle!.last ? "status-danger" : "text-base", wrap: true, shrink: true }),
                  ui.frame({ grow: 1 }, []),
                  ui.button({ key: "apex-call-keep", text: say("keep"), onPress: keepCall }),
                ])
              : null,
            notice !== "" && (live || starting) ? ui.frame({ px: 10, pb: 6 }, [ui.text(notice, { size: 11, color: "status-warning", wrap: true })]) : null,
            words(0),
          ]),
        ])
      }),
  })

  // The button where the composer has no toolbar (see `apart`): next to the composer, below the drawer.
  ctx.AddSlot({
    id: "call-row",
    at: "composer.before",
    order: 100,
    render: (view, props) => {
      watchToolbar()
      return view.Memo("apex-call-row", `${props.sessionId ?? ""}:${props.directory ?? ""}:${apart()}:${changed.Version()}`, () => {
        const sid = props.sessionId ?? ""
        const button = apart() ? bridge.callIcon(sid, props.directory ?? "") : null
        return button ? ui.row({ w: "full", justify: "end", align: "center", gap: 4 }, [bridge.callMode(sid), button]) : null
      })
    },
  })

  // The plugin says a call started (maybe from the shortcut): look once. Nothing polls while idle.
  onServerEvents(Server, "rpc.apex-ui.call.changed").Connect(() => {
    if (usable() && !calling()) void adopt()
  })
  onLanguage(App, () => changed.Fire())
  void refresh()
  void probeAll()
  Servers.Changed.Connect(() => void probeAll(true))
  App.RouteChanged.Connect(() => {
    void refresh()
    void probeAll()
    menuOpen = false
    noteRoute()
  })

  // --- The keyboard shortcut and the sessions the butler made (2.4.42) ----------------------------------------------------------------

  /** Tells the local apex where this window looks (`call.route`), so the shortcut can ask this app. Repeated: a note expires after 45 s. */
  function noteRoute(extra: Record<string, unknown> = {}): void {
    const route = App.Route()
    void Server.RpcAsync(RPC_ID, "call.route", { window: windowId, route: { kind: route.kind, server: route.server ?? "", sessionId: route.sessionId ?? "", directory: route.directory ?? "" }, ...extra }, { server: "local", timeout: 5 }).catch(() => undefined)
  }
  const beat = (): void => {
    noteRoute()
    setTimeout(beat, 15_000)
  }
  beat()

  const payloadOf = (data: unknown): Obj => (isObj(data) && isObj(data.data) && ("nonce" in data.data || "sessionID" in data.data) ? data.data : isObj(data) ? data : {})
  onLocalEvents(Server, "rpc.apex-ui.call.shortcut")?.Connect((event) => {
    const data = payloadOf(event.data)
    if (data.window !== windowId || typeof data.nonce !== "string") return
    // Answered at once: apex then knows this window takes the press.
    noteRoute({ ack: data.nonce })
    void startFrom(undefined)
  })
  onServerEvents(Server, "rpc.apex-ui.call.session-done").Connect((event) => {
    const data = payloadOf(event.data)
    const title = typeof data.title === "string" ? data.title.replace(/\s+/g, " ").trim() : ""
    Toast.Info(say("sessionDone"), title.slice(0, 120))
  })
}
