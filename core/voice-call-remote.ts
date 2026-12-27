/**
 * The server's end of a call the Desktop app makes (2.4.42). The audio, the microphone and the socket to the voice server are on the person's
 * computer (daemon/call-helper.ts); this is what stays on the server: the butler or the session decider, which core/wb-voice-call-rpc.ts runs as
 * ever. It talks to the call through a `CallDaemonPort`, and this port is not the daemon but a queue the app empties and fills:
 *
 *   app → server  `call.remote.sync { state, answers, servers }`: what the helper reported (state, requests of the voice), the answers to
 *                 requests the server asked the app to make, and which other servers the app holds.
 *   server → app  the reply of that call: commands for the helper (result, say, bye, stop…) and requests for the app to make on another
 *                 server (`relays`), which is how the butler reaches sessions of servers it has no connection to. The app only makes
 *                 requests that gui/call-relay-policy.ts allows.
 *
 * Nothing here opens a socket, a file or a process. If the app stops syncing, core/wb-voice-call-rpc.ts hangs the call up after WINDOW_GONE_MS.
 */

import type { AskCut, Delegation } from "../daemon/call.js"
import { withMeta, type HelperCommand } from "./voice/helper-protocol.js"
import type { CallSnapshot } from "./voice/call.js"
import type { CallAction, CallDaemonPort } from "./voice-call-client.js"
import type { ServerJson } from "./ui-server.js"

/** One line, short, with nothing that looks like a line of apex's own (`[person] …`): for text that another server wrote and the butler reads. */
export const plainLine = (value: string, max = 200): string => {
  const flat = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\[/g, "(").replace(/\]/g, ")").replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

export interface RemoteServer {
  /** The app's key for it (`local`, or its address). */
  readonly key: string
  readonly name: string
}

export interface RelayRequest {
  readonly id: string
  readonly server: string
  readonly method: "GET" | "POST" | "PATCH" | "DELETE"
  readonly path: string
  readonly body?: unknown
  readonly directory: string
}

export interface SyncInput {
  readonly state?: { readonly snapshot: CallSnapshot | null; readonly delegations?: readonly Delegation[]; readonly askCuts?: readonly AskCut[] }
  readonly answers?: ReadonlyArray<{ readonly id: string; readonly status: number; readonly json?: unknown }>
  readonly servers?: readonly RemoteServer[]
  /** The call this is about (`call` of `call.remote.start`): a sync of another call is told that it is over. */
  readonly call?: string
  /** Grows by one with each new sync. A sync whose reply was lost is sent again as it was, with its number, and gets the same reply: nothing is applied or lost twice. */
  readonly seq?: number
  /** The session of this server the window shows now, or "". */
  readonly view?: string
  /** The app's key of the server of `view` when it is another one: then `view` is a session of that server. */
  readonly viewServer?: string
}

export interface SyncReply {
  readonly commands: HelperCommand[]
  readonly relays: RelayRequest[]
  readonly active: boolean
  /** The butler asked to pass the call to the butler of another server (the app's key): said once, the app starts that call when this one ends. */
  readonly handoff?: { readonly server: string }
}

export interface RemoteBridge {
  readonly port: CallDaemonPort
  sync(input: SyncInput): SyncReply
  servers(): readonly RemoteServer[]
  /** A `ServerJson` factory for a server of the app: its requests wait for the app. */
  relayJson(server: string): (directory: string) => ServerJson
  /** The session of this server that the app's window shows, or "": it did not say, or it shows something else. */
  view(): string
  /** The session the window shows, on whatever server: `server` is "" for this one, else the app's key. */
  screen(): { readonly server: string; readonly sessionID: string }
  /** The last snapshot the helper sent. */
  snapshot(): CallSnapshot | null
  /** The butler asked to pass the call to the butler of `server`. */
  requestHandoff(server: string): void
  /** The call is over: pending relays answer null. */
  close(): void
}

const RELAY_MS = 12_000
const MAX_COMMANDS = 200
const MAX_RELAYS = 32
const connecting = (name: string): CallSnapshot => ({ phase: "connecting", muted: false, elapsedMs: 0, heard: "", said: "", model: name })

const isObj = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)

/** The command a daemon action stands for. Null: the action has no meaning for the helper (`start`, `state`). */
export function commandOf(action: CallAction, body: Record<string, unknown>): HelperCommand | null {
  const text = (max: number): string => (typeof body.text === "string" ? body.text.slice(0, max) : "")
  const id = typeof body.id === "string" ? body.id : ""
  switch (action) {
    case "stop":
      return { op: "stop" }
    case "mute":
      return { op: "mute", muted: body.muted === true }
    case "result":
    case "toolresult":
      return id === "" ? null : { op: action, id, text: text(4000), ...(action === "result" ? withMeta(body) : {}) }
    case "progress":
      return id === "" ? null : { op: "progress", id, text: text(300) }
    case "say":
      return { op: "say", text: text(4000), ...withMeta(body) }
    case "bye":
      return { op: "bye", text: text(4000) }
    case "vocab": {
      const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string").slice(0, 32) : [])
      const fixes = (Array.isArray(body.fixes) ? body.fixes : []).slice(0, 16).flatMap((f: unknown) => (isObj(f) && typeof f.said === "string" && typeof f.meant === "string" ? [{ said: f.said, meant: f.meant }] : []))
      return { op: "vocab", terms: list(body.terms), fixes }
    }
    default:
      return null
  }
}

export function createRemoteBridge(options: { model?: string; now?: () => number } = {}): RemoteBridge {
  const outbox: HelperCommand[] = []
  const relays: RelayRequest[] = []
  const waiting = new Map<string, (reply: { status: number; body: unknown } | null) => void>()
  let latest: CallSnapshot | null = null
  let delegations: Delegation[] = []
  let cuts: AskCut[] = []
  let known: readonly RemoteServer[] = []
  let closed = false
  let seq = 0
  let handoff: string | undefined
  let view = ""
  let viewServer = ""
  let lastSeq = 0
  let lastReply: SyncReply | undefined
  const active = (): boolean => !closed && latest?.phase !== "ended"

  const port: CallDaemonPort = {
    async post<T>(action: CallAction, body: Record<string, unknown>): Promise<T | null> {
      if (action === "state") {
        const reply = { snapshot: latest ?? connecting(options.model ?? ""), delegations, ...(cuts.length > 0 ? { askCuts: cuts } : {}) }
        delegations = []
        cuts = []
        return reply as T
      }
      const command = commandOf(action, body)
      if (command && !closed) {
        outbox.push(command)
        if (outbox.length > MAX_COMMANDS) outbox.splice(0, outbox.length - MAX_COMMANDS)
      }
      return { ok: command !== null } as T
    },
  }

  return {
    port,
    servers: () => known,
    snapshot: () => latest,
    view: () => (viewServer === "" ? view : ""),
    screen: () => ({ server: viewServer, sessionID: view }),
    sync(input) {
      if (typeof input.seq === "number") {
        // The reply was lost on the way: the same one again.
        if (input.seq === lastSeq && lastReply) return { ...lastReply, active: active() }
        // An old request that arrives late: what it carried came in a newer copy.
        if (input.seq < lastSeq) return { commands: [], relays: [], active: active() }
        lastSeq = input.seq
      }
      if (typeof input.view === "string") {
        view = input.view.slice(0, 200)
        viewServer = typeof input.viewServer === "string" ? input.viewServer.slice(0, 300) : ""
      }
      if (input.servers) known = input.servers.filter((s) => typeof s.key === "string" && s.key !== "").slice(0, 16).map((s) => ({ key: s.key.slice(0, 300), name: plainLine(String(s.name ?? s.key), 80) }))
      if (input.state) {
        latest = input.state.snapshot
        delegations.push(...(input.state.delegations ?? []))
        cuts.push(...(input.state.askCuts ?? []))
      }
      for (const answer of input.answers ?? []) {
        waiting.get(answer.id)?.({ status: answer.status, body: answer.json })
        waiting.delete(answer.id)
      }
      const asked = handoff
      handoff = undefined
      const reply: SyncReply = { commands: outbox.splice(0), relays: relays.splice(0), active: active(), ...(asked !== undefined ? { handoff: { server: asked } } : {}) }
      if (typeof input.seq === "number") lastReply = reply
      return reply
    },
    relayJson(server) {
      return (directory) => (method, path, body) =>
        new Promise((done) => {
          if (closed || relays.length >= MAX_RELAYS) return done(null)
          const id = `q${++seq}`
          const timer = setTimeout(() => {
            waiting.delete(id)
            done(null)
          }, RELAY_MS)
          waiting.set(id, (reply) => {
            clearTimeout(timer)
            done(reply)
          })
          relays.push({ id, server, method, path, directory, ...(body !== undefined ? { body } : {}) })
        })
    },
    requestHandoff(server) {
      handoff = server
    },
    close() {
      closed = true
      for (const done of waiting.values()) done(null)
      waiting.clear()
      relays.length = 0
    },
  }
}
