/**
 * `call.*` methods of `apex-ui` (2.4.20; docs/WORKBENCH.md#voice-call): a live voice call for the session on screen.
 *
 *   - call.status: `{ enabled, available, name?, protocol?, code?, error? }` from the config and the OpenCode config file; no daemon.
 *   - call.start `{ sessionID, directory, lang }`: starts the call in the daemon (audio and socket live there) and a pump here.
 *   - call.state: the pump's last snapshot, `{ snapshot, active, sessionID }`. A window that stops asking for 15 s hangs the call up.
 *   - call.mute `{ muted }`, call.stop.
 *   - call.toggle `{ lang? }` (2.4.32, the keyboard shortcut through `apex-call`, bin/apex-call.mjs): a call running → hangs it up; none →
 *     starts one for the last active session (or with none, if there is a brain), with no window: that call is not hung up for lack of
 *     polls. The silence and long-work hang-ups and the daemon's MAX_CALL_MS bound it; a backstop here covers a daemon that never does.
 *     `call.changed` (event) tells the open windows to pick the call up.
 *
 * Delegation: when the voice model hands work over, the request goes to the OpenCode session of the call as a user prompt
 * (the same endpoint the prompt box uses: a busy session queues it, nothing is interrupted), and the session's last
 * answer, shortened to be spoken, goes back to the call. With a brain (core/voice-call-brain.ts) the work may go to several
 * sessions at once, follow one that was already running, and go on in steps (`then`): a step's results return to the brain,
 * which sends the next one. What is said on the call is only ever a prompt to a session: permissions, tools and approvals are
 * the session's own, so nothing is bypassed. At most one call at a time.
 */

import type { ApexConfig } from "./config.js"
import { helpersDirectory } from "./helper-dir.js"
import { serverJson } from "./ui-server.js"
import { activeSessions, createBrain, lastActiveSession, liveBrainServer, type Brain, type Sent, type TurnResult } from "./voice-call-brain.js"
import { callDaemonPort, type CallDaemonPort } from "./voice-call-client.js"
import { failureSpeech, lastSaid, messagesOf, progressOf, RESULT_SPEECH_MAX, settled, type CallSnapshot } from "./voice/call.js"
import { doingOf, fromSession, promptOf, speechOf, uncheckedLine, WAIT_FIRST_MS, waitGap, waitLine, type Doing } from "./voice/spoken.js"
import { isRisky } from "./voice/risk.js"
import { publicTarget, resolveCallTarget, type ResolveResult } from "./voice/call-config.js"
import { APEX_VERSION } from "./version.js"
import type { EmptyInput, WbHandlers } from "./workbench-rpc.js"

type VoiceConfig = ApexConfig["voice"]

export const PUMP_MS = 500
/** The window must have asked for the state this recently, or the call hangs up. */
export const WINDOW_GONE_MS = 15_000
/** A call without a window ends at the latest after this: MAX_CALL_MS of the daemon (55 min, daemon/call.ts) plus a minute of margin. */
export const HEADLESS_MAX_MS = 56 * 60_000
/** A toggle that starts a call waits this long to see it connect, so a voice server that is off is reported to the person. */
const CONNECT_WAIT_MS = 8000
const POLL_MS = 1500
/** A delegation that takes longer than this is checked for a permission waiting on the screen. */
const PERMISSION_AFTER_MS = 3000
/** A delegation waits for the session up to this long (a queued prompt waits for the one running). */
const DELEGATION_MAX_MS = 30 * 60_000
/** Steps the brain may take on its own after one request of the person: a plan that never ends spends money. */
export const MAX_STEPS = 6
/** With several sessions at work, at least this long between two wait lines for each of them. */
const WAIT_APART_MS = 10_000

/** What the session is asked and read through. `directory` places the request in the right OpenCode location. */
export interface SessionPort {
  /** Sends the user prompt. False when the server could not take it. */
  prompt(sessionID: string, directory: string, text: string): Promise<boolean>
  /** The session's messages (the server's list body), or null. */
  messages(sessionID: string, directory: string): Promise<unknown>
  /** The session waits for the person's permission. */
  waiting?(sessionID: string, directory: string): Promise<boolean>
  /** The session is running a turn. Null: unknown. */
  working?(sessionID: string, directory: string): Promise<boolean | null>
}

export interface CallRpcDeps {
  readonly config: () => VoiceConfig | null | undefined
  readonly daemon: CallDaemonPort
  readonly session: SessionPort
  readonly resolve: (ref: string) => ResolveResult
  readonly now: () => number
  readonly sleep: (ms: number) => Promise<void>
  /** Where the running call is kept. OpenCode loads the plugin once per folder and the window may ask any of them. */
  readonly shared?: CallStore
  /** The model that decides (core/voice-call-brain.ts). Absent or null: requests go straight to the session. */
  readonly brain?: (origin: { sessionID: string; directory: string }, lang: string) => Brain | null
  /** Whether a brain would be made (a call may start with no session only then). Default: `brain` is given. */
  readonly brainOn?: () => boolean
  /** The session the person used last (2.4.32). Null or absent: none. */
  readonly lastSession?: () => Promise<{ sessionID: string; directory: string; title: string } | null>
  /** The running call changed (started or ended): the open windows look again. */
  readonly changed?: () => void
}

/** What the daemon hands over for a request of the voice model (daemon/call.ts `Delegation`). */
interface Handed {
  readonly request: string
  readonly reading?: string
  /** `request` is the person's own transcribed words; absent (an older daemon) counts as yes. */
  readonly heard?: boolean
  readonly tool?: { readonly name: string; readonly arguments: unknown }
}

/** The one call of this OpenCode process. */
export interface CallStore {
  running?: Running
  /** A toggle is starting a call (before it exists in `running`): OpenCode loads the plugin once per folder, so this is shared too. */
  starting?: boolean
}

export interface Running {
  readonly sessionID: string
  readonly directory: string
  readonly lang: string
  /** Started by the shortcut: no window is needed (no hang-up for lack of polls), bounded by HEADLESS_MAX_MS. */
  readonly headless: boolean
  readonly startedAt: number
  lastSeen: number
  snapshot: CallSnapshot | null
  stopped: boolean
  /** The window read the ended state. */
  seenEnded: boolean
  brain?: Brain
  /** Pieces of work followed right now, in every session. */
  busy: number
  /** Plans with steps left: they go on after hanging up, in silence. */
  plans: number
  /** No wait line before this, when several sessions work. */
  quietUntil: number
}

type Reply = Record<string, unknown>
const fail = (code: string, error: string): Reply => ({ error, code })

export function createCallHandlers(deps: CallRpcDeps): WbHandlers {
  const store: CallStore = deps.shared ?? {}

  const enabled = (): boolean => {
    const cfg = deps.config()
    return !!cfg && cfg.enabled && cfg.call.enabled
  }

  /** One request: the brain decides what happens to it, or, without one, the session gets it as it was said. */
  async function delegate(call: Running, id: string, d: Handed): Promise<void> {
    // A custom tool call names the tool and its arguments: the brain (or the session) decides what it means. apex runs nothing from it.
    const named = d.tool ? `the voice model called the tool "${d.tool.name}" with arguments ${JSON.stringify(d.tool.arguments) ?? "{}"}` : ""
    const request = d.request !== "" ? d.request : named
    const reading = d.request !== "" ? [d.reading, named].filter(Boolean).join("; ") : (d.reading ?? "")
    const turn = call.brain ? await call.brain.turn(request, reading, d.heard !== false).catch(() => null) : null
    if (call.stopped) return
    if (!turn && call.brain && isRisky(request)) {
      await tell(call, "result", id, uncheckedLine(call.lang))
      return
    }
    // A call from the shortcut with no session has nowhere to send a request the brain did not take.
    if (!turn && call.sessionID === "") {
      await tell(call, "result", id, failureSpeech(call.lang))
      return
    }
    if (!turn) {
      const spoken = await follow(call, id, { sessionID: call.sessionID, directory: call.directory, title: "", text: request }, false, reading)
      if (!call.stopped) await deps.daemon.post("result", { id, text: spoken }, false)
      return
    }
    await carryOut(call, id, turn)
  }

  /** Words for the call. Never after it ended: another call may be running by then. */
  async function tell(call: Running, action: "say" | "result" | "bye", id: string, text: string): Promise<void> {
    if (!call.stopped && (text !== "" || action !== "say")) await deps.daemon.post(action, action === "bye" ? { text } : { id, text }, false)
  }

  /** What the brain decided: its work is followed and read out, or handed back to it when it had a plan. */
  async function carryOut(call: Running, id: string, first: TurnResult): Promise<void> {
    let turn = first
    for (let step = 1; ; step++) {
      if (turn.hangUp && turn.sent.length === 0) return tell(call, "bye", id, turn.say)
      if (turn.sent.length === 0) return tell(call, "result", id, turn.say)
      const plan = step <= MAX_STEPS ? turn.then : undefined
      // Goodbye with work just sent: it goes on in its sessions.
      await tell(call, turn.hangUp ? "bye" : "say", id, turn.say)
      if (plan !== undefined) call.plans++
      let next: TurnResult | null = null
      let results: string[]
      try {
        results = await followAll(call, id, turn.sent, plan !== undefined)
        if (plan !== undefined) next = (await call.brain?.resume(plan).catch(() => null)) ?? null
      } finally {
        if (plan !== undefined) call.plans--
        if (call.stopped && call.plans === 0) call.brain?.close()
      }
      if (plan === undefined) return
      // The brain gave no next step: the person still hears what came back.
      if (!next) return tell(call, "result", id, results.join(" "))
      turn = next
    }
  }

  /** Follows every piece of work. `kept`: the brain hears the results, not the person. */
  async function followAll(call: Running, id: string, sent: readonly Sent[], kept: boolean): Promise<string[]> {
    let left = sent.length
    return Promise.all(
      sent.map(async (work) => {
        const named = sent.length > 1 || call.busy > 1 || work.sessionID !== call.sessionID
        const spoken = await follow(call, id, work, kept)
        const line = named ? fromSession(call.lang, work.title, spoken) : spoken
        call.brain?.done(work.sessionID, spoken, !kept && !call.stopped)
        left--
        // The request stays open until its last piece of work is back.
        if (!kept) await tell(call, left === 0 ? "result" : "say", id, line)
        return line
      }),
    )
  }

  /** Sends a prompt to a session and waits for its answer, spoken form; a failure becomes a short spoken apology. */
  async function follow(call: Running, id: string, work: Sent, kept: boolean, reading?: string): Promise<string> {
    const { sessionID, directory } = work
    const text = promptOf(work.text, call.lang, reading)
    let spoken = failureSpeech(call.lang)
    let found = work.watch === true
    call.busy++
    try {
      if (work.watch || (await deps.session.prompt(sessionID, directory, text))) {
        const began = deps.now()
        const until = began + DELEGATION_MAX_MS
        let next = began + WAIT_FIRST_MS
        let said = 0
        let before: Doing | undefined
        let last = ""
        let unchanged = 0
        while ((!call.stopped || kept) && deps.now() < until) {
          await deps.sleep(POLL_MS)
          const messages = messagesOf(await deps.session.messages(sessionID, directory))
          const progress = progressOf(messages, text)
          // Followed only, or so long that the request is no longer among the messages read: over when the session stops.
          if (found && !progress.found && (await deps.session.working?.(sessionID, directory)) === false) {
            spoken = speechOf(lastSaid(messagesOf(await deps.session.messages(sessionID, directory))), RESULT_SPEECH_MAX, call.lang) || spoken
            break
          }
          found ||= progress.found
          unchanged = progress.text === last ? unchanged + 1 : 0
          last = progress.text
          if (settled(progress, unchanged)) {
            spoken = speechOf(progress.text, RESULT_SPEECH_MAX, call.lang) || spoken
            break
          }
          // Silence sounds like a dropped call: say something true about the work now and then, and a pending permission at once.
          if (call.stopped || deps.now() - began < PERMISSION_AFTER_MS) continue
          const question = call.brain ? await call.brain.asks(sessionID).catch(() => null) : null
          if (question && !call.stopped) {
            await deps.daemon.post("say", { text: question }, false)
            before = "permission"
            next = deps.now() + waitGap(1)
            continue
          }
          const asks = (await deps.session.waiting?.(sessionID, directory)) === true
          if (!(asks && before !== "permission") && (deps.now() < next || deps.now() < call.quietUntil)) continue
          const doing: Doing = asks ? "permission" : !found ? "queued" : progress.tool === "" ? "thinking" : doingOf(progress.tool)
          const reply = await deps.daemon.post<{ ok?: boolean }>("progress", { id, text: waitLine(call.lang, doing, said, before, asks && call.brain?.canAnswer?.(sessionID) === true) }, false)
          if (reply?.ok !== true) continue
          next = deps.now() + waitGap(said) * call.busy
          if (call.busy > 1) call.quietUntil = deps.now() + WAIT_APART_MS
          said++
          before = doing
        }
      }
    } catch {
      // the fixed apology stands
    } finally {
      call.busy--
    }
    return spoken
  }

  /** A call is going (a session id may be empty only with a brain, for a call from the shortcut). Starts the daemon's call and the pump. */
  async function begin(sessionID: string, directory: string, lang: string, headless: boolean): Promise<Reply> {
    const reply = await deps.daemon.post<{ ok?: boolean; error?: string; code?: string }>("start", { lang }, true)
    if (!reply) return fail("daemon", "The apex daemon is not available.")
    if (reply.ok !== true) return fail(reply.code ?? "failed", reply.error ?? "The call could not start.")
    const call: Running = { sessionID, directory, lang, headless, startedAt: deps.now(), lastSeen: deps.now(), snapshot: null, stopped: false, seenEnded: false, busy: 0, plans: 0, quietUntil: 0 }
    call.brain = deps.brain?.({ sessionID, directory }, lang) ?? undefined
    store.running = call
    void pump(call)
    deps.changed?.()
    return { ok: true }
  }

  async function hangUp(call: Running): Promise<void> {
    call.stopped = true
    // The window draws what `call.state` says: without this it kept showing the last live phase after hanging up.
    call.snapshot = { ...(call.snapshot ?? { muted: false, elapsedMs: 0, heard: "", said: "", model: "" }), phase: "ended" }
    await deps.daemon.post("stop", {}, false)
  }

  async function pump(call: Running): Promise<void> {
    while (!call.stopped) {
      if (call.headless ? deps.now() - call.startedAt > HEADLESS_MAX_MS : deps.now() - call.lastSeen > WINDOW_GONE_MS) {
        await deps.daemon.post("stop", {}, false)
        call.stopped = true
        break
      }
      const reply = await deps.daemon.post<{ snapshot: CallSnapshot | null; delegations: Array<Handed & { id: string }> }>("state", {}, false)
      // Hung up while this read was on its way: the ended state stands.
      if (call.stopped) break
      if (!reply) {
        call.snapshot = { phase: "ended", muted: false, elapsedMs: 0, heard: "", said: "", model: "", error: "The voice call lost the apex daemon.", errorCode: "daemon" }
        call.stopped = true
        break
      }
      call.snapshot = reply.snapshot
      for (const d of reply.delegations) void delegate(call, d.id, d)
      if (!reply.snapshot || reply.snapshot.phase === "ended") {
        call.stopped = true
        break
      }
      await deps.sleep(PUMP_MS)
    }
    if (call.plans === 0) call.brain?.close()
    if (store.running === call && call.snapshot?.phase === "ended") {
      // Keep the ended state readable until the window has seen it, then forget the call.
      const seenBy = deps.now() + 5000
      while (store.running === call && !call.seenEnded && deps.now() < seenBy) await deps.sleep(250)
      if (store.running === call) store.running = undefined
    }
  }

  return {
    "call.status": async (_input: EmptyInput) => {
      if (!enabled()) return { enabled: false, available: false }
      const cfg = deps.config()!
      const resolved = deps.resolve(cfg.call.model)
      if (!resolved.ok) return { enabled: true, available: false, code: resolved.code, error: resolved.error }
      return { enabled: true, available: true, ...publicTarget(resolved.target) }
    },

    "call.start": async (input: { sessionID?: string; directory?: string; lang?: string } | undefined) => {
      if (!enabled()) return fail("off", "Voice calls are off.")
      const sessionID = typeof input?.sessionID === "string" ? input.sessionID : ""
      if (sessionID === "") return fail("no-session", "Open a session first.")
      if (store.running && !store.running.stopped) return fail("in-call", "A call is already running.")
      const lang = typeof input?.lang === "string" && input.lang !== "" ? input.lang : "en"
      return begin(sessionID, typeof input?.directory === "string" ? input.directory : "", lang, false)
    },

    "call.toggle": async (input: { lang?: string } | undefined) => {
      if (!enabled()) return fail("off", "Voice calls are off.")
      const running = store.running
      // A call in any phase (connecting too) is hung up by the next press.
      if (running && !running.stopped) {
        await hangUp(running)
        return { ok: true, action: "stopped", ...(running.sessionID !== "" ? { sessionID: running.sessionID } : {}) }
      }
      // Two quick presses: the second one finds the first still starting and does nothing (it never starts a second call nor kills the first).
      if (store.starting) return fail("starting", "A call is starting.")
      store.starting = true
      try {
        const resolved = deps.resolve(deps.config()!.call.model)
        if (!resolved.ok) return fail(resolved.code, resolved.error)
        const last = (await deps.lastSession?.().catch(() => null)) ?? null
        if (!last && !(deps.brainOn?.() ?? deps.brain !== undefined)) return fail("no-session", "There is no session to call from and the call brain is off: open a session in OpenCode first.")
        const lang = typeof input?.lang === "string" && input.lang !== "" ? input.lang : "en"
        const started = await begin(last?.sessionID ?? "", last?.directory ?? "", lang, true)
        if (started.ok !== true) return started
        store.starting = false
        // The voice server may be off or wrong: that shows a few seconds later in the first states, and nobody is looking at a window.
        const call = store.running
        const until = deps.now() + CONNECT_WAIT_MS
        while (call && !call.stopped && call.snapshot?.phase !== "ended" && (call.snapshot === null || call.snapshot.phase === "connecting") && deps.now() < until) await deps.sleep(200)
        if (call?.snapshot?.phase === "ended" && call.snapshot.error) return fail(call.snapshot.errorCode ?? "failed", call.snapshot.error)
        return { ok: true, action: "started", ...(last ? { sessionID: last.sessionID, title: last.title } : {}) }
      } finally {
        store.starting = false
      }
    },

    "call.state": async (_input: EmptyInput) => {
      const call = store.running
      if (!call) return { active: false, snapshot: null, sessionID: "" }
      call.lastSeen = deps.now()
      if (call.snapshot?.phase === "ended") call.seenEnded = true
      return { active: !call.stopped, snapshot: call.snapshot, sessionID: call.sessionID }
    },

    "call.mute": async (input: { muted?: boolean } | undefined) => {
      const reply = await deps.daemon.post<{ ok?: boolean }>("mute", { muted: input?.muted === true }, false)
      return { ok: reply?.ok === true }
    },

    "call.stop": async (_input: EmptyInput) => {
      const call = store.running
      if (call) await hangUp(call)
      else await deps.daemon.post("stop", {}, false)
      return { ok: true }
    },
  }
}

/** The session port of the live OpenCode server (core/ui-server.ts: its own address and password). */
export function liveSessionPort(): SessionPort {
  return {
    async prompt(sessionID, directory, text) {
      const reply = await serverJson(directory)("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, { text })
      return !!reply && reply.status < 300
    },
    async messages(sessionID, directory) {
      const reply = await serverJson(directory)("GET", `/api/session/${encodeURIComponent(sessionID)}/message?limit=40`)
      return reply && reply.status < 300 ? reply.body : null
    },
    async waiting(sessionID, directory) {
      const reply = await serverJson(directory)("GET", `/api/session/${encodeURIComponent(sessionID)}/permission`)
      const list = reply && reply.status < 300 ? (reply.body as { data?: unknown } | null)?.data : undefined
      return Array.isArray(list) && list.length > 0
    },
    async working(sessionID, directory) {
      return (await activeSessions(serverJson(directory)))?.has(sessionID) ?? null
    },
  }
}

const SHARED = Symbol.for("opencode-apex.voice-call")
const sharedStore = (): CallStore => ((globalThis as Record<symbol, unknown>)[SHARED] ??= {}) as CallStore

/** The session the person used last, from the live server (core/voice-call-brain.ts `lastActiveSession`). */
export async function liveLastSession(): Promise<{ sessionID: string; directory: string; title: string } | null> {
  const reply = await serverJson(helpersDirectory())("GET", "/api/session?parentID=null&archived=false&order=desc&limit=30")
  return reply && reply.status < 300 ? lastActiveSession(reply.body) : null
}

export function callHandlers(config?: () => VoiceConfig | null | undefined, changed?: () => void): WbHandlers {
  const settings = config ?? (() => undefined)
  return createCallHandlers({
    config: settings,
    brain: (origin, lang) => {
      const cfg = settings()?.call.brain
      if (!cfg?.enabled) return null
      return createBrain({ server: liveBrainServer(() => settings()?.call.brain.model ?? "tier:fast"), now: Date.now, sleep: (ms) => new Promise((done) => setTimeout(done, ms)) }, origin, lang)
    },
    brainOn: () => settings()?.call.brain.enabled === true,
    lastSession: liveLastSession,
    ...(changed ? { changed } : {}),
    daemon: callDaemonPort({ version: APEX_VERSION }),
    session: liveSessionPort(),
    shared: sharedStore(),
    resolve: (ref) => resolveCallTarget(ref),
    now: Date.now,
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  })
}
