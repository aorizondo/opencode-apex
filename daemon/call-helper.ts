/**
 * The call helper (2.4.42): runs on the person's computer, started by the Desktop app (`Process.Spawn`), and does what the daemon of a server did
 * for a call: opens the microphone and the speakers, holds the socket to the voice server and runs the call engine of daemon/call.ts. It
 * decides nothing: what the person asks goes to the app (events on stdout), which asks a server's butler or session and writes the answer back
 * (commands on stdin). Protocol: core/voice/helper-protocol.ts.
 *
 *   - It dies with the window: the host kills it, and when stdin ends it hangs the call up and exits.
 *   - The voice server's credential arrives on stdin, in the first line, and is never printed, logged or passed on.
 *   - One call per process.
 *
 * `runHelper` takes its audio, socket and streams as parameters so tests run it with fakes. `bin/` has no entry: the app writes the bundle
 * (`dist/call-helper.mjs`, built from `daemon/call-helper-main.ts`) to its own data folder and runs it.
 */

import { readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { createCallManager, liveSocket, pulseAudio, type CallAudio, type CallDeps, type CallManager, type CallSocket, type SocketHandlers, type StateReply } from "./call.js"
import type { CallTarget } from "../core/voice/call-config.js"
import { eventLine, lineSplitter, parseCommand, type HelperCommand, type HelperEvent, type HelperStart } from "../core/voice/helper-protocol.js"
import { sessionTurn, type Relay } from "../core/voice/helper-session.js"

export interface HelperIo {
  /** Lines the app wrote; ends when stdin closes. */
  readonly input: AsyncIterable<string>
  readonly write: (text: string) => void
}

export interface HelperDeps {
  readonly audio?: () => CallAudio
  readonly socket?: (target: CallTarget, handlers: SocketHandlers) => CallSocket
  /** One call per computer: takes the place, or null when another helper has it. Undefined: not looked at. */
  readonly lock?: () => Promise<(() => void) | null>
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
  /** How often the state is read and sent (default 250 ms). */
  readonly stateMs?: number
  /** Passed to the call engine (tests shorten its timers). */
  readonly engine?: Partial<Pick<CallDeps, "tickMs" | "lateMs" | "holdMs" | "silentMicMs" | "outputLagMs" | "resumeMs" | "fillerMs">>
}

const STATE_MS = 250
const HEARTBEAT_MS = 1000
const REQUEST_MS = 20_000

const same = (a: StateReply, b: StateReply | undefined): boolean => !!b && a.delegations.length === 0 && !(a.askCuts && a.askCuts.length > 0) && JSON.stringify({ ...a.snapshot, elapsedMs: 0 }) === JSON.stringify({ ...b.snapshot, elapsedMs: 0 })

/** Reads lines from a byte or text stream (stdin). */
export async function* linesOf(stream: AsyncIterable<Uint8Array | string>): AsyncGenerator<string> {
  const split = lineSplitter()
  try {
    for await (const chunk of stream) yield* split.push(chunk)
  } catch {
    // The window went away in the middle: the same as a closed input.
  }
  const rest = split.rest().trim()
  if (rest !== "") yield rest
}

const LOCK_WAIT_MS = 4000

/**
 * The one call of this computer (two windows, or two servers, would each open the microphone): a file with the process's id. One left by a
 * process that was killed is taken over; a call that is just closing is waited for. A folder that cannot be written does not stop the call.
 */
export async function helperLock(file: string, sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms)), waitMs = LOCK_WAIT_MS): Promise<(() => void) | null> {
  const alive = (pid: number): boolean => {
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false
    try {
      process.kill(pid, 0)
    } catch {
      return false
    }
    try {
      // The number may belong to another program by now.
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("call-helper")
    } catch {
      return true
    }
  }
  for (let waited = 0; ; waited += 100) {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx", mode: 0o600 })
      return () => {
        try {
          if (readFileSync(file, "utf8") === String(process.pid)) unlinkSync(file)
        } catch {
          // gone
        }
      }
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") return () => {}
    }
    let holder = ""
    try {
      holder = readFileSync(file, "utf8")
    } catch {
      continue
    }
    // Empty: another helper is writing it this very moment, or died doing it.
    if (!(holder === "" ? waited < 1000 : alive(Number(holder)))) {
      try {
        unlinkSync(file)
      } catch {
        // another one took it over
      }
      continue
    }
    if (waited >= waitMs) return null
    await sleep(100)
  }
}

export async function runHelper(io: HelperIo, deps: HelperDeps = {}): Promise<number> {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)))
  const emit = (event: HelperEvent): void => io.write(eventLine(event))
  let manager: CallManager | undefined
  let start: HelperStart | undefined
  let over = false
  const answers = new Map<string, (reply: { status: number; json?: unknown }) => void>()
  let seq = 0

  /** Decider `session`: a request made through the app. */
  const relay: Relay = (method, path, body) =>
    new Promise((done) => {
      const id = `r${++seq}`
      const timer = setTimeout(() => {
        answers.delete(id)
        done(null)
      }, REQUEST_MS)
      answers.set(id, (reply) => {
        clearTimeout(timer)
        done(reply)
      })
      emit({ ev: "request", id, method, path, ...(body !== undefined ? { body } : {}) })
    })

  async function pump(call: CallManager, begun: HelperStart): Promise<void> {
    let last: StateReply | undefined
    let sentAt = 0
    const handled = new Set<string>()
    while (!over) {
      const reply = call.state()
      const t = now()
      if (!same(reply, last) || t - sentAt >= HEARTBEAT_MS) {
        emit({ ev: "state", snapshot: reply.snapshot, delegations: begun.decider === "remote" ? reply.delegations : [], ...(reply.askCuts && reply.askCuts.length > 0 ? { askCuts: reply.askCuts } : {}) })
        last = reply
        sentAt = t
      }
      if (begun.decider === "session" && begun.session) {
        for (const d of reply.delegations) {
          if (handled.has(d.id)) continue
          handled.add(d.id)
          void sessionTurn(
            { relay, sessionID: begun.session.sessionID, lang: begun.lang, now, sleep, progress: (id, text) => call.progress(id, text), stopped: () => over },
            d.id,
            { text: d.request, ...(d.reading ? { reading: d.reading } : {}), ...(d.hints ? { hints: d.hints } : {}), ...(d.chat ? { chat: d.chat } : {}) },
          ).then((spoken) => {
            if (!over) call.result(d.id, spoken)
          })
        }
      }
      if (!reply.snapshot || reply.snapshot.phase === "ended") break
      await sleep(deps.stateMs ?? STATE_MS)
    }
  }

  function apply(command: HelperCommand): void {
    const call = manager
    switch (command.op) {
      case "stop":
        call?.stop()
        break
      case "mute":
        call?.mute(command.muted)
        break
      case "result":
        call?.result(command.id, command.text, command.meta)
        break
      case "toolresult":
        call?.toolResult(command.id, command.text)
        break
      case "progress":
        call?.progress(command.id, command.text)
        break
      case "say":
        if (command.text !== "") call?.say(command.text, command.meta)
        break
      case "bye":
        call?.bye(command.text)
        break
      case "vocab":
        call?.vocabulary({ terms: command.terms, fixes: command.fixes })
        break
      case "response":
        answers.get(command.id)?.({ status: command.status, ...(command.json !== undefined ? { json: command.json } : {}) })
        answers.delete(command.id)
        break
      case "start":
        break
    }
  }

  let pumping: Promise<void> | undefined
  let unlock: (() => void) | undefined
  let finished!: () => void
  /** The call is over: the helper goes, also when the window keeps its input open. */
  const callOver = new Promise<{ done: true; value: undefined }>((done) => (finished = () => done({ done: true, value: undefined })))
  const lines = io.input[Symbol.asyncIterator]()
  for (;;) {
    const next = await Promise.race([lines.next(), callOver])
    if (next.done) break
    const line = next.value
    const command = parseCommand(line)
    if (!command) continue
    if (command.op === "start") {
      if (start) continue
      start = command
      const target = command.target
      const socket = deps.socket ?? (typeof WebSocket === "undefined" ? undefined : liveSocket)
      if (!socket) {
        // Node before 22 has no WebSocket of its own: the app tries the next runtime.
        emit({ ev: "failed", code: "runtime", error: "This runtime has no WebSocket: use Node 22 or newer, or Bun." })
        over = true
        break
      }
      if (deps.lock) {
        const got = await deps.lock()
        if (!got) {
          emit({ ev: "failed", code: "in-call", error: "Another call is running on this computer." })
          over = true
          break
        }
        unlock = got
      }
      manager = createCallManager({
        config: async () => command.config,
        resolve: (ref) => ({ ok: true, target: { ...target, ref } }),
        audio: deps.audio ?? pulseAudio,
        socket,
        now,
        ...(deps.engine ?? {}),
      })
      const reply = await manager.start({ lang: command.lang, ...(command.context ? { context: command.context } : {}), ...(command.greeting ? { greeting: command.greeting } : {}) })
      if ("error" in reply) {
        emit({ ev: "failed", code: reply.code, error: reply.error })
        over = true
        break
      }
      emit({ ev: "started" })
      pumping = pump(manager, command)
      void pumping.then(() => {
        over = true
        emit({ ev: "ended" })
        finished()
      })
      continue
    }
    apply(command)
  }
  // stdin closed (the window went away) or the call failed to start: hang up.
  manager?.stop()
  // Give the engine a moment to say it ended.
  if (pumping) await Promise.race([pumping, sleep(1500)])
  over = true
  unlock?.()
  return 0
}
