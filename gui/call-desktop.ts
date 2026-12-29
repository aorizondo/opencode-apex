/**
 * A voice call made by the Desktop app (2.4.42; docs/WORKBENCH.md#voice-call): the part that is not drawing. It starts the helper on the person's
 * computer (`Process.Spawn`; it holds the microphone, the speakers and the socket to the voice server, and dies with the window), asks a server for
 * what the helper needs, and relays: what the helper hears goes to the server whose butler (or, in mode direct, session decider) decides, what that answers goes back.
 *
 *   window ──stdin──▶ helper   start (with the credential: stdin only), result, say, bye, mute, stop…
 *   window ◀─stdout── helper   started, state (snapshot, requests of the voice), request (its own decider's session calls, mode direct), ended
 *   window ◀─RPC────▶ server   call.remote.start, then call.remote.sync every 300 ms: state up, commands and relays down
 *
 * No `@opencode/ui` and no host types here: the host is the small `DesktopHost` below, so a test runs all of it with a fake helper or the real
 * one. The window half has no `TextDecoder` and no `Intl`; text in, text out.
 */

import { HELPER_PROGRAMS, lineSplitter, parseEvent, type HelperEvent, type HelperSnapshot } from "./call-helper-link"
import { helperAllowed, relayAllowed, relayBody, voiceUrlAllowed } from "./call-relay-policy"
import { speakable, type Destination } from "./call-target-model"
import { aboutOf, type CallAbout } from "./call-model"

type Obj = Record<string, unknown>
const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value)

export interface ProcExit {
  code?: number
  error?: string
  timedOut: boolean
  killed: boolean
}

/** The part of `ProcessHandle` this uses. */
export interface ProcLike {
  /** `close`: its stdin ends after this, which hangs the call up. */
  Write(text: string, close?: boolean): boolean
  Kill(): void
  Running(): boolean
  readonly Output: { Connect(callback: (stream: string, text: string) => void): unknown }
  readonly Exited: { Connect(callback: (exit: ProcExit) => void): unknown }
}

export interface SpawnSpec {
  program: string
  args: string[]
  stdin: string
  keepStdin: boolean
  encoding: "utf8"
}

export interface Reply {
  ok: boolean
  status?: number
  json?: unknown
}

/** What the call needs from the app: all of it is `ctx.GetService(...)` in gui/call.ts. */
export interface DesktopHost {
  spawn(spec: SpawnSpec): ProcLike
  /** An RPC of apex on that server. Undefined: nothing answered (no apex, or the server is gone). */
  rpc(server: string, method: string, input: unknown, timeoutSeconds?: number): Promise<Reply | undefined>
  /** A request to a server of the app. */
  request(server: string, method: "GET" | "POST", path: string, body: unknown, directory: string): Promise<Reply | undefined>
  /** Writes the helper to the plugin's data folder and says where. Null: it could not. */
  helperFile(): Promise<string | null>
  /** A secret of the OS keyring (`Secrets`), or null. */
  secret(key: string): Promise<string | null>
  /** The servers the app lists now (ready or not). */
  servers(): Array<{ key: string; name: string; ready: boolean }>
  sameMachine(server: string): boolean
  /** The session this window shows now, with its server; null: something else. */
  viewing?(): { server: string; sessionId: string } | null
  now(): number
  sleep(ms: number): Promise<void>
  /** The interface language (greeting and errors of the helper are in it). */
  locale(): string
  log?(line: string): void
}

export interface StartInput {
  readonly dest: Destination
  readonly lang: string
  readonly greeting?: string
  /** The butler of `dest.host` may reach the sessions of the other servers. Off: every request for one is refused here. */
  readonly crossServer: boolean
}

export type StartResult = { ok: true } | { ok: false; code: string; error: string }

export interface DesktopHooks {
  /** The picture changed (snapshot, ended). */
  changed(): void
  /** The butler asked to pass the call to the butler of another server (`handoff`): called after this call has ended. */
  handoff(server: string): void
}

export const SYNC_MS = 300
/** The helper has this long to say it connected. */
const STARTED_MS = 20_000
/** Syncs lost for this long end the call: the server is gone. */
const LOST_MS = 15_000
const HELPER_TRY_MS = 1500
/** A helper told to hang up has this long to close the microphone and undo the echo cancellation by itself; then it is killed. */
const CLOSE_MS = 2500
/** An agent may be switched on another server only if the person named it this recently. */
const WORDS_MS = 120_000

export interface DesktopCall {
  start(input: StartInput): Promise<StartResult>
  stop(): void
  mute(muted: boolean): void
  active(): boolean
  /** The latest snapshot, or null. */
  snapshot(): HelperSnapshot | null
  /** Where the call is made (server key of the host) and what it is, once started. */
  destination(): Destination | null
  /** What the butler looks after now; null: no butler. */
  about(): CallAbout | null
  /** The selector during the call. `session`: the one on the screen, or the call's own when it shows none. False: the server did not take it. */
  scope(to: "session" | "global"): Promise<boolean>
}

/** Hung up before it started: nothing to tell the person. */
const CANCELLED = { ok: false, code: "cancelled", error: "" } as const

export function createDesktopCall(host: DesktopHost, hooks: DesktopHooks): DesktopCall {
  let proc: ProcLike | undefined
  let dest: Destination | null = null
  let snap: HelperSnapshot | null = null
  let running = false
  /** Grows with each call: what an earlier one left on its way (a timer, an answer) must not touch the next. */
  let generation = 0
  /** The server's name for this call. */
  let callID = ""
  let hostKey = ""
  let ended = false
  let handoff: string | undefined
  /** The person hung up: a handoff that arrives now is not followed. */
  let hungUp = false
  let crossServer = false
  let sessionID = ""
  let directory = ""
  let decider: "server" | "helper" = "server"
  let about: CallAbout | null = null
  /** Reported by the helper, not yet sent to the server. */
  let pending: { snapshot: HelperSnapshot | null; delegations: Obj[]; askCuts: Obj[] } | undefined
  let answers: Array<{ id: string; status: number; json?: unknown }> = []
  let wake: (() => void) | undefined
  /** Whether the helper connected: the first of started, failed or ended. */
  let outcomeEvent: HelperEvent | undefined
  /** The helper was just started: a `failed` of code `runtime` is for `launch` to read (it tries the next runtime), not an end. */
  let launching = false

  /** What the person said on this call, in their own words, with when. */
  let words: Array<{ at: number; text: string }> = []
  /** Folders each other server said its sessions are in: the only ones a relay may name. */
  const folders = new Map<string, Set<string>>()
  /** The other servers are named to a server by a token, never by their address. Stable while the window lives. */
  const tokens = new Map<string, string>()
  const tokenOf = (key: string): string => {
    let token = tokens.get(key)
    if (!token) tokens.set(key, (token = `srv${tokens.size + 1}`))
    return token
  }
  const keyOf = (token: string): string | undefined => [...tokens].find(([, t]) => t === token)?.[0]
  const others = (): Array<{ key: string; name: string }> => host.servers().filter((s) => s.ready && s.key !== hostKey).map((s) => ({ key: tokenOf(s.key), name: speakable(s.name) }))
  /** The session on the screen, with a token for its server when it is not the one of the butler (and that butler may know of it). */
  const view = (): { view: string; viewServer?: string } => {
    const at = host.viewing?.()
    if (!at || at.sessionId === "") return { view: "" }
    if (at.server === hostKey) return { view: at.sessionId }
    return crossServer && host.servers().some((s) => s.ready && s.key === at.server) ? { view: at.sessionId, viewServer: tokenOf(at.server) } : { view: "" }
  }
  const tellStop = (): void => {
    if (decider === "server" && hostKey !== "" && callID !== "") void host.rpc(hostKey, "call.stop", { call: callID }, 5)
  }
  /** Hangs up a helper: asked first, killed if it does not go. */
  function release(child: ProcLike | undefined): void {
    if (!child) return
    try {
      if (!child.Running()) return
      child.Write(`${JSON.stringify({ op: "stop" })}\n`, true)
    } catch {
      // already gone
    }
    void host.sleep(CLOSE_MS).then(() => {
      try {
        if (child.Running()) child.Kill()
      } catch {
        // already gone
      }
    })
  }

  const send = (command: Obj): boolean => (proc?.Running() ? proc.Write(`${JSON.stringify(command)}\n`) : false)

  function finish(error?: { code: string; error: string }): void {
    if (ended) return
    ended = true
    running = false
    if (error) snap = { ...(snap ?? { muted: false, elapsedMs: 0, heard: "", said: "", model: "" }), phase: "ended", error: error.error, errorCode: error.code }
    else if (snap && snap.phase !== "ended") snap = { ...snap, phase: "ended" }
    else if (!snap) snap = { phase: "ended", muted: false, elapsedMs: 0, heard: "", said: "", model: "" }
    release(proc)
    tellStop()
    wake?.()
    hooks.changed()
    const server = handoff
    handoff = undefined
    if (server !== undefined) hooks.handoff(server)
  }

  /** The helper's events. */
  function onEvent(event: HelperEvent): void {
    // What it says while it closes changes nothing: the end, and why, is already on the screen.
    if (ended) return
    if (outcomeEvent === undefined && (event.ev === "started" || event.ev === "failed" || event.ev === "ended")) outcomeEvent = event
    switch (event.ev) {
      case "state": {
        if (event.snapshot) snap = event.snapshot
        for (const d of event.delegations) if (d.heard === true && typeof d.request === "string") words = [...words.slice(-9), { at: host.now(), text: d.request }]
        const before = pending
        pending = { snapshot: event.snapshot, delegations: [...(before?.delegations ?? []), ...event.delegations], askCuts: [...(before?.askCuts ?? []), ...(event.askCuts ?? [])] }
        hooks.changed()
        wake?.()
        if (event.snapshot?.phase === "ended") finish(event.snapshot.error ? { code: event.snapshot.errorCode ?? "failed", error: event.snapshot.error } : undefined)
        break
      }
      case "request":
        void answerRequest(event)
        break
      case "failed":
        if (launching && event.code === "runtime") break
        finish({ code: event.code, error: event.error })
        break
      case "ended":
        finish()
        break
      case "started":
        break
    }
  }

  /** The helper's own decider asks for a request on its session's server (mode direct, no apex there). */
  async function answerRequest(event: Extract<HelperEvent, { ev: "request" }>): Promise<void> {
    const origin = dest?.origin
    if (!origin || !helperAllowed(event.method, event.path, sessionID)) {
      send({ op: "response", id: event.id, status: 403 })
      return
    }
    const reply = await host.request(origin.server, event.method, event.path, event.method === "POST" ? relayBody(event.path, event.body, "") : undefined, directory).catch(() => undefined)
    send({ op: "response", id: event.id, status: reply?.status ?? 0, ...(reply?.json !== undefined ? { json: reply.json } : {}) })
  }

  /** A request the server's butler wants made on another server. Only what core allows, and only to a server of this app that answers. */
  async function relay(request: Obj): Promise<void> {
    const id = typeof request.id === "string" ? request.id : ""
    if (id === "") return
    const mine = generation
    const answer = (status: number, json?: unknown): void => {
      if (mine === generation) answers.push({ id, status, ...(json !== undefined ? { json } : {}) })
    }
    const server = (typeof request.server === "string" ? keyOf(request.server) : undefined) ?? ""
    const method = typeof request.method === "string" ? request.method : ""
    const path = typeof request.path === "string" ? request.path : ""
    const known = host.servers().find((s) => s.key === server && s.ready)
    if (!crossServer || !known || server === hostKey || (method !== "GET" && method !== "POST") || !relayAllowed(method, path)) return answer(403)
    // A server on another machine also names the voice server, which writes down what the person said: its word is not enough to change an agent elsewhere.
    const said = host.sameMachine(hostKey) ? words.filter((w) => host.now() - w.at < WORDS_MS).map((w) => w.text).join(" . ") : ""
    const body = method === "POST" ? relayBody(path, request.body, said) : undefined
    const folder = typeof request.directory === "string" ? request.directory : ""
    // OpenCode loads a project's own configuration from the folder it is asked about: only one its own server named.
    if (body === null || (folder !== "" && !folders.get(server)?.has(folder))) return answer(403)
    const reply = await host.request(server, method, path, body, folder).catch(() => undefined)
    learnFolders(server, path, reply?.json)
    answer(reply?.status ?? 0, reply?.json)
    wake?.()
  }

  /** The folders of the sessions in an answer about sessions (`/api/session`, `/api/session/<id>`). */
  function learnFolders(server: string, path: string, json: unknown): void {
    if (!/^\/api\/session(\/[^/?]+)?(\?|$)/.test(path) || !isObj(json)) return
    const known = folders.get(server) ?? new Set<string>()
    for (const s of Array.isArray(json.data) ? json.data : [json.data]) if (isObj(s) && isObj(s.location) && typeof s.location.directory === "string" && known.size < 500) known.add(s.location.directory)
    folders.set(server, known)
  }

  async function syncLoop(mine: number): Promise<void> {
    let lostSince = 0
    let seq = 0
    // One that got no reply is sent again exactly as it was, with its number: the server applies it once and gives the same reply.
    let unanswered: Obj | undefined
    while (running && mine === generation) {
      if (!unanswered) {
        const state = pending
        pending = undefined
        const ready = answers
        answers = []
        unanswered = {
          call: callID,
          seq: ++seq,
          ...view(),
          ...(state ? { state: { snapshot: state.snapshot, delegations: state.delegations, ...(state.askCuts.length > 0 ? { askCuts: state.askCuts } : {}) } } : {}),
          ...(ready.length > 0 ? { answers: ready } : {}),
          servers: others(),
        }
      }
      const reply = await host.rpc(hostKey, "call.remote.sync", unanswered, 8)
      if (!running || mine !== generation) break
      const out = reply?.ok && isObj(reply.json) ? (isObj(reply.json.output) ? reply.json.output : isObj(reply.json.data) && isObj(reply.json.data.output) ? reply.json.data.output : reply.json) : undefined
      if (!out) {
        lostSince ||= host.now()
        if (host.now() - lostSince > LOST_MS) {
          finish({ code: "lost-server", error: "The server stopped answering." })
          break
        }
      } else {
        lostSince = 0
        unanswered = undefined
        const now = aboutOf(out.about)
        if (now && (now.scope !== about?.scope || now.sessionID !== about.sessionID)) {
          about = now
          hooks.changed()
        }
        if (Array.isArray(out.commands)) for (const command of out.commands) if (isObj(command)) send(command)
        if (Array.isArray(out.relays)) for (const request of out.relays) if (isObj(request)) void relay(request)
        if (isObj(out.handoff) && typeof out.handoff.server === "string" && !hungUp) handoff = keyOf(out.handoff.server)
        // The call is over there: hung up from another window (the helper was just sent `stop`), or the server started again and knows of none.
        if (out.active === false) {
          const told = Array.isArray(out.commands) && out.commands.some((c) => isObj(c) && c.op === "stop")
          finish(told || snap?.phase === "ended" ? undefined : { code: "lost-server", error: "The server ended the call." })
          break
        }
      }
      await Promise.race([host.sleep(SYNC_MS), new Promise<void>((done) => (wake = done))])
      wake = undefined
    }
  }

  async function launch(line: string, over: () => boolean): Promise<{ ok: true } | { ok: false; code: string; error: string }> {
    const file = await host.helperFile()
    if (over()) return CANCELLED
    if (!file) return { ok: false, code: "helper", error: "The call helper could not be written." }
    for (const { program, flags } of HELPER_PROGRAMS) {
      const split = lineSplitter()
      let exit: ProcExit | undefined
      let heard = false
      outcomeEvent = undefined
      launching = true
      const child = host.spawn({ program, args: [...flags, file], stdin: line, keepStdin: true, encoding: "utf8" })
      proc = child
      child.Output.Connect((stream, text) => {
        if (stream !== "stdout") return
        for (const raw of split.push(text)) {
          const event = parseEvent(raw)
          if (!event) continue
          heard = true
          if (proc === child) onEvent(event)
        }
      })
      child.Exited.Connect((e) => {
        exit = e
        if (proc === child && running && !ended && !launching) finish(heard ? undefined : { code: "helper", error: "The call helper stopped." })
      })
      // A program that does not exist exits at once with an error: the next runtime is tried.
      const began = host.now()
      while (!exit && outcomeEvent === undefined && !over() && host.now() - began < HELPER_TRY_MS) await host.sleep(50)
      if (over() && outcomeEvent === undefined) {
        // Hung up meanwhile: this one must not stay with the microphone open.
        release(child)
        return CANCELLED
      }
      launching = false
      // It ended before saying anything (it does not exist, or it crashed at once): the next one.
      if (exit && outcomeEvent === undefined) {
        proc = undefined
        continue
      }
      // A runtime that cannot hold the socket: the next one.
      const first = outcomeEvent as HelperEvent | undefined
      if (first?.ev === "failed" && first.code === "runtime") {
        try {
          child.Kill()
        } catch {
          // gone
        }
        proc = undefined
        outcomeEvent = undefined
        continue
      }
      return { ok: true }
    }
    launching = false
    return { ok: false, code: "helper", error: "Neither node nor bun could start the call helper on this computer." }
  }

  return {
    async start(input) {
      if (running) return { ok: false, code: "in-call", error: "A call is already running." }
      const mine = ++generation
      const over = (): boolean => ended || mine !== generation
      dest = input.dest
      proc = undefined
      hungUp = false
      callID = ""
      words = []
      ended = false
      snap = null
      handoff = undefined
      pending = undefined
      outcomeEvent = undefined
      answers = []
      launching = false
      crossServer = input.crossServer
      hostKey = input.dest.host
      decider = input.dest.decider
      sessionID = input.dest.origin?.sessionId ?? ""
      about = input.dest.mode === "direct" ? null : { scope: input.dest.mode === "session" ? "session" : "global", sessionID }
      directory = input.dest.origin?.directory ?? ""
      running = true
      hooks.changed()
      const origin = input.dest.origin
      // Decider `server`: the server of the butler or session runs the call. Decider `helper`: the settings come from this host, no pump.
      const started = await host.rpc(hostKey, "call.remote.start", {
        lang: input.lang,
        mode: input.dest.mode,
        sameMachine: host.sameMachine(hostKey),
        pump: decider === "server",
        ...(decider === "server" && origin ? { sessionID: origin.sessionId, directory: origin.directory, ...(origin.server !== hostKey ? { originServer: tokenOf(origin.server) } : {}) } : {}),
        servers: others(),
        crossServer,
      }, 30)
      const out = started?.ok && isObj(started.json) ? (isObj(started.json.output) ? started.json.output : isObj(started.json.data) && isObj(started.json.data.output) ? started.json.data.output : started.json) : undefined
      if (over()) {
        // Hung up while the server was starting it: that call is let go there, and no helper is started here.
        if (out && typeof out.call === "string" && input.dest.decider === "server") void host.rpc(input.dest.host, "call.stop", { call: out.call }, 5)
        return CANCELLED
      }
      if (!out) {
        running = false
        return { ok: false, code: "daemon", error: "The server did not answer." }
      }
      if (out.ok !== true || !isObj(out.helper)) {
        running = false
        return { ok: false, code: typeof out.code === "string" ? out.code : "failed", error: typeof out.error === "string" ? out.error : "The call could not start." }
      }
      if (typeof out.call === "string") callID = out.call
      const info = out.helper
      const same = host.sameMachine(hostKey)
      let target = isObj(info.target) ? { ...info.target } : undefined
      if (!target) {
        running = false
        tellStop()
        return { ok: false, code: "failed", error: "The server gave no voice server." }
      }
      if (!voiceUrlAllowed(target.url, same)) {
        running = false
        tellStop()
        return { ok: false, code: "unreachable", error: "The voice server of that server cannot be reached from this computer." }
      }
      // The keyring is the backup for a voice server the person has on this computer. Never for another machine's: it would choose where the secret goes.
      if (same && info.credential === "none" && target.authorization === undefined) {
        const secret = await host.secret("call.authorization").catch(() => null)
        if (over()) return CANCELLED
        if (secret) target = { ...target, authorization: /^\S+\s+\S+/.test(secret) ? secret : `Bearer ${secret}` }
      }
      // The microphone's name (`voice.call.source`) is one of the server's machine: here it is the person's own choice in their system.
      const config = isObj(info.config) && !same ? Object.fromEntries(Object.entries(info.config).filter(([key]) => key !== "source")) : info.config
      const line = `${JSON.stringify({ op: "start", lang: input.lang, config, target, context: info.context, ...(input.greeting ? { greeting: input.greeting } : {}), decider: decider === "server" ? "remote" : "session", ...(decider === "helper" && origin ? { session: { sessionID: origin.sessionId, directory: origin.directory } } : {}) })}\n`
      const launched = await launch(line, over)
      if (!launched.ok) {
        if (over()) return CANCELLED
        running = false
        tellStop()
        return launched
      }
      // Wait for the helper to say it connected, or why not.
      const waitUntil = host.now() + STARTED_MS
      while (outcomeEvent === undefined && host.now() < waitUntil && !over()) await host.sleep(50)
      if (outcomeEvent === undefined && over()) return CANCELLED
      const outcome = (outcomeEvent ?? "timeout") as HelperEvent | "timeout"
      if (outcome === "timeout" || outcome.ev !== "started") {
        const failure = outcome === "timeout" ? { code: "connect", error: "The call helper did not connect." } : outcome.ev === "failed" ? { code: outcome.code, error: outcome.error } : { code: "failed", error: "The call helper ended." }
        finish(failure)
        return { ok: false, ...failure }
      }
      if (decider === "server") void syncLoop(mine)
      return { ok: true }
    },
    stop() {
      if (!running) return
      // The person hangs up: the call goes nowhere else.
      hungUp = true
      handoff = undefined
      // Nothing has started yet: `start` sees it and lets go of what comes.
      if (!proc) return finish()
      const mine = generation
      send({ op: "stop" })
      tellStop()
      // The helper closes by itself and says so; if it does not, the call ends here and the process is killed.
      void host.sleep(CLOSE_MS).then(() => {
        if (running && mine === generation) finish()
      })
    },
    mute(muted) {
      send({ op: "mute", muted })
      if (snap) {
        snap = { ...snap, muted }
        hooks.changed()
      }
    },
    active: () => running,
    snapshot: () => snap,
    destination: () => dest,
    about: () => about,
    async scope(to) {
      if (!running || decider !== "server" || callID === "") return false
      const at = view()
      const reply = await host.rpc(hostKey, "call.scope", { call: callID, scope: to, ...(to === "session" && at.view !== "" ? { sessionID: at.view, ...(at.viewServer ? { originServer: at.viewServer } : {}) } : {}) }, 10)
      const out = reply?.ok && isObj(reply.json) ? (isObj(reply.json.output) ? reply.json.output : isObj(reply.json.data) && isObj(reply.json.data.output) ? reply.json.data.output : reply.json) : undefined
      return out?.ok === true
    },
  }
}
