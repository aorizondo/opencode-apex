/**
 * `call.*` methods of `apex-ui` (2.4.20; docs/WORKBENCH.md#voice-call): a live voice call for the session on screen.
 *
 *   - call.status: `{ enabled, available, name?, protocol?, code?, error? }` from the config and the OpenCode config file; no daemon.
 *   - call.start `{ sessionID, directory, lang }`: starts the call in the daemon (audio and socket live there) and a pump here.
 *     `web: true` (voice.call.web.enabled): the microphone and the speaker are a page in the person's browser; the reply carries its `url`, for
 *     the window that asked. That page owns the call (daemon/call-web.ts), so a window that stops asking does not end it.
 *   - call.state: the pump's last snapshot, `{ snapshot, active, sessionID }`. A window that stops asking for 15 s hangs the call up.
 *   - call.keep: the person is there, in a call nobody talks in. call.mute `{ muted }`, call.stop (`{ call }`: only if it is that one).
 *   - call.scope `{ scope, sessionID? }` (2.4.42): the selector of the window during a call: only one session, or all of them. The butler says it.
 *   - call.toggle `{ lang? }` (2.4.32, the keyboard shortcut through `apex-call`, bin/apex-call.mjs): a call running → hangs it up; none →
 *     starts one for the last active session (or with none, if there is a butler), with no window: that call is not hung up for lack of
 *     polls. The silence and long-work hang-ups and the daemon's MAX_CALL_MS bound it; a backstop here covers a daemon that never does.
 *     `call.changed` (event) tells the open windows to pick the call up.
 *
 * Delegation: when the voice model hands work over, the request goes to the OpenCode session of the call as a user prompt
 * (the same endpoint the prompt box uses: a busy session queues it, nothing is interrupted), and the session's last
 * answer, shortened to be spoken, goes back to the call. With a butler (core/voice-call-butler.ts; every mode but `direct`) the work may go to several
 * sessions at once, follow one that was already running, and go on in steps (`then`): a step's results return to the butler,
 * which sends the next one. What is said on the call is only ever a prompt to a session: permissions, tools and approvals are
 * the session's own, so nothing is bypassed. At most one call at a time.
 */

import type { ApexConfig } from "./config.js"
import { helpersDirectory } from "./helper-dir.js"
import { serverJson, type ServerJson } from "./ui-server.js"
import { createConsent, type Consent } from "./voice-call-consent.js"
import { loadPersona, runVoiceTool, VOICE_TOOLS_AT_ONCE, type Persona, type PersonaPort } from "./voice-call-persona.js"
import { modeOf, type CallMode } from "./voice/persona.js"
import type { Scope } from "./voice/call-scopes.js"
import { notMovedLine } from "./voice/scope-speech.js"
import { recentChat } from "./voice/chat.js"
import { activeSessions, createButler, soft, lastActiveSession, liveButlerServer, type AskMeta, type Butler, type Sent, type TurnResult } from "./voice-call-butler.js"
import { callDaemonPort, type CallDaemonPort } from "./voice-call-client.js"
import { createCreatedWatch, sessionDoneLine, type CreatedWatch } from "./voice-call-created.js"
import { daemonHome, type ServerTarget } from "../daemon/shared.js"
import { serverTarget } from "./daemon-client.js"
import { resolveServerEndpoint } from "./server-endpoint.js"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { createRouteBook, type RouteBook, type RouteInput } from "./voice-call-route.js"
import { compose, federate, aliasOf } from "./voice-call-federation.js"
import { createExtras } from "./voice-call-extras.js"
import { createRemoteBridge, type RemoteBridge, type RemoteServer, type SyncInput } from "./voice-call-remote.js"
import { credentialFor } from "./voice/call-credential.js"
import { callConfigOf } from "./voice/call-settings.js"
import { failureSpeech, lastSaid, messagesOf, progressOf, RESULT_SPEECH_MAX, settled, type CallSnapshot } from "./voice/call.js"
import { doingOf, fromSession, promptOf, speechOf, spokenLanguage, uncheckedLine, WAIT_FIRST_MS, waitGap, waitLine, type Doing } from "./voice/spoken.js"
import type { SpokenAnswer } from "./voice/consent.js"
import { isRisky } from "./voice/risk.js"
import { publicTarget, resolveCallTarget, type ResolveResult } from "./voice/call-config.js"
import { APEX_VERSION } from "./version.js"
import { createHash } from "node:crypto"
import { hostname } from "node:os"
import type { EmptyInput, WbHandlers } from "./workbench-rpc.js"

type VoiceConfig = ApexConfig["voice"]

export const PUMP_MS = 500
/** The window must have asked for the state this recently, or the call hangs up. */
export const WINDOW_GONE_MS = 15_000
/** A call without a window ends at the latest after this: MAX_CALL_MS of the daemon (55 min, daemon/call.ts) plus a minute of margin. */
export const HEADLESS_MAX_MS = 56 * 60_000
/** A toggle that starts a call waits this long to see it connect, so a voice server that is off is reported to the person. */
const CONNECT_WAIT_MS = 8000
/** The voice agent and the vocabulary are looked up before the call starts, each at most this long. */
const PREPARE_MS = 2500
/** The window counts as in view when it asked for the state this recently. */
const WINDOW_VISIBLE_MS = 3000
const POLL_MS = 1500
/** A delegation that takes longer than this is checked for a permission waiting on the screen. */
const PERMISSION_AFTER_MS = 3000
/** A delegation waits for the session up to this long (a queued prompt waits for the one running). */
const DELEGATION_MAX_MS = 30 * 60_000
/** Steps the butler may take on its own after one request of the person: a plan that never ends spends money. */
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
  /** The butler (core/voice-call-butler.ts). Absent or null: requests go straight to the session. `onFixes`: words it says were mangled. */
  readonly butler?: (origin: { sessionID: string; directory: string }, lang: string, hooks: { onFixes: (fixes: readonly { said: string; meant: string }[]) => void; remote?: RemoteBridge; /** The app lets this butler reach its other servers. */ crossServer?: boolean; /** What the call is about when it starts. */ scope: Scope; /** The session the window shows, as the butler names it. */ screen: () => string }) => Butler | null
  /** The voice as an OpenCode agent: its prompt and the tools it may run (core/voice-call-persona.ts). Absent: apex's own prompt, no OpenCode tools. */
  readonly persona?: PersonaPort
  /** The cold vocabulary of a call (core/voice-call-vocab.ts), already redacted. */
  readonly vocab?: (input: { sessionID: string; directory: string; mode: CallMode }) => Promise<string[]>
  /** The spoken yes without a butler (mode direct): by code, no model. Absent: permissions are answered on the screen. */
  readonly consent?: (lang: string) => Consent | null
  /** The redaction engine, for what a voice tool returns. Undefined result: nothing is shown. */
  readonly redact?: (text: string) => string | undefined
  /** This OpenCode server as the daemon reaches it, to broker a call of the browser. Null: its address is not known. */
  readonly server?: (directory: string) => ServerTarget | null
  /** For the temporary credential of a call the app makes (default: the global `fetch`). */
  readonly fetch?: typeof fetch
  /** A line for the log: a problem with the person's settings. */
  readonly log?: (line: string) => void
  /** A call began or ended (the tool of the mode direct is there only during one). */
  readonly callTool?: (active: boolean) => void
  /** Whether a butler would be made (a call may start with no session only then). Default: `butler` is given. */
  readonly butlerOn?: () => boolean
  /** The session the person used last (2.4.32). Null or absent: none. */
  readonly lastSession?: () => Promise<{ sessionID: string; directory: string; title: string } | null>
  /** The running call changed (started or ended): the open windows look again. */
  readonly changed?: () => void
  /** Tells the open windows something (`call.shortcut`, `call.session-done`): the GUI emitters of core/workbench-rpc.ts. */
  readonly announce?: (name: string, data: Record<string, unknown>) => void
  /** Sessions the butler made: recorded when made, forgotten when the call followed them to the end (core/voice-call-created.ts). */
  readonly created?: { record(work: Sent, lang: string): void; forget(sessionID: string): void }
  /** Where the Desktop app's windows said they are looking (the keyboard shortcut asks the app first). Default: one book per process. */
  readonly route?: RouteBook
}

/** What the daemon hands over for a request of the voice model (daemon/call.ts `Delegation`). */
interface Handed {
  readonly request: string
  readonly reading?: string
  /** `request` is the person's own transcribed words; absent (an older daemon) counts as yes. */
  readonly heard?: boolean
  readonly tool?: { readonly name: string; readonly arguments: unknown; readonly exec?: boolean }
  /** `heard "X", probably "Y"`, by sound against the vocabulary. */
  readonly hints?: readonly string[]
  /** The talk since the last request (core/voice/chat.ts). */
  readonly chat?: readonly string[]
  /** The words that follow a question of the call, and which one (daemon/call.ts). Absent: they answer none. */
  readonly answer?: SpokenAnswer
}

/** What the daemon is told about a line that is a question: whose words after it are the answer, and what to say if it is cut. */
const metaBody = (ask: AskMeta | undefined): Record<string, string> => (ask ? { tag: ask.tag, ask: ask.id, essential: ask.essential, again: ask.again } : {})

/** The one call of this OpenCode process. */
export interface CallStore {
  running?: Running
  /** A toggle is starting a call (before it exists in `running`): OpenCode loads the plugin once per folder, so this is shared too. */
  starting?: boolean
}

export interface Running {
  /** Its own name, for a call the app makes: what the app says about another call (one that ended, another window's) does not touch this one. */
  readonly id: string
  /** Where its work goes: this server's sessions, and in a call the app makes those of the app's other servers too. */
  readonly session: SessionPort
  /** The questions about permissions said so far: the session each one was found through. */
  readonly asked: Map<string, string>
  /** Where this call's commands go: the daemon, or (a call the Desktop app makes) the queue the app empties (core/voice-call-remote.ts). */
  readonly port: CallDaemonPort
  readonly remote?: RemoteBridge
  readonly sessionID: string
  readonly directory: string
  /** The window's language at the start; then the one the person speaks. */
  lang: string
  /** Started by the shortcut, or made by a page of the browser: no window is needed (no hang-up for lack of polls), bounded by HEADLESS_MAX_MS. */
  readonly headless: boolean
  /** Made by a page of the browser. */
  readonly web: boolean
  readonly startedAt: number
  /** Who the voice talks to in this call. */
  readonly mode: CallMode
  readonly persona?: Persona
  consent?: Consent
  /** OpenCode tools the voice is running now. */
  tools: number
  lastSeen: number
  snapshot: CallSnapshot | null
  stopped: boolean
  /** The window read the ended state. */
  seenEnded: boolean
  butler?: Butler
  /** Pieces of work followed right now, in every session. */
  busy: number
  /** Plans with steps left: they go on after hanging up, in silence. */
  plans: number
  /** No wait line before this, when several sessions work. */
  quietUntil: number
}

type Reply = Record<string, unknown>
const fail = (code: string, error: string): Reply => ({ error, code })

/** Which server process this is, and its computer: the app may list it twice, under names of its own ("sidecar" is its word for the local one). */
const SELF = { server: createHash("sha256").update(`${hostname()}:${process.pid}`).digest("hex").slice(0, 16), host: hostname() }

/** Where the call's own work goes now: the butler may have moved to another session. */
const homeOf = (call: Running): { sessionID: string; directory: string } => call.butler?.about?.() ?? call
/** What the window is told about the call's scope. A session of another server goes by its plain id. */
const scopeOf = (call: Running): { scope?: Scope; sessionID: string } => {
  const about = call.butler?.about?.()
  return about ? { scope: about.scope, sessionID: about.sessionID.slice(about.sessionID.indexOf("~") + 1) } : { sessionID: call.sessionID }
}

export function createCallHandlers(deps: CallRpcDeps): WbHandlers {
  const store: CallStore = deps.shared ?? {}
  const book = deps.route ?? createRouteBook(deps.now)

  const enabled = (): boolean => {
    const cfg = deps.config()
    return !!cfg && cfg.enabled && cfg.call.enabled
  }

  /** One request: the butler decides what happens to it, or, without one, the session gets it as it was said. */
  /** An OpenCode tool the voice runs itself: with the voice agent's permissions, a time limit, a cut and redacted result. Never blocks the call. */
  async function runTool(call: Running, id: string, d: Handed): Promise<void> {
    const persona = call.persona
    let text = "That function is not available."
    if (persona && deps.persona && d.tool && call.tools < VOICE_TOOLS_AT_ONCE) {
      call.tools++
      try {
        text = await runVoiceTool(deps.persona, persona, d.tool, deps.redact ?? (() => undefined))
      } finally {
        call.tools--
      }
    } else if (call.tools >= VOICE_TOOLS_AT_ONCE) text = "Too many functions are running: try again in a moment."
    if (!call.stopped) await call.port.post("toolresult", { id, text }, false)
  }

  /** The recent talk of a request, ready for whoever decides: redacted line by line, cut, and none when the setting is off. */
  function chatFor(d: Handed): string[] {
    if (deps.config()?.call.recentChat === false || !d.chat || d.chat.length === 0) return []
    const redact = deps.redact
    if (!redact) return []
    const clean: string[] = []
    for (const line of d.chat.slice(-24)) {
      const text = redact(String(line).slice(0, 600))
      if (text !== undefined) clean.push(text)
    }
    return recentChat(clean)
  }

  async function delegate(call: Running, id: string, d: Handed): Promise<void> {
    if (d.tool?.exec) return runTool(call, id, d)
    // A custom tool call names the tool and its arguments: the butler (or the session) decides what it means. apex runs nothing from it.
    if (d.request !== "" && d.heard !== false) call.lang = spokenLanguage(d.request, call.lang)
    const named = d.tool ? `the voice model called the tool "${d.tool.name}" with arguments ${JSON.stringify(d.tool.arguments) ?? "{}"}` : ""
    const request = d.request !== "" ? d.request : named
    const reading = d.request !== "" ? [d.reading, named].filter(Boolean).join("; ") : (d.reading ?? "")
    // The recent talk, as context only: through the redaction engine (without one nothing is added), cut again here, and off with voice.call.recentChat.
    const chat = chatFor(d)
    // A permission's card in front of the person's eyes counts as read, whatever was heard of it. A held order has no card.
    const answer: SpokenAnswer | null = d.answer ? { ...d.answer, read: d.answer.read || (d.answer.tag === "permission" && inView(call, d.answer.ask)) } : null
    const turn = call.butler ? await call.butler.turn(request, reading, d.heard !== false, d.hints ?? [], chat, answer).catch(() => null) : null
    if (call.stopped) return
    // No butler: a question about a permission is waiting for the person's words, which code reads (core/voice-call-consent.ts).
    if (!call.butler && call.consent) {
      const handled = await call.consent.turn(request, d.heard !== false, answer).catch(() => null)
      if (handled !== null) {
        const open = call.consent.lastAsk()
        if (!call.stopped) await tell(call, "result", id, handled, open?.again === handled ? open : undefined)
        return
      }
    }
    if (!turn && call.butler && isRisky(request)) {
      await tell(call, "result", id, uncheckedLine(call.lang))
      return
    }
    // A call from the shortcut with no session has nowhere to send a request the butler did not take.
    const home = homeOf(call)
    if (!turn && home.sessionID === "") {
      await tell(call, "result", id, failureSpeech(call.lang))
      return
    }
    if (!turn) {
      const spoken = await follow(call, id, { sessionID: home.sessionID, directory: home.directory, title: "", text: request }, false, reading, d.hints, chat)
      if (!call.stopped) await call.port.post("result", { id, text: spoken }, false)
      return
    }
    await carryOut(call, id, turn)
  }

  /** Words for the call. Never after it ended: another call may be running by then. */
  async function tell(call: Running, action: "say" | "result" | "bye", id: string, text: string, ask?: AskMeta): Promise<void> {
    if (!call.stopped && (text !== "" || action !== "say")) await call.port.post(action, action === "bye" ? { text } : { id, text, ...metaBody(ask) }, false)
  }

  /** What the butler decided: its work is followed and read out, or handed back to it when it had a plan. */
  async function carryOut(call: Running, id: string, first: TurnResult): Promise<void> {
    let turn = first
    for (let step = 1; ; step++) {
      if (turn.hangUp && turn.sent.length === 0) return tell(call, "bye", id, turn.say)
      if (turn.sent.length === 0) return tell(call, "result", id, turn.say, turn.ask)
      for (const work of turn.sent) if (work.created) deps.created?.record(work, call.lang)
      const plan = step <= MAX_STEPS ? turn.then : undefined
      // Goodbye with work just sent: it goes on in its sessions.
      await tell(call, turn.hangUp ? "bye" : "say", id, turn.say, turn.ask)
      if (plan !== undefined) call.plans++
      let next: TurnResult | null = null
      let results: string[]
      try {
        results = await followAll(call, id, turn.sent, plan !== undefined)
        if (plan !== undefined) next = (await call.butler?.resume(plan).catch(() => null)) ?? null
      } finally {
        if (plan !== undefined) call.plans--
        if (call.stopped && call.plans === 0) call.butler?.close()
      }
      if (plan === undefined) return
      // The butler gave no next step: the person still hears what came back.
      if (!next) return tell(call, "result", id, results.join(" "))
      turn = next
    }
  }

  /** Follows every piece of work. `kept`: the butler hears the results, not the person. */
  async function followAll(call: Running, id: string, sent: readonly Sent[], kept: boolean): Promise<string[]> {
    let left = sent.length
    return Promise.all(
      sent.map(async (work) => {
        const named = sent.length > 1 || call.busy > 1 || work.sessionID !== homeOf(call).sessionID
        const spoken = await follow(call, id, work, kept)
        const line = named ? fromSession(call.lang, work.title, spoken) : spoken
        call.butler?.done(work.sessionID, spoken, !kept && !call.stopped)
        // Followed to its end and read out: nothing more to announce about it. (Cut short by the hang-up it stays, and is announced.)
        if (work.created && !call.stopped) deps.created?.forget(work.sessionID)
        left--
        // The request stays open until its last piece of work is back.
        if (!kept) await tell(call, left === 0 ? "result" : "say", id, line)
        return line
      }),
    )
  }

  /** Sends a prompt to a session and waits for its answer, spoken form; a failure becomes a short spoken apology. */
  async function follow(call: Running, id: string, work: Sent, kept: boolean, reading?: string, hints: readonly string[] = [], chat: readonly string[] = []): Promise<string> {
    const { sessionID, directory } = work
    const text = promptOf(work.text, call.lang, reading, hints, chat)
    let spoken = failureSpeech(call.lang)
    let found = work.watch === true
    call.busy++
    try {
      if (work.watch || (await call.session.prompt(sessionID, directory, text))) {
        const began = deps.now()
        const until = began + DELEGATION_MAX_MS
        let next = began + WAIT_FIRST_MS
        let said = 0
        let before: Doing | undefined
        let last = ""
        let unchanged = 0
        while ((!call.stopped || kept) && deps.now() < until) {
          await deps.sleep(POLL_MS)
          const messages = messagesOf(await call.session.messages(sessionID, directory))
          const progress = progressOf(messages, text)
          // Followed only, or so long that the request is no longer among the messages read: over when the session stops.
          if (found && !progress.found && (await call.session.working?.(sessionID, directory)) === false) {
            spoken = speechOf(lastSaid(messagesOf(await call.session.messages(sessionID, directory))), RESULT_SPEECH_MAX, call.lang) || spoken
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
          const question = call.butler ? await call.butler.asks(sessionID).catch(() => null) : call.consent ? await call.consent.asks(sessionID).catch(() => null) : null
          if (question && !call.stopped) {
            // The daemon knows this speech is a permission question: it tells which words follow it, and if it is cut off, and says it again.
            const about = call.butler ? call.butler.lastAsk?.() : call.consent?.lastAsk()
            if (about) call.asked.set(about.id, sessionID)
            await call.port.post("say", { text: question, ...metaBody(about) }, false)
            before = "permission"
            next = deps.now() + waitGap(1)
            continue
          }
          const asks = (await call.session.waiting?.(sessionID, directory)) === true
          if (!(asks && before !== "permission") && (deps.now() < next || deps.now() < call.quietUntil)) continue
          const doing: Doing = asks ? "permission" : !found ? "queued" : progress.tool === "" ? "thinking" : doingOf(progress.tool)
          const reply = await call.port.post<{ ok?: boolean }>("progress", { id, text: waitLine(call.lang, doing, said, before, asks && (call.butler?.canAnswer?.(sessionID) === true || call.consent?.canAnswer(sessionID) === true)) }, false)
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

  /** A call is going (a session id may be empty only with a butler, for a call from the shortcut). Starts the daemon's call and the pump. */
  async function begin(sessionID: string, directory: string, lang: string, headless: boolean, chosen?: unknown, remote?: { readonly bridge: RemoteBridge; readonly helper: Record<string, unknown>; readonly crossServer: boolean; readonly originServer?: string }, web = false): Promise<Reply> {
    const cfg = deps.config()?.call
    const mode = modeOf(cfg?.mode, chosen)
    // The voice as an agent, and what it hears right: found before the call starts, each with a short limit so a slow one never delays it.
    const persona = deps.persona && cfg ? await soft(() => loadPersona(deps.persona!, cfg.agent, cfg.tools?.opencode ?? []), undefined, PREPARE_MS) : undefined
    for (const note of persona?.notes ?? []) deps.log?.(`[apex] ${note}`)
    const terms = deps.vocab && cfg?.vocabulary?.auto === true ? await soft(() => deps.vocab!({ sessionID, directory, mode }), [], PREPARE_MS) : []
    const context = {
      mode,
      ...(persona ? { persona: { ...(persona.prompt !== "" ? { prompt: persona.prompt } : {}), tools: persona.defs } } : {}),
      ...(terms.length > 0 ? { terms } : {}),
    }
    // A call the Desktop app makes starts in the app's helper, not in the daemon: the window gets what the helper needs.
    const port = remote?.bridge.port ?? deps.daemon
    let url: string | undefined
    if (!remote) {
      const reply = await deps.daemon.post<{ ok?: boolean; error?: string; code?: string; url?: string }>(web ? "web" : "start", { lang, context, ...(web ? { directory, server: deps.server?.(directory) ?? null } : {}) }, true)
      if (!reply) return fail("daemon", "The apex daemon is not available.")
      if (reply.ok !== true) return fail(reply.code ?? "failed", reply.error ?? "The call could not start.")
      url = reply.url
    }
    const id = randomUUID()
    const call: Running = { id, session: remote ? appSessionPort(deps.session, remote.bridge, () => remote.crossServer && deps.config()?.call.crossServer !== false) : deps.session, asked: new Map(), port, ...(remote ? { remote: remote.bridge } : {}), sessionID, directory, lang, headless, web, mode, ...(persona ? { persona } : {}), tools: 0, startedAt: deps.now(), lastSeen: deps.now(), snapshot: null, stopped: false, seenEnded: false, busy: 0, plans: 0, quietUntil: 0 }
    const reaches = (): boolean => remote?.crossServer === true && deps.config()?.call.crossServer !== false
    const screen = (): string => {
      const at = remote?.bridge.screen()
      if (!at || at.sessionID === "") return ""
      return at.server === "" ? at.sessionID : reaches() && remote!.bridge.servers().some((s) => s.key === at.server) ? compose(at.server, at.sessionID) : ""
    }
    // Mode direct: the voice talks to the open session and no other agent exists, so no butler and no extra session.
    call.butler =
      mode !== "direct"
        ? deps.butler?.({ sessionID: remote?.originServer && sessionID !== "" ? compose(remote.originServer, sessionID) : sessionID, directory }, lang, { onFixes: (fixes) => void port.post("vocab", { fixes }, false), scope: mode === "session" ? "session" : "global", screen, ...(remote ? { remote: remote.bridge, crossServer: remote.crossServer } : {}) }) ?? undefined
        : undefined
    if (!call.butler) call.consent = deps.consent?.(lang) ?? undefined
    store.running = call
    deps.callTool?.(true)
    void pump(call)
    deps.changed?.()
    return remote ? { ok: true, call: id, helper: { ...remote.helper, context } } : { ok: true, ...(url !== undefined ? { url } : {}) }
  }

  /**
   * The spoken question about a permission was cut off. A clear yes or no that cut it counts at once when the request is already in view
   * (the call's window is open and polling) or the essentials were said; the one that was being read is the one it answers. Otherwise it
   * counts as not read: it is asked again, only the essentials.
   */
  function cutQuestion(call: Running, cut: { essential: boolean; ask?: string }): void {
    if (cut.essential || inView(call, cut.ask)) {
      call.butler?.cutAsk?.()
      return
    }
    call.butler?.unread?.(cut.ask)
    call.consent?.unread(cut.ask)
  }

  /**
   * The card of the permission is in front of the person. A call of the daemon: its window is open and asking for the state. A call the app
   * makes syncs all the time, whatever the window shows, so there the window must be showing the session that asks.
   */
  const inView = (call: Running, ask?: string): boolean => {
    if (call.headless || deps.now() - call.lastSeen >= WINDOW_VISIBLE_MS) return false
    return !call.remote || (ask !== undefined && call.remote.view() !== "" && call.remote.view() === call.asked.get(ask))
  }

  async function hangUp(call: Running): Promise<void> {
    call.stopped = true
    // The window draws what `call.state` says: without this it kept showing the last live phase after hanging up.
    call.snapshot = { ...(call.snapshot ?? { muted: false, elapsedMs: 0, heard: "", said: "", model: "" }), phase: "ended" }
    await call.port.post("stop", {}, false)
  }

  async function pump(call: Running): Promise<void> {
    while (!call.stopped) {
      if (call.headless ? deps.now() - call.startedAt > HEADLESS_MAX_MS : deps.now() - call.lastSeen > WINDOW_GONE_MS) {
        await call.port.post("stop", {}, false)
        call.stopped = true
        break
      }
      const reply = await call.port.post<{ snapshot: CallSnapshot | null; delegations: Array<Handed & { id: string }>; askCuts?: Array<{ essential: boolean; ask?: string }> }>("state", {}, false)
      // Hung up while this read was on its way: the ended state stands.
      if (call.stopped) break
      if (!reply) {
        call.snapshot = { phase: "ended", muted: false, elapsedMs: 0, heard: "", said: "", model: "", error: "The voice call lost the apex daemon.", errorCode: "daemon" }
        call.stopped = true
        break
      }
      call.snapshot = reply.snapshot
      for (const cut of reply.askCuts ?? []) cutQuestion(call, cut)
      for (const d of reply.delegations) void delegate(call, d.id, d)
      if (!reply.snapshot || reply.snapshot.phase === "ended") {
        call.stopped = true
        break
      }
      await deps.sleep(PUMP_MS)
    }
    if (call.plans === 0) call.butler?.close()
    // Nobody syncs any more: what a plan still asks of another server gets no answer at once, instead of a wait.
    call.remote?.close()
    deps.callTool?.(false)
    if (store.running === call && call.snapshot?.phase === "ended") {
      // Keep the ended state readable until the window has seen it, then forget the call. A window of OpenCode behind a call page may be a hidden
      // tab, whose browser lets it ask only once a minute, and it must still learn why the call ended: whoever read it before does not count.
      const seenBy = deps.now() + (call.web ? 120_000 : 5000)
      while (store.running === call && (call.web || !call.seenEnded) && deps.now() < seenBy) await deps.sleep(250)
      if (store.running === call) store.running = undefined
    }
  }

  return {
    "call.status": async (_input: EmptyInput) => {
      if (!enabled()) return { enabled: false, available: false }
      const cfg = deps.config()!
      const mode = modeOf(cfg.call.mode)
      const resolved = deps.resolve(cfg.call.model)
      // What the window needs to decide how to call: whether the app makes the call, whether it asks first, and whether it greets.
      const window = { desktop: cfg.call.desktop?.enabled !== false, confirm: cfg.call.confirm === true, greeting: cfg.call.greeting !== false, ...(cfg.call.crossServer !== undefined ? { crossServer: cfg.call.crossServer } : {}), ...(cfg.call.web?.enabled === true ? { web: true } : {}), apex: APEX_VERSION, ...SELF }
      if (!resolved.ok) return { enabled: true, available: false, mode, ...window, code: resolved.code, error: resolved.error }
      return { enabled: true, available: true, mode, ...window, ...publicTarget(resolved.target) }
    },

    /**
     * A call the Desktop app makes (2.4.42). Answers what the app's helper needs to open it: the call settings, the voice server's address with a
     * credential the policy allows, and the context (persona, terms). With `pump: false` only that (the helper decides by itself: mode direct, a session of a
     * server that has no apex); else this server's butler or session decider runs the call through `call.remote.sync`.
     */
    "call.remote.start": async (input: { sessionID?: string; directory?: string; lang?: string; mode?: string; sameMachine?: boolean; pump?: boolean; servers?: RemoteServer[]; originServer?: string; crossServer?: boolean } | undefined) => {
      if (!enabled()) return fail("off", "Voice calls are off.")
      const cfg = deps.config()!
      if (cfg.call.desktop?.enabled === false) return fail("desktop-off", "The app does not make calls here (voice.call.desktop.enabled is off).")
      const pump = input?.pump !== false
      // `starting`: two windows (or a window and the shortcut) at once, before either has a call in `running`.
      if (pump && (store.starting || (store.running && !store.running.stopped))) return fail("in-call", "A call is already running.")
      const resolved = deps.resolve(cfg.call.model)
      if (!resolved.ok) return fail(resolved.code, resolved.error)
      if (pump) store.starting = true
      try {
        const credential = await credentialFor(resolved.target, cfg.call.desktop?.credential ?? "temporary", input?.sameMachine === true, deps.fetch)
        if (!credential.ok) return fail(credential.code, credential.error)
        const lang = typeof input?.lang === "string" && input.lang !== "" ? input.lang : "en"
        const helper = { lang, config: await callConfigOf(cfg), target: credential.target, credential: credential.kind }
        if (!pump) return { ok: true, helper: { ...helper, context: { mode: "direct" } } }
        const sessionID = typeof input?.sessionID === "string" ? input.sessionID : ""
        const mode = modeOf(cfg.call.mode, input?.mode)
        if (sessionID === "" && mode !== "butler") return fail("no-session", "Open a session first.")
        const bridge = createRemoteBridge({ model: resolved.target.name })
        if (Array.isArray(input?.servers)) bridge.sync({ servers: input.servers })
        return await begin(sessionID, typeof input?.directory === "string" ? input.directory : "", lang, false, input?.mode, { bridge, helper, crossServer: input?.crossServer === true, ...(typeof input?.originServer === "string" && input.originServer !== "" ? { originServer: input.originServer } : {}) })
      } finally {
        if (pump) store.starting = false
      }
    },

    /** The app reports what its helper said and takes what the server has to tell the helper (core/voice-call-remote.ts). */
    "call.remote.sync": async (input: SyncInput | undefined) => {
      const call = store.running
      if (!call?.remote || (typeof input?.call === "string" && input.call !== call.id)) return { commands: [], relays: [], active: false }
      call.lastSeen = deps.now()
      const reply = call.remote.sync(input ?? {})
      if (call.remote.snapshot()?.phase === "ended") call.seenEnded = true
      return { ...reply, ...(call.butler?.about ? { about: scopeOf(call) } : {}) }
    },

    "call.start": async (input: { sessionID?: string; directory?: string; lang?: string; mode?: string; web?: boolean } | undefined) => {
      if (!enabled()) return fail("off", "Voice calls are off.")
      const sessionID = typeof input?.sessionID === "string" ? input.sessionID : ""
      if (sessionID === "") return fail("no-session", "Open a session first.")
      if (store.running && !store.running.stopped) return fail("in-call", "A call is already running.")
      const lang = typeof input?.lang === "string" && input.lang !== "" ? input.lang : "en"
      const directory = typeof input?.directory === "string" ? input.directory : ""
      if (input?.web !== true) return begin(sessionID, directory, lang, false, input?.mode)
      if (deps.config()?.call.web?.enabled !== true) return fail("web-off", "Calls in the browser are off (voice.call.web.enabled).")
      if (store.starting) return fail("in-call", "A call is starting.")
      store.starting = true
      try {
        return await begin(sessionID, directory, lang, true, input.mode, undefined, true)
      } finally {
        store.starting = false
      }
    },

    /** A window of the app says where it is looking (and answers a shortcut it was asked about, or says goodbye). */
    "call.route": async (input: RouteInput | undefined) => {
      book.hear(input ?? { window: "" })
      return { ok: true }
    },

    "call.toggle": async (input: { lang?: string } | undefined) => {
      if (!enabled()) return fail("off", "Voice calls are off.")
      // The app is open and answers: the call is its own (it knows what is on screen); the press goes to it, hang-up included.
      if (deps.announce && deps.config()?.call.desktop?.enabled !== false && (await book.ask((nonce, window) => deps.announce!("call.shortcut", { nonce, window })))) return { ok: true, action: "app" }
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
        if (!last && !(deps.butlerOn?.() ?? deps.butler !== undefined)) return fail("no-session", "There is no session to call from and the call has no butler (only voice.call.mode butler starts without one): open a session in OpenCode first.")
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
      // A call the app makes lives by its own window's syncs: another window that looks neither keeps it alive nor takes its end away from it.
      if (!call.remote) {
        call.lastSeen = deps.now()
        if (call.snapshot?.phase === "ended") call.seenEnded = true
      }
      return { active: !call.stopped, snapshot: call.snapshot, ...scopeOf(call) }
    },

    "call.mute": async (input: { muted?: boolean } | undefined) => {
      const reply = await (store.running?.port ?? deps.daemon).post<{ ok?: boolean }>("mute", { muted: input?.muted === true }, false)
      return { ok: reply?.ok === true }
    },

    /** "Keep the call", pressed under the question of a call nobody talks in (`snapshot.idle`). */
    "call.keep": async (_input: EmptyInput) => {
      const call = store.running
      if (!call || call.stopped) return { ok: false }
      return { ok: (await call.port.post<{ ok?: boolean }>("keep", {}, false))?.ok === true }
    },

    /**
     * The selector of the window during a call. The change waits for the turn that is being carried out, so it is not waited for here: the butler
     * says it aloud, and the next state carries it.
     */
    "call.scope": async (input: { call?: string; scope?: string; sessionID?: string; originServer?: string } | undefined) => {
      const call = store.running
      if (!call || call.stopped || (typeof input?.call === "string" && input.call !== call.id)) return fail("lost", "There is no such call.")
      const scope = input?.scope
      if (scope !== "session" && scope !== "global") return fail("failed", "scope is session or global.")
      if (!call.butler?.move) return fail("no-butler", "This call has no butler.")
      let sessionID = typeof input?.sessionID === "string" ? input.sessionID.slice(0, 200) : ""
      if (sessionID !== "" && typeof input?.originServer === "string" && input.originServer !== "") {
        // The butler refuses what it does not reach: without voice.call.crossServer that name leads nowhere.
        sessionID = compose(input.originServer, sessionID)
      }
      if (scope === "session" && sessionID === "" && homeOf(call).sessionID === "") return fail("no-session", "Open a session first.")
      void call.butler.move(scope, sessionID || undefined).then((line) => tell(call, "say", "", line ?? notMovedLine(call.lang))).catch(() => undefined)
      return { ok: true }
    },

    /** `call`: only that one. A window that lets go of its own call must not hang up the next one, or another window's. */
    "call.stop": async (input: { call?: string } | undefined) => {
      const call = store.running
      if (typeof input?.call === "string" && input.call !== call?.id) return { ok: true }
      if (call) await hangUp(call)
      else await deps.daemon.post("stop", {}, false)
      return { ok: true }
    },
  }
}

/**
 * The sessions a call of the app works in: those of this server, and `<alias>~<id>` of the app's other servers, asked through the app
 * (core/voice-call-federation.ts). Without `crossServer` (the app decides, gui/call-target-model.ts `mayCross`; this server can only say no) only this server's.
 */
export function appSessionPort(own: SessionPort, bridge: RemoteBridge, crossServer: () => boolean): SessionPort {
  const other = (sessionID: string): { json: ServerJson; path: string; id: string } | undefined => {
    const at = sessionID.indexOf("~")
    const server = at > 0 && crossServer() ? bridge.servers().find((s) => aliasOf(s.key) === sessionID.slice(0, at)) : undefined
    const id = sessionID.slice(at + 1)
    return server ? { json: bridge.relayJson(server.key)(""), path: `/api/session/${encodeURIComponent(id)}`, id } : undefined
  }
  const good = (reply: { status: number; body: unknown } | null): unknown => (reply && reply.status >= 200 && reply.status < 300 ? (reply.body ?? {}) : null)
  return {
    async prompt(sessionID, directory, text) {
      const to = other(sessionID)
      return to ? good(await to.json("POST", `${to.path}/prompt`, { text })) !== null : own.prompt(sessionID, directory, text)
    },
    async messages(sessionID, directory) {
      const to = other(sessionID)
      return to ? good(await to.json("GET", `${to.path}/message?limit=40`)) : own.messages(sessionID, directory)
    },
    async waiting(sessionID, directory) {
      const to = other(sessionID)
      if (!to) return (await own.waiting?.(sessionID, directory)) === true
      const list = (good(await to.json("GET", `${to.path}/permission`)) as { data?: unknown } | null)?.data
      return Array.isArray(list) && list.length > 0
    },
    async working(sessionID, directory) {
      const to = other(sessionID)
      return to ? ((await activeSessions(to.json))?.has(to.id) ?? null) : ((await own.working?.(sessionID, directory)) ?? null)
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

export const SHARED_KEY = Symbol.for("opencode-apex.voice-call")
const sharedStore = (): CallStore => ((globalThis as Record<symbol, unknown>)[SHARED_KEY] ??= {}) as CallStore

/** The session the person used last, from the live server (core/voice-call-butler.ts `lastActiveSession`). */
export async function liveLastSession(): Promise<{ sessionID: string; directory: string; title: string } | null> {
  const reply = await serverJson(helpersDirectory())("GET", "/api/session?parentID=null&archived=false&order=desc&limit=30")
  return reply && reply.status < 300 ? lastActiveSession(reply.body) : null
}

export interface LiveCallParts {
  readonly persona?: PersonaPort
  readonly vocab?: CallRpcDeps["vocab"]
  readonly redact?: (text: string) => string | undefined
  readonly callTool?: (active: boolean) => void
  readonly announce?: CallRpcDeps["announce"]
  /** `events.server.url` (global config only): the address of this OpenCode when it is set by hand. */
  readonly serverUrl?: () => string | undefined
}

const ROUTE_KEY = Symbol.for("opencode-apex.voice-call.routes")
const sharedRoutes = (): RouteBook => ((globalThis as Record<symbol, unknown>)[ROUTE_KEY] ??= createRouteBook()) as RouteBook

const CREATED_KEY = Symbol.for("opencode-apex.voice-call.created")
/** The one register and watcher of this process (OpenCode loads the plugin once per folder). The announcer is the latest instance's. */
function sharedCreated(announce: CallRpcDeps["announce"]): CreatedWatch {
  const cell = (globalThis as Record<symbol, unknown>)
  const held = (cell[CREATED_KEY] ??= { announce: undefined as CallRpcDeps["announce"], watch: undefined as CreatedWatch | undefined }) as { announce: CallRpcDeps["announce"]; watch?: CreatedWatch }
  held.announce = announce ?? held.announce
  if (!held.watch) {
    const home = (): string => helpersDirectory()
    held.watch = createCreatedWatch({
      file: join(daemonHome(), "call-created.json"),
      now: Date.now,
      server: () => resolveServerEndpoint({ directory: home() }).baseUrl ?? "",
      active: (directory) => activeSessions(serverJson(directory || home())),
      notify: async (entry) => {
        // A call that is running says it by itself; the windows always hear of it.
        const call = sharedStore().running
        if (call && !call.stopped) await call.port.post("say", { text: sessionDoneLine(entry.lang, entry.title) }, false)
        held.announce?.("call.session-done", { sessionID: entry.id, title: entry.title, directory: entry.directory, lang: entry.lang })
        return true
      },
    })
    // A register left by a run before a restart is looked at again at once.
    if (held.watch.entries().length > 0) held.watch.start()
  }
  return held.watch
}

export function callHandlers(config?: () => VoiceConfig | null | undefined, changed?: () => void, parts: LiveCallParts = {}): WbHandlers {
  const settings = config ?? (() => undefined)
  /** `voice.call.forcedOnScreen`: the permissions a guard rule forces to ask stay for the screen (the behaviour before 2.4.42). */
  const forcedOnScreen = (): boolean => settings()?.call.forcedOnScreen === true
  return createCallHandlers({
    config: settings,
    butler: (origin, lang, hooks) => {
      // The mode of the call was settled by `begin`: a window may pick another one than the setting.
      const own = liveButlerServer(() => settings()?.call.butler.model ?? (settings()?.call.butler.agent ? undefined : "tier:fast"), undefined, undefined, () => settings()?.call.butler.agent, forcedOnScreen)
      const remote = hooks.remote
      // The app says whether this butler may reach its other servers (it refuses the requests too); this server's own setting can only say no.
      const cross = (): boolean => hooks.crossServer === true && settings()?.call.crossServer !== false
      // A call the Desktop app makes: the butler also reaches the sessions of the app's other servers, and can hand the call to another butler.
      const base = remote
        ? federate(own, remote, { make: (json) => liveButlerServer(() => undefined, json, () => ({}), () => undefined, forcedOnScreen), crossServer: cross, helperFolder: helpersDirectory })
        : own
      const home = serverJson(helpersDirectory())
      const extra = createExtras({
        json: home,
        sessionJson: (id) => {
          const at = id.indexOf("~")
          const found = remote && at > 0 && cross() ? remote.servers().find((s) => aliasOf(s.key) === id.slice(0, at)) : undefined
          return found && remote ? { json: remote.relayJson(found.key)(""), id: id.slice(at + 1), foreign: true } : { json: home, id, foreign: false }
        },
        servers: () => remote?.servers() ?? [],
        ...(remote ? { handoff: (key: string) => remote.requestHandoff(key) } : {}),
      })
      return createButler(
        { server: { ...base, extra }, scope: hooks.scope, screen: hooks.screen, ...(settings()?.call.butler.actions ? { actions: settings()!.call.butler.actions } : {}), now: Date.now, sleep: (ms) => new Promise((done) => setTimeout(done, ms)), onFixes: hooks.onFixes, reading: () => settings()?.call.permissionReading ?? "brief", ...(parts.redact ? { redact: parts.redact } : {}) },
        origin,
        lang,
      )
    },
    consent: (lang) => createConsent(liveButlerServer(() => undefined, undefined, undefined, undefined, forcedOnScreen), lang, { reading: () => settings()?.call.permissionReading ?? "brief", ...(parts.redact ? { redact: parts.redact } : {}) }),
    butlerOn: () => modeOf(settings()?.call.mode) === "butler",
    lastSession: liveLastSession,
    ...(changed ? { changed } : {}),
    ...parts,
    log: (line) => void process.stderr.write(`${line}\n`),
    daemon: callDaemonPort({ version: APEX_VERSION }),
    session: liveSessionPort(),
    server: (directory) => serverTarget(resolveServerEndpoint({ directory, configUrl: parts.serverUrl?.() })),
    shared: sharedStore(),
    route: sharedRoutes(),
    created: (() => {
      const watch = sharedCreated(parts.announce)
      return { record: (work, lang) => watch.record({ id: work.sessionID, title: work.title, directory: work.directory, server: resolveServerEndpoint({ directory: helpersDirectory() }).baseUrl ?? "", lang }), forget: (id) => watch.forget(id) }
    })(),
    resolve: (ref) => resolveCallTarget(ref),
    now: Date.now,
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  })
}

/** The call running in this process, if any (the tool of the session mode asks). */
export const runningCall = (): Running | undefined => sharedStore().running

/** A word the session says was mangled: the running call learns the pair. */
export async function learnFix(said: string, meant: string): Promise<boolean> {
  const call = runningCall()
  if (!call || call.stopped) return false
  const reply = await call.port.post<{ ok?: boolean }>("vocab", { fixes: [{ said, meant }] }, false)
  return reply?.ok === true
}
