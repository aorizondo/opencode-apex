/**
 * Voice call of the Desktop plugin (2.4.20; docs/WORKBENCH.md#voice-call): a call icon in the composer's toolbar, next to read-aloud
 * (drawn by gui/voice.ts through the bridge), and a drawer above the composer with the call's state.
 *
 * The window holds no audio and no key: the daemon owns the microphone, the speakers and the socket to the voice server, and
 * the plugin relays (RPC `call.status`, `call.start`, `call.state`, `call.mute`, `call.stop`; core/wb-voice-call-rpc.ts).
 * This window starts the call for the session on screen, polls its state twice a second while it runs, and hangs up on the
 * button. A window that is closed stops polling and the plugin hangs the call up after 15 s.
 *
 * A call this window did not start (the keyboard shortcut, `apex-call`, 2.4.32; another window) is picked up the same way as one
 * that was running when the window opened: `adopt()` reads `call.state`. It runs on load, on every route change and when the plugin
 * emits `call.changed` (the call started): no timer while idle. An adopted call has no session of its own to draw in, so the drawer
 * shows on every session, with mute and hang up. The plugin does not hang such a call up when the window goes away.
 */

import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { RPC_ID } from "./cred-types"
import { callWord, type CallWord } from "./call-text"
import { clock, endedUnlessActive, errorLine, inCall, phaseWord, sameSnapshot, snapshotOf, statusOf, type CallSnapshot, type CallStatus } from "./call-model"
import type { CallBridge } from "./call-bridge"
import { statusRetrySeconds } from "./voice-model"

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
  let polling = false
  /** A start that failed before there was a call, shown in the drawer. */
  let message = ""
  let dismissed = false
  const say = (word: CallWord): string => callWord(App.Locale(), word)
  const calling = (): boolean => starting || inCall(snap)
  const usable = (): boolean => !!status && status.enabled && status.available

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

  async function adopt(): Promise<void> {
    const res = await Server.RpcAsync(RPC_ID, "call.state", {}).catch(() => undefined)
    const out = outputOf(res)
    const next = snapshotOf(out)
    if (next && inCall(next) && isObj(out) && out.active === true) {
      snap = next
      callSession = typeof out.sessionID === "string" ? out.sessionID : ""
      anywhere = true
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

  async function start(sessionID: string, directory: string): Promise<void> {
    if (calling()) return
    // The call wins: what is being read stops.
    if (bridge.reading()) bridge.stopReading()
    starting = true
    snap = null
    message = ""
    dismissed = false
    callSession = sessionID
    anywhere = false
    changed.Fire()
    const res = await Server.RpcAsync(RPC_ID, "call.start", { sessionID, directory, lang: App.Locale() }, { directory: directory || undefined, timeout: START_TIMEOUT_S }).catch(() => undefined)
    const out = outputOf(res)
    if (isObj(out) && out.ok === true) {
      starting = false
      snap = { phase: "connecting", muted: false, elapsedMs: 0, heard: "", said: "", model: status?.name ?? "" }
      changed.Fire()
      void poll()
      return
    }
    starting = false
    message = isObj(out) ? errorLine(typeof out.code === "string" ? out.code : undefined, typeof out.error === "string" ? out.error : undefined, say) : say("failed")
    changed.Fire()
  }

  function hangUp(): void {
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
    void Server.RpcAsync(RPC_ID, "call.mute", { muted }).catch(() => undefined)
  }

  function onCall(sessionID: string, directory: string): void {
    if (calling()) hangUp()
    else void start(sessionID, directory)
  }

  bridge.callActive = calling
  bridge.callKey = () => `${usable()}:${calling()}:${callSession}:${anywhere}:${App.Locale()}`
  bridge.callIcon = (sid, dir) => {
    if (!usable() || sid === "") return null
    const busyElsewhere = calling() && !anywhere && callSession !== sid
    const active = calling() && !busyElsewhere
    return ui.iconButton({
      key: "apex-call",
      icon: active ? "apex-call-end" : "apex-call",
      label: say(active ? "hangUp" : "call"),
      help: say(active ? "hangUpHelp" : "callHelp"),
      variant: "ghost",
      ...(active ? { color: "status-danger" as const } : { color: "text-weak" as const }),
      disabled: busyElsewhere,
      onPress: () => onCall(sid, dir),
    })
  }
  changed.Connect(() => bridge.refresh())

  // The drawer: same slot, frame and measures as the read-aloud drawer (gui/voice.ts), so the two look alike.
  ctx.AddSlot({
    id: "call",
    at: "composer.before",
    render: (view, props) =>
      view.Memo("apex-call", `${props.sessionId ?? ""}:${changed.Version()}:${ticked.Version()}`, () => {
        const sid = props.sessionId ?? ""
        if (sid === "" || (callSession !== sid && !anywhere) || dismissed) return null
        const s = snap
        if (!s && message === "" && !starting) return null
        const failed = s ? s.phase === "ended" && !!s.error : message !== ""
        const text = s ? (s.error !== undefined ? errorLine(s.errorCode, s.error, say) : "") : message
        const live = !!s && inCall(s)
        const phase: CallWord = s ? phaseWord(s.phase) : starting ? "connecting" : "ended"
        // A silent microphone is shown before anything else: talking to it is talking to nobody.
        const deaf = live && !s!.muted && s!.micSilent === true
        const dot = deaf ? "status-warning" : failed ? "status-danger" : live ? (s!.phase === "listening" ? "status-success" : "accent") : "text-weak"
        return ui.row({ w: "full", justify: "end" }, [
          ui.frame({ key: "apex-call-drawer", direction: "col", maxW: 380, shrink: true, radius: 8, fill: "surface-1", border: failed ? "status-danger" : deaf ? "status-warning" : "border-weak", borderWidth: 1, clip: true, role: "group", label: say("callDrawer") }, [
            ui.row({ minH: 34, pl: 10, pr: 4, gap: 6, align: "center" }, [
              ui.frame({ w: 8, h: 8, radius: 4, fill: dot }, []),
              deaf ? ui.icon("apex-mic-off", { size: 14, color: "status-warning" }) : null,
              ui.text(failed ? text : deaf ? say(phase === "connecting" ? "micWaiting" : "micQuiet") : say(phase) + (s?.muted && live ? ` · ${say("muted")}` : ""), { size: 12, color: failed ? "status-danger" : deaf ? "status-warning" : "text-base", shrink: true, ...(failed ? { wrap: true } : { truncate: true }) }),
              s && !failed ? ui.text(clock(s.elapsedMs), { size: 11, color: "text-weak" }) : null,
              ui.frame({ grow: 1 }, []),
              live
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
            live && (s!.heard !== "" || s!.said !== "")
              ? ui.frame({ direction: "col", px: 10, pb: 7, gap: 2 }, [
                  s!.heard !== "" ? ui.text(`${say("you")}: ${s!.heard}`, { size: 11, color: "text-weak", truncate: true }) : null,
                  s!.said !== "" ? ui.text(`${say("voice")}: ${s!.said}`, { size: 11, color: "text-base", truncate: true }) : null,
                ])
              : null,
          ]),
        ])
      }),
  })

  // The plugin says a call started (maybe from the shortcut): look once. Nothing polls while idle.
  Server.OnEvent("rpc.apex-ui.call.changed", { server: "*" }).Connect(() => {
    if (usable() && !calling()) void adopt()
  })
  App.LocaleChanged.Connect(() => changed.Fire())
  void refresh()
  App.RouteChanged.Connect(() => void refresh())
}
