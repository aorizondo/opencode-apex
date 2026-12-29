// Serves one connection to the home: the hello, then every message until the connection ends.
// Unofficial: not affiliated with or supported by OpenCode. Implements the machine link protocol 3 of OpenCode 2.6.

import os from "node:os"
import { fileCall, FsFailure, mutates, type FileCall } from "./files"
import type { Session } from "./link"
import type { ProcessTable, StartMessage } from "./processes"

/** The wire protocol this worker speaks: framed JSON, without the `mux-v1` binary channels of protocol 4. */
export const PROTOCOL = 3
/**
 * The `opencode-worker` release whose behaviour this worker matches. The home compares it with the version it
 * recommends, so reporting it keeps `opencode machine update` from asking for an update this worker cannot perform.
 */
export const COMPATIBLE_VERSION = "0.2.0"

export class HelloRefused extends Error {}

export interface ServeOptions {
  readonly instance: string
  readonly table: ProcessTable
  readonly shell?: string
  readonly log?: (message: string) => void
  /** Told of every message from the home, for a worker that stops itself when nothing has used it for a while. */
  readonly activity?: () => void
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null

export const hello = (options: ServeOptions) => ({
  type: "hello",
  protocol: PROTOCOL,
  os: process.platform,
  arch: process.arch,
  home: os.homedir(),
  ...(options.shell === undefined ? {} : { shell: options.shell }),
  instance: options.instance,
  processes: options.table.list(),
  version: COMPATIBLE_VERSION,
  capabilities: ["output-file"],
})

/** The readable reason a home gives for refusing this worker's protocol. */
export const refusalMessage = (message: Record<string, unknown>) =>
  `the OpenCode server refused this worker's hello (${String(message.reason)}). It speaks machine link protocol ${String(message.minProtocol)} to ${String(message.maxProtocol)}, and this worker speaks protocol ${PROTOCOL}, which OpenCode 2.6 uses. The OpenCode version and this worker's version do not match: update the server or the worker.`

/**
 * Sends the hello and answers the home until `session` ends. Throws `HelloRefused` when the home says it cannot serve
 * this worker, which reconnecting would not change.
 */
export const serve = async (session: Session, options: ServeOptions) => {
  const { table } = options
  table.bind(session)
  session.send(hello(options))
  // Calls that change the filesystem keep their order; the chain never rejects.
  let writes: Promise<void> = Promise.resolve()
  const answer = async (req: number, call: FileCall) => {
    try {
      session.send({ type: "fs", req, ok: true, result: await fileCall(call) })
    } catch (cause) {
      session.send({
        type: "fs",
        req,
        ok: false,
        error:
          cause instanceof FsFailure
            ? cause.detail
            : { kind: "failed", message: cause instanceof Error ? cause.message : String(cause) },
      })
    }
  }
  try {
    while (true) {
      const message = await session.next()
      if (message === undefined) return
      if (!isRecord(message) || typeof message.type !== "string") {
        options.log?.("ignored a message that is not an object with a type")
        continue
      }
      options.activity?.()
      switch (message.type) {
        case "start":
          void table.start(message as unknown as StartMessage)
          break
        case "attach":
          table.attach(String(message.id), Number(message.from))
          break
        case "kill":
          table.kill(String(message.id), String(message.signal))
          break
        case "release":
          table.release(String(message.id))
          break
        case "stdin":
          table.stdin(String(message.id), Number(message.req), message.data === null ? null : String(message.data))
          break
        case "fs": {
          const call = message as unknown as FileCall & { readonly req: number }
          if (mutates(call)) writes = writes.then(() => answer(call.req, call))
          else void answer(call.req, call)
          break
        }
        case "update":
          session.send({
            type: "update",
            ...(message.req === undefined ? {} : { req: message.req }),
            ok: false,
            reason: "unsupported",
            message: "this worker is updated by replacing its file, not from the home",
          })
          break
        case "hello-refused":
          throw new HelloRefused(refusalMessage(message))
        default:
          // Peer links (worker-to-worker transfers and port forwards) need Iroh, which this worker does not carry.
          if (message.type.startsWith("peer-") && typeof message.req === "number")
            session.send({ type: "peer", req: message.req, ok: false, message: "peer links are not supported" })
          // Any other message that expects an answer gets one, so the home's call never hangs on this worker.
          else if (typeof message.req === "number")
            session.send({
              type: "error",
              req: message.req,
              ok: false,
              message: `this worker does not handle ${message.type} messages`,
            })
          else options.log?.(`ignored a ${message.type} message this worker does not handle`)
      }
    }
  } finally {
    table.bind(undefined)
  }
}