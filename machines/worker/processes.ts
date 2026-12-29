// The processes a worker holds for its home. They outlive any one connection: output is kept with its byte offsets so
// a home that reconnects attaches again from the byte it last saw, and an exit waits until the home releases it.

import { spawn, type ChildProcess } from "node:child_process"
import { createReadStream } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import type { Session } from "./link"
import { resolvePath } from "./files"
import { commandEnvironment } from "./settings"

type Stream = "stdout" | "stderr"
type Signal = "SIGTERM" | "SIGKILL" | "SIGINT"

interface Chunk {
  readonly offset: number
  readonly stream: Stream
  readonly data: Buffer
}

interface Held {
  readonly id: string
  pid: number
  child?: ChildProcess
  state: "starting" | "running" | "exited"
  code: number | null
  signal?: string
  /** Output still buffered, oldest first; `floor` is the offset of the first byte still held. */
  chunks: Chunk[]
  floor: number
  /** Bytes of merged output so far, or the output file's size once the process has exited. */
  total: number
  buffered: number
  outputFile?: string
  lines?: number
  outputError?: string
  /** Set once the home released a process that is still running: it is forgotten as it exits. */
  released: boolean
  exitedAt?: number
  /** Changes on every attach, so a pump that is no longer the current one stops. */
  attachment: number
  wake?: () => void
}

export interface StartMessage {
  readonly id: string
  readonly argv: ReadonlyArray<string>
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly stdin: boolean
  readonly outputFile?: string
}

export interface TableOptions {
  /** Output kept per process for a home that is away. Past it the oldest bytes go, and an attach before them is refused. */
  readonly outputBuffer?: number
  /** How long an exited process nobody released is kept. */
  readonly exitedTtlMs?: number
}

const OUTPUT_MESSAGE = 256 * 1024
const MAX_STDIN_CHUNK = 64 * 1024
const CLOSE_GRACE_MS = 2_000
const SIGNALS = new Set<string>(["SIGTERM", "SIGKILL", "SIGINT"])

const countLines = (file: string) =>
  new Promise<number>((resolve, reject) => {
    let lines = 0
    createReadStream(file)
      .on("data", (chunk) => {
        const bytes = chunk as Buffer
        for (let index = bytes.indexOf(10); index !== -1; index = bytes.indexOf(10, index + 1)) lines++
      })
      .on("error", reject)
      .on("end", () => resolve(lines))
  })

export class ProcessTable {
  private readonly held = new Map<string, Held>()
  private session: Session | undefined
  private readonly outputBuffer: number
  private readonly exitedTtlMs: number
  /** Set while the worker updates: every new start fails with it. */
  private refusing: string | undefined

  constructor(options: TableOptions = {}) {
    this.outputBuffer = options.outputBuffer ?? 64 * 1024 * 1024
    this.exitedTtlMs = options.exitedTtlMs ?? 60 * 60 * 1000
  }

  /** The processes this worker still holds, as its hello lists them. */
  list() {
    this.expire()
    return [...this.held.values()]
      .filter((entry) => !entry.released && entry.state !== "starting")
      .map((entry) =>
        entry.state === "running"
          ? { id: entry.id, pid: entry.pid, bytes: entry.total, state: "running" as const }
          : entry.code === null
            ? { id: entry.id, pid: entry.pid, bytes: entry.total, state: "exited" as const, code: null, signal: entry.signal ?? "SIGKILL" }
            : { id: entry.id, pid: entry.pid, bytes: entry.total, state: "exited" as const, code: entry.code },
      )
  }

  /** Makes every new start fail with `reason`, or lets starts through again with `undefined`. */
  refuseStarts(reason: string | undefined) {
    this.refusing = reason
  }

  /**
   * Processes the home still has a stake in: running, starting, or exited with output it has not released yet. A new
   * worker process could hand none of them over, so a self-update waits until there are none.
   */
  pending() {
    this.expire()
    return [...this.held.values()].filter((entry) => !entry.released || entry.state !== "exited").length
  }

  running() {
    return [...this.held.values()].filter((entry) => entry.state !== "exited").length
  }

  /** Serves `session` from now on. No process is attached until the home asks: it knows what it has already seen. */
  bind(session: Session | undefined) {
    this.session = session
    for (const entry of this.held.values()) this.detach(entry)
  }

  private expire() {
    const now = Date.now()
    for (const [id, entry] of this.held)
      if (entry.state === "exited" && entry.exitedAt !== undefined && now - entry.exitedAt > this.exitedTtlMs)
        this.held.delete(id)
  }

  private detach(entry: Held) {
    entry.attachment++
    entry.wake?.()
  }

  private send(message: unknown) {
    this.session?.send(message)
  }

  private failed(id: string, request: "start" | "attach" | "kill", message: string) {
    this.send({ type: "failed", id, request, message })
  }

  async start(message: StartMessage) {
    if (this.refusing !== undefined) return this.failed(message.id, "start", this.refusing)
    if (this.held.has(message.id)) return this.failed(message.id, "start", "a process with this id already exists")
    const [command, ...args] = message.argv
    if (command === undefined) return this.failed(message.id, "start", "empty command")
    const entry: Held = {
      id: message.id,
      pid: 0,
      state: "starting",
      code: null,
      chunks: [],
      floor: 0,
      total: 0,
      buffered: 0,
      released: false,
      attachment: 0,
    }
    this.held.set(message.id, entry)

    let outputHandle: fs.FileHandle | undefined
    if (message.outputFile !== undefined) {
      const file = resolvePath(message.outputFile)
      try {
        await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
        // `wx`: the output file is the home's to name and must be new, like the `set -C` redirection it replaces.
        outputHandle = await fs.open(file, "wx", 0o600)
        entry.outputFile = file
      } catch (cause) {
        this.held.delete(message.id)
        return this.failed(message.id, "start", `cannot open output file: ${cause instanceof Error ? cause.message : String(cause)}`)
      }
    }

    let child: ChildProcess
    try {
      child = spawn(command, args, {
        cwd: resolvePath(message.cwd),
        // The worker's own environment, without its settings, is the base; the home's values are set over it.
        env: { ...commandEnvironment(), ...message.env },
        stdio: [
          message.stdin ? "pipe" : "ignore",
          outputHandle ? outputHandle.fd : "pipe",
          outputHandle ? outputHandle.fd : "pipe",
        ],
        // Its own process group, so a signal reaches the whole command and not only the shell that ran it.
        detached: process.platform !== "win32",
        windowsHide: true,
      })
    } catch (cause) {
      await outputHandle?.close().catch(() => {})
      this.held.delete(message.id)
      return this.failed(message.id, "start", cause instanceof Error ? cause.message : String(cause))
    }
    entry.child = child
    const attachment = entry.attachment

    child.once("error", (cause) => {
      void outputHandle?.close().catch(() => {})
      // Before `spawn` this is a start that never ran; after it, the exit that follows tells the home.
      if (entry.state !== "starting") return
      this.held.delete(message.id)
      this.failed(message.id, "start", cause.message)
    })
    child.once("spawn", () => {
      void outputHandle?.close().catch(() => {})
      entry.pid = child.pid ?? 0
      entry.state = "running"
      this.send({ type: "started", id: entry.id, pid: entry.pid })
      // A start attaches to its output from byte 0, on the connection that asked for it.
      if (entry.attachment === attachment && entry.outputFile === undefined) void this.pump(entry, 0)
    })
    child.stdin?.on("error", () => {})
    const collect = (stream: Stream) => (data: Buffer) => {
      entry.chunks.push({ offset: entry.total, stream, data })
      entry.total += data.length
      entry.buffered += data.length
      while (entry.buffered > this.outputBuffer && entry.chunks.length > 1) {
        const dropped = entry.chunks.shift()!
        entry.buffered -= dropped.data.length
        entry.floor = dropped.offset + dropped.data.length
      }
      entry.wake?.()
    }
    child.stdout?.on("data", collect("stdout"))
    child.stderr?.on("data", collect("stderr"))

    let closed = false
    const finish = async (code: number | null, signal: NodeJS.Signals | null) => {
      if (closed) return
      closed = true
      entry.code = code
      if (code === null) entry.signal = signal ?? "SIGKILL"
      if (entry.outputFile !== undefined) {
        try {
          entry.total = (await fs.stat(entry.outputFile)).size
          entry.lines = await countLines(entry.outputFile)
        } catch (cause) {
          entry.outputError = cause instanceof Error ? cause.message : String(cause)
        }
      }
      entry.state = "exited"
      entry.exitedAt = Date.now()
      entry.child = undefined
      if (entry.released) {
        this.held.delete(entry.id)
        return
      }
      if (entry.outputFile !== undefined) this.sendExit(entry)
      entry.wake?.()
    }
    child.once("close", (code, signal) => void finish(code, signal))
    // A grandchild that kept the pipes open would hold `close` back for as long as it lives.
    child.once("exit", (code, signal) => {
      setTimeout(() => {
        if (closed) return
        child.stdout?.destroy()
        child.stderr?.destroy()
        void finish(code, signal)
      }, CLOSE_GRACE_MS).unref()
    })
  }

  private sendExit(entry: Held) {
    this.send({
      type: "exit",
      id: entry.id,
      bytes: entry.total,
      ...(entry.code === null ? { code: null, signal: entry.signal ?? "SIGKILL" } : { code: entry.code }),
      ...(entry.lines === undefined ? {} : { lines: entry.lines }),
      ...(entry.outputError === undefined ? {} : { outputError: entry.outputError }),
    })
  }

  /** Sends output from byte `from` on as it is produced, then the exit once every byte is sent. */
  private async pump(entry: Held, from: number) {
    const attachment = entry.attachment
    const session = this.session
    if (!session) return
    let cursor = from
    const current = () => entry.attachment === attachment && this.session === session
    while (current()) {
      const chunk = entry.chunks.find((candidate) => candidate.offset + candidate.data.length > cursor)
      if (chunk) {
        const start = cursor - chunk.offset
        const data = chunk.data.subarray(start, start + OUTPUT_MESSAGE)
        session.send({ type: "output", id: entry.id, offset: cursor, stream: chunk.stream, data: data.toString("base64") })
        cursor += data.length
        await session.drained()
        continue
      }
      if (entry.state === "exited") {
        this.sendExit(entry)
        return
      }
      await new Promise<void>((resolve) => {
        // Clears only its own slot: a newer pump may already be waiting in it by the time this one resumes.
        const wake = () => {
          if (entry.wake === wake) entry.wake = undefined
          resolve()
        }
        entry.wake = wake
      })
    }
  }

  attach(id: string, from: number) {
    const entry = this.held.get(id)
    if (!entry || entry.released || entry.state === "starting")
      return this.failed(id, "attach", "no process with this id")
    this.detach(entry)
    if (entry.outputFile !== undefined) {
      // Its output never crosses the link, so there is only the exit to give.
      if (entry.state === "exited") this.sendExit(entry)
      return
    }
    if (from > entry.total) return this.failed(id, "attach", `output has only ${entry.total} bytes`)
    if (from < entry.floor)
      return this.failed(id, "attach", `output before byte ${entry.floor} is no longer buffered`)
    void this.pump(entry, from)
  }

  kill(id: string, signal: string) {
    const entry = this.held.get(id)
    if (!entry || entry.state !== "running" || !entry.child)
      return this.failed(id, "kill", "no running process with this id")
    if (!SIGNALS.has(signal)) return this.failed(id, "kill", `${signal} is not supported`)
    try {
      if (process.platform === "win32") entry.child.kill(signal as Signal)
      else process.kill(-entry.pid, signal as Signal)
    } catch {
      try {
        entry.child.kill(signal as Signal)
      } catch (cause) {
        this.failed(id, "kill", cause instanceof Error ? cause.message : String(cause))
      }
    }
  }

  release(id: string) {
    const entry = this.held.get(id)
    if (!entry) return
    this.detach(entry)
    if (entry.state === "exited") {
      this.held.delete(id)
      return
    }
    entry.released = true
    entry.chunks = []
    entry.buffered = 0
  }

  stdin(id: string, req: number, data: string | null) {
    const reply = (ok: boolean, message?: string) =>
      this.send(ok ? { type: "stdin", id, req, ok: true } : { type: "stdin", id, req, ok: false, message })
    const input = this.held.get(id)?.child?.stdin
    if (!input || input.destroyed || input.writableEnded) return reply(false, "stdin is not open")
    if (data === null) {
      input.end(() => reply(true))
      return
    }
    const bytes = Buffer.from(data, "base64")
    if (bytes.length > MAX_STDIN_CHUNK) return reply(false, `a stdin write is at most ${MAX_STDIN_CHUNK} bytes`)
    input.write(bytes, (error) => (error ? reply(false, error.message) : reply(true)))
  }

  /** Stops everything this worker started. For a worker that is going away for good. */
  killAll() {
    for (const entry of this.held.values()) {
      if (entry.state !== "running" || !entry.child) continue
      try {
        if (process.platform === "win32") entry.child.kill("SIGKILL")
        else process.kill(-entry.pid, "SIGKILL")
      } catch {}
    }
  }
}
