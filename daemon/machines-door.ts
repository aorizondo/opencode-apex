// The provisioning door's supervisor, in the apex daemon. It runs the door as a child process (machines/door/main.ts),
// restarts it with a backoff when it dies, stops it, and keeps it across a daemon restart. The child gets its payload
// (token, server password, policy) as one line on stdin and never on a command line or in its environment. The daemon
// keeps stdin open for the child's life: when the daemon dies, however it dies, the child sees the end and exits, so a
// door never outlives the daemon that started it. The daemon keeps that payload in its own 0600 file, as it keeps the
// registry's webhook secrets: a restart brings the door back on its port.
//
// States: stopped; starting; running; restarting (a restart is scheduled); failed (given up, or the launch the person
// asked for did not start). Rule: a launch the person asked for (start, rotate) that fails is "failed" at once, with its
// error in status, and nothing is restarted by itself. A failure the daemon finds on its own (a restore at boot, a child
// that died after it listened, a scheduled restart that failed) is restarted with the backoff; after MAX_RESTART_FAILURES
// such failures in a row the door is "failed" and no longer kept alive. A child that ran for STABLE_MS resets the count.
// A launch the person asked for that fails leaves the stored door enabled in the 0600 file: the next start of the daemon
// tries it again, and `stop` is what forgets the door and its token.
// Generations: start, stop, rotate and halt bump `generation`. A launch or a scheduled restart of an older generation
// does nothing: no state, no error, no timer, no restart. A launch that fails stops its own child, never another one.
// A boot restore that finds a call of the person already made does nothing: that call owns the door.
// Unofficial: not affiliated with or supported by OpenCode.

import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import { randomBytes } from "node:crypto"
import { fileURLToPath } from "node:url"
import { publicUrlProblem } from "../machines/door/door"

export const DOOR_CHILD = fileURLToPath(new URL("../machines/door/main.ts", import.meta.url))
const DEFAULT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000] as const
/** Automatic restarts in a row before the door is "failed": about three minutes with the default backoff. */
export const MAX_RESTART_FAILURES = 8
/** A child that lived this long before it died counts as healthy: the next failure starts the count again. */
const STABLE_MS = 60_000
/** The child imports the whole machines module before it listens: a cold start can take well over 15 s. */
const START_TIMEOUT_MS = 60_000
/** A child that has not exited this long after SIGTERM is killed. */
const STOP_GRACE_MS = 5_000

/** What the daemon keeps: the child's stdin payload, and the tunnel route the door is published on, if any. */
export interface StoredDoor {
  readonly payload: Record<string, unknown>
  readonly route?: string
}

export interface DoorStatus {
  readonly state: "stopped" | "starting" | "running" | "restarting" | "failed"
  readonly port: number | null
  readonly route: string | null
  readonly restarts: number
  readonly lastError: string | null
  readonly startedAt: number | null
}

export interface MachinesDoorOptions {
  /** The daemon's machines-door.json (0600). */
  readonly file: string
  readonly log: (message: string) => void
  readonly backoffMs?: readonly number[]
  /** Starts the child. Default: this runtime running DOOR_CHILD with BUN_BE_BUN=1. */
  readonly spawnChild?: (env: NodeJS.ProcessEnv) => ChildProcess
  readonly now?: () => number
  /** Default START_TIMEOUT_MS: how long a child may take to print its port. */
  readonly startTimeoutMs?: number
}

interface Persisted {
  readonly enabled: boolean
  readonly door?: StoredDoor
}

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

export class MachinesDoor {
  private stored: StoredDoor | null = null
  private child: ChildProcess | null = null
  private port: number | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private failures = 0
  private restarts = 0
  private lastError: string | null = null
  private startedAt: number | null = null
  private state: DoorStatus["state"] = "stopped"
  /** Bumped by every start, stop and rotate: a launch the person has since superseded does not set the state. */
  private generation = 0
  private readonly backoff: readonly number[]
  private readonly now: () => number
  private readonly startTimeoutMs: number

  constructor(private readonly options: MachinesDoorOptions) {
    this.backoff = options.backoffMs ?? DEFAULT_BACKOFF_MS
    this.now = options.now ?? Date.now
    this.startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS
  }

  /** Starts the door again when the file says it was on (the daemon restarted). Never throws. */
  async restore(): Promise<void> {
    // A call the person made before the restore began owns the door: nothing is restored over it.
    if (this.generation !== 0) return
    const generation = this.generation
    const persisted = this.read()
    if (!persisted.enabled || !persisted.door) return
    this.stored = persisted.door
    const problem = this.problemOf(persisted.door)
    if (problem) return this.fail(problem)
    try {
      await this.launch()
      if (generation === this.generation) this.options.log("machines door restored")
    } catch (cause) {
      // A start, stop, rotate or halt came meanwhile: that call decides, and this failure is not the door's.
      if (generation !== this.generation) return
      this.automaticFailure(`machines door not restored: ${messageOf(cause)}`)
    }
  }

  /** Starts the child with `door` and waits until it listens. Persists it (0600) so a daemon restart brings it back. */
  async start(door: StoredDoor): Promise<DoorStatus> {
    const generation = ++this.generation
    this.clearTimer()
    await this.stopChild()
    // A stop or a later start came while the old child was ending: that call decides the state.
    if (generation !== this.generation) return this.status()
    const problem = this.problemOf(door)
    if (problem) {
      // The door is off: the bad settings are not kept, so a restart of the daemon does not try them again.
      this.stored = null
      this.port = null
      this.persist()
      this.fail(problem)
      throw new Error(problem)
    }
    this.stored = door
    this.port = null
    this.failures = 0
    this.persist()
    await this.launchByPerson(generation)
    return this.status()
  }

  /** Stops the child and forgets the door, its token included. */
  async stop(): Promise<DoorStatus> {
    this.generation++
    this.clearTimer()
    await this.stopChild()
    this.stored = null
    this.port = null
    this.lastError = null
    this.state = "stopped"
    this.persist()
    return this.status()
  }

  /** Replaces the door's token and restarts the child on the same port (the old child has exited before the new one starts). */
  async rotate(token: string): Promise<DoorStatus> {
    if (!this.stored) throw new Error("the machines door is not running")
    const generation = ++this.generation
    this.clearTimer()
    await this.stopChild()
    // A stop or a later call came while the old child was ending: that call decides the state.
    if (generation !== this.generation || !this.stored) return this.status()
    // The port stays: the live one, else the one in the file (a restore that failed has no live port yet). The tunnel's target depends on it.
    const port = this.port ?? (typeof this.stored.payload.port === "number" ? this.stored.payload.port : 0)
    this.stored = { ...this.stored, payload: { ...this.stored.payload, token, port } }
    this.persist()
    await this.launchByPerson(generation)
    return this.status()
  }

  /** True while the door is on and not given up: a running door counts as work for the daemon's idle exit. */
  running(): boolean {
    return this.stored !== null && this.state !== "failed"
  }

  status(): DoorStatus {
    return {
      state: this.state,
      port: this.port,
      route: this.stored?.route ?? null,
      restarts: this.restarts,
      lastError: this.lastError,
      startedAt: this.startedAt,
    }
  }

  /** Stops the child without forgetting the door: the daemon is shutting down and the door comes back on restart. */
  halt() {
    this.generation++
    this.clearTimer()
    void this.stopChild()
  }

  /** The port the child listens on, or null while it is not running. */
  currentPort(): number | null {
    return this.port
  }

  /** The address the child listens on: the stored host, else loopback. */
  listenHost(): string {
    const host = this.stored?.payload.host
    return typeof host === "string" && host.length > 0 ? host : "127.0.0.1"
  }

  /** Records the tunnel route the door is published on. */
  setRoute(route: string | undefined) {
    if (!this.stored) return
    this.stored = route === undefined ? { payload: this.stored.payload } : { ...this.stored, route }
    this.persist()
  }

  /** The reason a stored door must not be started, or undefined. A bad public URL is never fixed by a restart. */
  private problemOf(door: StoredDoor): string | undefined {
    const url = door.payload.publicUrl
    return typeof url === "string" ? publicUrlProblem(url) : "publicUrl is missing"
  }

  /** The door does not run: "failed" with the reason in status, and nothing is restarted by itself. */
  private fail(problem: string): void {
    this.clearTimer()
    this.state = "failed"
    this.lastError = problem
    this.options.log(`machines door refused: ${problem}`)
  }

  /** A launch the person asked for: a failure is "failed" with its error, and nothing is restarted by itself. A launch a later start, stop or rotate superseded is not a failure: that call sets the state. */
  private async launchByPerson(generation: number): Promise<void> {
    try {
      await this.launch()
    } catch (cause) {
      if (generation !== this.generation) return
      this.clearTimer()
      this.state = "failed"
      this.lastError = messageOf(cause)
      this.options.log(`machines door failed: ${this.lastError}`)
      throw cause
    }
  }

  /** Starts the child on the stored payload; the port it had is kept, so the tunnel's target stays right. Throws when it does not listen. */
  private async launch(): Promise<void> {
    const door = this.stored
    if (!door) throw new Error("no door to start")
    // One child at a time: every caller stops the tracked child first, so a launch never finds one (and never replaces it).
    if (this.child) throw new Error("the door is already running")
    this.state = "starting"
    const payload = { ...door.payload, port: this.port ?? (typeof door.payload.port === "number" ? door.payload.port : 0) }
    const env: NodeJS.ProcessEnv = { ...process.env, BUN_BE_BUN: "1" }
    const child = this.options.spawnChild ? this.options.spawnChild(env) : spawn(process.execPath, [DOOR_CHILD], { env, stdio: ["pipe", "pipe", "pipe"] })
    this.child = child
    // One line, and stdin stays open: the child exits when this end goes away (see the header).
    child.stdin?.on("error", () => {})
    child.stdin?.write(`${JSON.stringify(payload)}\n`)
    let lastLine = ""
    child.stderr?.on("data", (chunk: Buffer) => {
      for (const line of String(chunk).split("\n")) {
        if (!line.trim()) continue
        lastLine = line.trim()
        this.options.log(`door: ${lastLine}`)
      }
    })
    await new Promise<void>((resolve, reject) => {
      let listening = false
      let buffered = ""
      let timeout: ReturnType<typeof setTimeout> | undefined
      // A failed launch stops its own child, never whichever child is tracked at the time.
      const fail = (message: string) => {
        clearTimeout(timeout)
        void this.stopProcess(child)
        reject(new Error(message))
      }
      timeout = setTimeout(() => fail("the door did not start in time"), this.startTimeoutMs)
      child.stdout?.on("data", (chunk: Buffer) => {
        if (listening || this.child !== child) return
        buffered += String(chunk)
        const newline = buffered.indexOf("\n")
        if (newline === -1) return
        clearTimeout(timeout)
        let port: unknown
        try {
          port = (JSON.parse(buffered.slice(0, newline)) as { port?: unknown }).port
        } catch {
          port = undefined
        }
        if (typeof port !== "number" || !Number.isInteger(port) || port <= 0 || port > 65535) return fail("the door printed no valid port")
        listening = true
        this.port = port
        this.startedAt = this.now()
        // The port is kept in the file, so a restart of the daemon listens on the same one.
        if (this.stored) this.stored = { ...this.stored, payload: { ...this.stored.payload, port } }
        this.persist()
        this.state = "running"
        this.options.log(`machines door listening on ${port}`)
        resolve()
      })
      child.once("error", (cause) => {
        clearTimeout(timeout)
        if (this.child === child) this.child = null
        reject(cause)
      })
      child.once("exit", (code, signal) => {
        clearTimeout(timeout)
        const reason = `the door exited (${code ?? signal ?? "?"})`
        if (!listening) {
          if (this.child === child) this.child = null
          return reject(new Error(`${reason} before it listened${lastLine ? `: ${lastLine}` : ""}`))
        }
        // A child this daemon stopped on purpose (stop, rotate, a bad line) is not a failure.
        if (this.child !== child) return
        this.child = null
        this.onExit(reason)
      })
    })
    this.lastError = null
  }

  /** The child died after it listened: restart it with a backoff, unless the door was stopped. */
  private onExit(reason: string) {
    if (this.stored === null) return
    if (this.startedAt !== null && this.now() - this.startedAt >= STABLE_MS) this.failures = 0
    this.automaticFailure(reason)
  }

  /** A failure the daemon found by itself: restart it, or give up after MAX_RESTART_FAILURES in a row. */
  private automaticFailure(reason: string) {
    this.lastError = reason
    this.options.log(reason)
    if (this.stored === null) return
    if (this.failures >= MAX_RESTART_FAILURES) {
      this.clearTimer()
      this.state = "failed"
      this.options.log(`machines door failed ${this.failures} times in a row: not restarted; start it again to retry`)
      return
    }
    this.scheduleRestart()
  }

  private scheduleRestart() {
    this.state = "restarting"
    const delay = this.backoff[Math.min(this.failures, this.backoff.length - 1)] ?? 60_000
    this.failures++
    this.clearTimer()
    const generation = this.generation
    this.timer = setTimeout(() => {
      this.timer = null
      if (generation !== this.generation || this.stored === null) return
      this.restarts++
      this.launch().catch((cause) => {
        if (generation === this.generation) this.automaticFailure(`machines door restart failed: ${messageOf(cause)}`)
      })
    }, delay)
  }

  /** Ends the tracked child (see stopProcess). */
  private stopChild(): Promise<void> {
    return this.stopProcess(this.child)
  }

  /** Ends one child: untracked at once, SIGTERM, then SIGKILL after STOP_GRACE_MS. Resolves when it has exited (at once when there is none). */
  private stopProcess(child: ChildProcess | null): Promise<void> {
    if (this.child === child) this.child = null
    if (!child || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
    return new Promise((resolve) => {
      const kill = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS)
      const done = () => {
        clearTimeout(kill)
        resolve()
      }
      child.once("exit", done)
      child.once("error", done)
      child.kill("SIGTERM")
    })
  }

  private clearTimer() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private read(): Persisted {
    try {
      return JSON.parse(fs.readFileSync(this.options.file, "utf8")) as Persisted
    } catch {
      return { enabled: false }
    }
  }

  /**
   * Writes the file atomically: a new temporary file created with mode 0600 (never chmod after writing), then renamed
   * over the old one. When the door is off the file is deleted, so no token or password stays on disk.
   */
  private persist() {
    if (this.stored === null) {
      try {
        fs.unlinkSync(this.options.file)
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause
      }
      return
    }
    const value: Persisted = { enabled: true, door: this.stored }
    const temporary = `${this.options.file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
    try {
      fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" })
      fs.renameSync(temporary, this.options.file)
    } catch (cause) {
      fs.rmSync(temporary, { force: true })
      throw cause
    }
  }

  /** The child's process id, or null while it is not running (tests and status only). */
  pid(): number | null {
    return this.child?.pid ?? null
  }
}
